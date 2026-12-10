# malpa-cyclecount.user.js — Malpa Cycle Count

A Tampermonkey userscript that adds a **Malpa Cycle Count** item to the Canary7 sidebar, on the
Zebra TC51 handhelds and on desktop. It replaces Canary7's cycle count menus. Version 1.10.0.

- **Everyone** gets a blind count: go to the bin, scan its check digit, scan each item, key the count.
  The items and the system quantity are never shown. Any item found in the bin is counted, including
  one Canary7 does not have there.
- **Receivers** (Canary7 role 11) also get **Recipes**, **Plans**, **Captain** and **Clients**.
- **Everywhere**, a stock adjustment for a client a Receiver has declared fully counted is held and
  a warning shows the date and who declared it.

It needs the `/cyclecount/*` routes on canary7-proxy (`proxy/cyclecount_route.py`). Without them
the count screen still works, but captain, recipes and the client warning do not.

---

## What the counter does

1. Tap **Malpa Cycle Count**. It opens as its own tab at the end of Canary7's tab bar.
2. Tap a profile (**Ground Level**, **Wave Pick**, **Forklift**). If the captain has recounts
   waiting, **Your recounts** is at the top.
3. **Go to** shows the bin. Scan its **check digit**. The location label is not accepted ("Scan the
   check digit on ..."); a bin with no check digit set accepts its code.
4. Scan each item (its code or any barcode). A carton barcode counts in cartons.
   - **Not on record in this bin?** Any item Canary7 knows is accepted, for any client. The screen
     says it is not on record here; if the scan could be more than one thing (the same code at two
     clients, or an item code with several UOMs), pick which. Batch items ask for the batch number,
     and a licence-plate bin asks for the plate. **Add to bin** creates an empty record in the bin,
     exactly as Canary7's own count screen does, and you count it like any other. Its system
     quantity is 0, so any count goes to the captain or a Receiver, and the plan's confirm books the
     stock in.
   - A carton barcode when the bin only holds eaches is a new carton record. It is never counted as
     eaches.
5. Key the count on the keypad and press **Enter**.
   - The count matches the system: it is saved, and you scan the next item.
   - It differs: **Count it again.** If the two counts agree, the count is saved.
   - Still different: count again, up to 4 counts. A count is accepted when it equals the system
     or the previous count.
   - Found more of an item you already counted in this bin (say, at the back)? **Scan it again**
     and enter how many more: the count becomes the total (5 + 3 = 8). There is no recount for it.
6. Tap **Nothing else here**. An item in the system that you did not scan counts as 0, and a second
   tap confirms it.

When the bin is done:

| Outcome | What happens |
|---|---|
| Every count matched | The location is completed in Canary7. If that was the last thing the plan was waiting for (Canary7 shows it as Confirmation pending), the plan is confirmed straight away and the line above the next bin says so ("CC4135 is finished"). |
| A count differs and a captain covers the bin | The differing counts are cleared (Canary7 `recount`), and the same job is assigned to that captain: the first, top to bottom, whose conditions match one of the differing items, else the captain with no conditions (never the counter). It appears under **Your recounts** on the captain's handheld. |
| A count differs and no captain covers the bin | The location is completed and waits in **Plans > Ready to reconcile** for a Receiver. |
| The captain's recount agrees with the first count | Accepted at once: each differing item is reconciled as counted (Adjustment, Cycle Count) and the plan confirms itself if nothing else is left. An item the captain found matching the system needs nothing. |
| The captain's recount matches neither the system nor the first count | The bin goes back to the team: the captain's differing counts are cleared, the job is unassigned, and the profile hands it out again. |
| An old recount with no first count to compare | The location is completed and waits in **Ready to reconcile**, as before. |

Then the **next bin opens straight away**: the same profile's next job, or for the captain the next
recount. A line above it says how the last bin went ("A14-B11-S101 done · 1 count differs - waiting
for a Receiver to reconcile") until the new bin's check digit is scanned. When the profile has no jobs
left, it goes back to the profiles with that line and "No counts waiting".

**Leave bin** releases the job (use it to change profile). If the tab is closed or the handheld restarts in the middle of a bin,
reopening the tab resumes the same bin ("Back where you left off").

Scanner input on the count screen is detected: a burst of digits ending in Enter is a scan, not a
count of 9312345, and it is refused.

---

## What a Receiver does

| Tab | What it is for |
|---|---|
| **Recipes** | Build a count from steps, in the same editor style as the internalsoft recipe editor. Each step is a list of conditions: Client, Item code, Aisle, Bay, Shelf, Location type, Quantity, Days since counted (is / is not / between / starts with / >, <). Tap the joiner between two conditions to choose **AND · must also match** or **OR · can match instead**, as in the portal. Conditions can be bracketed; a condition that is not filled in yet is left out until it is, so an empty OR line never takes every bin. When the step has a Client condition, the **Item code** list only offers that client's items ("Items held by MA-TRL"). The preview lists the step's bins **by aisle**: tap an aisle to see each location with its item codes, clients and quantities (in the record's UOM); a bin that came in through "every other bin" is marked **also**; drag the grip to reorder steps and conditions. **Every other bin these items are in** adds the item's other bins, even outside the range; the preview lists those apart, under **Also counted**, after the bins the conditions match, so a range such as Aisle is between A12 and A16 shows only A12 to A16 above. **Empty bins**: a step with a **Quantity** condition that 0 passes (Quantity = 0, or < 1) also takes the empty bins its other conditions match, shown as Empty and counted as bins with no records; a step without a Quantity condition takes only bins with stock, as before. A Client or Item code condition never takes an empty bin. Steps run as a waterfall: a bin taken by step 1 is not counted again by step 2. The live preview shows bins, records and units, and the split by profile (Forklift 24, Ground Level 7). Bins already in an open plan are skipped and counted separately. **Create counts** makes the plans in Canary7, 100 bins at a time. **Job type pills** (Forklift 114, Ground Level 39) above the preview: click one to see only its bins; click again, or Show all, for every bin. **Create counts** asks for **Bins per plan** (1 to 100, kept on the device): each plan holds one job type, so 300 bins at 30 makes 10 plans, and you can leave a job type out. **Assign to** per job type: choose one or more people and its plans are shared out between them in turn as they are made; nobody chosen leaves the jobs for whoever starts them. |
| **Plans** | **Auto reconcile** (top of Ready to reconcile): enter a percentage (kept on the device, default 5). Every bin whose counts are all within that percentage of the system quantity is counted live ("3 bins · 5 items"); a system quantity of 0 never qualifies. **Auto reconcile** lists them and asks before anything is sent. **Tick bins** (or the tick in the header for all) and **Accept as counted**: each count is reconciled with the change Canary7 offers (counted minus system; 0 is No adjustment), type Adjustment, reason Cycle Count, bin by bin with a read back; the first failure stops it and says how many went through. **Ready to reconcile**: every count waiting in Canary7's Reconciliation pending on plans made here, one line per item, grouped by bin, with who counted it. The number on the tab and the panel counts items, the same as the Reconcile dialog. A bin the captain recounted says **Confirmed by Jo**. **Send to Jo** (the captain who covers that bin) sends a bin back for a recount by the captain: Canary7 deletes its counts (stock does not change), makes a new count job for the bin, and that job goes to the captain and onto their recount list. Use it for a bin that went straight to reconcile, for example because there was no captain yet, or one that still looks wrong. **With the captain**: recounts sent to the captain and not yet done: **Recount pending** until the captain opens it, then **Counting: Jo** with the time they started (the Malpa server records it, since Canary7 has the job with the captain from the moment it is sent). **Assign user** (Open plans): tick plans (each row is one plan's bins of one job type) and choose a person, or Nobody to clear; their count jobs go to that person in Canary7 now. A job someone has started, and a captain's recount, stay where they are. **Open plans**: plans made here (Canary7's own short-pick plans are not shown), in one accordion per profile (Ground Level, Wave Pick, Forklift), in the Count tab's order. A plan has no profile of its own: each bin's job type and work zone picks it, so one plan can sit under two profiles, each showing only its own bins. The heading gives plans, bins counted and who is counting; open it for each plan's bins counted, status, Confirm when it is ready, and **Counting now**: who has a job, the bin they are on and how many are left. Canary7 gives a whole job (many bins) to a counter when they open it and the script takes it back if they leave, so a job with someone on it and bins left is being counted. The plans are found from the Malpa server's record of recipe runs (Canary7 cannot filter plans by name). |
| **Captain** | Set up like the **Recipes** tab. The captains are listed on the left like recipe steps (drag to reorder; **Add captain** adds one). The chosen captain's conditions are built with the recipe editor: **Client**, **Item code**, **Aisle**, **Bay**, **Shelf**, with is / is not / between / starts with, **AND / OR** and brackets. A differing bin goes to the first captain, top to bottom, whose conditions match one of its differing items; a captain with no conditions takes every bin nobody else matches (only the first such captain); with none, unmatched bins go straight to Ready to reconcile, and the tab says so. **Gets** shows, from the stock list, how many bins each captain would get and in which aisles. Changes show **Unsaved changes** with **Save** / **Discard**, as for a recipe; brackets that do not match block Save. Anyone with an active Canary7 login can be a captain; only a Receiver can change them. Every change is logged. Aisles and clients set in 1.7.0 open as "Aisle is ..." OR "Client is ..."; a captain set before 1.7.0 carries on as the one with no conditions. |
| **Clients** | **Declare fully counted** per client. From then on, any class-1 quantity adjustment or cycle-count reconcile for that client is held with a warning: "MA-TRL was fully counted on 27 Nov 2026 by Sam". **Adjust anyway** sends it; **Cancel** stops it. Transfers and status-only changes are not held. |

### Reconcile

**Reconcile** on a bin opens one card per item, like Canary7's own Reconcile dialog:

- **Adjust** by an amount. It starts at what Canary7 offers, counted minus system (43 on hand, 1
  counted: -42), and can be changed. The card shows what stock becomes.
- **No adjustment**: stock stays as it is and the count is closed.
- **Delete**: the count is taken off the plan. Stock is not changed.

**Adjustment type** (Malpa has one, Adjustment), **Reason** (default Cycle Count; required for a client
whose Canary7 setting asks for an adjustment reason, such as Ecoy) and **Comment** (default "Malpa Cycle
Count") apply to the adjusted items. Nothing is sent until every card is valid: no amount that would
leave less than 0, no part units for a whole-unit UOM. Once nothing in the plan is left to count or
reconcile, the plan confirms itself and stock is updated.

If the Malpa server refuses a Receiver action, it now says who it saw: "Canary7 does not list Alex as
a Receiver". It asks Canary7 again before refusing, so a role given in the last 10 minutes counts.

If the client check cannot answer within 4 seconds, the adjustment goes ahead with an amber notice.
Every override, cancel and timeout is written to the audit log.

---

## How the preview knows the profile

A user-initiated plan in Canary7 does **not** always make job type 70. Canary7 runs its own
job-creation rules (`configuration/cc-job-creation`, by sequence, first match wins). The script reads
those rules live and evaluates them the way MySQL would, so the preview matches what Canary7 then
does. A job shows in a profile when the profile has both its job type and the bin's work zone.

The header comment of the script lists every endpoint and when it was confirmed. **Do not change one
without re-probing.**

---

## Install

1. Tampermonkey > Create a new script, then paste `malpa-cyclecount.user.js`, or open its raw GitHub
   URL. It auto-updates from `main`.
2. The script needs `@grant GM_xmlhttpRequest` and `@connect 192.168.1.27` to reach canary7-proxy.
   Tampermonkey asks once per device.

## Proxy (deploy this first)

```
cp proxy/cyclecount_route.py /opt/canary7-proxy/
# canary7_proxy.py, next to the other blueprints:
from cyclecount_route import cyclecount_bp
app.register_blueprint(cyclecount_bp)
systemctl restart canary7-proxy
```

Set these in `/etc/canary7-proxy/proxy.env`. If one is missing, only its own route answers
503 `not_configured`, and the script shows which setting is missing.

| Setting | Value |
|---|---|
| `METABASE_URL`, `METABASE_API_KEY` | already set |
| `CYCLECOUNT_UNIVERSE_CARD_ID` / `_TAGS=warehouse_id` | card **UNIVERSE** in `proxy/sql/cyclecount-cards.sql` |
| `CYCLECOUNT_COMPANY_CARD_ID` / `_TAGS=inventory_id,item_id` | card **COMPANY** |
| `CYCLECOUNT_SHORTPICK_CARD_ID` / `_TAGS=warehouse_id` | card **SHORTPICK** |
| `CYCLECOUNT_DB` | default `/opt/canary7-proxy/data/cyclecount.sqlite`, created on first use |
| `CYCLECOUNT_RECEIVER_ROLE_ID` | `11` |

The three cards were saved on 9 Dec 2026 to database 3, collection 69 ("Claude Questions", where the
suspense cards the proxy already reads live), with Number template tags: **1190** universe, **1191**
client lookup, **1192** short-picks. Those ids are set in `proxy.env` on the VM. The universe card returns about 15,700 rows for
warehouse 10. That is over Metabase's silent 2,000-row cap, so the proxy reads it through the export
endpoint, never `/query`.

The SQLite file holds Malpa's own records: captains (with their conditions, `rules`, and for 1.7.0 handhelds the aisles and clients from their "is" conditions; `POST /cyclecount/captains` saves the whole list), client fully counted, recipes, runs and
escalations. Each change also goes to a `*_log` table with who and when, and nothing is deleted
outright. The proxy identifies the caller from their own Canary7 token (`configuration/user/me`,
cached 10 minutes).

**Order:** proxy and cards first, then release the script. A 1.6.0 handheld reading the 1.7.0 proxy sees one captain (the one who takes everything else, or the first). A 1.7.0 handheld routes by the aisles and clients in each captain's "is" conditions.

---

## Not yet verified on live data

Each of these is behind a confirmation and read back, and on failure the screen says to do it in
Canary7:

- **Reconcile, No adjustment and Delete count**: bodies and routes taken from Canary7's own Reconcile
  dialog and count enquiry grid (bundle read 9 Dec 2026). Up to 1.1.0 the script sent the counted
  number as `new_on_hand_quantity`, with adjustment type 11 and reason 7, which Malpa does not have.
  Canary7 treats that field as the change, so 1.2.0 sends counted minus system, with type 8 and reason
  26, read from Canary7 each time.
- **Plan confirms itself**: `cycle-count/cc-plan/view` then `confirm-plan` when the plan reads 3. A
  floor user may not be allowed to confirm; then the plan waits for a Receiver under Open plans.
- **Part-unit UOMs** (factor above 1): the change offered is `-difference_at_count` as Canary7 stores
  it. Only factor-1 items have been read live.
- **Plans list order**: `sort=-id` on `cycle-count/cc-plan` is assumed to bind.
- **Empty bins in a plan** (1.9.0): `create-and-run-user-initiated` is assumed to take an empty location and give it a count job. If Canary7 leaves them out, the run result shows them under Skipped. On the handheld an empty bin is finished with **Nothing else here** ("Bin is empty, as expected").
- **Captain sends a bin back to the team** (1.7.0): a recount inside an open bin keeps the same job (confirmed), and `unassign-job` puts it back for the profile to hand out. That the profile's next counter gets that job, rather than only new ones, is assumed.
- **Accept as counted / Auto reconcile** (1.7.0): the same reconcile and no-adjustment calls as Reconcile, one bin at a time.

Confirmed on live data on 9 Dec 2026 (CC3664, A14-B11-S101, stock unchanged): **Send to captain**. A recount on
a count waiting to be reconciled deletes it and gives the bin a new count job (2217091, Ground Level), which
`assign-job` handed to the captain; a second recount in the same bin reuses that job. A captain's own
counts do not go to the captain (a recount of your own count is not a second opinion).

Confirmed on live data on 9 Dec 2026 (MA-TRL bin A0-B07-S32, plan CC4135, stock unchanged): adding an
item not on record (`create-inventory` -> a 0 record, read back, counted, completed, plan confirmed and
closed). The added record stays in the bin at 0 on hand afterwards, as any emptied record does.

## Checking a change

There are no test files in the repo. Before shipping, run `node --check malpa-cyclecount.user.js`
for syntax, then try the change on MA-TRL (company 46) with the console open.
`window.__malpaCycleCount` exposes the state and the pure functions.
