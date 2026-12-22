"""Backend for the handheld Malpa Suspense script (malpa-suspense.user.js).

    GET  /suspense/list?warehouse_id=10[&fresh=1] -> { ok, as_of, stale, rows: [ {column: value}, ... ] }
    GET  /suspense/count?warehouse_id=10          -> { ok, count }            (sidebar badge)
    GET  /suspense/orders?item_id=&location_id=&inventory_id=&company_id=&warehouse_id=
                                                  -> { ok, rows: [ {column: value}, ... ] }
    GET  /suspense/locations?item_id=&inventory_id=&warehouse_id=
                                                  -> { ok, rows: [ {column: value}, ... ] }   (row accordion)
    POST /suspense/ticket                         -> { ok, tickets: [ {id, shipment_number, existing, action} ] }
                                                     action: created | replied | followup | recent
    POST /suspense/training                       -> { ok, ts }
    POST /suspense/audit                          -> { ok }                   (append-only ndjson)
    GET  /suspense/health                         -> config state, never calls anything upstream

Install on the VM (it lives in Warehouse-Scripts only so it ships with the script):

    cp proxy/suspense_route.py /opt/canary7-proxy/
    # canary7_proxy.py, next to the other blueprints:
    from suspense_route import suspense_bp
    app.register_blueprint(suspense_bp)
    systemctl restart canary7-proxy

Config (/etc/canary7-proxy/proxy.env). Anything unset makes ONLY its own route answer
503 {"not_configured": "<NAME>"}; the handheld shows that text, and everything else keeps working.

    METABASE_URL / METABASE_API_KEY    already set for /pick-queues and /expected-cartons
    SUSPENSE_LIST_CARD_ID              "Suspense - suspended inventory v2" (default 1173)
    SUSPENSE_LIST_CARD_TAGS=warehouse_id
    SUSPENSE_ORDERS_CARD_ID            "Suspense - affected orders v2" (default 1172)
    SUSPENSE_ORDERS_CARD_TAGS=item_id,inventory_id,company_id,warehouse_id
    SUSPENSE_LOCATIONS_CARD_ID         "Suspense - other locations" (default 1174)
    SUSPENSE_LOCATIONS_CARD_TAGS=item_id,inventory_id,warehouse_id
    ZENDESK_SUBDOMAIN=malpa3plsupport
    ZENDESK_EMAIL / ZENDESK_API_TOKEN  an agent that may create tickets for client organisations
    SUSPENSE_ZENDESK_MACRO_ID          macro "insufficient stock moved to back order"
    SUSPENSE_ZENDESK_REQUESTERS=/etc/canary7-proxy/suspense-requesters.json
                                       {"57": {"requester_id": 123}, "46": {"organization_id": 9, "requester_email": "x@y"}}
    SUSPENSE_SLACK_BOT_TOKEN           the Canary7 Alerts bot's xoxb- token (falls back to SLACK_BOT_TOKEN)
    SUSPENSE_SLACK_CHANNEL             channel ID of #further-training-required (the bot is a member)

WHY IT IS SHAPED LIKE THIS
--------------------------
- Warehouse-Scripts is a PUBLIC repo, so the Metabase key, the Zendesk token and the Slack
  token stay here, like /expected-cartons and /replen-history.
- The two writes to the outside world (Zendesk, Slack) need a live Canary7 session: the
  handheld sends the operator's own bearer, and it is checked against Canary7 before anything
  is posted (cached 10 min). Rate limited per user so a stuck button cannot flood a channel.
- Zendesk does not de-duplicate. An order that already has a suspense ticket gets a REPLY on it
  (or a follow-up ticket when it is closed), never a second ticket; the same record + order inside
  10 minutes is treated as a double tap and nothing is sent.
- gunicorn runs -w 2: caches are per worker and only ever an optimisation.
"""

from __future__ import annotations

import fcntl
import hashlib
import html as _html
import json
import logging
import os
import re
import threading
import time

import requests
from flask import Blueprint, jsonify, request

log = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
C7_BASE = os.environ.get("C7_BASE", "https://stgauth.canary7.com").rstrip("/")
C7_ORIGIN = os.environ.get("C7_ORIGIN", "https://malpa.canary7.com")
TIMEOUT = float(os.environ.get("SUSPENSE_TIMEOUT", "25"))
LIST_TTL = int(os.environ.get("SUSPENSE_LIST_TTL", "20"))
# "fresh" (the handheld's minute poll and its refresh button) still coalesces a burst of handhelds.
# Card 1173 takes ~6 s uncached (measured 7 Dec 2026), so 3 s meant every fresh request ran it again.
LIST_FRESH_TTL = int(os.environ.get("SUSPENSE_LIST_FRESH_TTL", "10"))
STALE_MAX = int(os.environ.get("SUSPENSE_LIST_STALE_MAX", "600"))
AUDIT_LOG = os.environ.get("SUSPENSE_AUDIT_LOG", os.path.join(BASE_DIR, "suspense-audit.ndjson"))
TICKET_LEDGER = os.environ.get("SUSPENSE_TICKET_LEDGER", os.path.join(BASE_DIR, "suspense-tickets.ndjson"))
TICKET_DEDUPE_S = 10 * 60   # a double tap; an older ticket gets a reply instead (4 Dec 2026)
MAX_BODY_BYTES = 32 * 1024
MAX_ORDERS_PER_TICKET_CALL = 25
RATE = {"ticket": (40, 3600), "training": (10, 3600)}   # (calls, window seconds) per user


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _cfg() -> dict:
    """Read on every call so a proxy.env change only needs a restart, never a code change."""
    return {
        "metabase_url": _env("METABASE_URL").rstrip("/"),
        "metabase_key": _env("METABASE_API_KEY"),
        # Defaults are the v2 cards (saved 4 Dec 2026, malpa-suspense 0.4.0; 1161/1162 were v1). They
        # must sit in a collection the proxy's Metabase key can read.
        "list_card": _env("SUSPENSE_LIST_CARD_ID", "1173"),
        "list_tags": [t for t in _env("SUSPENSE_LIST_CARD_TAGS", "warehouse_id").split(",") if t.strip()],
        "orders_card": _env("SUSPENSE_ORDERS_CARD_ID", "1172"),
        # kind short_picked / picking / soft / unallocated against THIS inventory record, plus
        # covered_elsewhere (card 1172). warehouse_id scopes the "stock elsewhere" sum.
        "orders_tags": [t for t in _env("SUSPENSE_ORDERS_CARD_TAGS", "item_id,inventory_id,company_id,warehouse_id").split(",") if t.strip()],
        # Other locations holding the item with stock available (the row accordion, card 1174).
        "locations_card": _env("SUSPENSE_LOCATIONS_CARD_ID", "1174"),
        "locations_tags": [t for t in _env("SUSPENSE_LOCATIONS_CARD_TAGS", "item_id,inventory_id,warehouse_id").split(",") if t.strip()],
        "zd_subdomain": _env("ZENDESK_SUBDOMAIN", "malpa3plsupport"),
        "zd_email": _env("ZENDESK_EMAIL"),
        "zd_token": _env("ZENDESK_API_TOKEN"),
        "zd_macro": _env("SUSPENSE_ZENDESK_MACRO_ID"),
        # The ticket field the macro's "Order:" line and subject read ({{ticket.ticket_field_<id>}}).
        "zd_order_field": _env("SUSPENSE_ZENDESK_ORDER_FIELD_ID", "20404017733913"),
        # company -> requester comes from Metabase card 1163 (Retool's zd_company_requester, whose id
        # IS the Canary7 company id). The JSON file is optional and only overrides single companies.
        "zd_requesters_card": _env("SUSPENSE_ZENDESK_REQUESTERS_CARD_ID", "1163"),
        "zd_requesters": _env("SUSPENSE_ZENDESK_REQUESTERS", "/etc/canary7-proxy/suspense-requesters.json"),
        "slack_token": _env("SUSPENSE_SLACK_BOT_TOKEN") or _env("SLACK_BOT_TOKEN"),
        "slack_channel": _env("SUSPENSE_SLACK_CHANNEL", "C09FYB1F44D"),   # #further-training-required (private)
    }


suspense_bp = Blueprint("suspense", __name__)


def _not_configured(name: str):
    return jsonify(ok=False, not_configured=name, error=f"{name} is not set on the proxy"), 503


# -----------------------------------------------------------------------------
# Metabase
# -----------------------------------------------------------------------------
def card_params(tags: list, values: dict) -> list:
    """Metabase native-query parameters for the template tags the card declares.

    Only tags listed in *_CARD_TAGS are sent: Metabase rejects a parameter aimed at a tag
    the card does not have. A tag with no value is left out, so an optional
    [[ AND x = {{x}} ]] clause drops away.
    """
    out = []
    for tag in tags:
        tag = tag.strip()
        v = values.get(tag)
        if v is None or str(v).strip() == "":
            continue
        out.append({"type": "category", "target": ["variable", ["template-tag", tag]], "value": str(v)})
    return out


def rows_as_dicts(body: dict) -> list:
    """Metabase {data:{cols,rows}} -> [{col: value}]. Columns BY NAME, so a reordered card still works."""
    data = (body or {}).get("data") or {}
    cols = [c.get("name") for c in data.get("cols") or []]
    rows = data.get("rows")
    if rows is None or not cols:
        raise ValueError(f"unexpected card shape: cols={cols}")
    return [dict(zip(cols, r)) for r in rows]


# -----------------------------------------------------------------------------
# Metabase 0.65: every card parameter carries its template tag's own id
# -----------------------------------------------------------------------------
# 0.65 rejects a card parameter with no `id`, and SILENTLY DROPS one whose id matches none of the
# card's template tags (the card then runs without that filter). So the id is read from the card,
# never made up, and a tag the card does not declare is refused rather than sent. 0.56 accepts the
# id and ignores ?legacy-mbql, so this is safe on both sides of the upgrade. Kept in this file, not
# a shared module, so the route still deploys with one `cp`.
_TAG_ID_TTL = 600   # seconds; a tag's id changes only if the tag is deleted and re-made
_tag_ids: dict = {}  # card id -> (fetched_at, {tag name: tag id})


