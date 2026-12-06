# malpa-suspense.user.js — Malpa Suspense

A Tampermonkey userscript for the Zebra TC51 handhelds. It adds a **Suspense** item to the Canary7
sidebar, with a badge showing how many inventory records are in suspense. Tapping it opens a
**Suspense** tab at the end of Canary7's tab bar, like Malpa Replen.

Version 0.4.1 (7 Dec 2026: cleared rows no longer come back on the list; 0.4.0 released 7 Dec 2026). The card it was built from, with the reasoning and
live measurements behind each change, is [`malpa-suspense-0.4.0-card.md`](malpa-suspense-0.4.0-card.md).
**0.4.0 needs the proxy redeployed first:** it reads the new Metabase cards **1172/1173/1174** and the
new `/suspense/locations` route; `/suspense/health` must show them before the userscript goes out.
0.3.1's backend (cards 1161/1162) stays in place until then. Zendesk tickets use requesters from card
1163, and the Slack training message is configured.

It uses Malpa Replen's shell, tokens, dimensions and font sizes (light and dark), with its own
prefix (`msp-`), so both can be open at once.

---

## What the operator sees

**The table**, most affected first: most Orders Blocked, then most Orders Unable To Allocate, then
longest suspended (Zaynne, 4 Dec 2026). **Tap any heading to sort** by it; tap again to reverse
(▲/▼). The sort resets when the screen reopens.

Headings use the full names (Zaynne, 1 Dec 2026). Every heading and its data start at the left of
the column, like Canary7's grids. The table scrolls sideways on the TC51.

| Column | Source |
|---|---|
| ⋮ (first, no heading) | The action sheet |
| Location | Suspense card `location_code` |
| Item | Suspense card `item_code` |
| Quantity | `suspended_quantity`, shown in the record's own unit (a carton record of 12 EA shows 2) |
| Orders Blocked | Fully allocated orders this record now stops from shipping (short-picked or open pick on it), less those other available stock covers (card 1173 `orders_blocked`) |
| Orders Unable To Allocate | Orders that can't allocate the item (card `orders_unable_to_allocate`) |
| Suspended By | Who short-picked it: card `suspended_by`, else the inventory log |
| Time Suspended | Since suspension: `59m` → `1h 1m` → `2d 3h`. Amber after 4 h, red after a day |

**Tapping a row** opens an accordion under it: **other locations with the item available** (card
1174), 5 rows visible with its own scroll, one row open at a time; tap the row again to close it.
Shelves only (location class 1, not Quarantine). A tote shows as the tote and its user location,
only when nothing in it is allocated. Never a packing desk, DES, receiving dock or user location.
The quantity is in each record's unit.

**The action sheet:**

