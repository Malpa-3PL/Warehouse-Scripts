"""Backend for C7 Receipt Date Setter (c7-receipt-date-setter.user.js 1.6.0+).

    POST /receiptdate/ticket   {receipt_num, date?}   -> {ok, ticket_id, existing}
    GET  /receiptdate/health   config state; never calls anything upstream

It replaces the two Retool workflows the script called until Retool was turned off (Dec 2026):
"zd Requester" (company code -> Zendesk requester, from the zd_company_requester table) and
"zd Ticket create" (requester + receipt_num -> a new Zendesk ticket). The script still stamps the
receipt itself (source_state = date, source_city = "Ticket #<id>"); only the ticket moved here.

Install on the VM:

    cp receiptdate_route.py /opt/canary7-proxy/   (from canary7-proxy/ here, or proxy/ in Warehouse-Scripts)
    # canary7_proxy.py, next to the other blueprints:
    from receiptdate_route import receiptdate_bp
    app.register_blueprint(receiptdate_bp)
    systemctl restart canary7-proxy
    curl -s localhost:8790/receiptdate/health

Config (/etc/canary7-proxy/proxy.env). Nothing new is required: it uses what Suspense and Receival
Log already set. Anything missing makes only this route answer 503 {"not_configured": "<NAME>"}.

    ZENDESK_SUBDOMAIN / ZENDESK_EMAIL / ZENDESK_API_TOKEN   the Inventory Management agent
    METABASE_URL / METABASE_API_KEY, SUSPENSE_ZENDESK_REQUESTERS*   the client -> Zendesk contact map
    RECEIPTDATE_ZENDESK_SUBJECT / _BODY   the ticket's words; {receipt_num} {company_code}
                                          {date} are filled in (defaults below)
    RECEIPTDATE_ZENDESK_TYPE_FIELD_ID / _TYPE_VALUE / _STATUS / _PRIORITY
                                          defaults as the Retool tickets had them: Detailed Request
                                          Type = drt_asn_query, pending, normal; _TYPE_VALUE="" drops it
    RECEIPTDATE_ZENDESK_ASN_FIELD_ID / _TAGS   off by default (the Retool tickets set neither)
    RECEIPTDATE_LEDGER                    default /opt/canary7-proxy/receiptdate-tickets.ndjson

WHY IT IS SHAPED LIKE THIS
--------------------------
- Warehouse-Scripts is a PUBLIC repo. Script 1.5.2 carried two Retool workflow keys in its source;
  1.6.0 carries nothing secret.
- Who is asking: the script sends the operator's own Canary7 bearer. It is checked with Canary7
  (configuration/user/me, cached 10 min, as receivallog/cyclecount do) before anything is sent to
  a client. The check is copied here, not imported, so this route needs no other route to load.
- The server reads the receipt from Canary7 itself, with that same bearer, rather than trusting
  the browser for the client: the company id on the receipt picks the requester (card 1163 =
  zd_company_requester, whose id IS the Canary7 company id - the table the Retool workflow read).
- Zendesk does not de-duplicate. A receipt whose Source City already names a ticket is refused
  (409, with that ticket); a receipt this route already opened a ticket for gives back that ticket
  instead of a second one (the ledger), so a retry after a failed receipt update is safe.
- The ticket is the Retool workflow's, word for word (DEFAULT_SUBJECT / DEFAULT_BODY): the client's
  contact is the requester, Inventory Management writes the public comment and is the assignee,
  pending, normal, Detailed Request Type = ASN query. Receival Log's Submit ZDT later comments on
  THIS ticket (it reads Source City).
"""

from __future__ import annotations

import hashlib
import html as _html
import json
import logging
import os
import re
import threading
import time
from datetime import datetime

import requests
from flask import Blueprint, jsonify, request

log = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
C7_BASE = os.environ.get("C7_BASE", "https://stgauth.canary7.com").rstrip("/")
C7_ORIGIN = os.environ.get("C7_ORIGIN", "https://malpa.canary7.com")
ZD_TIMEOUT = 30
C7_TIMEOUT = 15
AUTH_TTL = 600
RATE = (60, 3600)   # tickets per user per hour

# Word for word what the Retool workflow "zd Ticket create" sent (read from tickets 50811, 50929,
# 50930 on 11 Dec 2026). The receipt is in capitals, as the script scans it. Zendesk adds the
# agent's newsletter signature itself; it is not part of the body.
DEFAULT_SUBJECT = "Receipt {receipt_num} Has Arrived at the Warehouse"
DEFAULT_BODY = (
    "Hey team,<br><br>"
    "Receipt {receipt_num} has arrived to Malpa today.<br><br>"
    "The team will begin processing this receipt when they are able. "
    "You will be notified upon completion of this receipt.<br><br>"
    "Kind regards."
)

