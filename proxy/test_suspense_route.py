"""Offline tests for suspense_route.py - no Metabase, Zendesk, Slack or Canary7 calls.

    cd proxy && python -m pytest -q test_suspense_route.py
"""

import json
import os
import sys
import time

import pytest
from flask import Flask

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import suspense_route as sr  # noqa: E402

CARD_BODY = {"data": {"cols": [{"name": "inventory_id"}, {"name": "location_code"}, {"name": "suspended_quantity"}],
                      "rows": [[11, "A1-B01-S11", 3], [12, "A1-B02-S11", 0]]}}


@pytest.fixture()
def app(monkeypatch, tmp_path):
    for k in list(os.environ):
        if k.startswith(("SUSPENSE_", "ZENDESK_", "METABASE_", "SLACK_")):
            monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(sr, "AUDIT_LOG", str(tmp_path / "audit.ndjson"))
    monkeypatch.setattr(sr, "TICKET_LEDGER", str(tmp_path / "tickets.ndjson"))
    sr._list_cache.clear(); sr._auth_cache.clear(); sr._rate.clear()
    sr._req_cache.update(at=0.0, map={})
    a = Flask(__name__)
    a.register_blueprint(sr.suspense_bp)
    return a


def configure(monkeypatch, **kw):
    base = {"METABASE_URL": "https://mb", "METABASE_API_KEY": "k", "SUSPENSE_LIST_CARD_ID": "900", "SUSPENSE_ORDERS_CARD_ID": "901",
            "SUSPENSE_ZENDESK_REQUESTERS_CARD_ID": ""}   # card off unless a test turns it on
    base.update(kw)
    for k, v in base.items():
        monkeypatch.setenv(k, v)


def test_unconfigured_routes_say_what_is_missing(app):
    c = app.test_client()
    r = c.get("/suspense/list?warehouse_id=10")
    assert r.status_code == 503 and "METABASE" in r.get_json()["not_configured"]
    r = c.post("/suspense/training", json={})
    assert r.status_code == 503 and r.get_json()["not_configured"] == "SUSPENSE_SLACK_BOT_TOKEN"
    r = c.post("/suspense/ticket", json={})
    assert r.status_code == 503 and r.get_json()["not_configured"] == "ZENDESK_EMAIL"


def test_card_params_only_declared_tags_and_skips_blank():
    p = sr.card_params(["item_id", "company_id"], {"item_id": 5, "company_id": "", "location_id": 9})
    assert p == [{"type": "category", "target": ["variable", ["template-tag", "item_id"]], "value": "5"}]


def test_rows_as_dicts_by_name():
    assert sr.rows_as_dicts(CARD_BODY)[0] == {"inventory_id": 11, "location_code": "A1-B01-S11", "suspended_quantity": 3}
    with pytest.raises(ValueError):
        sr.rows_as_dicts({"data": {}})


def test_list_and_count(app, monkeypatch):
    configure(monkeypatch)
    calls = []
    monkeypatch.setattr(sr, "run_card", lambda card, params: calls.append((card, params)) or sr.rows_as_dicts(CARD_BODY))
    c = app.test_client()
    j = c.get("/suspense/list?warehouse_id=10").get_json()
    assert j["ok"] and len(j["rows"]) == 2
    assert calls[0][0] == "900" and calls[0][1][0]["value"] == "10"
    # count only rows still suspended, and comes from the cache (no second card run)
    assert c.get("/suspense/count?warehouse_id=10").get_json()["count"] == 1
    assert len(calls) == 1


def test_list_serves_last_good_answer_when_metabase_fails(monkeypatch):
    configure(monkeypatch)
    sr._list_cache.clear()
    rows, _, stale = sr.get_list("10", now=1000, fetch=lambda: [{"a": 1}])
    assert rows == [{"a": 1}] and not stale

    def boom():
        raise RuntimeError("down")
    rows, _, stale = sr.get_list("10", now=1000 + sr.LIST_TTL + 1, fetch=boom)
    assert rows == [{"a": 1}] and stale
    rows, _, stale = sr.get_list("10", now=1000 + sr.STALE_MAX + 1, fetch=boom)
    assert rows is None