| Action | What it does |
|---|---|
| See allocated orders | View only. Card 1172, grouped: *Short-picked from this inventory record*, *Open pick from this inventory record*, *Fully allocated - no location assigned yet*, *Unable to allocate*. Orders other available stock covers are **hidden**, with a note of how many (Zaynne, 4 Dec 2026). Each order has ⋮ with the Shipping Enquiry actions (send **this item's line** to pool, hold with a comment, release hold). |
| Send orders back to pool | Its own screen. Lists **every order with an open pick on this inventory record**, whatever the header status, covered or not (sending the line back is what lets a covered order use the other stock). Each has a checkbox, **none ticked**. The operator ticks the orders, then **Send N lines to pool** asks to confirm. Only **this item's line** on each ticked order goes back to the pool; the rest of the order stays where it is (Zaynne, 1 Dec 2026). |
| Book out inventory | Asks for a quantity (defaults to the suspended amount), a **required reason** (Cycle Count, Damaged by Malpa, Unsaleable Item; nothing preselected) and a **required comment**. Optional **Also send a ticket to the client** with the order picker. |
| Send ticket to client | Order picker: **only fully allocated orders that can no longer ship** (short-picked or open pick on this record, not covered elsewhere), all ticked. An order that already has a suspense ticket gets a **reply** on it, or a **follow-up** if it is closed. Optional **Also book out the stock**. |
| Clear suspense | Confirm, then clear. |
| Last movements | **3 months** of transfers, adjustments, check-ins and replens for the item, with a filter, every page read. Despatch rows ("to DES-01") are left out. Rows at this location are highlighted. |
| Request user training | Shows who short-picked it, an optional comment, then **Send training request + clear suspense**: Slack first, then suspense is cleared and read back. |

The badge updates every minute (sidebar and tab), and the list refreshes every minute while on screen.

---

## Decisions

Decided with Zaynne (30 Nov 2026), or by the build where noted. **VERIFY** marks something to
confirm on the first live run.

1. **TC51 first.** Same dimensions and font sizes as Malpa Replen (44 px controls, 11–15 px text,
   520 px max width on bigger screens). The table keeps real column widths and **scrolls sideways**
   on the TC51's ~360 px CSS width, the way Canary7's own grids do (0.2.1, Zaynne). Squashing
   seven columns into the screen made them unreadable. The ⋮ actions button is the **first**
   column, so it is always on screen. Location and item codes still wrap instead of truncating,
   because a cut-off location is a wrong location.
2. **Badge on the sidebar item and on the tab.** It counts suspended inventory records, comes from
   `GET /suspense/count` (proxy cache 20 s), polls every 60 s while the page is visible, and is
   hidden at 0 or when the proxy cannot answer.
3. **The list comes from a Metabase card through canary7-proxy, not Canary7's API.** Canary7 has
   no confirmed filter for `suspended_quantity > 0`, and paging through all inventory on a handheld
   is not workable. The Metabase key stays on the VM, because this repo is public.
4. **Suspended by = the user who short-picked it** (Zaynne). Card 1161 supplies `suspended_by`
   from the database: the user on the job instruction closed against that inventory record at the
   moment of suspension (confirmed 1 Dec 2026 on two live suspensions; `inventory.updated_by` is
   *not* the picker). The card also returns `short_pick_order`, which goes into the Slack message.
   If a row has no name, the script falls back to `logging/inventory_log/list`. That fallback is
   confirmed too: a short pick logs `transaction_type` **"short pick"**, `direction` "from" at the bin.
5. **Time suspended** = the short-pick instruction's time from the card, else the record's
   `updated_at`.
6. **Orders card: card 1172 (0.4.0; was 1162).** 1162 missed orders in two ways (measured 4 Dec
   2026): it kept only headers at In Wave / Pick Pending, but the header shows its *furthest* line,
   so an order whose other lines reached Pack Pending dropped out while this item's line still had
   an open pick (103489, 98882); and it never showed short-picked orders (103368) or fully
   soft-allocated In Pool orders. 1172 returns one row per open order (status 1–8) with a `kind`:
   `short_picked`, `picking` (open pick instruction on this record), `soft` or `unallocated`; the
   first three need the line fully allocated. `covered_elsewhere` marks an order other available
   stock covers, oldest first: it can still ship after this record is cleared, so it is hidden from
   the orders view and the ticket (Zaynne, 4 Dec 2026). The card also returns `shipment_detail_ids`,
   this item's line ids on each order, for the line-level send to pool.
   **Send to pool is line level only** (Zaynne, 1 Dec 2026): only this item's line goes back, and
   the rest of the order stays put. It is offered for every `picking` order and judged on the
   **line**: refused only if this item's line is past picking (≥ 4) or the order is shipped (9/10).
   **VERIFY on the first live send:** the line-level route is Canary7's own (taken from its
   bundle), but its live reply hasn't been captured yet, nor whether Canary7 accepts it while the
   header is Pack Pending. The read-back of the line's status decides success either way.
7. **Book out asks for a quantity, a required reason and a required comment** (Zaynne). The comment must be at least 3 characters; the Book out button stays disabled until both are given, and `bookOut()` refuses without them before any call. The comment is sent as `comment` in the multi-adjust row, the way Canary7's own Multi Inventory Adjustment screen sends it, and both go to the audit log. Everything else is filled in:
   `POST inventory/inventory/multi-adjust [{id, adjustment_type_id:"8", quantity:-n, reason_code:"<chosen reason>", comment:"<operator's comment>"}]`.
   The body shape is the one the clear-vagrants skill proved live. `n` is in the record's unit and
   is capped at on-hand. The default is the suspended amount.
