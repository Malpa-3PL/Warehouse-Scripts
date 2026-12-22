"""Backend for Malpa Cycle Count (malpa-cyclecount.user.js).

    GET  /cyclecount/universe?warehouse_id=10[&fresh=1]  -> { ok, as_of, stale, cols, rows }   columnar
    GET  /cyclecount/state?warehouse_id=10               -> { ok, me, receiver, captain, captains, clients, recipes }
    POST /cyclecount/captains       {captains:[{user_id, name, rules:[..], aisles:[..], clients:[{company_id, company_code}]}]}
                                    rules (1.8.0) are recipe-editor conditions, kept as given (cleaned and capped);
                                    aisles and clients are what 1.7.0 handhelds route by.
                                    Receiver only. The whole list: a captain with aisles or clients gets only
                                    the recounts in them; one with neither gets the rest.
    POST /cyclecount/captain        {user_id, name}       Receiver only. Version 1.6.0 and before: makes that
                                    user the only captain (keeping any aisles and clients they had).
    POST /cyclecount/client         {company_id, company_code, counted}   Receiver only.
    POST /cyclecount/recipes/save   {id?, name, steps, version}  Receiver only. 409 when stale.
    POST /cyclecount/recipes/delete {id, version}         Receiver only.
    POST /cyclecount/runs           {recipe_id?, plans:[...], locations, by_profile}   Receiver only.
    GET  /cyclecount/runs?days=30   -> { ok, rows }   the runs (and the plans they made) in the last days
    GET  /cyclecount/queue?user_id=&warehouse_id=        -> { ok, rows }   open escalations for a user
    GET  /cyclecount/escalations?warehouse_id=[&status=] -> { ok, rows }   Receiver view
    POST /cyclecount/escalations    {plan_id, job_id, location_id, ...}  any signed-in counter
    POST /cyclecount/escalations/resolve {id, outcome, note?}
    POST /cyclecount/escalations/start {id, started}       the captain opened (true) or left (false) the recount
    GET  /cyclecount/shortpicks?warehouse_id=          -> { ok, rows }   Receiver: open short-pick counts
    GET  /cyclecount/inventory-company?inventory_id=|item_id=  -> { ok, company_id, company_code }
    POST /cyclecount/audit          append-only ndjson
    GET  /cyclecount/health         config state, never calls anything upstream

Install on the VM (it lives in Warehouse-Scripts only so it ships with the script):

    cp proxy/cyclecount_route.py /opt/canary7-proxy/
    # canary7_proxy.py, next to the other blueprints:
    from cyclecount_route import cyclecount_bp
    app.register_blueprint(cyclecount_bp)
    systemctl restart canary7-proxy

Config (/etc/canary7-proxy/proxy.env). Anything unset makes ONLY its own route answer
503 {"not_configured": "<NAME>"}; the script shows that text and everything else keeps working.

    METABASE_URL / METABASE_API_KEY       already set for the other blueprints
    CYCLECOUNT_UNIVERSE_CARD_ID           proxy/sql/cyclecount-cards.sql "UNIVERSE"
    CYCLECOUNT_UNIVERSE_CARD_TAGS=warehouse_id
    CYCLECOUNT_COMPANY_CARD_ID            proxy/sql/cyclecount-cards.sql "COMPANY"
    CYCLECOUNT_COMPANY_CARD_TAGS=inventory_id,item_id
    CYCLECOUNT_SHORTPICK_CARD_ID          proxy/sql/cyclecount-cards.sql "SHORTPICK"
    CYCLECOUNT_SHORTPICK_CARD_TAGS=warehouse_id
    CYCLECOUNT_DB=/opt/canary7-proxy/data/cyclecount.sqlite   (created on first use)
    CYCLECOUNT_RECEIVER_ROLE_ID=11

WHY IT IS SHAPED LIKE THIS
--------------------------
- Warehouse-Scripts is a PUBLIC repo: the Metabase key stays on the VM.
- Captain, "client fully counted", recipes and escalations are Malpa's own records, not Canary7's,
  so they live in one SQLite file next to the proxy (approved default 6, 9 Dec 2026). Every change
  is also written to a *_log table: who, when, from what to what. Nothing is ever deleted outright.
- Who is asking: the script sends the operator's own Canary7 bearer. It is read back through
  configuration/user/me&expand=roles (confirmed 9 Dec 2026: {id, name, username, roles:[{id,name}]}).
  A Receiver is role 11. The answer is cached 10 minutes per token, so a role removed in Canary7
  stops working here within 10 minutes.
- gunicorn runs -w 2: SQLite is opened per request with a busy timeout, so the two workers share it.
  Caches are per worker and only ever an optimisation.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
import time

try:
    import fcntl   # the VM; absent on Windows, where the tests also run
except ImportError:  # pragma: no cover
    fcntl = None

import requests
from flask import Blueprint, jsonify, request

log = logging.getLogger(__name__)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
C7_BASE = os.environ.get("C7_BASE", "https://stgauth.canary7.com").rstrip("/")
C7_ORIGIN = os.environ.get("C7_ORIGIN", "https://malpa.canary7.com")
TIMEOUT = float(os.environ.get("CYCLECOUNT_TIMEOUT", "60"))
UNIVERSE_TTL = int(os.environ.get("CYCLECOUNT_UNIVERSE_TTL", "300"))
UNIVERSE_FRESH_TTL = int(os.environ.get("CYCLECOUNT_UNIVERSE_FRESH_TTL", "20"))
STALE_MAX = int(os.environ.get("CYCLECOUNT_UNIVERSE_STALE_MAX", "3600"))
AUDIT_LOG = os.environ.get("CYCLECOUNT_AUDIT_LOG", os.path.join(BASE_DIR, "cyclecount-audit.ndjson"))
MAX_BODY_BYTES = 256 * 1024
AUTH_TTL = 600
RATE = {"write": (240, 3600), "escalate": (400, 3600)}   # (calls, window seconds) per user
ESCALATION_OUTCOMES = ("matched", "reconcile", "reconciled", "cancelled", "requeued")


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _tags(name: str, default: str) -> list:
    return [t.strip() for t in _env(name, default).split(",") if t.strip()]


def _cfg() -> dict:
    """Read on every call so a proxy.env change only needs a restart, never a code change."""
    return {
        "metabase_url": _env("METABASE_URL").rstrip("/"),
        "metabase_key": _env("METABASE_API_KEY"),
        "universe_card": _env("CYCLECOUNT_UNIVERSE_CARD_ID"),
        "universe_tags": _tags("CYCLECOUNT_UNIVERSE_CARD_TAGS", "warehouse_id"),
        "company_card": _env("CYCLECOUNT_COMPANY_CARD_ID"),
        "company_tags": _tags("CYCLECOUNT_COMPANY_CARD_TAGS", "inventory_id,item_id"),
        "shortpick_card": _env("CYCLECOUNT_SHORTPICK_CARD_ID"),
        "shortpick_tags": _tags("CYCLECOUNT_SHORTPICK_CARD_TAGS", "warehouse_id"),
        "db": _env("CYCLECOUNT_DB", "/opt/canary7-proxy/data/cyclecount.sqlite"),
        "receiver_role": int(_env("CYCLECOUNT_RECEIVER_ROLE_ID", "11") or 11),
    }


cyclecount_bp = Blueprint("cyclecount", __name__)


def _not_configured(name: str):
    return jsonify(ok=False, not_configured=name, error=f"{name} is not set on the proxy"), 503


def _warehouse() -> str:
    w = str(request.args.get("warehouse_id") or request.headers.get("x-warehouse-id") or "10")
    return w if w.isdigit() else "10"


# -----------------------------------------------------------------------------
# Metabase
# -----------------------------------------------------------------------------
def card_params(tags: list, values: dict) -> list:
    """Parameters for the tags the card declares only; a blank value is left out."""
    out = []
    for tag in tags:
        v = values.get(tag)
        if v is None or str(v).strip() == "":
            continue
        out.append({"type": "category", "target": ["variable", ["template-tag", tag]], "value": str(v)})
    return out


def rows_as_dicts(body: dict) -> list:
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
    """Small cards: /query (capped at 2,000 rows by Metabase, silently)."""
    c = _cfg()
    r = requests.post(f"{c['metabase_url']}/api/card/{card_id}/query",
                      headers={"x-api-key": c["metabase_key"], "Content-Type": "application/json"},
                      json={"parameters": _with_tag_ids(card_id, params), "ignore_cache": True}, timeout=TIMEOUT)
    r.raise_for_status()
    return rows_as_dicts(r.json())


def run_card_export(card_id: str, params: list) -> list:
    """Big cards: the export endpoint has no row cap. Rows come back as objects keyed by column."""
    c = _cfg()
    r = requests.post(f"{c['metabase_url']}/api/card/{card_id}/query/json",
                      headers={"x-api-key": c["metabase_key"]},
                      data={"parameters": json.dumps(_with_tag_ids(card_id, params))}, timeout=TIMEOUT)
    r.raise_for_status()
    body = r.json()
    if not isinstance(body, list):
        raise ValueError("export did not return a list")
    return body


def columnar(rows: list) -> tuple:
    """[{col: v}] -> (cols, [[v...]]). About 60 % smaller on the wire for 15k rows of 23 columns."""
    if not rows:
        return [], []
    cols = list(rows[0].keys())
    return cols, [[r.get(k) for k in cols] for r in rows]


_uni_lock = threading.Lock()
_uni_cache: dict = {}   # warehouse_id -> {"at", "cols", "rows"}


def get_universe(warehouse_id: str, fresh: bool = False, now: float | None = None, fetch=None) -> tuple:
    """(cols, rows, fetched_at, stale). Last good answer on failure, up to STALE_MAX old."""
    now = time.time() if now is None else now
    c = _cfg()
    fetch = fetch or (lambda: run_card_export(c["universe_card"], card_params(c["universe_tags"], {"warehouse_id": warehouse_id})))
    ttl = UNIVERSE_FRESH_TTL if fresh else UNIVERSE_TTL
    hit = _uni_cache.get(warehouse_id)
    if hit and now - hit["at"] < ttl:
        return hit["cols"], hit["rows"], hit["at"], False
    with _uni_lock:
        hit = _uni_cache.get(warehouse_id)
        if hit and now - hit["at"] < ttl:
            return hit["cols"], hit["rows"], hit["at"], False
        try:
            cols, rows = columnar(fetch())
            _uni_cache[warehouse_id] = {"at": now, "cols": cols, "rows": rows}
            return cols, rows, now, False
        except Exception as e:  # noqa: BLE001 - any upstream failure falls back to the last answer
            log.warning("[cyclecount] universe refresh failed: %s", e)
            if hit and now - hit["at"] < STALE_MAX:
                return hit["cols"], hit["rows"], hit["at"], True
            return None, None, now, True


# -----------------------------------------------------------------------------
# Who is asking
# -----------------------------------------------------------------------------
_auth_cache: dict = {}   # sha256(token) -> {"exp", "me"}


def _bearer() -> str:
    return re.sub(r"^Bearer\s+", "", request.headers.get("Authorization", ""), flags=re.I).strip()


def who_is(token: str, warehouse_id: str, probe=None, now: float | None = None):
    """{id, name, username, role_ids} for a live Canary7 session, else None."""
    if not token or len(token) < 20:
        return None
    now = time.time() if now is None else now
    key = hashlib.sha256(token.encode()).hexdigest()
    hit = _auth_cache.get(key)
    if hit and hit["exp"] > now:
        return hit["me"]

    def _probe():
        r = requests.get(f"{C7_BASE}/index.php",
                         params={"r": "configuration/user/me", "expand": "roles", "fields": "id,username,name,roles"},
                         headers={"Authorization": f"Bearer {token}", "x-warehouse-id": warehouse_id,
                                  "Origin": C7_ORIGIN, "Accept": "application/json"}, timeout=10)
        if r.status_code != 200:
            log.info("[cyclecount] user/me answered %s", r.status_code)
            return None
        return r.json()

    try:
        body = (probe or _probe)()
    except Exception as e:  # noqa: BLE001
        log.warning("[cyclecount] user/me failed: %s", e)
        body = None
    if not isinstance(body, dict) or not body.get("id"):
        return None
    me = {"id": int(body["id"]), "name": body.get("name") or "", "username": body.get("username") or "",
          "role_ids": sorted({int(r.get("id")) for r in body.get("roles") or [] if r.get("id") is not None})}
    _auth_cache[key] = {"exp": now + AUTH_TTL, "me": me}
    return me


def is_receiver(me) -> bool:
    return bool(me) and _cfg()["receiver_role"] in me.get("role_ids", [])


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


def _json_body():
    if request.content_length and request.content_length > MAX_BODY_BYTES:
        return None, (jsonify(ok=False, error="body too large"), 413)
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return None, (jsonify(ok=False, error="JSON object body required"), 400)
    return body, None


def _caller(kind: str = "write", receiver: bool = False):
    """(me, error_response)."""
    me = who_is(_bearer(), _warehouse())
    if not me:
        return None, (jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401)
    if receiver and not is_receiver(me):
        # A role given in the last AUTH_TTL would still be refused from the cache: ask Canary7 once more.
        _auth_cache.pop(hashlib.sha256(_bearer().encode()).hexdigest(), None)
        me = who_is(_bearer(), _warehouse()) or me
    if receiver and not is_receiver(me):
        log.warning("[cyclecount] not a Receiver: user %s roles %s", me.get("id"), me.get("role_ids"))
        who = me.get("name") or me.get("username") or f"user {me.get('id')}"
        return None, (jsonify(ok=False, error=f"Canary7 does not list {who} as a Receiver, so the Malpa server refused this.",
                              user_id=me.get("id"), role_ids=me.get("role_ids")), 403)
    if not rate_ok(kind, me["id"]):
        return None, (jsonify(ok=False, error="too many requests - wait a few minutes"), 429)
    return me, None


def _append(path: str, rec: dict) -> None:
    try:
        with open(path, "a", encoding="utf-8") as fh:
            if fcntl:
                fcntl.flock(fh, fcntl.LOCK_EX)
            fh.write(json.dumps(rec, default=str) + "\n")
    except OSError as e:
        log.warning("[cyclecount] could not write %s: %s", path, e)


# -----------------------------------------------------------------------------
# SQLite
# -----------------------------------------------------------------------------
SCHEMA = """
CREATE TABLE IF NOT EXISTS client_count (
  warehouse_id INTEGER NOT NULL, company_id INTEGER NOT NULL, company_code TEXT,
  counted INTEGER NOT NULL, counted_at REAL, by_user_id INTEGER, by_name TEXT,
  PRIMARY KEY (warehouse_id, company_id));
