"""Offline tests for receivallog_route.py - no Postgres, Canary7 or Zendesk calls.

    cd canary7-proxy && python -m pytest -q test_receivallog_route.py
"""

import os
import sys

import pytest
from flask import Flask

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import receivallog_route as rl  # noqa: E402

TOKEN = "T" * 40
USERS = {TOKEN: {"id": 7, "name": "Sam Receiver", "username": "sam@x"}}


class FakeStore:
    """Behaves as PgStore does: upsert on (lower(receipt), upper(client)), a save never clears
    a ticket the row already has."""

    def __init__(self):
        self.rows = {}
        self.next_id = 1
        self.calls = []

    @staticmethod
    def _k(r, c):
        return (str(r).lower(), str(c or "").upper())

    def keys(self):
        return [{"receipt_num": v["receipt_num"], "company_code": v.get("company_code"),
                 "zd_ticket_id": v.get("zd_ticket_id")} for v in self.rows.values()]

    def get(self, r, c):
        if c is None:
            hits = [v for k, v in self.rows.items() if k[0] == r.lower()]
            return hits[-1] if hits else None
        return self.rows.get(self._k(r, c))

    def save(self, cols, by):
        self.calls.append(("save", cols, by))
        k = self._k(cols["receipt_num"], cols.get("company_code"))
        row = self.rows.get(k)
        if row is None:
            row = {"id": self.next_id, "bill_status": "review", "submitted_by": by, **cols}
            self.next_id += 1
        else:
            keep = row.get("zd_ticket_id")
            row = {**row, **{c: v for c, v in cols.items() if c not in ("receipt_num", "company_code")}}
            if not row.get("zd_ticket_id"):
                row["zd_ticket_id"] = keep
        row["updated_by"] = by
        self.rows[k] = row
        return {"id": row["id"], "bill_status": row["bill_status"]}

    def set_ticket(self, r, c, t, by):
        self.calls.append(("ticket", r, c, t, by))
        row = self.rows.get(self._k(r, c))
        if row is None or row.get("zd_ticket_id") == t:
            return 0
        row["zd_ticket_id"] = t
        return 1

    def ratecard(self):
        return ["company_code", "pallet_receival"], [["Ecoy", 12.0], ["Bprimal", None]]


@pytest.fixture()
def fake(monkeypatch):
    for k in list(os.environ):
        if k.startswith("RECEIVALLOG_"):
            monkeypatch.delenv(k, raising=False)
    rl._auth_cache.clear()
    rl._rate.clear()
    s = FakeStore()
    monkeypatch.setattr(rl, "store", lambda: s)
    real = rl.who_is
    monkeypatch.setattr(rl, "who_is", lambda token, wh, probe=None, now=None:
                        real(token, wh, probe=lambda: USERS.get(token), now=now))
    return s


@pytest.fixture()
def client(fake):
    a = Flask(__name__)
    a.register_blueprint(rl.receivallog_bp)
    return a.test_client()


H = {"Authorization": "Bearer " + TOKEN, "x-warehouse-id": "10"}


def rec(**over):
    base = {"receipt_num": "REC-1", "company_code": "Ecoy", "log_date": "2026-12-08", "pallet_qty": "6",
            "carton_receival": True, "receivers": [{"name": "Sam", "minutes": 30}], "extra_work": [],
            "discrepancies": [], "zd_ticket_id": None, "submitted_by": "whoever the browser says",
            "not_a_column": "dropped"}
    base.update(over)
    return base


def test_needs_a_canary7_session(client):
    assert client.post("/receivallog", json={"mode": "list"}).status_code == 401
    bad = {"Authorization": "Bearer " + "X" * 40}
    assert client.post("/receivallog", json={"mode": "list"}, headers=bad).status_code == 401


def test_unknown_mode_and_bad_body(client):
    assert client.post("/receivallog", json={"mode": "drop"}, headers=H).status_code == 400
    assert client.post("/receivallog", data="nope", headers=H).status_code == 400


def test_save_then_get_then_list(client, fake):
    r = client.post("/receivallog", json={"mode": "save", "record": rec()}, headers=H)
    assert r.status_code == 200 and r.get_json() == {"ok": True, "id": 1, "status": "review"}
    _, cols, by = fake.calls[0]
    # Who saved is what Canary7 says, not what the browser sent; unknown keys never reach SQL.
    assert by == "Sam Receiver"
    assert "submitted_by" not in cols and "not_a_column" not in cols
    assert cols["pallet_qty"] == 6 and cols["carton_receival"] is True and cols["log_date"] == "2026-12-08"

    got = client.post("/receivallog", json={"mode": "get", "receipt_num": "rec-1", "company_code": "ECOY"},
                      headers=H).get_json()
    assert got["record"]["receipt_num"] == "REC-1"
    none = client.post("/receivallog", json={"mode": "get", "receipt_num": "REC-9", "company_code": "Ecoy"},
                       headers=H).get_json()
    assert none == {"record": None}

    listed = client.post("/receivallog", json={"mode": "list"}, headers=H).get_json()
    assert listed == {"logged": [{"r": "REC-1", "c": "Ecoy"}], "billed": []}