8. **Book out first, then clear suspense** (Zaynne, 1 Dec 2026). After the adjust, the record is
   read back. If any of it is still suspended, clear-suspense runs and is read back too. A failed
   clear never undoes the book-out and is never retried as a second one. The screen says the stock
   is booked out but still suspended, and keeps the row so **Clear suspense** is one tap away.
   **Confirmed live 1 Dec 2026:** Canary7 accepts a book-out on suspended stock. A −1 "Adjustment"
   with reason "Cycle Count" on A7-B11-S206 went through with the record suspended. It left the
   record at 0 on hand and 1 suspended, so the clear afterwards is needed.
9. **Book-out reason is chosen on screen** (Zaynne, 4 Dec 2026; 0.3 always sent "Cycle Count"). The
   choices are the live Adjustment-class reasons: Cycle Count (26), Damaged by Malpa (22), Unsaleable
   Item (28). STOCK MOVE, Adjust UOM and Moving Vagrant are not book-out reasons and are left out.
   Nothing is preselected. It is sent as its text, the same way Canary7's own multi-adjust screen
   sends it (its option value is `reason.reason_code`).
10. **Clear suspense = `inventory/inventory/clear-suspense&id=<inventory record id>`.** Confirmed
    1 Dec 2026 from Canary7's own app bundle: the Inventory Enquiry "Clear Suspense" action calls
    `clearSuspense(row.id)`, which builds exactly that GET. It clears one record, not the whole
    location. Success is still decided by reading the record back (suspended must be 0), never by
    the 200.
11. **Book out and ticket cross-link** (Zaynne). Each screen has a checkbox for the other. The
    book-out always runs first. A book-out that succeeds is final even if the ticket then fails;
    the screen moves to the ticket screen so only the ticket is retried, never a second book-out.
12. **One Zendesk ticket per send for new orders; a reply or follow-up for an order that has one**
    (Zaynne, 1 Dec 2026 and 4 Dec 2026). Per order the proxy looks for its suspense ticket: the
    ledger (same company and order, any age), then Zendesk search on the order field and the tag
    `malpa_suspense`. **Open** (new/open/pending/hold/solved) → a public reply with the macro text on
    that ticket. **Closed** → a follow-up ticket from the macro with `via_followup_source_id`. **None**
    → one new ticket listing all those orders. One send makes at most one call per ticket. The same
    record + order inside **10 minutes** is reported as already sent and left off (was 24 h, which
    would have blocked the replies), so a double tap never emails twice (Zendesk does not
    de-duplicate). Only fully allocated orders that can no longer ship are offered (decision 6). The
    ticket is built from the macro
    (`GET /api/v2/macros/{id}/apply.json`: subject, comment, status, tags, fields), plus:
    - **Order:** the macro's "Order:" line and subject read `{{ticket.ticket_field_20404017733913}}`.
      The proxy sets that field to the order number(s) and also writes them into the text in place
      of the placeholder (`SUSPENSE_ZENDESK_ORDER_FIELD_ID`).
    - **SKU:** the macro has a bare "SKU:", and the proxy writes the item code after it.
    - **Sender:** the comment author and submitter are the API agent, **Inventory Management**
      (inventory@malpa3pl.com.au). Without that, Zendesk makes the *requester* the author, and the
      first tickets went out signed by, and addressed to, the requester.
    - the requester and organisation (decision 13), and the tag `malpa_suspense`.

    Our own placeholders also work in the macro text: `{order_number}` `{item_code}`
    `{description}` `{location_code}` `{company_code}` `{booked_out}`.
13. **The Zendesk requester comes from Retool's `zd_company_requester` table** (Zaynne, 1 Dec 2026).
    Its `id` is the Canary7 company id (checked against `company.id` for every row). The proxy
    reads it through Metabase card **1163** on the Supabase mirror, caches it for 10 minutes and
    keeps the last good copy if Metabase is down. The sentinel requester `9999` is ignored.
    `/etc/canary7-proxy/suspense-requesters.json` is optional and overrides single companies. A
    company missing from the table gets "add it to the Retool zd_company_requester table" and
    nothing is sent. 73 companies were mapped at go-live.