def _card_tag_ids(card: dict) -> dict:
    dq = (card or {}).get("dataset_query") or {}
    tags = (dq.get("native") or {}).get("template-tags")
    if tags is None and dq.get("stages"):
        tags = (dq["stages"][0] or {}).get("template-tags")
    return {n: t["id"] for n, t in (tags or {}).items() if isinstance(t, dict) and isinstance(t.get("id"), str) and t["id"]}


def _with_tag_ids(card_id, params: list, now: float | None = None) -> list:
    """`params` with each one's `id` set from the card. Raises ValueError for a tag the card lacks."""
    # 22 Dec 2026: GET /api/card/:id froze Metabase, and 0.56.5 needs no ids. See docs before 0.65.
    return params
    if not params:
        return params
    now = time.time() if now is None else now
    hit = _tag_ids.get(str(card_id))
    if hit is None or now - hit[0] >= _TAG_ID_TTL:
        c = _cfg()
        r = requests.get(f"{c['metabase_url']}/api/card/{card_id}", params={"legacy-mbql": "true"},
                         headers={"x-api-key": c["metabase_key"]}, timeout=TIMEOUT)
        r.raise_for_status()
        hit = (now, _card_tag_ids(r.json()))
        _tag_ids[str(card_id)] = hit
    out = []
    for p in params:
        name = p["target"][1][1]
        if name not in hit[1]:
            raise ValueError(f"card {card_id} has no template tag {name!r} with an id")
        out.append({**p, "id": hit[1][name]})
    return out


def run_card(card_id: str, params: list) -> list:
    """Run a card, never from Metabase's result cache.

    Metabase caches any query slower than its threshold (card 1173, ~6 s, was served minutes old on
    7 Dec 2026: a record cleared at 22:41 UTC still listed at 22:47, so cleared rows came back on the
    handhelds). Card 1161 (~1.8 s) was never cached. This proxy keeps its own short cache instead."""
    c = _cfg()
    r = requests.post(
        f"{c['metabase_url']}/api/card/{card_id}/query",
        headers={"x-api-key": c["metabase_key"], "Content-Type": "application/json"},
        json={"parameters": _with_tag_ids(card_id, params), "ignore_cache": True},
        timeout=TIMEOUT,
    )
    r.raise_for_status()
    return rows_as_dicts(r.json())


_list_lock = threading.Lock()
_list_cache: dict = {}   # warehouse_id -> {"at": float, "rows": list}


def get_list(warehouse_id: str, fresh: bool = False, now: float | None = None, fetch=None) -> tuple:
    """(rows, fetched_at, stale). Last good answer on failure, up to STALE_MAX old."""
    now = time.time() if now is None else now
    c = _cfg()
    fetch = fetch or (lambda: run_card(c["list_card"], card_params(c["list_tags"], {"warehouse_id": warehouse_id})))
    hit = _list_cache.get(warehouse_id)
    ttl = LIST_FRESH_TTL if fresh else LIST_TTL
    if hit and now - hit["at"] < ttl:
        return hit["rows"], hit["at"], False
    with _list_lock:
        hit = _list_cache.get(warehouse_id)
        if hit and now - hit["at"] < ttl:
            return hit["rows"], hit["at"], False
        try:
            rows = fetch()
            _list_cache[warehouse_id] = {"at": now, "rows": rows}
            return rows, now, False
        except Exception as e:  # noqa: BLE001 - any upstream failure falls back to the last answer
            log.warning("[suspense] list refresh failed: %s", e)
            if hit and now - hit["at"] < STALE_MAX:
                return hit["rows"], hit["at"], True
            return None, 0.0, True


def _warehouse() -> str:
    w = str(request.args.get("warehouse_id") or request.headers.get("x-warehouse-id") or "10")
    return w if w.isdigit() else "10"


@suspense_bp.get("/suspense/list")
def suspense_list():
    c = _cfg()
    if not (c["metabase_url"] and c["metabase_key"]):
        return _not_configured("METABASE_URL / METABASE_API_KEY")
    if not c["list_card"]:
        return _not_configured("SUSPENSE_LIST_CARD_ID")
    rows, at, stale = get_list(_warehouse(), fresh=request.args.get("fresh") == "1")
    if rows is None:
        return jsonify(ok=False, error="suspense card unavailable"), 503
    return jsonify(ok=True, as_of=int(at), stale=stale, rows=rows)


@suspense_bp.get("/suspense/count")
def suspense_count():
    c = _cfg()
    if not (c["metabase_url"] and c["metabase_key"] and c["list_card"]):
        return _not_configured("SUSPENSE_LIST_CARD_ID")
    rows, at, stale = get_list(_warehouse())
    if rows is None:
        return jsonify(ok=False, error="suspense card unavailable"), 503
    n = sum(1 for r in rows if float(r.get("suspended_quantity") or 0) > 0)
    return jsonify(ok=True, count=n, as_of=int(at), stale=stale)


