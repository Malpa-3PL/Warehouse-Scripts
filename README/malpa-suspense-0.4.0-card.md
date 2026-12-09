# Card — Malpa Suspense 0.4.0

The request as given, each item decided against live data (4 Dec 2026, warehouse 10). Written so a
Claude Code agent can build it without a briefing. Read `README/malpa-suspense.md` first, then the
`c7-userscript` skill. Every Canary7 write keeps the house rule: behind an explicit tap, verified by
a read-back.

Scope: `malpa-suspense.user.js` → 0.4.0, `proxy/suspense_route.py`, `proxy/sql/suspense-cards.sql`,
the two test files (since removed from the repo), and the README. New Metabase cards **1172 / 1173 / 1174** (collection 69). The
live cards 1161/1162 stay untouched, so the proxy now on the VM keeps working until it is redeployed.

---

## 1. "See allocated orders" misses fully allocated orders — FIX (card 1172)

**Why it misses them (measured):** card 1162 has two causes.
- It takes only orders whose *header* is In Wave or Pick Pending (`leading_status_id IN (2,3)`).
  The leading status is the furthest line. When another line on the order moves ahead, the order
  leaves the card even though this item's line still has an open pick. Orders 103489 and 98882
  had an open pick instruction on suspended records while their headers were at 5 (Pack Pending).
- It never shows **short-picked** orders. After a short pick, the line's child is left with
  `inventory_id NULL` and `reason_code "Stock Not Present"`. The order sits at Pack Pending (or
  goes back to In Pool) and cannot ship. 103368 (FITTED-K-WHITE) is an example.
- It never shows **In Pool orders that are fully soft-allocated**. PIG6PK-1 had 7, and none of
  them showed.

**Decision:** one row per open order (leading status **1–8**; 9 Awaiting Dispatch is shipped in
practice, 10 Closed) with `kind`:

| kind | meaning | in "See allocated orders" | in pool screen | on ticket |
|---|---|---|---|---|
| `short_picked` | this item's line was short-picked against **this record** (child unallocated with a reason, and a closed pick instruction on the record references the order) | yes | no | yes |
| `picking` | an **open pick instruction** (`job_instruction.status_id` 1/2, linked through `shipment_detail_child.job_instruction_id`) on this record | yes | **yes** | yes |
| `soft` | In Pool / In Wave, line fully soft-allocated, not yet hard-allocated | yes | no | no |
| `unallocated` | In Pool, item short (the existing count) | yes ("Unable to allocate") | no | no |

`short_picked`, `picking` and `soft` require the line to be **fully** allocated
(`soft_allocated_qty >= quantity`).

**Zaynne (4 Dec):** *"we don't show an order if we have sufficient stock in another location,
because we can still ship it after clearing the affected inventory record."* The card works out
`available_elsewhere` (§5 rule) and a running total of need, oldest order first. `covered_elsewhere
= 1` when that stock covers the order. Covered orders are **hidden** from "See allocated orders"
and from the ticket. A one-line note says how many were hidden. The pool screen still lists them
(see §2).

## 2. "Send orders back to pool" misses orders with an active pick job — FIX

The pool screen lists **every `picking` row**: an open pick instruction on this record,
whatever the header status. Orders covered elsewhere stay on the list, because sending the line
back is what lets them allocate from the other stock.

`sendToPool()` currently refuses when the **header** is ≥ 4, which would block exactly these
orders. Change it to judge the **line**: refuse only when this item's line is at status ≥ 4, or
the header is 9/10. The read-back of the line (status 1) still decides success.
**VERIFY on first live send:** that Canary7 accepts a line-level send-to-pool while the header is
Pack Pending.

## 3. Last movements window — 3 months, page through everything

Confirmed in Canary7's own bundle (`main-*.js`, Inventory Logs, `bindWideRangeCsvOnSearch`). A
date range reaching back **more than 3 months** shows *"Results will be provided as a CSV
export"* and becomes a download instead of a list. The logging API answers a year (2,003 rows)
without complaint, so this limit is in Canary7's screen, not the API. Zaynne wants the on-screen
list, not a download. **Window = 3 calendar months.**

Also found: the script read **one page of 300**. FITTED-K-WHITE has 908 rows in 3 months, so the
list was cut short without saying so. Read `per-page=1000` and page on (cap 5 pages) until a short
page.

