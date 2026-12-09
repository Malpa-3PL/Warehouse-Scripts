"""Offline tests for cyclecount_route.py - no Metabase or Canary7 calls.

    cd proxy && python -m pytest -q test_cyclecount_route.py
"""

import os
import sys

import pytest
from flask import Flask

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cyclecount_route as cr  # noqa: E402

TOKEN_R = "R" * 40   # a Receiver
TOKEN_P = "P" * 40   # a picker
USERS = {
    TOKEN_R: {"id": 7, "name": "Sam", "username": "sam@x", "roles": [{"id": 11, "name": "Receiver"}]},
    TOKEN_P: {"id": 8, "name": "Alex", "username": "alex@x", "roles": [{"id": 15, "name": "PickPack Level 1"}]},
}


@pytest.fixture()
def app(monkeypatch, tmp_path):
    for k in list(os.environ):
        if k.startswith(("CYCLECOUNT_", "METABASE_")):
            monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("CYCLECOUNT_DB", str(tmp_path / "cc.sqlite"))
    monkeypatch.setattr(cr, "AUDIT_LOG", str(tmp_path / "audit.ndjson"))
    cr._uni_cache.clear(); cr._auth_cache.clear(); cr._rate.clear(); cr._co_cache.clear()
    real = cr.who_is
    monkeypatch.setattr(cr, "who_is", lambda token, wh, probe=None, now=None: real(token, wh, probe=lambda: USERS.get(token), now=now))
    a = Flask(__name__)
    a.register_blueprint(cr.cyclecount_bp)
    return a


def H(token):
    return {"Authorization": "Bearer " + token, "x-warehouse-id": "10"}


def test_state_needs_a_session(app):
    c = app.test_client()
    assert c.get("/cyclecount/state").status_code == 401
    r = c.get("/cyclecount/state", headers=H(TOKEN_P)).get_json()
    assert r["ok"] and r["receiver"] is False and r["captain"] is None and r["me"]["id"] == 8
    assert c.get("/cyclecount/state", headers=H(TOKEN_R)).get_json()["receiver"] is True


def test_refusal_names_the_user_and_rechecks_a_cached_session(app, monkeypatch):
    c = app.test_client()
    r = c.post("/cyclecount/captain", json={"user_id": 9, "name": "Jo"}, headers=H(TOKEN_P))
    body = r.get_json()
    assert r.status_code == 403 and "Alex" in body["error"] and body["role_ids"] == [15] and body["user_id"] == 8
    # Alex is made a Receiver in Canary7: the cached answer is not trusted for a refusal.
    monkeypatch.setitem(USERS, TOKEN_P, dict(USERS[TOKEN_P], roles=[{"id": 15}, {"id": 11}]))
    assert c.post("/cyclecount/captain", json={"user_id": 9, "name": "Jo"}, headers=H(TOKEN_P)).status_code == 200


def test_captain_is_receiver_only_and_logged(app):
    c = app.test_client()
    assert c.post("/cyclecount/captain", json={"user_id": 8, "name": "Alex"}, headers=H(TOKEN_P)).status_code == 403
    r = c.post("/cyclecount/captain", json={"user_id": 8, "name": "Alex"}, headers=H(TOKEN_R)).get_json()
    assert r["captain"]["user_id"] == 8 and r["captain"]["by_name"] == "Sam"
    c.post("/cyclecount/captain", json={"user_id": 9, "name": "Jo"}, headers=H(TOKEN_R))
    con = cr.db()
    assert [tuple(row) for row in con.execute("SELECT user_id, scope FROM captain_log ORDER BY id")] == [
        (8, '{"aisles": [], "clients": [], "rules": []}'), (9, '{"aisles": [], "clients": [], "rules": []}'), (8, "removed")]
    assert con.execute("SELECT COUNT(*) FROM captain").fetchone()[0] == 1   # one per warehouse
    con.close()