CREATE TABLE IF NOT EXISTS client_count_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, warehouse_id INTEGER, company_id INTEGER, company_code TEXT,
  counted INTEGER, at REAL, by_user_id INTEGER, by_name TEXT);
CREATE TABLE IF NOT EXISTS captain (
  warehouse_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT,
  since REAL, by_user_id INTEGER, by_name TEXT);
CREATE TABLE IF NOT EXISTS captain_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, warehouse_id INTEGER, user_id INTEGER, name TEXT,
  at REAL, by_user_id INTEGER, by_name TEXT);
CREATE TABLE IF NOT EXISTS recipe (
  id INTEGER PRIMARY KEY AUTOINCREMENT, warehouse_id INTEGER NOT NULL, name TEXT NOT NULL,
  steps TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0,
  updated_at REAL, by_user_id INTEGER, by_name TEXT);
CREATE TABLE IF NOT EXISTS recipe_version (
  id INTEGER PRIMARY KEY AUTOINCREMENT, recipe_id INTEGER, version INTEGER, name TEXT, steps TEXT,
  deleted INTEGER, at REAL, by_user_id INTEGER, by_name TEXT);
CREATE TABLE IF NOT EXISTS run (
  id INTEGER PRIMARY KEY AUTOINCREMENT, warehouse_id INTEGER, recipe_id INTEGER, recipe_version INTEGER,
  plans TEXT, locations INTEGER, by_profile TEXT, at REAL, by_user_id INTEGER, by_name TEXT);