@suspense_bp.get("/suspense/orders")
def suspense_orders():
    c = _cfg()
    if not (c["metabase_url"] and c["metabase_key"]):
        return _not_configured("METABASE_URL / METABASE_API_KEY")
    if not c["orders_card"]:
        return _not_configured("SUSPENSE_ORDERS_CARD_ID")
    values = {}
    for k in ("item_id", "location_id", "inventory_id", "company_id", "warehouse_id"):
        v = request.args.get(k, "")
        if v and not v.isdigit():
            return jsonify(ok=False, error=f"{k} must be a number"), 400
        values[k] = v
    if not values["item_id"]:
        return jsonify(ok=False, error="item_id is required"), 400
    if not values["warehouse_id"]:
        values["warehouse_id"] = _warehouse()
    try:
        rows = run_card(c["orders_card"], card_params(c["orders_tags"], values))
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] orders card failed: %s", e)
        return jsonify(ok=False, error="affected-orders card unavailable"), 503
    return jsonify(ok=True, rows=rows)


@suspense_bp.get("/suspense/locations")
def suspense_locations():
    """Other locations with the item available (row accordion). Card 1174 applies the rule:
    class Inventory (not Quarantine) or an unallocated tote in a User location; never packing
    desks, despatch, receiving, system, or a User location without a tote."""
    c = _cfg()
    if not (c["metabase_url"] and c["metabase_key"]):
        return _not_configured("METABASE_URL / METABASE_API_KEY")
    if not c["locations_card"]:
        return _not_configured("SUSPENSE_LOCATIONS_CARD_ID")
    values = {}
    for k in ("item_id", "inventory_id", "warehouse_id"):
        v = request.args.get(k, "")
        if v and not v.isdigit():
            return jsonify(ok=False, error=f"{k} must be a number"), 400
        values[k] = v
    if not values["item_id"]:
        return jsonify(ok=False, error="item_id is required"), 400
    if not values["warehouse_id"]:
        values["warehouse_id"] = _warehouse()
    try:
        rows = run_card(c["locations_card"], card_params(c["locations_tags"], values))
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] locations card failed: %s", e)
        return jsonify(ok=False, error="other-locations card unavailable"), 503
    return jsonify(ok=True, rows=rows)


# -----------------------------------------------------------------------------
# Who is asking: a live Canary7 session, checked upstream, cached
# -----------------------------------------------------------------------------
_auth_cache: dict = {}   # sha256(token|user) -> expires_at
AUTH_TTL = 600


def verify_operator(token: str, username: str, warehouse_id: str, probe=None) -> bool:
    """True when this bearer is a live Canary7 session that can see `username`.

    Canary7 has no confirmed "who am I" route, so this reads configuration/user for the
    claimed user with the caller's own token (the same read Malpa Replen's Skip list
    makes from every handheld). A dead or forged token gets 401/403 and is refused.

    The handheld's claim is localStorage "username", which Canary7 fills with the user's
    DISPLAY NAME ("Zaynne Varcoe"), not the login ("zaynne@..."). Measured 1 Dec 2026. So
    the claim is looked up as a login first, then as a name; either exact match passes.
    """
    if not token or len(token) < 20 or not username:
        return False
    key = hashlib.sha256(f"{token}|{username.lower()}".encode()).hexdigest()
    now = time.time()
    if _auth_cache.get(key, 0) > now:
        return True
    want = username.strip().lower()

    def _lookup(field):
        r = requests.get(
            f"{C7_BASE}/index.php",
            params={"r": "configuration/user", field: username, "per-page": 5, "fields": "id,username,name"},
            headers={"Authorization": f"Bearer {token}", "x-warehouse-id": warehouse_id, "Origin": C7_ORIGIN,
                     "Accept": "application/json"},
            timeout=10,
        )
        if r.status_code != 200:
            log.info("[suspense] operator check: %s lookup answered %s", field, r.status_code)
            return None   # dead / forged token: no point trying the other field
        body = r.json()
        return isinstance(body, list) and any(str(u.get(field, "")).strip().lower() == want for u in body)

    def _probe():
        for field in ("username", "name"):
            hit = _lookup(field)
            if hit is None:
                return False
            if hit:
                return True
        log.info("[suspense] operator check: no Canary7 user with login or name %r", username)
        return False

    try:
        okay = (probe or _probe)()
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] operator check failed: %s", e)
        okay = False
    if okay:
        _auth_cache[key] = now + AUTH_TTL
    return okay


_rate: dict = {}


def rate_ok(kind: str, user: str, now: float | None = None) -> bool:
    limit, window = RATE[kind]
    now = time.time() if now is None else now
    hits = [t for t in _rate.get((kind, user), []) if now - t < window]
    if len(hits) >= limit:
        _rate[(kind, user)] = hits
        return False
    hits.append(now)
    _rate[(kind, user)] = hits
    return True


def _json_body():
    if request.content_length and request.content_length > MAX_BODY_BYTES:
        return None, (jsonify(ok=False, error="body too large"), 413)
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return None, (jsonify(ok=False, error="JSON object body required"), 400)
    return body, None