def test_several_captains_with_aisles_and_clients(app):
    c = app.test_client()
    jo = {"user_id": 9, "name": "Jo", "aisles": ["A14", "A15", "A14", ""], "clients": [{"company_id": 46, "company_code": "MA-TRL"}]}
    alex = {"user_id": 8, "name": "Alex"}
    assert c.post("/cyclecount/captains", json={"captains": [jo, alex]}, headers=H(TOKEN_P)).status_code == 403
    st = c.post("/cyclecount/captains", json={"captains": [jo, alex]}, headers=H(TOKEN_R)).get_json()
    assert [x["user_id"] for x in st["captains"]] == [9, 8]
    assert st["captains"][0]["aisles"] == ["A14", "A15"] and st["captains"][0]["clients"][0]["company_id"] == 46
    assert st["captain"]["user_id"] == 8                       # 1.6.0 devices: the one that takes everything
    st = c.get("/cyclecount/state", headers=H(TOKEN_P)).get_json()
    assert len(st["captains"]) == 2
    # unchanged captains are not logged again; removing one is
    c.post("/cyclecount/captains", json={"captains": [jo]}, headers=H(TOKEN_R))
    con = cr.db()
    log = [(r[0], r[1]) for r in con.execute("SELECT user_id, scope FROM captain_log ORDER BY id")]
    con.close()
    assert [u for u, _ in log] == [9, 8, 8] and log[-1][1] == "removed"
    st = c.get("/cyclecount/state", headers=H(TOKEN_P)).get_json()
    assert st["captain"]["user_id"] == 9                       # no catch-all left: the first
    # the old route makes that user the only captain, keeping their aisles
    st = c.post("/cyclecount/captain", json={"user_id": 9, "name": "Jo"}, headers=H(TOKEN_R)).get_json()
    assert [x["user_id"] for x in st["captains"]] == [9] and st["captains"][0]["aisles"] == ["A14", "A15"]
    assert c.post("/cyclecount/captains", json={"captains": [{"user_id": "x"}]}, headers=H(TOKEN_R)).status_code == 400
    assert c.post("/cyclecount/captains", json={"captains": []}, headers=H(TOKEN_R)).get_json()["captains"] == []
    assert c.get("/cyclecount/state", headers=H(TOKEN_P)).get_json()["captain"] is None


def test_captain_rules_are_kept_cleaned(app):
    c = app.test_client()
    good = {"id": "b1", "field": "aisle", "op": "is any of", "value": ["A14", 7], "join": "AND", "open": 1, "close": 9}
    junk = [{"field": "qty", "op": ">", "value": 5}, {"field": "aisle", "op": "drop table"}, "x"]
    st = c.post("/cyclecount/captains", json={"captains": [{"user_id": 9, "name": "Jo", "rules": [good] + junk}]}, headers=H(TOKEN_R)).get_json()
    assert st["captains"][0]["rules"] == [dict(good, close=5)]
    assert st["captain"]["user_id"] == 9                       # has rules, so not a catch-all: the first
    st = c.post("/cyclecount/captain", json={"user_id": 9, "name": "Jo"}, headers=H(TOKEN_R)).get_json()
    assert st["captains"][0]["rules"][0]["value"] == ["A14", 7]   # the old route keeps them


def test_captain_set_before_several_reads_as_one(app):
    con = cr.db()
    con.execute("INSERT INTO captain (warehouse_id, user_id, name, since, by_user_id, by_name) VALUES (10, 182, 'Zaynne', 1, 182, 'Zaynne')")
    con.close()
    st = app.test_client().get("/cyclecount/state", headers=H(TOKEN_P)).get_json()
    assert st["captains"] == [{"user_id": 182, "name": "Zaynne", "since": 1, "by_name": "Zaynne", "aisles": [], "clients": [], "rules": []}]