def test_same_receipt_two_clients_are_two_logs(client, fake):
    client.post("/receivallog", json={"mode": "save", "record": rec()}, headers=H)
    client.post("/receivallog", json={"mode": "save", "record": rec(company_code="Bprimal")}, headers=H)
    client.post("/receivallog", json={"mode": "save", "record": rec(pallet_qty=7)}, headers=H)
    assert len(fake.rows) == 2
    assert fake.rows[("rec-1", "ECOY")]["pallet_qty"] == 7


def test_a_save_never_clears_a_ticket(client, fake):
    client.post("/receivallog", json={"mode": "save", "record": rec(zd_ticket_id="555")}, headers=H)
    client.post("/receivallog", json={"mode": "save", "record": rec(zd_ticket_id=None)}, headers=H)
    assert fake.rows[("rec-1", "ECOY")]["zd_ticket_id"] == "555"
    listed = client.post("/receivallog", json={"mode": "list"}, headers=H).get_json()
    assert listed["billed"] == [{"r": "REC-1", "c": "Ecoy"}]


@pytest.mark.parametrize("field,value,says", [
    ("pallet_qty", "six", "pallet_qty"),
    ("pallet_qty", 2.5, "whole number"),
    ("log_date", "8/12/2026", "log_date"),
    ("log_date", "2026-02-31", "real date"),
    ("carton_receival", "maybe", "carton_receival"),
    ("receivers", "Sam", "receivers"),
    ("start_time", "08:30", "start_time"),
])
def test_refuses_what_a_column_cannot_hold(client, fake, field, value, says):
    r = client.post("/receivallog", json={"mode": "save", "record": rec(**{field: value})}, headers=H)
    assert r.status_code == 400 and says in r.get_json()["error"]
    assert fake.calls == []


def test_receipt_is_required(client):
    r = client.post("/receivallog", json={"mode": "save", "record": rec(receipt_num="  ")}, headers=H)
    assert r.status_code == 400


def test_clean_record_types():
    cols, err = rl.clean_record(rec(start_time="2026-12-08T08:30:00.000Z", total_minutes="95",
                                    multi_sku_cartons="No", receipt_id=None))
    assert err is None
    assert cols["start_time"] == "2026-12-08T08:30:00.000Z" and cols["total_minutes"] == 95
    assert cols["multi_sku_cartons"] is False and cols["receipt_id"] is None


def test_no_dsn_is_503_and_named(monkeypatch, client):
    monkeypatch.setattr(rl, "store", lambda: None)
    monkeypatch.setattr(rl, "_store_error", "RECEIVALLOG_DSN_FILE")
    r = client.post("/receivallog", json={"mode": "list"}, headers=H)
    assert r.status_code == 503 and r.get_json()["not_configured"] == "RECEIVALLOG_DSN_FILE"


def test_a_database_failure_is_502_not_an_empty_list(monkeypatch, client, fake):
    def boom():
        raise RuntimeError("pooler down")
    monkeypatch.setattr(fake, "keys", boom)
    r = client.post("/receivallog", json={"mode": "list"}, headers=H)
    assert r.status_code == 502 and "billed" not in r.get_json()


def test_ratecard_has_card_824s_shape(client):
    body = client.get("/receivallog/ratecard", headers=H).get_json()
    assert body == {"data": {"cols": [{"name": "company_code"}, {"name": "pallet_receival"}],
                             "rows": [["Ecoy", 12.0], ["Bprimal", None]]}}


class _Resp:
    def __init__(self, status, body):
        self.status_code = status
        self._body = body
        self.text = str(body)

    def json(self):
        return self._body


def test_ticket_needs_zendesk(monkeypatch, client):
    monkeypatch.delenv("ZENDESK_EMAIL", raising=False)
    monkeypatch.delenv("ZENDESK_API_TOKEN", raising=False)
    r = client.post("/receivallog", json={"mode": "ticket", "receipt_num": "REC-1"}, headers=H)
    assert r.status_code == 503 and r.get_json()["not_configured"] == "ZENDESK_EMAIL"


class FakeZendesk:
    """Records every call; tickets/<id>.json PUTs 404 for ids in `missing`."""

    def __init__(self, missing=(), fail=None):
        self.calls, self.missing, self.fail = [], set(missing), fail

    def __call__(self, method, path, **kw):
        self.calls.append((method, path, kw.get("json")))
        if self.fail:
            raise self.fail
        if path == "users/me.json":
            return {"user": {"id": 900}}
        if method == "PUT":
            tid = int(path.split("/")[1].split(".")[0])
            if tid in self.missing:
                err = rl.requests.HTTPError("404")
                err.response = _Resp(404, "")
                raise err
            return {"ticket": {"id": tid}}
        if method == "POST" and path == "tickets.json":
            return {"ticket": {"id": 4242}}
        raise AssertionError(path)