def _operator(kind: str):
    """(username, error_response). Checks the session and the rate limit."""
    user = (request.headers.get("x-malpa-user") or "").strip()
    token = re.sub(r"^Bearer\s+", "", request.headers.get("Authorization", ""), flags=re.I).strip()
    if not verify_operator(token, user, _warehouse()):
        return None, (jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401)
    if not rate_ok(kind, user.lower()):
        return None, (jsonify(ok=False, error="too many requests - wait a few minutes"), 429)
    return user, None


def _append(path: str, rec: dict) -> None:
    try:
        with open(path, "a", encoding="utf-8") as fh:
            fcntl.flock(fh, fcntl.LOCK_EX)
            fh.write(json.dumps(rec, default=str) + "\n")
    except OSError as e:
        log.warning("[suspense] could not write %s: %s", path, e)


# -----------------------------------------------------------------------------
# Zendesk: "insufficient stock moved to back order"
# -----------------------------------------------------------------------------
def _zd(method: str, path: str, **kw):
    c = _cfg()
    r = requests.request(method, f"https://{c['zd_subdomain']}.zendesk.com/api/v2/{path}",
                         auth=(f"{c['zd_email']}/token", c["zd_token"]), timeout=TIMEOUT, **kw)
    r.raise_for_status()
    return r.json() if r.content else {}


def load_requesters(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return {str(k): v for k, v in (data or {}).items()}
    except (OSError, ValueError):
        return {}


REQUESTERS_TTL = 600
_req_lock = threading.Lock()
_req_cache: dict = {"at": 0.0, "map": {}}


def _zd_id(v):
    """Zendesk ids are 14-digit numbers kept as text upstream; Zendesk wants a JSON number."""
    s = str(v if v is not None else "").strip()
    return int(s) if s.isdigit() else None


def requesters_from_rows(rows: list) -> dict:
    out = {}
    for r in rows or []:
        cid = str(r.get("company_id") or "").strip()
        rid, oid = _zd_id(r.get("requester_id")), _zd_id(r.get("organization_id"))
        if not cid or not rid or rid == 9999:
            continue
        entry = {"requester_id": rid}
        if oid:
            entry["organization_id"] = oid
        if r.get("organization_name"):
            entry["organization_name"] = r["organization_name"]
        out[cid] = entry
    return out


def requester_map(now: float | None = None, fetch=None) -> dict:
    """Card 1163 (cached 10 min, last good answer on failure), then the JSON file on top."""
    now = time.time() if now is None else now
    c = _cfg()
    if c["zd_requesters_card"] and c["metabase_url"] and c["metabase_key"] and now - _req_cache["at"] >= REQUESTERS_TTL:
        with _req_lock:
            if now - _req_cache["at"] >= REQUESTERS_TTL:
                try:
                    rows = (fetch or (lambda: run_card(c["zd_requesters_card"], [])))()
                    m = requesters_from_rows(rows)
                    if m:
                        _req_cache.update(at=now, map=m)
                except Exception as e:  # noqa: BLE001 - keep the last good map
                    log.warning("[suspense] requester card failed: %s", e)
    merged = dict(_req_cache["map"])
    merged.update(load_requesters(c["zd_requesters"]))
    return merged


def fill_tokens(text: str, ctx: dict) -> str:
    """Our own placeholders in the macro text. Zendesk's {{ticket.*}} placeholders are left alone."""
    for k, v in ctx.items():
        text = text.replace("{" + k + "}", str(v if v is not None else ""))
    return text


def fill_sku(text: str, sku: str, html: bool) -> str:
    """The macro has a bare "SKU:" line (measured 1 Dec 2026, macro 23456101811481). Put the SKU after it,
    once, only when nothing already follows it on that line."""
    if not sku or not text:
        return text
    val = _html.escape(sku) if html else sku
    pat = r"(SKU:)(?:\s|&nbsp;| )*(?=</p>|<br\s*/?>|</div>|$)" if html else r"(SKU:)[ \t]*(?=\r?\n|$)"
    return re.sub(pat, lambda m: m.group(1) + " " + val, text, count=1, flags=re.M | re.I)


def _set_field(t: dict, field_id, value) -> None:
    """Set a ticket custom field in both lists the apply result may carry."""
    if not field_id:
        return
    fid = int(field_id) if str(field_id).isdigit() else field_id
    for key in ("custom_fields", "fields"):
        if key in t and not isinstance(t[key], list):
            continue
        lst = [f for f in (t.get(key) or []) if not (isinstance(f, dict) and str(f.get("id")) == str(fid))]
        lst.append({"id": fid, "value": value})
        t[key] = lst


def build_ticket(macro_result: dict, requester: dict, ctx: dict, author_id=None, order_field=None) -> dict:
    """ONE new ticket from GET /macros/{id}/apply's `result`, for every order in ctx['order_number'].

    The macro decides the wording, status, tags and fields. We add:
      - the order number(s) into the macro's order ticket field (its "Order:" line and subject read
        {{ticket.ticket_field_<id>}}), AND straight into the text where that placeholder sits, so the
        ticket reads right whether or not Zendesk renders it;
      - the SKU after the macro's bare "SKU:";
      - the requester from the Retool table, and the AUTHOR/SUBMITTER = the API agent (Inventory
        Management). Without author_id Zendesk makes the requester the author, so the email went
        out signed by, and addressed to, the requester (1 Dec 2026).
    """
    t = dict((macro_result or {}).get("ticket") or {})
    comment = dict(t.pop("comment", None) or (macro_result or {}).get("comment") or {})
    ph = "{{ticket.ticket_field_%s}}" % order_field if order_field else None
    for key in ("body", "html_body"):
        if comment.get(key):
            txt = fill_tokens(comment[key], ctx)
            if ph:
                txt = txt.replace(ph, _html.escape(ctx["order_number"]) if key == "html_body" else ctx["order_number"])
            comment[key] = fill_sku(txt, ctx.get("item_code") or "", key == "html_body")
    if not comment.get("body") and not comment.get("html_body"):
        comment["body"] = (f"Order {ctx['order_number']}: {ctx['item_code']} is out of stock at the warehouse, "
                           f"so the order has moved to back order.")
    comment.setdefault("public", True)
    if author_id:
        # Same shape as the Retool Returns app (submitter_id + assignee_id = its team agent, Malpa
        # Returns): here the team agent is the API user, Inventory Management.
        comment["author_id"] = author_id
        t["submitter_id"] = author_id
        t["assignee_id"] = author_id
    t["comment"] = comment
    subject = fill_tokens(t.get("subject") or "Insufficient stock - order {order_number} moved to back order", ctx)
    t["subject"] = subject.replace(ph, ctx["order_number"]) if ph else subject
    _set_field(t, order_field, ctx["order_number"])
    t["tags"] = sorted(set((t.get("tags") or []) + ["malpa_suspense"]))
    for k in ("requester_id", "organization_id"):
        if requester.get(k):
            t[k] = requester[k]
    if requester.get("requester_email") and not requester.get("requester_id"):
        t["requester"] = {"email": requester["requester_email"]}
    for k in ("id", "url", "via", "created_at", "updated_at"):
        t.pop(k, None)
    return t


_me_cache: dict = {}


def zd_me_id():
    """The API agent's Zendesk user id (Inventory Management), cached. None if it can't be read."""
    if _me_cache.get("id"):
        return _me_cache["id"]
    try:
        uid = ((_zd("GET", "users/me.json") or {}).get("user") or {}).get("id")
        if uid:
            _me_cache["id"] = uid
        return uid
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] users/me failed: %s", e)
        return None