def test_client_fully_counted_round_trip(app):
    c = app.test_client()
    r = c.post("/cyclecount/client", json={"company_id": 46, "company_code": "MA-TRL", "counted": True}, headers=H(TOKEN_R)).get_json()
    assert r["clients"][0]["counted"] == 1 and r["clients"][0]["counted_at"]
    r = c.post("/cyclecount/client", json={"company_id": 46, "company_code": "MA-TRL", "counted": False}, headers=H(TOKEN_R)).get_json()
    assert r["clients"][0]["counted"] == 0
    assert c.post("/cyclecount/client", json={"company_id": "x"}, headers=H(TOKEN_R)).status_code == 400
    assert c.post("/cyclecount/client", json={"company_id": 46, "counted": True}, headers=H(TOKEN_P)).status_code == 403


def test_recipe_save_is_optimistic(app):
    c = app.test_client()
    steps = [{"id": "s1", "name": "Pick faces", "blocks": []}]
    r = c.post("/cyclecount/recipes/save", json={"name": "Weekly", "steps": steps}, headers=H(TOKEN_R)).get_json()
    rid = r["id"]
    assert r["version"] == 1 and r["recipes"][0]["steps"] == steps
    r = c.post("/cyclecount/recipes/save", json={"id": rid, "version": 1, "name": "Weekly", "steps": steps}, headers=H(TOKEN_R))
    assert r.get_json()["version"] == 2
    r = c.post("/cyclecount/recipes/save", json={"id": rid, "version": 1, "name": "Weekly", "steps": steps}, headers=H(TOKEN_R))
    assert r.status_code == 409 and "Someone else saved" in r.get_json()["error"]
    assert c.post("/cyclecount/recipes/save", json={"name": "", "steps": steps}, headers=H(TOKEN_R)).status_code == 400
    assert c.post("/cyclecount/recipes/save", json={"name": "x", "steps": []}, headers=H(TOKEN_R)).status_code == 400
    r = c.post("/cyclecount/recipes/delete", json={"id": rid, "version": 2}, headers=H(TOKEN_R)).get_json()
    assert r["recipes"] == []
    con = cr.db()
    assert con.execute("SELECT COUNT(*) FROM recipe_version WHERE recipe_id=?", (rid,)).fetchone()[0] == 3
    con.close()


def test_escalation_lifecycle(app):
    c = app.test_client()
    body = {"plan_id": 4130, "job_id": 2213643, "location_id": 77884, "profile_id": 12, "location_code": "A0-B07-S32",
            "items": [{"item_code": "MC210", "counts": [2, 2], "stock": 1}], "captain_user_id": 9, "captain_name": "Jo"}
    eid = c.post("/cyclecount/escalations", json=body, headers=H(TOKEN_P)).get_json()["id"]
    # the same open job again updates, never duplicates
    assert c.post("/cyclecount/escalations", json=body, headers=H(TOKEN_P)).get_json()["id"] == eid
    q = c.get("/cyclecount/queue?user_id=9", headers=H(TOKEN_P)).get_json()["rows"]
    assert len(q) == 1 and q[0]["items"][0]["counts"] == [2, 2] and q[0]["profile_id"] == 12
    r = c.post("/cyclecount/escalations/resolve", json={"id": eid, "outcome": "reconcile"}, headers=H(TOKEN_P))
    assert r.get_json()["status"] == "reconcile"
    assert c.get("/cyclecount/queue?user_id=9", headers=H(TOKEN_P)).get_json()["rows"] == []
    assert len(c.get("/cyclecount/escalations?status=reconcile", headers=H(TOKEN_R)).get_json()["rows"]) == 1
    assert c.post("/cyclecount/escalations/resolve", json={"id": eid, "outcome": "reconciled"}, headers=H(TOKEN_R)).get_json()["status"] == "closed"
    assert c.post("/cyclecount/escalations/resolve", json={"id": eid, "outcome": "reconciled"}, headers=H(TOKEN_R)).status_code == 404
    assert c.post("/cyclecount/escalations/resolve", json={"id": eid, "outcome": "nope"}, headers=H(TOKEN_R)).status_code == 400
    # the captain's count agreed with nobody: back to the team
    eid = c.post("/cyclecount/escalations", json=dict(body, job_id=2213644), headers=H(TOKEN_P)).get_json()["id"]
    assert c.post("/cyclecount/escalations/resolve", json={"id": eid, "outcome": "requeued"}, headers=H(TOKEN_P)).get_json()["status"] == "closed"


