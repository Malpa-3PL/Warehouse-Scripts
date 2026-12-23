"""Metabase 0.65: every card parameter cyclecount and suspense send carries its tag's own id."""
import json
import os
import sys
import types

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    import fcntl  # noqa: F401
except ImportError:  # Windows: the routes only lock their ledger files with it
    sys.modules["fcntl"] = types.ModuleType("fcntl")

import cyclecount_route as cc
import suspense_route as su

# The cards and tags the routes use, with the settings the VM has (the cyclecount ids have no default).
READS = [
    (cc, "run_card_export", "1190", ["warehouse_id"]),
    (cc, "run_card", "1191", ["inventory_id", "item_id"]),
    (cc, "run_card_export", "1192", ["warehouse_id"]),
    (su, "run_card", su._cfg()["list_card"], su._cfg()["list_tags"]),
    (su, "run_card", su._cfg()["orders_card"], su._cfg()["orders_tags"]),
    (su, "run_card", su._cfg()["locations_card"], su._cfg()["locations_tags"]),
]


class Resp:
    def __init__(self, body):
        self.body, self.ok, self.status_code, self.text = body, True, 200, ""

    def raise_for_status(self):
        pass

    def json(self):
        return self.body


@pytest.mark.parametrize("mod,read,card,tags", READS, ids=[r[2] for r in READS])
def test_the_query_sends_each_tags_own_id_and_never_reads_the_card(monkeypatch, mod, read, card, tags):
    sent = {}
    body = [] if read == "run_card_export" else {"data": {"cols": [{"name": "a"}], "rows": []}}
    monkeypatch.setattr(mod.requests, "post", lambda url, **kw: sent.update(kw) or Resp(body))
    # GET /api/card/:id makes Metabase search its run history: it froze on 22 Dec 2026.
    monkeypatch.setattr(mod.requests, "get", lambda *a, **kw: pytest.fail("read the card"))
    getattr(mod, read)(card, mod.card_params(tags, {t: 1 for t in tags}))
    params = json.loads(sent["data"]["parameters"]) if "data" in sent else sent["json"]["parameters"]
    assert {p["target"][1][1]: p["id"] for p in params} == mod.TAG_IDS[card]


@pytest.mark.parametrize("mod", [cc, su], ids=["cyclecount", "suspense"])
def test_a_tag_the_listed_card_lacks_is_refused(mod):
    with pytest.raises(ValueError, match="template tag 'nope'"):
        mod._with_tag_ids(next(iter(mod.TAG_IDS)), mod.card_params(["nope"], {"nope": 1}))