receiptdate_bp = Blueprint("receiptdate", __name__)


def _env(name: str, default: str = "") -> str:
    v = os.environ.get(name)
    return default if v is None else v.strip()


def _cfg() -> dict:
    """Read on every call so a proxy.env change only needs a restart, never a code change."""
    tags = _env("RECEIPTDATE_ZENDESK_TAGS", "")
    return {
        "zd_subdomain": _env("ZENDESK_SUBDOMAIN", "malpa3plsupport") or "malpa3plsupport",
        "zd_email": _env("ZENDESK_EMAIL"),
        "zd_token": _env("ZENDESK_API_TOKEN"),
        "subject": _env("RECEIPTDATE_ZENDESK_SUBJECT") or DEFAULT_SUBJECT,
        "body": _env("RECEIPTDATE_ZENDESK_BODY") or DEFAULT_BODY,
        "status": _env("RECEIPTDATE_ZENDESK_STATUS", "pending") or "pending",
        "priority": _env("RECEIPTDATE_ZENDESK_PRIORITY", "normal"),
        "tags": [t for t in re.split(r"[\s,]+", tags) if t],
        "type_field": _int_or_none(_env("RECEIPTDATE_ZENDESK_TYPE_FIELD_ID", "19513272295705")),
        "type_value": _env("RECEIPTDATE_ZENDESK_TYPE_VALUE", "drt_asn_query"),
        "asn_field": _int_or_none(_env("RECEIPTDATE_ZENDESK_ASN_FIELD_ID", "")),
        "ledger": _env("RECEIPTDATE_LEDGER", os.path.join(BASE_DIR, "receiptdate-tickets.ndjson")),
    }


def _int_or_none(v):
    s = str(v or "").strip()
    return int(s) if s.isdigit() and int(s) > 0 else None


def _not_configured(name: str):
    return jsonify(ok=False, not_configured=name, error=f"{name} is not set on the Malpa server"), 503


# -----------------------------------------------------------------------------
# Pure helpers (tested without network)
# -----------------------------------------------------------------------------
_TICKET_RE = re.compile(r"ticket\s*#?\s*(\d+)", re.I)
_DATE_RE = re.compile(r"^(\d{2})/(\d{2})/(\d{4})$")


def ticket_in(text) -> int | None:
    """The ticket number in a Source City such as 'Ticket #50930', else None."""
    m = _TICKET_RE.search(str(text or ""))
    return int(m.group(1)) if m else None


def has_ticket(text) -> bool:
    """The script's own test: any 'ticket' in Source City means it has been done."""
    return bool(re.search(r"ticket", str(text or ""), re.I))


def clean_date(v, now: datetime | None = None) -> str:
    """dd/mm/yyyy as the script sends it, if it is a real date; else today in Brisbane."""
    s = str(v or "").strip()
    m = _DATE_RE.match(s)
    if m:
        try:
            datetime(int(m.group(3)), int(m.group(2)), int(m.group(1)))
            return s
        except ValueError:
            pass
    if now is None:
        try:
            from zoneinfo import ZoneInfo
            now = datetime.now(ZoneInfo("Australia/Brisbane"))
        except Exception:  # noqa: BLE001
            now = datetime.now()
    return now.strftime("%d/%m/%Y")


def fill(template: str, ctx: dict, html: bool) -> str:
    out = template
    for k, v in ctx.items():
        val = "" if v is None else str(v)
        out = out.replace("{" + k + "}", _html.escape(val) if html else val)
    return out


def pick_receipt(rows, receipt_num: str):
    """The row whose receipt_num matches exactly (case-insensitive); None when there is none.
    Unlike the script, never falls back to rows[0]: that could ticket the wrong client."""
    want = receipt_num.strip().upper()
    for r in rows or []:
        if isinstance(r, dict) and str(r.get("receipt_num") or "").strip().upper() == want:
            return r
    return None


def ticket_payload(cfg: dict, ctx: dict, requester: dict, me_id) -> dict:
    t = {
        "subject": fill(cfg["subject"], ctx, html=False)[:250],
        "comment": {"html_body": fill(cfg["body"], ctx, html=True), "public": True},
        "requester_id": requester["requester_id"],
        "status": cfg["status"],
    }
    if cfg.get("priority"):
        t["priority"] = cfg["priority"]
    fields = []
    if cfg["type_field"] and cfg["type_value"]:
        fields.append({"id": cfg["type_field"], "value": cfg["type_value"]})
    if cfg["asn_field"]:
        fields.append({"id": cfg["asn_field"], "value": ctx["receipt_num"]})
    if fields:
        t["custom_fields"] = fields
    if cfg["tags"]:
        t["tags"] = cfg["tags"]
    if requester.get("organization_id"):
        t["organization_id"] = requester["organization_id"]
    if me_id:
        t["comment"]["author_id"] = me_id
        t["assignee_id"] = me_id
    return {"ticket": t}