## 4. Remove "to DES" records from the transaction history — DO

`DES-01` is the despatch dock (location class 4, ShipmentDock). A pick logs a `to` row at DES-01
for every unit shipped, which buries the real movements. Drop every movement row with `direction
"to"` at a location starting `DES`.

## 5. "See other locations" — accordion on the table row (Zaynne, 4 Dec)

Tap a table row and it **expands** below itself. It shows up to **5 rows at a time with an internal
scroll**. The ⋮ button still opens the action sheet. It is not an action-sheet item. One row is open
at a time.

Source: card **1174** through `GET /suspense/locations`. Rule (shared with §1's
`available_elsewhere`):
- Available = `on_hand − allocated − suspended > 0`, `inventory_status = available`, not the record itself.
- Class **1 Inventory**, excluding location type *Quarantine* (UNSALEABLE-ITEMS).
- **Totes:** a licence plate (G012, P108…) in a class **9 User** location with **nothing
  allocated** (measured: totes live in User locations; almost all hold allocated stock).
- Never: Packing Desk (6), ShipmentDock/DES (4), ReceivingDock (3), System (11), a User location
  without a tote.

Each row shows the location (or tote + user location), the type, and the available quantity in
that record's unit.

## 6. Sortable columns, most affected first

Every heading is a button: tap to sort, tap again to reverse, with an ▲/▼ indicator. Sorting is in
memory and resets when the screen reopens.

A new column, **Orders Blocked** = `short_picked` + `picking` on this record, minus those covered
elsewhere (card 1173 `orders_blocked`). **Default sort: Orders Blocked descending**, then Orders
Unable To Allocate descending, then longest suspended. Ties fall back to longest suspended.

## 7. Book-out reason code — required select

Live reasons, class Adjustment (`configuration/reason`, `reason` table): Cycle Count (26), Damaged
by Malpa (22), Unsaleable Item (28). STOCK MOVE, Adjust UOM and Moving Vagrant are not book-out
reasons and are left out. Nothing is preselected and the Book out button stays disabled until one
is chosen. It is sent as `reason_code` text, the same way it is sent now. The comment stays
required.

## 8. Zendesk: reply to an existing ticket, follow up a closed one

Per order, find its existing suspense ticket: the ledger (any age, same company + order), then
Zendesk search on the order field and tag `malpa_suspense`.
- **Ticket open** (new/open/pending/hold/solved) → **add a public reply** with the macro text to
  that ticket. Solved reopens on reply, which is Zendesk's normal behaviour.
- **Ticket closed** → **create a follow-up**: a new ticket from the macro with
  `via_followup_source_id = <closed id>`.
- **No ticket** → one new ticket for all of those orders, as now.

Orders are grouped by target, so one send makes at most one call per ticket. A guard of **10
minutes** for the same record + order is kept, so a double tap never emails twice. It used to be
24 h, which would have blocked the replies Zaynne asked for.

## 9. Training button also clears suspense — DO

The Slack message goes first, then clear-suspense, which is read back. A false short pick means the
stock is there. If the clear fails, the screen says the training was sent but the record is still
suspended, and keeps the row. Slack is never re-sent.

## 10. Ticket lists only fully allocated orders that can no longer ship — DO

The ticket picker lists `short_picked` + `picking` rows that are **not** `covered_elsewhere`, all
ticked. Never `soft`, `unallocated` or partial.

---

## Proxy changes

- Defaults: list **1173**, orders **1172** (tags `item_id,inventory_id,company_id,warehouse_id`),
  new `SUSPENSE_LOCATIONS_CARD_ID` **1174**.
- `GET /suspense/locations?item_id=&inventory_id=&warehouse_id=`.
- `/suspense/ticket` as in §8. The response gains `action` per order (`created|replied|followup|recent`).
- Before the 0.4.0 userscript goes out: deploy the proxy, then `/suspense/health` must show the new cards.

## Done when

- Each item above was checked (the test files used then were removed from the repo on 9 Dec 2026).
- `@version` and `VERSION` = 0.4.0. The README decisions are updated.
- Not shipped by this card: the proxy deploy to the VM and the userscript release (each a separate step).