CREATE TABLE IF NOT EXISTS escalation (
  id INTEGER PRIMARY KEY AUTOINCREMENT, warehouse_id INTEGER, plan_id INTEGER, job_id INTEGER,
  job_instruction_id INTEGER, profile_id INTEGER, location_id INTEGER, location_code TEXT, items TEXT,
  captain_user_id INTEGER, captain_name TEXT, status TEXT NOT NULL DEFAULT 'open',
  outcome TEXT, note TEXT, created_at REAL, by_user_id INTEGER, by_name TEXT,
  resolved_at REAL, resolved_by_user_id INTEGER, resolved_by_name TEXT);
CREATE INDEX IF NOT EXISTS escalation_open ON escalation (warehouse_id, status, captain_user_id);
CREATE TABLE IF NOT EXISTS captains (
  warehouse_id INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT, aisles TEXT NOT NULL DEFAULT '[]',
  clients TEXT NOT NULL DEFAULT '[]', rules TEXT NOT NULL DEFAULT '[]', position INTEGER, since REAL, by_user_id INTEGER, by_name TEXT,
  PRIMARY KEY (warehouse_id, user_id));
"""
# Columns added after the table first shipped: added in place, so an existing database keeps its rows.
ADDED_COLUMNS = {"escalation": (("started_at", "REAL"), ("started_by_user_id", "INTEGER"), ("started_by_name", "TEXT")),
                 "captain_log": (("scope", "TEXT"),),
                 "captains": (("rules", "TEXT NOT NULL DEFAULT '[]'"),)}


def db() -> sqlite3.Connection:
    path = _cfg()["db"]
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    con = sqlite3.connect(path, timeout=10, isolation_level=None)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA busy_timeout=10000")
    con.executescript(SCHEMA)
    for table, cols in ADDED_COLUMNS.items():
        have = {r[1] for r in con.execute(f"PRAGMA table_info({table})")}
        for name, kind in cols:
            if name not in have:
                con.execute(f"ALTER TABLE {table} ADD COLUMN {name} {kind}")
    return con


def _rows(cur) -> list:
    return [dict(r) for r in cur.fetchall()]


def read_captains(con, warehouse_id: int) -> list:
    rows = _rows(con.execute("SELECT user_id, name, aisles, clients, rules, since, by_name FROM captains WHERE warehouse_id=? "
                             "ORDER BY position, since", (warehouse_id,)))
    if not rows:
        # Set before there could be several: the one captain takes everything.
        old = con.execute("SELECT user_id, name, since, by_name FROM captain WHERE warehouse_id=?", (warehouse_id,)).fetchone()
        return [dict(old, aisles=[], clients=[], rules=[])] if old else []
    for r in rows:
        r["aisles"] = json.loads(r["aisles"] or "[]")
        r["clients"] = json.loads(r["clients"] or "[]")
        r["rules"] = json.loads(r["rules"] or "[]")
    return rows


RULE_FIELDS = ("client", "item", "aisle", "bay", "shelf", "ltype")
RULE_OPS = ("is any of", "is none of", "between", "starts with")


def _clean_rules(c: dict) -> list:
    """Recipe-editor conditions: {id, field, op, value, join, open, close}. Anything else is dropped."""
    out = []
    for b in (c.get("rules") or [])[:40]:
        if not isinstance(b, dict) or b.get("field") not in RULE_FIELDS or b.get("op") not in RULE_OPS:
            continue
        vals = b.get("value") if isinstance(b.get("value"), list) else []
        vals = [v if isinstance(v, int) and not isinstance(v, bool) else str(v)[:40] for v in vals[:300]]
        out.append({"id": str(b.get("id") or "")[:20], "field": b["field"], "op": b["op"], "value": vals,
                    "join": "OR" if b.get("join") == "OR" else "AND",
                    "open": max(0, min(5, int(b.get("open") or 0))), "close": max(0, min(5, int(b.get("close") or 0)))})
    return out


def _clean_scope(c: dict) -> tuple:
    aisles = []
    for a in c.get("aisles") or []:
        a = str(a).strip()[:20]
        if a and a not in aisles:
            aisles.append(a)
    clients, seen = [], set()
    for x in c.get("clients") or []:
        cid = _int((x or {}).get("company_id"), "company_id")
        if cid not in seen:
            seen.add(cid)
            clients.append({"company_id": cid, "company_code": str(x.get("company_code") or "")[:40]})
    return aisles[:300], clients[:300]


def save_captains(con, wh: int, me: dict, wanted: list, now: float) -> None:
    """Replace the warehouse's captains; logs who was added, changed and removed."""
    before = {c["user_id"]: c for c in read_captains(con, wh)}
    con.execute("DELETE FROM captains WHERE warehouse_id=?", (wh,))
    kept = set()
    for pos, c in enumerate(wanted):
        uid = _int(c.get("user_id"), "user_id")
        if uid in kept:
            continue
        kept.add(uid)
        aisles, clients = _clean_scope(c)
        rules = _clean_rules(c)
        old = before.get(uid)
        same = old and old["aisles"] == aisles and old["clients"] == clients and old.get("rules", []) == rules
        con.execute("INSERT INTO captains (warehouse_id, user_id, name, aisles, clients, rules, position, since, by_user_id, by_name) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (wh, uid, str(c.get("name") or (old or {}).get("name") or "")[:120], json.dumps(aisles), json.dumps(clients), json.dumps(rules), pos,
                     old["since"] if old else now, me["id"] if not same else None, me["name"] if not same else (old or {}).get("by_name")))
        if not same:
            con.execute("INSERT INTO captain_log (warehouse_id, user_id, name, at, by_user_id, by_name, scope) VALUES (?,?,?,?,?,?,?)",
                        (wh, uid, str(c.get("name") or "")[:120], now, me["id"], me["name"], json.dumps({"aisles": aisles, "clients": clients, "rules": rules})))
    for uid, old in before.items():
        if uid not in kept:
            con.execute("INSERT INTO captain_log (warehouse_id, user_id, name, at, by_user_id, by_name, scope) VALUES (?,?,?,?,?,?,?)",
                        (wh, uid, old.get("name"), now, me["id"], me["name"], "removed"))
    # Version 1.6.0 and before read the single captain: the one that takes everything, else the first.
    caps = _rows(con.execute("SELECT user_id, name, aisles, clients, rules, since FROM captains WHERE warehouse_id=? ORDER BY position", (wh,)))
    one = next((c for c in caps if c["aisles"] == "[]" and c["clients"] == "[]" and c["rules"] == "[]"), caps[0] if caps else None)
    if one:
        con.execute("INSERT INTO captain (warehouse_id, user_id, name, since, by_user_id, by_name) VALUES (?,?,?,?,?,?) "
                    "ON CONFLICT(warehouse_id) DO UPDATE SET user_id=excluded.user_id, name=excluded.name, since=excluded.since, "
                    "by_user_id=excluded.by_user_id, by_name=excluded.by_name", (wh, one["user_id"], one["name"], one["since"], me["id"], me["name"]))
    else:
        con.execute("DELETE FROM captain WHERE warehouse_id=?", (wh,))


