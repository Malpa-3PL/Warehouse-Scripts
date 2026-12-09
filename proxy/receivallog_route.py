"""Backend for Malpa Receival Log (malpa-receivallog.user.js 1.10.0+).

    POST /receivallog             {mode: "list"}                         -> {billed:[{r,c}], logged:[{r,c}]}
                                  {mode: "get", receipt_num, company_code} -> {record: {...} | null}
                                  {mode: "save", record: {...}}          -> {ok, id, status}
                                  {mode: "ticket", ...}                  -> the Retool workflow's own reply
    GET  /receivallog/ratecard    receivals.receival_ratecard as Metabase card 824 answered it:
                                  {data: {cols: [{name}], rows: [[...]]}}
    GET  /receivallog/health      config state; never calls anything upstream

The four modes and their replies are the Retool workflow "Receival Log fff"'s, so the form in
the script did not change: only where it posts. Since 9 Dec 2026 Supabase is the source of truth
for receival logs (wms.internalsoft.com docs/billing/BUILD-PLAN.md D2/D3); the portal's
Billing > Receivals page reads the same table and moves each log through
Review > Approved > Billed > Disputed > Closed.

Install on the VM:

    cp receivallog_route.py /opt/canary7-proxy/
    # canary7_proxy.py, next to the other blueprints:
    from receivallog_route import receivallog_bp
    app.register_blueprint(receivallog_bp)
    # the DSN (receivals_floor, transaction pooler :6543), chmod 600, owned by the service user:
    /opt/canary7-proxy/receivals-dsn
    systemctl restart canary7-proxy
    curl -s localhost:8790/receivallog/health

Config (/etc/canary7-proxy/proxy.env). Anything unset makes ONLY what needs it answer 503
{"not_configured": "<NAME>"}; the script paints that text.

    RECEIVALLOG_DSN_FILE        default /opt/canary7-proxy/receivals-dsn
    RECEIVALLOG_RETOOL_URL      the workflow's startTrigger URL   (ticket mode only)
    RECEIVALLOG_RETOOL_KEY      its X-Workflow-Api-Key            (ticket mode only)

WHY IT IS SHAPED LIKE THIS
--------------------------
- Warehouse-Scripts is a PUBLIC repo. 1.9.3 carried a Retool workflow key and a Metabase API key
  in its source; both now live here, and the script carries nothing secret.
- Who is asking: the script sends the operator's own Canary7 bearer, read back through
  configuration/user/me (as cyclecount_route.py does). The name Canary7 gives is what lands in
  updated_by / submitted_by and the history: the browser's own claim is not trusted.
- The DSN connects as receivals_floor, which can read the log and the rate card and write only the
  form's columns (db/receivals-billing.sql in wms.internalsoft.com). It cannot touch the bill
  state, the amount or the history: the history is written by a trigger. This connection must
  never be a privileged one.
- Every write names itself: set_config('receivals.source', 'floor'). The trigger then applies the
  floor rule: a real change to an Approved log sends it back to Review, and to a Billed or Closed
  one moves it to Disputed, so billing sees it. A save that changes nothing, or only records the
  Zendesk ticket, changes no state.
- save upserts on (lower(receipt_num), upper(company_code)): the same receipt number can belong to
  two clients. A save never clears a ticket number the row already has (billed never goes
  backwards, as in the script).
- Zendesk is still reached through the Retool workflow's ticket mode (its key is here now). When
  the ticket comes back, its number is written to the log here too, so it does not depend on the
  script's follow-up save.
- gunicorn runs -w 2: the pool is per worker, two connections each, built on first use so a
  missing DSN file never stops the rest of the proxy booting.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import time
from contextlib import contextmanager
from datetime import date, datetime

import requests
from flask import Blueprint, jsonify, request

log = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
C7_BASE = os.environ.get("C7_BASE", "https://stgauth.canary7.com").rstrip("/")
C7_ORIGIN = os.environ.get("C7_ORIGIN", "https://malpa.canary7.com")
AUTH_TTL = 600
MAX_BODY_BYTES = 256 * 1024
CONNECT_TIMEOUT = 5
STATEMENT_TIMEOUT_MS = 8000
RETOOL_TIMEOUT = 45
RATE = {"read": (1200, 3600), "write": (300, 3600), "ticket": (60, 3600)}   # per user per window

LOG = "receivals.receival_log"
RATECARD = "receivals.receival_ratecard"

# The form's columns, by kind. Exactly what receivals_floor may write; anything else in a record
# is ignored, never an error (an older script may send a key the table does not have).
TEXT = ("company_code", "zd_ticket_id", "receiver_name", "container_type", "unpack_type", "notes")
INTS = ("receipt_id", "total_minutes", "receiver_user_id", "carton_qty_0_14", "carton_qty_14_25",
        "pallet_qty", "restack_pallet_qty", "multi_sku_count", "multi_sku_total_qty")
BOOLS = ("carton_receival", "pallet_receival", "container_delivery", "multi_sku_cartons")
DATES = ("log_date", "receipt_date")
STAMPS = ("start_time", "finish_time")
JSONS = ("receivers", "discrepancies", "extra_work")
# Set on insert only: who and which receipt never change on a later save.
UPDATABLE = tuple(c for c in TEXT + INTS + BOOLS + DATES + STAMPS + JSONS if c != "company_code")

receivallog_bp = Blueprint("receivallog", __name__)


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _cfg() -> dict:
    """Read on every call so a proxy.env change only needs a restart, never a code change."""
    return {
        "dsn_file": _env("RECEIVALLOG_DSN_FILE", os.path.join(BASE_DIR, "receivals-dsn")),
        "retool_url": _env("RECEIVALLOG_RETOOL_URL"),
        "retool_key": _env("RECEIVALLOG_RETOOL_KEY"),
    }


def _not_configured(name: str):
    return jsonify(ok=False, not_configured=name, error=f"{name} is not set on the Malpa server"), 503


# -----------------------------------------------------------------------------
# Who is asking
# -----------------------------------------------------------------------------
_auth_cache: dict = {}   # sha256(token) -> {"exp", "me"}


def _bearer() -> str:
    return re.sub(r"^Bearer\s+", "", request.headers.get("Authorization", ""), flags=re.I).strip()


def _warehouse() -> str:
    w = str(request.args.get("warehouse_id") or request.headers.get("x-warehouse-id") or "10")
    return w if w.isdigit() else "10"


def who_is(token: str, warehouse_id: str, probe=None, now: float | None = None):
    """{id, name, username} for a live Canary7 session, else None. Cached AUTH_TTL per token."""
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
            log.info("[receivallog] user/me answered %s", r.status_code)
            return None
        return r.json()

    try:
        body = (probe or _probe)()
    except Exception as e:  # noqa: BLE001
        log.warning("[receivallog] user/me failed: %s", e)
        body = None
    if not isinstance(body, dict) or not body.get("id"):
        return None
    me = {"id": int(body["id"]), "name": str(body.get("name") or "").strip(),
          "username": str(body.get("username") or "").strip()}
    _auth_cache[key] = {"exp": now + AUTH_TTL, "me": me}
    return me


def display_name(me: dict) -> str:
    return me.get("name") or me.get("username") or f"Canary7 user {me.get('id')}"


_rate: dict = {}


def rate_ok(kind: str, user, now: float | None = None) -> bool:
    limit, window = RATE[kind]
    now = time.time() if now is None else now
    hits = [t for t in _rate.get((kind, user), []) if now - t < window]
    ok = len(hits) < limit
    if ok:
        hits.append(now)
    _rate[(kind, user)] = hits
    return ok


def _caller(kind: str):
    """(me, error_response)."""
    me = who_is(_bearer(), _warehouse())
    if not me:
        return None, (jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401)
    if not rate_ok(kind, me["id"]):
        return None, (jsonify(ok=False, error="too many requests - wait a few minutes"), 429)
    return me, None


# -----------------------------------------------------------------------------
# The record, cleaned: pure, so it is tested without a database
# -----------------------------------------------------------------------------
_ISO_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ISO_STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$")


def _text(v, limit: int = 4000):
    if v is None:
        return None
    s = str(v).strip()
    return s[:limit] if s else None


def _int(v):
    if v is None or v == "" or isinstance(v, bool):
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise ValueError("not a number")
    if f != f or abs(f) > 2_000_000_000:
        raise ValueError("out of range")
    if f != int(f):
        raise ValueError("not a whole number")
    return int(f)


def _bool(v):
    if v is None or v == "":
        return None
    if isinstance(v, bool):
        return v
    s = str(v).strip().lower()
    if s in ("true", "yes", "y", "1"):
        return True
    if s in ("false", "no", "n", "0"):
        return False
    raise ValueError("not yes or no")


def _date(v):
    s = _text(v)
    if s is None:
        return None
    s = s[:10]
    if not _ISO_DATE.match(s):
        raise ValueError("not a date (yyyy-mm-dd)")
    try:
        date.fromisoformat(s)
    except ValueError:
        raise ValueError("not a real date")
    return s


def _stamp(v):
    s = _text(v, 40)
    if s is None:
        return None
    if not _ISO_STAMP.match(s):
        raise ValueError("not a date and time")
    return s


def _json_list(v):
    if v is None:
        return []
    if not isinstance(v, list):
        raise ValueError("not a list")
    if len(v) > 200:
        raise ValueError("too many rows")
    return v


def clean_record(rec) -> tuple:
    """(columns, error). receipt_num is required; every other known column is coerced, unknown
    keys are dropped. A value that cannot be what its column holds is refused, by name."""
    if not isinstance(rec, dict):
        return None, "record must be an object"
    receipt = _text(rec.get("receipt_num"), 64)
    if not receipt:
        return None, "receipt_num is required"
    out = {"receipt_num": receipt}
    kinds = ((TEXT, _text), (INTS, _int), (BOOLS, _bool), (DATES, _date), (STAMPS, _stamp), (JSONS, _json_list))
    for cols, fn in kinds:
        for c in cols:
            if c not in rec:
                continue
            try:
                out[c] = fn(rec[c])
            except ValueError as e:
                return None, f"{c}: {e}"
    if out.get("company_code"):
        out["company_code"] = out["company_code"][:64]
    return out, None


def key_of(receipt_num, company_code) -> dict:
    return {"r": str(receipt_num or ""), "c": company_code or None}


def _plain(v):
    """A database value as the script reads it (as Retool gave it)."""
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, date):
        return v.isoformat()
    if v.__class__.__name__ == "Decimal":
        return float(v)
    return v


def plain_row(row: dict | None) -> dict | None:
    return None if row is None else {k: _plain(v) for k, v in row.items()}


# -----------------------------------------------------------------------------
# The database (receivals_floor)
# -----------------------------------------------------------------------------
class PgStore:
    """The only code here that talks to Postgres. Tests swap in a fake through store()."""

    def __init__(self, dsn: str):
        from psycopg.rows import dict_row        # imported here: the tests run without psycopg
        from psycopg_pool import ConnectionPool
        if "://receivals_floor" not in dsn and "user=receivals_floor" not in dsn:
            log.warning("[receivallog] DSN does not connect as receivals_floor - this route should "
                        "never hold a privileged connection.")
        self.pool = ConnectionPool(
            dsn, min_size=0, max_size=2, timeout=CONNECT_TIMEOUT, open=True,
            kwargs={
                "connect_timeout": CONNECT_TIMEOUT,
                "row_factory": dict_row,
                # MUST be None on the transaction pooler (6543): see errors_route.py.
                "prepare_threshold": None,
            },
        )

    @contextmanager
    def _conn(self):
        """A pooled connection; its transaction carries the statement timeout (a startup `options`
        does not pass the transaction pooler). The pool commits on a clean exit, rolls back on an
        exception, so each `with` is one transaction."""
        with self.pool.connection() as con:
            con.execute(f"set local statement_timeout = {STATEMENT_TIMEOUT_MS}")
            yield con

    def keys(self) -> list:
        with self._conn() as con:
            return con.execute(
                f"select receipt_num, company_code, zd_ticket_id from {LOG}").fetchall()

    def get(self, receipt_num: str, company_code: str | None):
        with self._conn() as con:
            rows = con.execute(
                f"""select * from {LOG}
                     where lower(receipt_num) = lower(%s)
                       and (%s::text is null or upper(coalesce(company_code, '')) = upper(%s))
                     order by (upper(coalesce(company_code, '')) = upper(coalesce(%s, ''))) desc, id desc
                     limit 1""",
                (receipt_num, company_code, company_code, company_code)).fetchall()
        return rows[0] if rows else None

    def save(self, cols: dict, by: str) -> dict:
        """Insert, or update the row for this receipt and client. Returns {id, bill_status}."""
        insert = dict(cols)
        insert["submitted_by"] = by
        insert["updated_by"] = by
        names = list(insert)
        values = []
        marks = []
        for n in names:
            if n in JSONS:
                values.append(json.dumps(insert[n]))
                marks.append("%s::jsonb")
            else:
                values.append(insert[n])
                marks.append("%s")
        sets = [f"{c} = excluded.{c}" for c in names if c in UPDATABLE and c != "zd_ticket_id"]
        if "zd_ticket_id" in names:
            # A save never clears a ticket the row already has.
            sets.append(f"zd_ticket_id = coalesce(excluded.zd_ticket_id, {LOG}.zd_ticket_id)")
        sets.append("updated_by = excluded.updated_by")
        sql = (f"insert into {LOG} ({', '.join(names)}, created_at, updated_at) "
               f"values ({', '.join(marks)}, now(), now()) "
               f"on conflict ((lower(receipt_num)), (upper(coalesce(company_code, '')))) "
               f"do update set {', '.join(sets)} "
               f"returning id, bill_status")
        with self._conn() as con:
            con.execute("select set_config('receivals.source', 'floor', true)")
            return con.execute(sql, values).fetchone()

    def set_ticket(self, receipt_num: str, company_code: str | None, ticket_id: str, by: str) -> int:
        with self._conn() as con:
            con.execute("select set_config('receivals.source', 'floor', true)")
            cur = con.execute(
                f"""update {LOG} set zd_ticket_id = %s, updated_by = %s
                     where lower(receipt_num) = lower(%s)
                       and upper(coalesce(company_code, '')) = upper(coalesce(%s, ''))
                       and zd_ticket_id is distinct from %s""",
                (ticket_id, by, receipt_num, company_code, ticket_id))
            return cur.rowcount

    def ratecard(self) -> tuple:
        with self._conn() as con:
            cur = con.execute(f"select * from {RATECARD} order by company_code")
            names = [d.name for d in cur.description]
            return names, [[_plain(r[n]) for n in names] for r in cur.fetchall()]


_store = None
_store_error: str | None = None


def store():
    """The store, built on first use from the DSN file; None (and _store_error) when it can't be."""
    global _store, _store_error
    if _store is not None:
        return _store
    path = _cfg()["dsn_file"]
    try:
        with open(path, "r", encoding="utf-8") as fh:
            dsn = fh.read().strip()
    except OSError:
        _store_error = "RECEIVALLOG_DSN_FILE"
        return None
    if not dsn:
        _store_error = "RECEIVALLOG_DSN_FILE"
        return None
    try:
        _store = PgStore(dsn)
        _store_error = None
    except Exception as e:  # noqa: BLE001
        log.error("[receivallog] could not open the pool: %s", e)
        _store_error = "RECEIVALLOG_DSN_FILE"
        return None
    return _store