14. **Training goes through the Canary7 Alerts bot** (Zaynne added it to #further-training-required),
    with `chat.postMessage` to the channel ID, not a webhook. The message names the short-picker as
    having made a false short pick. It also gives the location, item, client, quantity and time,
    the reporting user, and the comment.
14a. **Training also clears suspense** (Zaynne, 4 Dec 2026): a false short pick means the stock is
    there. Slack goes first; then clear-suspense, read back. If Slack fails nothing is cleared. If the
    clear fails the screen says the training was sent but the record is still suspended, keeps the
    row, and says not to send the training again.
14b. **Last movements = 3 calendar months, every page** (4 Dec 2026). Canary7's own Inventory Logs
    screen turns any range reaching past 3 months into a CSV download (`bindWideRangeCsvOnSearch` in
    its bundle); the API itself answers a year. 0.3 read one page of 300 and cut the list short
    without saying so (FITTED-K-WHITE has 908 rows in 3 months); 0.4 reads `per-page=1000` until a
    short page, at most 5 pages, and says so if it hits the cap. Rows with direction "to" at a
    `DES*` location (one per unit despatched) are dropped.
15. **Shipping Enquiry actions on the handheld**: send to pool, hold (with a comment) and release.
    **Cancel and delete are left out on purpose**: they are destructive and belong on a desk.
16. **Every write is behind an explicit tap and is verified by reading back.** Send to pool must
    end In Pool. Hold must show `on_hold`. Book out must reduce on-hand by exactly the booked base
    units. Clear must leave suspended at 0. A line past picking, or a shipped order, is refused
    before any call.
17. **The proxy checks who is asking before posting to Zendesk or Slack.** It requires the
    operator's live Canary7 bearer, checked against `configuration/user` and cached for 10 minutes.
    The reporter in the Slack message is that checked user, not what the handheld claims. Rate
    limits: 40 ticket calls and 10 training requests per user per hour.
17a. **A cleared record stays cleared on screen** (0.4.1, reported 7 Dec 2026). Users cleared
    suspense and the row came back. Cause, measured: Metabase caches any query slower than its
    threshold, and card 1173 takes ~6 s (1161 took ~1.8 s and never was), so the proxy was handed a
    list minutes old - record 2531220 was still listed 6+ minutes after it was dealt with. Smaller
    windows existed before 0.4.0: the proxy's own cache, and a minute-poll already in flight while
    the clear ran. Fixes: the proxy runs every card with `ignore_cache: true` and keeps its own short
    cache (20 s, 10 s for `fresh`, env `SUSPENSE_LIST_FRESH_TTL`); the handheld remembers each record
    it cleared and keeps it off the list for 10 minutes unless the card shows a suspension newer than
    the clear (a new short pick).
18. **Audit trail.** Every action is POSTed to `/suspense/audit` as fire-and-forget, appended to
    `suspense-audit.ndjson` on the VM.

---

## Backend to plug in

In this order. Each missing piece only disables its own action: the screen names what is missing
(for example *"…is not set up on the Malpa proxy yet (SUSPENSE_ORDERS_CARD_ID)"*).

1. **Install the proxy route: done 1 Dec 2026** (backup `/opt/canary7-proxy/backup-20261130-214458`).
   It is tracked in the Virtual-Machine repo, `canary7-proxy/suspense_route.py`. For a reinstall:
   ```bash
   cp proxy/suspense_route.py /opt/canary7-proxy/
   ```
   Add the following to `canary7_proxy.py` beside the other blueprints:
   ```python
   from suspense_route import suspense_bp
   app.register_blueprint(suspense_bp)
   ```
   Then `systemctl restart canary7-proxy` and check `curl http://192.168.1.27:8790/suspense/health`.
2. **Metabase cards: done.** 0.4.0 cards **1173** (suspended inventory v2), **1172** (affected
   orders v2) and **1174** (other locations) are saved and tested live, and are the proxy's
   defaults from this version (`SUSPENSE_LIST_CARD_ID`, `SUSPENSE_ORDERS_CARD_ID`,
   `SUSPENSE_LOCATIONS_CARD_ID` override them). The 0.3 cards 1161/1162 stay untouched. All sit in
   collection 69 (Claude Questions). SQL: `proxy/sql/suspense-cards.sql`.
   **Before releasing 0.4.0:** copy the new `suspense_route.py` to the VM, restart, and check
   `/suspense/health` lists `locations_card` 1174.
3. **Slack.** The channel is set by default to #further-training-required, **`C09FYB1F44D`**
   (private). Set `SUSPENSE_SLACK_BOT_TOKEN` (the Canary7 Alerts bot's `xoxb-` token; it falls back
   to `SLACK_BOT_TOKEN`). `not_in_channel` means the bot is not a member; `channel_not_found` means
   the ID is wrong.
4. **Zendesk (and the Slack token).** In the Virtual-Machine repo, run
   `canary7-proxy\setup-suspense-secrets.ps1`. It prompts for the agent email, API token, macro
   (searched by name; the "insufficient stock moved to back order" macro used on ticket 49737), the
   client contacts and, optionally, the Slack bot token. It checks each one against Zendesk or
   Slack, writes `proxy.env` and `suspense-requesters.json` on the VM (with backups, mode 600),
   restarts the proxy, and prints `/suspense/health`. Optionally add the placeholders from
   decision 12 to the macro text.
5. **First live run on MA-TRL (company 46).** Short-pick a test item to create suspense, then book
   it out from the handheld. Check that the adjust is accepted while the stock is suspended
   (decision 8).
6. **Release** with the `release-userscript` skill. Tampermonkey only updates the fleet on a
   version bump.

---

## How it works

| Step | Call |
|---|---|
| List / badge | proxy `GET /suspense/list` · `GET /suspense/count` → Metabase card |
| Affected orders | proxy `GET /suspense/orders?item_id=&inventory_id=&company_id=&warehouse_id=` → card 1172 |
| Other locations | proxy `GET /suspense/locations?item_id=&inventory_id=&warehouse_id=` → card 1174 |
| Suspended by · movements | `GET https://malpa.canary7.com/logging/inventory_log/list?item_code=&company_id=&start_date=&end_date=&sort=-transaction_time&per-page=1000&page=` (auths on `x-access-token`; 3 months, paged) |
| Re-read a record | `GET inventory/inventory&location_code=` (prefix match, filtered on id) |
| Clear suspense | `GET inventory/inventory/clear-suspense&id=<inventory id>` (mutating GET; confirmed from the C7 bundle) |
| Book out | `POST inventory/inventory/multi-adjust` |
| Find an order | `GET outbound …/shipment/shipment-header?company_id=&shipment_number=` |
| Send line to pool | `GET outbound …/shipment/shipment-detail/send-to-pool?id=<line id>`, the call behind Canary7's own line-level "Send to Pool". The line ids come from card 1172 `shipment_detail_ids`. Read back with `GET …/shipment/shipment-detail?shipment_header_id=&expand=leadingStatus`: each line must be at status 1, and a reply containing another order's lines is refused. The whole-order `shipment-header/send-to-pool` is never used. |
| Hold / release | `POST outbound …/shipment/shipment-header/hold` or `/un-hold`, body = the header record (+ `hold_comment`) |
| Ticket | proxy `POST /suspense/ticket` → Zendesk: new ticket, reply (`PUT tickets/{id}`) or follow-up (`via_followup_source_id`); each order comes back with `action` created/replied/followup/recent |
| Training | proxy `POST /suspense/training` → Slack `chat.postMessage` |
| Audit | proxy `POST /suspense/audit` → `suspense-audit.ndjson` |

**Headers:** `x-access-token` goes only to the logging service. `stgauth.canary7.com` is a different
origin from the page, and its CORS preflight doesn't allow that header (measured 1 Dec 2026). A
legacy call carrying it is blocked by the browser and shows as "Network error". That broke clear,
book-out and record reads in 0.2.0–0.2.1; it was fixed in 0.2.2.

Canary7 calls use the operator's own token, so Canary7's role permissions apply as usual. The floor
role needs `clear-suspense`, `multi-adjust` and `send-to-pool`. The proxy's floor denylist does not
apply here, because these calls go to Canary7 directly, as the handheld scripts' calls always have.

## Tests

```bash
node malpa-suspense.test.js
```

```bash
cd proxy && python -m pytest -q test_suspense_route.py
```

The first gives 168 checks on the real script source, in a stubbed DOM. The second gives 26
checks on the proxy route with Metabase, Zendesk, Slack and Canary7 stubbed.

Debug handle on the device: `window.__malpaSuspense` (state, pure functions, and `CONFIG` with the
VERIFY constants).