def read_state(con, warehouse_id: int) -> dict:
    caps = read_captains(con, warehouse_id)
    cap = next((c for c in caps if not c["aisles"] and not c["clients"] and not c.get("rules")), caps[0] if caps else None)
    clients = _rows(con.execute(
        "SELECT company_id, company_code, counted, counted_at, by_name FROM client_count WHERE warehouse_id=? ORDER BY company_code",
        (warehouse_id,)))
    recipes = _rows(con.execute(
        "SELECT id, name, steps, version, updated_at, by_name FROM recipe WHERE warehouse_id=? AND deleted=0 ORDER BY name",
        (warehouse_id,)))
    for r in recipes:
        r["steps"] = json.loads(r["steps"])
    return {"captain": dict(cap) if cap else None, "captains": caps, "clients": clients, "recipes": recipes}


def _int(v, name):
    try:
        return int(v)
    except (TypeError, ValueError):
        raise ValueError(f"{name} must be a number")


# -----------------------------------------------------------------------------
# Routes
# -----------------------------------------------------------------------------
@cyclecount_bp.get("/cyclecount/universe")
def cc_universe():
    c = _cfg()
    if not (c["metabase_url"] and c["metabase_key"]):
        return _not_configured("METABASE_URL / METABASE_API_KEY")
    if not c["universe_card"]:
        return _not_configured("CYCLECOUNT_UNIVERSE_CARD_ID")
    me, err = _caller("write", receiver=True)
    if err:
        return err
    cols, rows, at, stale = get_universe(_warehouse(), fresh=request.args.get("fresh") == "1")
    if rows is None:
        return jsonify(ok=False, error="stock list unavailable"), 503
    return jsonify(ok=True, as_of=int(at), stale=stale, cols=cols, rows=rows)