def _reset_store() -> None:
    """Drop the pool so the next call rebuilds it from the DSN file (a fixed file then works
    without a restart)."""
    global _store
    s, _store = _store, None
    try:
        if s is not None and hasattr(s, "pool"):
            s.pool.close()
    except Exception:  # noqa: BLE001
        pass


def _db_failed(e: Exception, what: str):
    log.error("[receivallog] %s failed: %s", what, e)
    if e.__class__.__name__ in ("OperationalError", "PoolTimeout", "InterfaceError"):
        _reset_store()
    return jsonify(ok=False, error=f"the receival database did not answer ({what}) - try again; "
                                   f"if it keeps failing, tell the office"), 502


# -----------------------------------------------------------------------------
# Routes
# -----------------------------------------------------------------------------
def _body():
    if request.content_length and request.content_length > MAX_BODY_BYTES:
        return None, (jsonify(ok=False, error="body too large"), 413)
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return None, (jsonify(ok=False, error="JSON object body required"), 400)
    return body, None


@receivallog_bp.post("/receivallog")
def rl_call():
    body, err = _body()
    if err:
        return err
    mode = str(body.get("mode") or "")
    if mode not in ("list", "status", "get", "save", "ticket"):
        return jsonify(ok=False, error="mode must be list, get, save or ticket"), 400
    me, err = _caller({"list": "read", "status": "read", "get": "read", "save": "write"}.get(mode, "ticket"))
    if err:
        return err
    if mode == "ticket":
        return _ticket(body, me)
    s = store()
    if s is None:
        return _not_configured(_store_error or "RECEIVALLOG_DSN_FILE")

    if mode in ("list", "status"):
        try:
            rows = s.keys()
        except Exception as e:  # noqa: BLE001
            return _db_failed(e, "list")
        logged = [key_of(r["receipt_num"], r["company_code"]) for r in rows]
        billed = [key_of(r["receipt_num"], r["company_code"]) for r in rows if (r.get("zd_ticket_id") or "").strip()]
        return jsonify(billed=billed, logged=logged)

    if mode == "get":
        receipt = _text(body.get("receipt_num"), 64)
        if not receipt:
            return jsonify(ok=False, error="receipt_num is required"), 400
        try:
            row = s.get(receipt, _text(body.get("company_code"), 64))
        except Exception as e:  # noqa: BLE001
            return _db_failed(e, "get")
        return jsonify(record=plain_row(row))

    cols, problem = clean_record(body.get("record"))
    if problem:
        return jsonify(ok=False, error=f"not saved: {problem}"), 400
    try:
        saved = s.save(cols, display_name(me))
    except Exception as e:  # noqa: BLE001
        return _db_failed(e, "save")
    log.info("[receivallog] saved %s/%s by %s -> id %s (%s)", cols["receipt_num"], cols.get("company_code"),
             me["id"], saved.get("id"), saved.get("bill_status"))
    return jsonify(ok=True, id=saved.get("id"), status=saved.get("bill_status"))