def _ledger() -> list:
    try:
        with open(TICKET_LEDGER, "r", encoding="utf-8") as fh:
            lines = fh.readlines()
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return out


def recent_ticket(inventory_id, shipment_number: str, now: float | None = None) -> int | None:
    """Same record + order sent in the last TICKET_DEDUPE_S: a double tap, never a second email."""
    now = time.time() if now is None else now
    for rec in reversed(_ledger()):
        if now - rec.get("at", 0) > TICKET_DEDUPE_S:
            break
        if str(rec.get("inventory_id")) == str(inventory_id) and rec.get("shipment_number") == shipment_number:
            return rec.get("ticket_id")
    return None


def known_ticket(company_id, shipment_number: str) -> int | None:
    """The latest ticket this proxy raised (or replied on) for the order, any age. Older ledger lines
    carry no company_id; they match on the order number alone."""
    for rec in reversed(_ledger()):
        if rec.get("shipment_number") != shipment_number or not rec.get("ticket_id"):
            continue
        if rec.get("company_id") is not None and str(rec.get("company_id")) != str(company_id):
            continue
        return rec.get("ticket_id")
    return None


def zd_find_ticket(shipment_number: str, order_field) -> int | None:
    """A suspense ticket raised outside this ledger: Zendesk search on the order field + our tag.
    Best effort - a failed search means "none", and the order gets a new ticket."""
    if not order_field:
        return None
    q = f'type:ticket tags:malpa_suspense custom_field_{order_field}:"{shipment_number}"'
    try:
        res = (_zd("GET", "search.json", params={"query": q, "sort_by": "created_at", "sort_order": "desc"}) or {}).get("results") or []
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] zendesk search for %s failed: %s", shipment_number, e)
        return None
    for t in res:
        if t.get("id"):
            return t["id"]
    return None


def zd_status(ticket_id) -> str | None:
    try:
        return (((_zd("GET", f"tickets/{ticket_id}.json") or {}).get("ticket")) or {}).get("status")
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] ticket %s status read failed: %s", ticket_id, e)
        return None