@cyclecount_bp.get("/cyclecount/state")
def cc_state():
    me = who_is(_bearer(), _warehouse())
    if not me:
        return jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401
    con = db()
    try:
        st = read_state(con, int(_warehouse()))
    finally:
        con.close()
    return jsonify(ok=True, me={k: me[k] for k in ("id", "name", "username")}, receiver=is_receiver(me), **st)


@cyclecount_bp.post("/cyclecount/captain")
def cc_captain():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller(receiver=True)
    if err:
        return err
    try:
        uid = _int(body.get("user_id"), "user_id")
    except ValueError as e:
        return jsonify(ok=False, error=str(e)), 400
    wh = int(_warehouse())
    con = db()
    try:
        con.execute("BEGIN IMMEDIATE")
        old = next((c for c in read_captains(con, wh) if c["user_id"] == uid), {})
        save_captains(con, wh, me, [{"user_id": uid, "name": str(body.get("name") or "")[:120],
                                     "aisles": old.get("aisles") or [], "clients": old.get("clients") or [],
                                     "rules": old.get("rules") or []}], time.time())
        con.execute("COMMIT")
        st = read_state(con, wh)
    finally:
        con.close()
    return jsonify(ok=True, **st)


@cyclecount_bp.post("/cyclecount/captains")
def cc_captains():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller(receiver=True)
    if err:
        return err
    wanted = body.get("captains")
    if not isinstance(wanted, list) or len(wanted) > 50:
        return jsonify(ok=False, error="captains must be a list of at most 50"), 400
    wh = int(_warehouse())
    con = db()
    try:
        con.execute("BEGIN IMMEDIATE")
        try:
            save_captains(con, wh, me, [c for c in wanted if isinstance(c, dict)], time.time())
        except ValueError as e:
            con.execute("ROLLBACK")
            return jsonify(ok=False, error=str(e)), 400
        con.execute("COMMIT")
        st = read_state(con, wh)
    finally:
        con.close()
    return jsonify(ok=True, **st)