# -----------------------------------------------------------------------------
# Ledger: which receipt already has a ticket from here (survives restarts, both workers)
# -----------------------------------------------------------------------------
_ledger_lock = threading.Lock()


def ledger_find(path: str, receipt_id) -> int | None:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return None
    for line in reversed(lines):
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if str(rec.get("receipt_id")) == str(receipt_id) and rec.get("ticket_id"):
            return int(rec["ticket_id"])
    return None


def ledger_add(path: str, rec: dict) -> None:
    line = json.dumps(rec, separators=(",", ":")) + "\n"
    with _ledger_lock:
        with open(path, "a", encoding="utf-8") as fh:
            try:
                import fcntl
                fcntl.flock(fh, fcntl.LOCK_EX)
            except (ImportError, OSError):
                pass
            fh.write(line)


# -----------------------------------------------------------------------------
# Upstream calls
# -----------------------------------------------------------------------------
def _bearer() -> str:
    return re.sub(r"^Bearer\s+", "", request.headers.get("Authorization", ""), flags=re.I).strip()


def _warehouse() -> str:
    w = str(request.headers.get("x-warehouse-id") or request.args.get("warehouse_id") or "10")
    return w if w.isdigit() else "10"


def fetch_receipt(token: str, warehouse_id: str, receipt_num: str):
    """The receipt header as the script reads it (same route, close=1), with the operator's bearer."""
    params = {
        "r": "receiving/receipt-header",
        "expand": "company",
        "fields": "id,receipt_num,company_id,source_city,source_state,company.company_code",
        "per-page": "10",
        "page": "1",
        "sort": "-receipt_date",
        "close": "1",
        "receipt_num": receipt_num,
    }
    r = requests.get(f"{C7_BASE}/index.php", params=params,
                     headers={"Authorization": f"Bearer {token}", "x-warehouse-id": warehouse_id,
                              "Origin": C7_ORIGIN, "Accept": "application/json"}, timeout=C7_TIMEOUT)
    r.raise_for_status()
    body = r.json()
    rows = body if isinstance(body, list) else (body or {}).get("items") or []
    return pick_receipt(rows, receipt_num)


def _zd(method: str, path: str, **kw):
    c = _cfg()
    r = requests.request(method, f"https://{c['zd_subdomain']}.zendesk.com/api/v2/{path}",
                         auth=(f"{c['zd_email']}/token", c["zd_token"]), timeout=ZD_TIMEOUT, **kw)
    r.raise_for_status()
    return r.json() if r.content else {}


_zd_me: dict = {}


def zd_me_id():
    if not _zd_me.get("id"):
        _zd_me["id"] = ((_zd("GET", "users/me.json") or {}).get("user") or {}).get("id")
    return _zd_me["id"]


def requester_for(company_id):
    """Imported here: suspense_route needs fcntl, which a Windows test run lacks."""
    import suspense_route
    return suspense_route.requester_map().get(str(company_id or "").strip())


_auth_cache: dict = {}   # sha256(token) -> {"exp", "me"}


def who_is(token: str, warehouse_id: str, probe=None, now: float | None = None):
    """{id, name, username} for a live Canary7 session, else None. Cached AUTH_TTL per token.
    Same check as receivallog_route / cyclecount_route (configuration/user/me); kept here so
    this route stands on its own."""
    if not token or len(token) < 20:
        return None
    now = time.time() if now is None else now
    key = hashlib.sha256(token.encode()).hexdigest()
    hit = _auth_cache.get(key)
    if hit and hit["exp"] > now:
        return hit["me"]

    def _probe():
        r = requests.get(f"{C7_BASE}/index.php",
                         params={"r": "configuration/user/me", "fields": "id,username,name"},
                         headers={"Authorization": f"Bearer {token}", "x-warehouse-id": warehouse_id,
                                  "Origin": C7_ORIGIN, "Accept": "application/json"}, timeout=10)
        if r.status_code != 200:
            log.info("[receiptdate] user/me answered %s", r.status_code)
            return None
        return r.json()

    try:
        body = (probe or _probe)()
    except Exception as e:  # noqa: BLE001
        log.warning("[receiptdate] user/me failed: %s", e)
        body = None
    if not isinstance(body, dict) or not body.get("id"):
        return None
    me = {"id": int(body["id"]), "name": str(body.get("name") or "").strip(),
          "username": str(body.get("username") or "").strip()}
    _auth_cache[key] = {"exp": now + AUTH_TTL, "me": me}
    return me