def plan_tickets(orders: list, inventory_id, company_id, order_field, now: float | None = None) -> dict:
    """Decide, per order, what Zendesk gets (Zaynne, 4 Dec 2026):
       recent   - same record + order in the last TICKET_DEDUPE_S: nothing is sent;
       reply    - a suspense ticket exists and is not closed: a public reply on it;
       followup - the ticket is closed (Zendesk refuses updates): a follow-up ticket linked to it;
       new      - no ticket: one new ticket for all of these orders.
    Returns {"recent": [(num, tid)], "reply": {tid: [num]}, "followup": {tid: [num]}, "new": [num]}."""
    plan = {"recent": [], "reply": {}, "followup": {}, "new": []}
    status_cache: dict = {}
    seen = set()
    for o in orders:
        num = str(o["shipment_number"]).strip()
        if num in seen:
            continue
        seen.add(num)
        hit = recent_ticket(inventory_id, num, now=now)
        if hit:
            plan["recent"].append((num, hit))
            continue
        tid = known_ticket(company_id, num) or zd_find_ticket(num, order_field)
        st = None
        if tid:
            if tid not in status_cache:
                status_cache[tid] = zd_status(tid)
            st = status_cache[tid]
        if tid and st == "closed":
            plan["followup"].setdefault(tid, []).append(num)
        elif tid and st:
            plan["reply"].setdefault(tid, []).append(num)
        else:
            plan["new"].append(num)   # no ticket, or one we could not read: start a fresh one
    return plan


@suspense_bp.post("/suspense/ticket")
def suspense_ticket():
    c = _cfg()
    for name, val in (("ZENDESK_EMAIL", c["zd_email"]), ("ZENDESK_API_TOKEN", c["zd_token"]), ("SUSPENSE_ZENDESK_MACRO_ID", c["zd_macro"])):
        if not val:
            return _not_configured(name)
    body, err = _json_body()
    if err:
        return err
    user, err = _operator("ticket")
    if err:
        return err
    orders = [o for o in (body.get("orders") or []) if isinstance(o, dict) and str(o.get("shipment_number") or "").strip()]
    if not orders:
        return jsonify(ok=False, error="no orders"), 400
    if len(orders) > MAX_ORDERS_PER_TICKET_CALL:
        return jsonify(ok=False, error=f"at most {MAX_ORDERS_PER_TICKET_CALL} orders at once"), 400
    requester = requester_map().get(str(body.get("company_id")))
    if not requester:
        return jsonify(ok=False, error=f"no Zendesk requester for company {body.get('company_id')} "
                                         f"({body.get('company_code') or '?'}) - add it to the Retool "
                                         f"zd_company_requester table"), 422
    try:
        macro = (_zd("GET", f"macros/{c['zd_macro']}/apply.json") or {}).get("result") or {}
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] macro read failed: %s", e)
        return jsonify(ok=False, error="could not read the Zendesk macro"), 502

    # ONE Zendesk call per target (Zaynne, 1 Dec 2026: two orders had produced two tickets), and an
    # order that already has a suspense ticket gets a reply on it, or a follow-up when it is closed
    # (Zaynne, 4 Dec 2026).
    plan = plan_tickets(orders, body.get("inventory_id"), body.get("company_id"), c["zd_order_field"])
    out, failed = [], []
    for num, tid in plan["recent"]:
        out.append({"id": tid, "shipment_number": num, "existing": True, "action": "recent"})
    author = zd_me_id() if (plan["new"] or plan["reply"] or plan["followup"]) else None

    def ctx_for(nums):
        return {"order_number": ", ".join(nums), "item_code": body.get("item_code") or "", "description": body.get("description") or "",
                "location_code": body.get("location_code") or "", "company_code": body.get("company_code") or "",
                "booked_out": body.get("booked_out_base") or 0}

    def record(nums, tid, action):
        for num in nums:
            out.append({"id": tid, "shipment_number": num, "existing": action == "replied", "action": action})
            _append(TICKET_LEDGER, {"at": time.time(), "inventory_id": body.get("inventory_id"), "company_id": body.get("company_id"),
                                    "shipment_number": num, "ticket_id": tid, "action": action, "username": user})

    for tid, nums in plan["reply"].items():
        try:
            t = build_ticket(macro, requester, ctx_for(nums), author_id=author, order_field=c["zd_order_field"])
            upd = {"comment": t["comment"]}
            if t.get("status"):
                upd["status"] = t["status"]
            _zd("PUT", f"tickets/{tid}.json", json={"ticket": upd})
            record(nums, tid, "replied")
        except Exception as e:  # noqa: BLE001
            log.warning("[suspense] reply on %s for %s failed: %s", tid, ", ".join(nums), e)
            failed.extend(nums)
    for src_id, nums in plan["followup"].items():
        try:
            t = build_ticket(macro, requester, ctx_for(nums), author_id=author, order_field=c["zd_order_field"])
            t["via_followup_source_id"] = src_id
            res = _zd("POST", "tickets.json", json={"ticket": t})
            record(nums, ((res or {}).get("ticket") or {}).get("id"), "followup")
        except Exception as e:  # noqa: BLE001
            log.warning("[suspense] follow-up of %s for %s failed: %s", src_id, ", ".join(nums), e)
            failed.extend(nums)
    if plan["new"]:
        try:
            ticket = build_ticket(macro, requester, ctx_for(plan["new"]), author_id=author, order_field=c["zd_order_field"])
            res = _zd("POST", "tickets.json", json={"ticket": ticket})
            record(plan["new"], ((res or {}).get("ticket") or {}).get("id"), "created")
        except Exception as e:  # noqa: BLE001
            log.warning("[suspense] ticket for %s failed: %s", ", ".join(plan["new"]), e)
            failed.extend(plan["new"])
    _append(AUDIT_LOG, {"at": time.time(), "action": "ticket_proxy", "username": user, "tickets": out, "failed": failed})
    if failed:
        return jsonify(ok=False, tickets=out, failed=failed,
                       error=f"Zendesk refused {len(failed)} of {len(orders)}: {', '.join(failed)}"), 502
    return jsonify(ok=True, tickets=out)