@cyclecount_bp.post("/cyclecount/client")
def cc_client():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller(receiver=True)
    if err:
        return err
    try:
        cid = _int(body.get("company_id"), "company_id")
    except ValueError as e:
        return jsonify(ok=False, error=str(e)), 400
    counted = 1 if body.get("counted") else 0
    code = str(body.get("company_code") or "")[:40]
    wh, now = int(_warehouse()), time.time()
    con = db()
    try:
        con.execute("BEGIN IMMEDIATE")
        con.execute("INSERT INTO client_count (warehouse_id, company_id, company_code, counted, counted_at, by_user_id, by_name) "
                    "VALUES (?,?,?,?,?,?,?) ON CONFLICT(warehouse_id, company_id) DO UPDATE SET company_code=excluded.company_code, "
                    "counted=excluded.counted, counted_at=excluded.counted_at, by_user_id=excluded.by_user_id, by_name=excluded.by_name",
                    (wh, cid, code, counted, now, me["id"], me["name"]))
        con.execute("INSERT INTO client_count_log (warehouse_id, company_id, company_code, counted, at, by_user_id, by_name) "
                    "VALUES (?,?,?,?,?,?,?)", (wh, cid, code, counted, now, me["id"], me["name"]))
        con.execute("COMMIT")
        st = read_state(con, wh)
    finally:
        con.close()
    return jsonify(ok=True, **st)


def save_recipe(con, wh: int, me: dict, body: dict, now: float) -> tuple:
    """(status, payload). Optimistic: the caller's version must be the live one."""
    name = str(body.get("name") or "").strip()[:80]
    steps = body.get("steps")
    if not name:
        return 400, {"ok": False, "error": "Give the recipe a name"}
    if not isinstance(steps, list) or not steps or len(steps) > 30:
        return 400, {"ok": False, "error": "A recipe needs 1 to 30 steps"}
    blob = json.dumps(steps, separators=(",", ":"))
    con.execute("BEGIN IMMEDIATE")
    try:
        rid = body.get("id")
        if rid:
            row = con.execute("SELECT version, deleted FROM recipe WHERE id=? AND warehouse_id=?", (int(rid), wh)).fetchone()
            if not row or row["deleted"]:
                con.execute("ROLLBACK")
                return 404, {"ok": False, "error": "That recipe has been deleted"}
            if int(body.get("version") or 0) != row["version"]:
                con.execute("ROLLBACK")
                return 409, {"ok": False, "error": "Someone else saved this recipe since you opened it.", "version": row["version"]}
            ver = row["version"] + 1
            con.execute("UPDATE recipe SET name=?, steps=?, version=?, updated_at=?, by_user_id=?, by_name=? WHERE id=?",
                        (name, blob, ver, now, me["id"], me["name"], int(rid)))
            rid = int(rid)
        else:
            ver = 1
            rid = con.execute("INSERT INTO recipe (warehouse_id, name, steps, version, updated_at, by_user_id, by_name) "
                              "VALUES (?,?,?,?,?,?,?)", (wh, name, blob, ver, now, me["id"], me["name"])).lastrowid
        con.execute("INSERT INTO recipe_version (recipe_id, version, name, steps, deleted, at, by_user_id, by_name) "
                    "VALUES (?,?,?,?,0,?,?,?)", (rid, ver, name, blob, now, me["id"], me["name"]))
        con.execute("COMMIT")
    except Exception:
        con.execute("ROLLBACK")
        raise
    return 200, {"ok": True, "id": rid, "version": ver}


@cyclecount_bp.post("/cyclecount/recipes/save")
def cc_recipe_save():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller(receiver=True)
    if err:
        return err
    con = db()
    try:
        status, payload = save_recipe(con, int(_warehouse()), me, body, time.time())
        if status == 200:
            payload.update(read_state(con, int(_warehouse())))
    finally:
        con.close()
    return jsonify(payload), status