def test_recount_records_who_is_counting(app, tmp_path):
    import sqlite3
    # a database from before the columns existed keeps its rows and gains them
    old = sqlite3.connect(str(tmp_path / "cc.sqlite"))
    old.execute("CREATE TABLE escalation (id INTEGER PRIMARY KEY AUTOINCREMENT, warehouse_id INTEGER, plan_id INTEGER, job_id INTEGER, "
                "job_instruction_id INTEGER, profile_id INTEGER, location_id INTEGER, location_code TEXT, items TEXT, captain_user_id INTEGER, "
                "captain_name TEXT, status TEXT NOT NULL DEFAULT 'open', outcome TEXT, note TEXT, created_at REAL, by_user_id INTEGER, by_name TEXT, "
                "resolved_at REAL, resolved_by_user_id INTEGER, resolved_by_name TEXT)")
    old.execute("INSERT INTO escalation (warehouse_id, plan_id, job_id, location_id, status) VALUES (10, 1, 2, 3, 'open')")
    old.commit(); old.close()
    c = app.test_client()
    rows = c.get("/cyclecount/escalations", headers=H(TOKEN_R)).get_json()["rows"]
    assert len(rows) == 1 and rows[0]["started_by_name"] is None
    eid = rows[0]["id"]
    assert c.post("/cyclecount/escalations/start", json={"id": eid, "started": True}, headers=H(TOKEN_P)).get_json()["ok"]
    r = c.get("/cyclecount/escalations", headers=H(TOKEN_R)).get_json()["rows"][0]
    assert r["started_by_name"] == "Alex" and r["started_by_user_id"] == 8 and r["started_at"]
    c.post("/cyclecount/escalations/start", json={"id": eid, "started": False}, headers=H(TOKEN_P))
    assert c.get("/cyclecount/escalations", headers=H(TOKEN_R)).get_json()["rows"][0]["started_by_name"] is None
    c.post("/cyclecount/escalations/resolve", json={"id": eid, "outcome": "matched"}, headers=H(TOKEN_P))
    assert c.post("/cyclecount/escalations/start", json={"id": eid}, headers=H(TOKEN_P)).status_code == 404


def test_runs_list_the_plans_they_made(app):
    c = app.test_client()
    assert c.get("/cyclecount/runs").status_code == 401
    body = {"recipe_id": 3, "recipe_version": 2, "plans": [{"plan_id": 4136, "plan_no": "CC4136", "included": 15}], "locations": 15, "by_profile": {"10": 7}}
    assert c.post("/cyclecount/runs", json=body, headers=H(TOKEN_P)).status_code == 403   # a run is a Receiver's
    assert c.post("/cyclecount/runs", json=body, headers=H(TOKEN_R)).get_json()["ok"]
    rows = c.get("/cyclecount/runs?days=30", headers=H(TOKEN_P)).get_json()["rows"]   # anyone signed in can read them
    assert len(rows) == 1 and rows[0]["plans"][0]["plan_id"] == 4136 and rows[0]["by_name"] == "Sam"
    assert c.get("/cyclecount/runs?days=nope", headers=H(TOKEN_P)).get_json()["ok"]