def test_orders_validates_and_passes_tags(app, monkeypatch):
    configure(monkeypatch)
    seen = {}
    monkeypatch.setattr(sr, "run_card", lambda card, params: seen.update(card=card, params=params) or [{"shipment_number": "S1"}])
    c = app.test_client()
    assert c.get("/suspense/orders?item_id=abc").status_code == 400
    assert c.get("/suspense/orders?company_id=1").status_code == 400
    j = c.get("/suspense/orders?item_id=7&location_id=8&inventory_id=11&company_id=46").get_json()
    assert j["rows"] == [{"shipment_number": "S1"}]
    # default tags: allocated means allocated to THIS inventory record; location_id is not sent
    assert [p["target"][1][1] for p in seen["params"]] == ["item_id", "inventory_id", "company_id"]
    assert [p["value"] for p in seen["params"]] == ["7", "11", "46"]


def test_verify_operator_accepts_display_name_or_login(monkeypatch):
    """localStorage 'username' on the handheld is the DISPLAY NAME; the login can differ."""
    users = [{"id": 182, "name": "Zaynne Varcoe", "username": "zaynne@malpa3pl.com.au"},
             {"id": 465, "name": "Training6", "username": "Training6"}]
    seen = []

    class R:
        def __init__(self, code, body): self.status_code, self._b = code, body
        def json(self): return self._b

    def get(url, params=None, headers=None, timeout=None):
        field = "username" if "username" in params else "name"
        seen.append((field, headers["Authorization"]))
        if headers["Authorization"].endswith("dead" * 8):
            return R(401, {"message": "Unauthorized"})
        return R(200, [u for u in users if u[field] == params[field]])
    monkeypatch.setattr(sr.requests, "get", get)
    sr._auth_cache.clear()
    assert sr.verify_operator("a" * 30, "Zaynne Varcoe", "10")          # display name: login miss, name hit
    assert [f for f, _ in seen] == ["username", "name"]
    seen.clear()
    assert sr.verify_operator("b" * 30, "Training6", "10")              # login hit, name never asked
    assert [f for f, _ in seen] == ["username"]
    seen.clear()
    assert not sr.verify_operator("dead" * 8, "Zaynne Varcoe", "10")    # dead token: refused, one call
    assert len(seen) == 1
    assert not sr.verify_operator("c" * 30, "Somebody Else", "10")      # no such user


def test_verify_operator_caches_and_refuses_bad():
    sr._auth_cache.clear()
    n = {"c": 0}

    def probe():
        n["c"] += 1
        return True
    assert sr.verify_operator("x" * 30, "jude", "10", probe=probe)
    assert sr.verify_operator("x" * 30, "jude", "10", probe=probe)
    assert n["c"] == 1
    assert not sr.verify_operator("short", "jude", "10", probe=probe)
    assert not sr.verify_operator("y" * 30, "", "10", probe=probe)
    assert not sr.verify_operator("z" * 30, "jude", "10", probe=lambda: False)


def test_rate_limit():
    sr._rate.clear()
    limit, window = sr.RATE["training"]
    assert all(sr.rate_ok("training", "u", now=100) for _ in range(limit))
    assert not sr.rate_ok("training", "u", now=100)
    assert sr.rate_ok("training", "u", now=100 + window + 1)


def test_training_posts_to_slack_as_the_checked_user(app, monkeypatch):
    configure(monkeypatch, SUSPENSE_SLACK_BOT_TOKEN="xoxb-1", SUSPENSE_SLACK_CHANNEL="C123")
    monkeypatch.setattr(sr, "verify_operator", lambda t, u, w, probe=None: u == "jude")
    sent = {}

    class Resp:
        def json(self):
            return {"ok": True, "ts": "1.2"}
    monkeypatch.setattr(sr.requests, "post", lambda url, **kw: sent.update(url=url, **kw) or Resp())
    c = app.test_client()
    body = {"location_code": "A1-B01-S11", "item_code": "SKU1", "short_picked_by": "sam", "reported_by": "forged", "comment": "was behind"}
    assert c.post("/suspense/training", json=body, headers={"x-malpa-user": "nobody", "Authorization": "Bearer " + "t" * 30}).status_code == 401
    r = c.post("/suspense/training", json=body, headers={"x-malpa-user": "jude", "Authorization": "Bearer " + "t" * 30})
    assert r.get_json() == {"ok": True, "ts": "1.2"}
    assert sent["json"]["channel"] == "C123"
    flat = json.dumps(sent["json"])
    assert "sam" in flat and "jude" in flat and "forged" not in flat and "was behind" in flat


def test_training_reports_slack_refusal(app, monkeypatch):
    configure(monkeypatch, SUSPENSE_SLACK_BOT_TOKEN="xoxb-1", SUSPENSE_SLACK_CHANNEL="C123")
    monkeypatch.setattr(sr, "verify_operator", lambda *a, **k: True)

    class Resp:
        def json(self):
            return {"ok": False, "error": "not_in_channel"}
    monkeypatch.setattr(sr.requests, "post", lambda url, **kw: Resp())
    r = app.test_client().post("/suspense/training", json={}, headers={"x-malpa-user": "jude"})
    assert r.status_code == 502 and "not_in_channel" in r.get_json()["error"]