@cyclecount_bp.post("/cyclecount/recipes/delete")
def cc_recipe_delete():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller(receiver=True)
    if err:
        return err
    wh, now = int(_warehouse()), time.time()
    con = db()
    try:
        con.execute("BEGIN IMMEDIATE")
        row = con.execute("SELECT version, name, steps FROM recipe WHERE id=? AND warehouse_id=? AND deleted=0",
                          (int(body.get("id") or 0), wh)).fetchone()
        if not row:
            con.execute("ROLLBACK")
            return jsonify(ok=False, error="That recipe has already been deleted"), 404
        if int(body.get("version") or 0) != row["version"]:
            con.execute("ROLLBACK")
            return jsonify(ok=False, error="Someone else saved this recipe since you opened it."), 409
        con.execute("UPDATE recipe SET deleted=1, version=version+1, updated_at=?, by_user_id=?, by_name=? WHERE id=?",
                    (now, me["id"], me["name"], int(body["id"])))
        con.execute("INSERT INTO recipe_version (recipe_id, version, name, steps, deleted, at, by_user_id, by_name) "
                    "VALUES (?,?,?,?,1,?,?,?)", (int(body["id"]), row["version"] + 1, row["name"], row["steps"], now, me["id"], me["name"]))
        con.execute("COMMIT")
        st = read_state(con, wh)
    finally:
        con.close()
    return jsonify(ok=True, **st)


@cyclecount_bp.post("/cyclecount/runs")
def cc_runs():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller(receiver=True)
    if err:
        return err
    con = db()
    try:
        rid = con.execute("INSERT INTO run (warehouse_id, recipe_id, recipe_version, plans, locations, by_profile, at, by_user_id, by_name) "
                          "VALUES (?,?,?,?,?,?,?,?,?)",
                          (int(_warehouse()), body.get("recipe_id"), body.get("recipe_version"),
                           json.dumps(body.get("plans") or []), int(body.get("locations") or 0),
                           json.dumps(body.get("by_profile") or {}), time.time(), me["id"], me["name"])).lastrowid
    finally:
        con.close()
    return jsonify(ok=True, id=rid)


@cyclecount_bp.get("/cyclecount/runs")
def cc_runs_list():
    """The plans recipe runs made: how the Plans tab finds them among Canary7's own short-pick plans."""
    me = who_is(_bearer(), _warehouse())
    if not me:
        return jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401
    try:
        days = min(max(float(request.args.get("days") or 30), 1), 365)
    except ValueError:
        days = 30
    con = db()
    try:
        rows = _rows(con.execute("SELECT id, recipe_id, recipe_version, plans, locations, at, by_user_id, by_name FROM run "
                                 "WHERE warehouse_id=? AND at>=? ORDER BY at DESC LIMIT 500",
                                 (int(_warehouse()), time.time() - days * 86400)))
    finally:
        con.close()
    for r in rows:
        try:
            r["plans"] = json.loads(r["plans"] or "[]")
        except ValueError:
            r["plans"] = []
    return jsonify(ok=True, rows=rows)


def _escalation_rows(cur) -> list:
    out = _rows(cur)
    for r in out:
        try:
            r["items"] = json.loads(r["items"] or "[]")
        except ValueError:
            r["items"] = []
    return out


@cyclecount_bp.get("/cyclecount/queue")
def cc_queue():
    me = who_is(_bearer(), _warehouse())
    if not me:
        return jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401
    uid = request.args.get("user_id") or me["id"]
    con = db()
    try:
        rows = _escalation_rows(con.execute(
            "SELECT * FROM escalation WHERE warehouse_id=? AND status='open' AND captain_user_id=? ORDER BY created_at",
            (int(_warehouse()), int(uid))))
    finally:
        con.close()
    return jsonify(ok=True, rows=rows)


@cyclecount_bp.get("/cyclecount/escalations")
def cc_escalations():
    me = who_is(_bearer(), _warehouse())
    if not me:
        return jsonify(ok=False, error="Canary7 session not recognised - sign in to Canary7 again"), 401
    status = request.args.get("status") or "open"
    con = db()
    try:
        if status == "all":
            cur = con.execute("SELECT * FROM escalation WHERE warehouse_id=? ORDER BY created_at DESC LIMIT 500", (int(_warehouse()),))
        else:
            cur = con.execute("SELECT * FROM escalation WHERE warehouse_id=? AND status=? ORDER BY created_at DESC LIMIT 500",
                              (int(_warehouse()), status))
        rows = _escalation_rows(cur)
    finally:
        con.close()
    return jsonify(ok=True, rows=rows)


@cyclecount_bp.post("/cyclecount/escalations")
def cc_escalate():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller("escalate")
    if err:
        return err
    try:
        vals = {k: _int(body.get(k), k) for k in ("plan_id", "job_id", "location_id")}
    except ValueError as e:
        return jsonify(ok=False, error=str(e)), 400
    wh = int(_warehouse())
    con = db()
    try:
        con.execute("BEGIN IMMEDIATE")
        dup = con.execute("SELECT id FROM escalation WHERE warehouse_id=? AND job_id=? AND status='open'", (wh, vals["job_id"])).fetchone()
        if dup:
            con.execute("UPDATE escalation SET items=?, captain_user_id=?, captain_name=? WHERE id=?",
                        (json.dumps(body.get("items") or []), body.get("captain_user_id"), body.get("captain_name"), dup["id"]))
            eid = dup["id"]
        else:
            eid = con.execute(
                "INSERT INTO escalation (warehouse_id, plan_id, job_id, job_instruction_id, profile_id, location_id, location_code, items, "
                "captain_user_id, captain_name, status, created_at, by_user_id, by_name) VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?)",
                (wh, vals["plan_id"], vals["job_id"], body.get("job_instruction_id"), body.get("profile_id"), vals["location_id"],
                 str(body.get("location_code") or "")[:40], json.dumps(body.get("items") or []),
                 body.get("captain_user_id"), str(body.get("captain_name") or "")[:120], time.time(), me["id"], me["name"])).lastrowid
        con.execute("COMMIT")
    finally:
        con.close()
    return jsonify(ok=True, id=eid)