_rate: dict = {}


def rate_ok(user, now: float | None = None) -> bool:
    """RATE tickets per user per window, per worker. A stuck button cannot flood clients."""
    limit, window = RATE
    now = time.time() if now is None else now
    hits = [t for t in _rate.get(user, []) if now - t < window]
    ok = len(hits) < limit
    if ok:
        hits.append(now)
    _rate[user] = hits
    return ok


# -----------------------------------------------------------------------------
# Routes
# -----------------------------------------------------------------------------
@receiptdate_bp.post("/receiptdate/ticket")
def rd_ticket():
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify(ok=False, error="JSON object body required"), 400
    receipt_num = str(body.get("receipt_num") or "").strip()[:64]
    if not receipt_num:
        return jsonify(ok=False, error="receipt_num is required"), 400

    c = _cfg()
    for name, val in (("ZENDESK_EMAIL", c["zd_email"]), ("ZENDESK_API_TOKEN", c["zd_token"])):
        if not val:
            return _not_configured(name)

    token, wh = _bearer(), _warehouse()
    me = who_is(token, wh)
    if not me:
        return jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401
    if not rate_ok(me["id"]):
        return jsonify(ok=False, error="too many requests - wait a few minutes"), 429

    try:
        receipt = fetch_receipt(token, wh, receipt_num)
    except Exception as e:  # noqa: BLE001
        log.warning("[receiptdate] Canary7 receipt read failed for %s: %s", receipt_num, e)
        return jsonify(ok=False, error="could not read the receipt from Canary7 - try again"), 502
    if not receipt or not receipt.get("id"):
        return jsonify(ok=False, error=f"receipt {receipt_num} not found in Canary7"), 404

    city = receipt.get("source_city")
    if has_ticket(city):
        return jsonify(ok=False, existing=True, ticket_id=ticket_in(city),
                       error=f"receipt already has {str(city).strip()}"), 409

    done = ledger_find(c["ledger"], receipt["id"])
    if done:
        log.info("[receiptdate] %s already has ticket %s from here; giving it back", receipt_num, done)
        return jsonify(ok=True, ticket_id=done, existing=True)

    company = receipt.get("company") if isinstance(receipt.get("company"), dict) else {}
    company_id = receipt.get("company_id") or company.get("id")
    company_code = company.get("company_code") or ""
    requester = requester_for(company_id)
    if not requester:
        return jsonify(ok=False, error=f"no Zendesk contact for {company_code or 'this client'} "
                                       f"(company {company_id}) - add them to zd_company_requester, "
                                       f"then try again"), 422

    ctx = {"receipt_num": (receipt.get("receipt_num") or receipt_num).strip().upper(), "company_code": company_code,
           "date": clean_date(body.get("date"))}
    try:
        try:
            me_id = zd_me_id()
        except Exception as e:  # noqa: BLE001
            log.warning("[receiptdate] Zendesk users/me failed: %s", e)
            me_id = None
        made = _zd("POST", "tickets.json", json=ticket_payload(c, ctx, requester, me_id))
    except requests.RequestException as e:
        code = getattr(getattr(e, "response", None), "status_code", None)
        log.warning("[receiptdate] Zendesk failed for %s: %s", receipt_num, e)
        return jsonify(ok=False, error=f"Zendesk {'answered ' + str(code) if code else 'did not answer'}"
                                       f" - no ticket made"), 502
    ticket = ((made or {}).get("ticket") or {}).get("id")
    if not ticket:
        return jsonify(ok=False, error="Zendesk did not send back a ticket number"), 502

    try:
        ledger_add(c["ledger"], {"at": int(time.time()), "receipt_id": receipt["id"],
                                 "receipt_num": ctx["receipt_num"], "company_id": company_id,
                                 "ticket_id": ticket, "by": me["id"]})
    except OSError as e:
        log.warning("[receiptdate] ledger write failed: %s", e)
    log.info("[receiptdate] opened ticket %s for %s (company %s) by %s", ticket, ctx["receipt_num"],
             company_id, me["id"])
    return jsonify(ok=True, ticket_id=ticket, existing=False)


@receiptdate_bp.get("/receiptdate/health")
def rd_health():
    c = _cfg()
    return jsonify(ok=True,
                   zendesk=bool(c["zd_email"] and c["zd_token"]),
                   custom_subject=bool(_env("RECEIPTDATE_ZENDESK_SUBJECT")),
                   custom_body=bool(_env("RECEIPTDATE_ZENDESK_BODY")),
                   ledger=c["ledger"])