def test_universe_unconfigured_then_receiver_only(app, monkeypatch):
    c = app.test_client()
    assert "METABASE" in c.get("/cyclecount/universe", headers=H(TOKEN_R)).get_json()["not_configured"]
    monkeypatch.setenv("METABASE_URL", "https://mb"); monkeypatch.setenv("METABASE_API_KEY", "k")
    assert c.get("/cyclecount/universe", headers=H(TOKEN_R)).get_json()["not_configured"] == "CYCLECOUNT_UNIVERSE_CARD_ID"
    monkeypatch.setenv("CYCLECOUNT_UNIVERSE_CARD_ID", "1200")
    monkeypatch.setattr(cr, "run_card_export", lambda card, params: [{"inventory_id": 1, "location_code": "A1"}, {"inventory_id": 2, "location_code": "A2"}])
    assert c.get("/cyclecount/universe", headers=H(TOKEN_P)).status_code == 403
    r = c.get("/cyclecount/universe", headers=H(TOKEN_R)).get_json()
    assert r["cols"] == ["inventory_id", "location_code"] and r["rows"] == [[1, "A1"], [2, "A2"]] and r["stale"] is False


def test_universe_serves_last_good_answer_when_metabase_fails():
    calls = {"n": 0}

    def ok():
        calls["n"] += 1
        return [{"a": 1}]

    def boom():
        raise RuntimeError("down")

    cr._uni_cache.clear()
    cols, rows, at, stale = cr.get_universe("10", now=1000, fetch=ok)
    assert rows == [[1]] and not stale
    cols, rows, at, stale = cr.get_universe("10", now=1000 + cr.UNIVERSE_TTL + 1, fetch=boom)
    assert rows == [[1]] and stale
    cols, rows, at, stale = cr.get_universe("10", now=1000 + cr.STALE_MAX + 1, fetch=boom)
    assert rows is None


def test_card_params_only_declared_tags():
    assert cr.card_params(["inventory_id", "item_id"], {"inventory_id": "", "item_id": 5}) == [
        {"type": "category", "target": ["variable", ["template-tag", "item_id"]], "value": "5"}]


def test_inventory_company_cached(app, monkeypatch):
    monkeypatch.setenv("METABASE_URL", "https://mb"); monkeypatch.setenv("METABASE_API_KEY", "k")
    monkeypatch.setenv("CYCLECOUNT_COMPANY_CARD_ID", "1201")
    seen = []
    monkeypatch.setattr(cr, "run_card", lambda card, params: seen.append(params) or [{"company_id": 46, "company_code": "MA-TRL"}])
    c = app.test_client()
    assert c.get("/cyclecount/inventory-company?inventory_id=2249789").get_json()["company_id"] == 46
    c.get("/cyclecount/inventory-company?inventory_id=2249789")
    assert len(seen) == 1
    assert c.get("/cyclecount/inventory-company").status_code == 400


def test_who_is_caches_and_reads_roles():
    cr._auth_cache.clear()
    n = {"c": 0}

    def probe():
        n["c"] += 1
        return USERS[TOKEN_R]
    me = cr.who_is(TOKEN_R, "10", probe=probe, now=0)
    assert me["role_ids"] == [11]
    cr.who_is(TOKEN_R, "10", probe=probe, now=10)
    assert n["c"] == 1
    cr.who_is(TOKEN_R, "10", probe=probe, now=cr.AUTH_TTL + 1)
    assert n["c"] == 2
    assert cr.who_is("short", "10", probe=probe) is None


def test_shortpicks_receiver_only(app, monkeypatch):
    monkeypatch.setenv("METABASE_URL", "https://mb"); monkeypatch.setenv("METABASE_API_KEY", "k")
    c = app.test_client()
    assert c.get("/cyclecount/shortpicks", headers=H(TOKEN_R)).get_json()["not_configured"] == "CYCLECOUNT_SHORTPICK_CARD_ID"
    monkeypatch.setenv("CYCLECOUNT_SHORTPICK_CARD_ID", "1202")
    monkeypatch.setattr(cr, "run_card_export", lambda card, params: [{"plan_id": 4000, "job_id": None}])
    assert c.get("/cyclecount/shortpicks", headers=H(TOKEN_P)).status_code == 403
    assert c.get("/cyclecount/shortpicks", headers=H(TOKEN_R)).get_json()["rows"] == [{"plan_id": 4000, "job_id": None}]