@cyclecount_bp.post("/cyclecount/escalations/resolve")
def cc_resolve():
    body, err = _json_body()
    if err:
        return err
    me, err = _caller("escalate")
    if err:
        return err
    outcome = str(body.get("outcome") or "")
    if outcome not in ESCALATION_OUTCOMES:
        return jsonify(ok=False, error="outcome must be one of " + ", ".join(ESCALATION_OUTCOMES)), 400
    # "reconcile" leaves it on the Receiver's list; the others close it.
    status = "reconcile" if outcome == "reconcile" else "closed"
    con = db()
    try:
        n = con.execute("UPDATE escalation SET status=?, outcome=?, note=?, resolved_at=?, resolved_by_user_id=?, resolved_by_name=? "
                        "WHERE id=? AND warehouse_id=? AND status IN ('open','reconcile')",
                        (status, outcome, str(body.get("note") or "")[:500], time.time(), me["id"], me["name"],
                         int(body.get("id") or 0), int(_warehouse()))).rowcount
    finally:
        con.close()
    if not n:
        return jsonify(ok=False, error="That escalation is already closed"), 404
    return jsonify(ok=True, status=status)


@cyclecount_bp.post("/cyclecount/escalations/start")
def cc_escalation_start():
    """Who is counting a recount now: set when they open it, cleared when they leave it without finishing."""
    body, err = _json_body()
    if err:
        return err
    me, err = _caller("escalate")
    if err:
        return err
    started = body.get("started", True) is not False
    con = db()
    try:
        n = con.execute("UPDATE escalation SET started_at=?, started_by_user_id=?, started_by_name=? WHERE id=? AND warehouse_id=? AND status='open'",
                        ((time.time(), me["id"], me["name"]) if started else (None, None, None)) + (int(body.get("id") or 0), int(_warehouse()))).rowcount
    finally:
        con.close()
    if not n:
        return jsonify(ok=False, error="That recount is no longer open"), 404
    return jsonify(ok=True)


@cyclecount_bp.get("/cyclecount/shortpicks")
def cc_shortpicks():
    c = _cfg()
    if not (c["metabase_url"] and c["metabase_key"]):
        return _not_configured("METABASE_URL / METABASE_API_KEY")
    if not c["shortpick_card"]:
        return _not_configured("CYCLECOUNT_SHORTPICK_CARD_ID")
    me, err = _caller("write", receiver=True)
    if err:
        return err
    try:
        rows = run_card_export(c["shortpick_card"], card_params(c["shortpick_tags"], {"warehouse_id": _warehouse()}))
    except Exception as e:  # noqa: BLE001
        log.warning("[cyclecount] shortpicks failed: %s", e)
        return jsonify(ok=False, error="short-pick list unavailable"), 503
    return jsonify(ok=True, rows=rows)


_co_cache: dict = {}   # ("inv"|"item", id) -> row


@cyclecount_bp.get("/cyclecount/inventory-company")
def cc_inventory_company():
    c = _cfg()
    if not (c["metabase_url"] and c["metabase_key"]):
        return _not_configured("METABASE_URL / METABASE_API_KEY")
    if not c["company_card"]:
        return _not_configured("CYCLECOUNT_COMPANY_CARD_ID")
    inv, item = request.args.get("inventory_id"), request.args.get("item_id")
    if not ((inv or "").isdigit() or (item or "").isdigit()):
        return jsonify(ok=False, error="inventory_id or item_id required"), 400
    key = ("item", item) if (item or "").isdigit() else ("inv", inv)
    if key not in _co_cache:
        vals = {"item_id": item} if key[0] == "item" else {"inventory_id": inv}
        try:
            rows = run_card(c["company_card"], card_params(c["company_tags"], vals))
        except Exception as e:  # noqa: BLE001
            log.warning("[cyclecount] company lookup failed: %s", e)
            return jsonify(ok=False, error="company lookup unavailable"), 503
        if not rows:
            return jsonify(ok=False, error="not found"), 404
        if len(_co_cache) > 20000:
            _co_cache.clear()
        _co_cache[key] = rows[0]
    r = _co_cache[key]
    return jsonify(ok=True, company_id=r.get("company_id"), company_code=r.get("company_code"))


@cyclecount_bp.post("/cyclecount/audit")
def cc_audit():
    body, err = _json_body()
    if err:
        return err
    body["received_at"] = time.time()
    body["remote_addr"] = request.remote_addr
    _append(AUDIT_LOG, body)
    return jsonify(ok=True)


@cyclecount_bp.get("/cyclecount/health")
def cc_health():
    c = _cfg()
    return jsonify(ok=True, configured={
        "metabase": bool(c["metabase_url"] and c["metabase_key"]),
        "universe_card": c["universe_card"] or None, "universe_tags": c["universe_tags"],
        "company_card": c["company_card"] or None, "company_tags": c["company_tags"],
        "shortpick_card": c["shortpick_card"] or None,
        "db": c["db"], "db_exists": os.path.exists(c["db"]), "receiver_role": c["receiver_role"],
    }, cached_warehouses=sorted(_uni_cache.keys()))