@pytest.fixture()
def zd(monkeypatch):
    monkeypatch.setenv("ZENDESK_EMAIL", "im@x")
    monkeypatch.setenv("ZENDESK_API_TOKEN", "zd_test")
    rl._zd_me.clear()
    z = FakeZendesk()
    monkeypatch.setattr(rl, "_zd", z)
    monkeypatch.setattr(rl, "requester_for", lambda cid: {"requester_id": 11, "organization_id": 22}
                        if str(cid) == "5" else None)
    return z


TICKET = {"mode": "ticket", "receipt_num": "REC-1", "company_code": "Ecoy", "company_id": 5,
          "subject": "Receipt REC-1 Fully Processed", "html_body": "<p>x</p>"}


def test_ticket_opens_one_as_retool_did_and_writes_the_number(client, fake, zd):
    client.post("/receivallog", json={"mode": "save", "record": rec()}, headers=H)
    r = client.post("/receivallog", json=TICKET, headers=H)
    assert r.get_json() == {"ok": True, "ticket_id": 4242, "commented": False}
    method, path, body = zd.calls[-1]
    t = body["ticket"]
    assert (method, path) == ("POST", "tickets.json")
    assert t["requester_id"] == 11 and t["organization_id"] == 22 and t["status"] == "pending"
    assert t["assignee_id"] == 900 and t["comment"] == {"html_body": "<p>x</p>", "public": True, "author_id": 900}
    assert {"id": 19513272295705, "value": "drt_asn_query"} in t["custom_fields"]
    assert {"id": 20404017733913, "value": "REC-1"} in t["custom_fields"]
    assert fake.rows[("rec-1", "ECOY")]["zd_ticket_id"] == "4242"


def test_ticket_comments_on_the_named_one(client, fake, zd):
    r = client.post("/receivallog", json={**TICKET, "existing_ticket_id": "#50765"}, headers=H)
    assert r.get_json() == {"ok": True, "ticket_id": 50765, "commented": True}
    assert [c[:2] for c in zd.calls if c[0] != "GET"] == [("PUT", "tickets/50765.json")]


def test_ticket_reuses_the_one_on_the_log(client, fake, zd):
    client.post("/receivallog", json={"mode": "save", "record": rec(zd_ticket_id="777")}, headers=H)
    r = client.post("/receivallog", json=TICKET, headers=H)
    assert r.get_json()["ticket_id"] == 777 and r.get_json()["commented"] is True
    assert not any(c[0] == "POST" for c in zd.calls)


def test_ticket_gone_opens_a_new_one(client, fake, zd):
    zd.missing.add(50765)
    r = client.post("/receivallog", json={**TICKET, "existing_ticket_id": "50765"}, headers=H)
    assert r.get_json() == {"ok": True, "ticket_id": 4242, "commented": False}


def test_ticket_without_a_contact_says_so(client, zd):
    r = client.post("/receivallog", json={**TICKET, "company_id": 99}, headers=H)
    assert r.status_code == 422 and "zd_company_requester" in r.get_json()["error"]
    assert not any(c[0] == "POST" for c in zd.calls)


def test_ticket_failure_is_reported(client, zd):
    zd.fail = rl.requests.ConnectionError("down")
    r = client.post("/receivallog", json=TICKET, headers=H)
    assert r.status_code == 502 and "no ticket sent" in r.get_json()["error"]


def test_ticket_needs_a_body(client, zd):
    r = client.post("/receivallog", json={**TICKET, "html_body": " "}, headers=H)
    assert r.status_code == 400


def test_rate_limit(monkeypatch, client):
    monkeypatch.setitem(rl.RATE, "read", (2, 3600))
    for _ in range(2):
        assert client.post("/receivallog", json={"mode": "list"}, headers=H).status_code == 200
    assert client.post("/receivallog", json={"mode": "list"}, headers=H).status_code == 429


def test_health_calls_nothing(client):
    body = client.get("/receivallog/health").get_json()
    assert body["ok"] is True and "retool_ticket" not in body


def test_login_of_never_returns_the_password():
    assert rl.login_of("postgresql://replen_writer.abcd:s3cret@host:6543/postgres") == "replen_writer"
    assert rl.login_of("postgres://receivals_floor:pw@h/db") == "receivals_floor"
    assert rl.login_of("host=h user=postgres password=pw dbname=x") == "postgres"
    assert "s3cret" not in rl.login_of("postgresql://replen_writer.abcd:s3cret@host:6543/postgres")
    assert rl.login_of("postgresql://postgres.abcd:pw@h/db") in rl.PRIVILEGED_LOGINS
    assert rl.login_of("postgresql://replen_writer.abcd:pw@h/db") not in rl.PRIVILEGED_LOGINS