def test_build_ticket_from_macro():
    macro = {"ticket": {"id": 1, "status": "pending", "tags": ["backorder"], "subject": None,
                        "comment": {"body": "Hi, order {order_number} ({item_code}) moved to back order.", "public": True}}}
    t = sr.build_ticket(macro, {"organization_id": 9, "requester_email": "c@x"}, {"order_number": "S1", "item_code": "SKU1"})
    assert t["comment"]["body"] == "Hi, order S1 (SKU1) moved to back order."
    assert t["subject"] == "Insufficient stock - order S1 moved to back order"
    assert t["status"] == "pending" and "id" not in t
    assert t["tags"] == ["backorder", "malpa_suspense"]
    assert t["organization_id"] == 9 and t["requester"] == {"email": "c@x"}


# The real macro 23456101811481 as GET /macros/{id}/apply returned it (1 Dec 2026), trimmed.
REAL_MACRO = {"ticket": {
    "subject": "Order {{ticket.ticket_field_20404017733913}} Inventory Issue", "status": "pending",
    "custom_fields": [{"id": 19513272295705, "value": "inventory_error"}],
    "fields": [{"id": 19513272295705, "value": "inventory_error"}],
    "comment": {"public": True,
                "html_body": "<p>Hi {{ticket.requester.first_name}}​,</p><p>&nbsp;</p><p>Unfortunately there has been an inventory error.</p>"
                             "<p>&nbsp;</p><p>Order: {{ticket.ticket_field_20404017733913}} &nbsp;</p><p>SKU:</p><p>&nbsp;</p><p>The error has been corrected.</p>",
                "body": "Hi {{ticket.requester.first_name}},\n\nOrder: {{ticket.ticket_field_20404017733913}}\nSKU:\n\nThe error has been corrected."}}}


def test_ticket_fills_order_and_sku_and_is_sent_by_the_api_agent():
    t = sr.build_ticket(REAL_MACRO, {"requester_id": 77, "organization_id": 9},
                        {"order_number": "S1, S2", "item_code": "WBT-001"}, author_id=5049, order_field="20404017733913")
    h, b = t["comment"]["html_body"], t["comment"]["body"]
    assert "<p>Order: S1, S2 &nbsp;</p>" in h and "<p>SKU: WBT-001</p>" in h          # both lines filled
    assert "Order: S1, S2\nSKU: WBT-001\n" in b
    assert "{{ticket.ticket_field_" not in h + b + t["subject"]
    assert t["subject"] == "Order S1, S2 Inventory Issue"
    assert {"id": 20404017733913, "value": "S1, S2"} in t["custom_fields"]                 # field set too
    assert {"id": 19513272295705, "value": "inventory_error"} in t["custom_fields"]        # macro's own field kept
    assert t["comment"]["author_id"] == 5049 and t["submitter_id"] == 5049 and t["assignee_id"] == 5049   # NOT the requester
    assert t["requester_id"] == 77 and t["organization_id"] == 9
    assert "{{ticket.requester.first_name}}" in h                                           # Zendesk's own placeholder left alone


def test_fill_sku_only_once_and_never_over_existing_text():
    assert sr.fill_sku("<p>SKU:</p><p>SKU:</p>", "A&B", True) == "<p>SKU: A&amp;B</p><p>SKU:</p>"
    assert sr.fill_sku("<p>SKU: already</p>", "X", True) == "<p>SKU: already</p>"