def _ticket(body: dict, me: dict):
    cfg = _cfg()
    if not cfg["retool_url"]:
        return _not_configured("RECEIVALLOG_RETOOL_URL")
    if not cfg["retool_key"]:
        return _not_configured("RECEIVALLOG_RETOOL_KEY")
    receipt = _text(body.get("receipt_num"), 64)
    if not receipt:
        return jsonify(ok=False, error="receipt_num is required"), 400
    payload = {k: body.get(k) for k in ("mode", "receipt_num", "company_code", "company_id",
                                         "existing_ticket_id", "subject", "html_body", "has_discrepancies")}
    payload["sent_by"] = display_name(me)
    try:
        r = requests.post(cfg["retool_url"], json=payload, timeout=RETOOL_TIMEOUT,
                          headers={"Content-Type": "application/json", "X-Workflow-Api-Key": cfg["retool_key"]})
    except requests.RequestException as e:
        log.warning("[receivallog] Retool ticket call failed: %s", e)
        return jsonify(ok=False, error="Zendesk (through Retool) did not answer - no ticket sent"), 502
    if r.status_code < 200 or r.status_code >= 300:
        log.warning("[receivallog] Retool answered %s: %s", r.status_code, r.text[:300])
        return jsonify(ok=False, error=f"Retool answered {r.status_code} - no ticket sent"), 502
    try:
        parsed = r.json()
    except ValueError:
        return jsonify(ok=False, error="Retool returned an unreadable reply"), 502
    out = parsed.get("data") if isinstance(parsed, dict) and "data" in parsed else parsed
    ticket = (out or {}).get("ticket_id") if isinstance(out, dict) else None
    if ticket:
        # Written here as well as by the script's follow-up save, so a lost save cannot lose it.
        s = store()
        if s is not None:
            try:
                s.set_ticket(receipt, _text(body.get("company_code"), 64), str(ticket), display_name(me))
            except Exception as e:  # noqa: BLE001
                log.warning("[receivallog] ticket %s not written to the log: %s", ticket, e)
    return jsonify(out if isinstance(out, (dict, list)) else {"ok": False, "error": "Retool sent nothing back"})


@receivallog_bp.get("/receivallog/ratecard")
def rl_ratecard():
    me, err = _caller("read")
    if err:
        return err
    s = store()
    if s is None:
        return _not_configured(_store_error or "RECEIVALLOG_DSN_FILE")
    try:
        names, rows = s.ratecard()
    except Exception as e:  # noqa: BLE001
        return _db_failed(e, "rate card")
    return jsonify(data={"cols": [{"name": n} for n in names], "rows": rows})


@receivallog_bp.get("/receivallog/health")
def rl_health():
    cfg = _cfg()
    return jsonify(ok=True,
                   dsn_file=os.path.exists(cfg["dsn_file"]),
                   store_open=_store is not None,
                   store_error=_store_error,
                   retool_ticket=bool(cfg["retool_url"] and cfg["retool_key"]))