# -----------------------------------------------------------------------------
# Slack: #further-training-required
# -----------------------------------------------------------------------------
def training_message(p: dict) -> dict:
    who = p.get("short_picked_by") or "unknown user"
    qty = p.get("suspended_qty")
    fields = [
        ("Short-picked by", who), ("Reported by", p.get("reported_by") or "?"),
        ("Location", p.get("location_code")), ("Item", f"{p.get('item_code')} - {p.get('description') or ''}".strip(" -")),
        ("Client", p.get("company_code") or p.get("company_id")), ("Suspended", f"{qty} EA" if qty is not None else "?"),
        ("Suspended at", p.get("suspended_at") or "?"), ("Inventory id", p.get("inventory_id")),
    ]
    if p.get("short_pick_order"):
        fields.append(("Short-picked on order", p.get("short_pick_order")))
    text = f":warning: False short pick - {who} short-picked {p.get('item_code')} at {p.get('location_code')}, but the stock was there."
    blocks = [
        {"type": "section", "text": {"type": "mrkdwn", "text": text}},
        {"type": "section", "fields": [{"type": "mrkdwn", "text": f"*{k}*\n{v}"} for k, v in fields]},
    ]
    if p.get("comment"):
        blocks.append({"type": "section", "text": {"type": "mrkdwn", "text": "*Comment*\n" + str(p["comment"])[:2000]}})
    blocks.append({"type": "context", "elements": [{"type": "mrkdwn", "text": f"Malpa Suspense {p.get('script_version') or ''} - warehouse {p.get('warehouse_id')}"}]})
    return {"text": text, "blocks": blocks}


@suspense_bp.post("/suspense/training")
def suspense_training():
    c = _cfg()
    if not c["slack_token"]:
        return _not_configured("SUSPENSE_SLACK_BOT_TOKEN")
    if not c["slack_channel"]:
        return _not_configured("SUSPENSE_SLACK_CHANNEL")
    body, err = _json_body()
    if err:
        return err
    user, err = _operator("training")
    if err:
        return err
    body["reported_by"] = user   # the checked session, not what the body claims
    msg = training_message(body)
    try:
        r = requests.post("https://slack.com/api/chat.postMessage", timeout=TIMEOUT,
                          headers={"Authorization": f"Bearer {c['slack_token']}", "Content-Type": "application/json; charset=utf-8"},
                          json={"channel": c["slack_channel"], **msg})
        j = r.json()
    except Exception as e:  # noqa: BLE001
        log.warning("[suspense] slack post failed: %s", e)
        return jsonify(ok=False, error="Slack unreachable"), 502
    if not j.get("ok"):
        # not_in_channel = the bot was not added; channel_not_found = wrong ID.
        return jsonify(ok=False, error=f"Slack refused: {j.get('error')}"), 502
    _append(AUDIT_LOG, {"at": time.time(), "action": "training_proxy", "username": user,
                        "inventory_id": body.get("inventory_id"), "short_picked_by": body.get("short_picked_by")})
    return jsonify(ok=True, ts=j.get("ts"))


@suspense_bp.post("/suspense/audit")
def suspense_audit():
    body, err = _json_body()
    if err:
        return err
    body["received_at"] = time.time()
    body["remote_addr"] = request.remote_addr
    _append(AUDIT_LOG, body)
    return jsonify(ok=True)


@suspense_bp.get("/suspense/health")
def suspense_health():
    c = _cfg()
    return jsonify(ok=True, configured={
        "metabase": bool(c["metabase_url"] and c["metabase_key"]),
        "list_card": c["list_card"] or None, "list_tags": c["list_tags"],
        "orders_card": c["orders_card"] or None, "orders_tags": c["orders_tags"],
        "locations_card": c["locations_card"] or None, "locations_tags": c["locations_tags"],
        "zendesk": bool(c["zd_email"] and c["zd_token"]), "zendesk_macro": c["zd_macro"] or None,
        "zendesk_requesters_card": c["zd_requesters_card"] or None,
        "zendesk_requesters_cached": len(_req_cache["map"]),
        "zendesk_requesters_file": len(load_requesters(c["zd_requesters"])),
        "slack": bool(c["slack_token"]), "slack_channel": c["slack_channel"] or None,
    }, cached_warehouses=sorted(_list_cache.keys()))