def test_one_ticket_per_send_and_deduped(app, monkeypatch, tmp_path):
    req = tmp_path / "req.json"
    req.write_text(json.dumps({"46": {"requester_id": 77}}))
    configure(monkeypatch, ZENDESK_EMAIL="a@b", ZENDESK_API_TOKEN="t", SUSPENSE_ZENDESK_MACRO_ID="5", SUSPENSE_ZENDESK_REQUESTERS=str(req))
    monkeypatch.setattr(sr, "verify_operator", lambda *a, **k: True)
    sr._me_cache.clear()
    created = []

    def zd(method, path, **kw):
        if path.startswith("macros/"):
            return {"result": {"ticket": {"comment": {"body": "Order {order_number}"}}}}
        if path == "users/me.json":
            return {"user": {"id": 5049, "name": "Inventory Management"}}
        created.append(kw["json"]["ticket"])
        return {"ticket": {"id": 1000 + len(created)}}
    monkeypatch.setattr(sr, "_zd", zd)
    c = app.test_client()
    body = {"company_id": 46, "inventory_id": 11, "item_code": "SKU1", "orders": [{"shipment_number": "S1"}, {"shipment_number": "S2"}]}
    j = c.post("/suspense/ticket", json=body, headers={"x-malpa-user": "jude"}).get_json()
    assert j["ok"] and len(created) == 1                                                 # ONE ticket for both orders
    assert [t["id"] for t in j["tickets"]] == [1001, 1001]
    assert created[0]["requester_id"] == 77 and created[0]["comment"]["body"] == "Order S1, S2"
    assert created[0]["comment"]["author_id"] == 5049 and created[0]["submitter_id"] == 5049
    j = c.post("/suspense/ticket", json=body, headers={"x-malpa-user": "jude"}).get_json()
    assert [t["existing"] for t in j["tickets"]] == [True, True] and len(created) == 1
    body["orders"].append({"shipment_number": "S3"})                                      # only the new one is ticketed
    j = c.post("/suspense/ticket", json=body, headers={"x-malpa-user": "jude"}).get_json()
    assert len(created) == 2 and created[1]["comment"]["body"] == "Order S3"


def test_ticket_needs_a_requester_for_the_company(app, monkeypatch, tmp_path):
    configure(monkeypatch, ZENDESK_EMAIL="a@b", ZENDESK_API_TOKEN="t", SUSPENSE_ZENDESK_MACRO_ID="5",
              SUSPENSE_ZENDESK_REQUESTERS=str(tmp_path / "missing.json"))
    monkeypatch.setattr(sr, "verify_operator", lambda *a, **k: True)
    r = app.test_client().post("/suspense/ticket", json={"company_id": 46, "orders": [{"shipment_number": "S1"}]}, headers={"x-malpa-user": "j"})
    assert r.status_code == 422 and "company 46" in r.get_json()["error"]


def test_requesters_come_from_the_retool_card(app, monkeypatch, tmp_path):
    configure(monkeypatch, SUSPENSE_ZENDESK_REQUESTERS_CARD_ID="1163", SUSPENSE_ZENDESK_REQUESTERS=str(tmp_path / "none.json"))
    calls = []
    rows = [{"company_id": 82, "organization_id": "19816989127193", "requester_id": "20355690030361", "organization_name": "Rainkoat"},
            {"company_id": 5, "organization_id": "1", "requester_id": "9999"},          # sentinel - dropped
            {"company_id": 6, "organization_id": "1", "requester_id": ""}]              # blank - dropped
    monkeypatch.setattr(sr, "run_card", lambda card, params: calls.append(card) or rows)
    m = sr.requester_map(now=1000.0)
    assert calls == ["1163"] and set(m) == {"82"}
    assert m["82"]["requester_id"] == 20355690030361 and m["82"]["organization_id"] == 19816989127193
    sr.requester_map(now=1000.0 + 60)
    assert calls == ["1163"]                                   # cached for 10 minutes
    monkeypatch.setattr(sr, "run_card", lambda card, params: (_ for _ in ()).throw(RuntimeError("down")))
    assert "82" in sr.requester_map(now=1000.0 + sr.REQUESTERS_TTL + 1)   # last good map on failure


def test_requester_file_overrides_the_card(app, monkeypatch, tmp_path):
    req = tmp_path / "req.json"
    req.write_text(json.dumps({"82": {"requester_id": 5}}))
    configure(monkeypatch, SUSPENSE_ZENDESK_REQUESTERS_CARD_ID="1163", SUSPENSE_ZENDESK_REQUESTERS=str(req))
    monkeypatch.setattr(sr, "run_card", lambda card, params: [{"company_id": 82, "organization_id": "7", "requester_id": "8"},
                                                               {"company_id": 97, "organization_id": "9", "requester_id": "10"}])
    m = sr.requester_map(now=5000.0)
    assert m["82"] == {"requester_id": 5} and m["97"]["requester_id"] == 10


def test_recent_ticket_window(monkeypatch, tmp_path):
    led = tmp_path / "l.ndjson"
    monkeypatch.setattr(sr, "TICKET_LEDGER", str(led))
    now = time.time()
    led.write_text(json.dumps({"at": now - 10, "inventory_id": 11, "shipment_number": "S1", "ticket_id": 5}) + "\n")
    assert sr.recent_ticket(11, "S1", now=now) == 5
    assert sr.recent_ticket(12, "S1", now=now) is None
    assert sr.recent_ticket(11, "S1", now=now + sr.TICKET_DEDUPE_S + 60) is None
