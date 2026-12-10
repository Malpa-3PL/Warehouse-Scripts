# malpa-invtools.user.js — Malpa Inventory Tools

A Tampermonkey userscript that adds **Malpa Inventory Tools** to the Canary7 sidebar. It replaces the
Retool app "Inventory Tool Dashboard" and runs inside Canary7 with your own Canary7 login. Nothing
in it holds a key. Version 1.1.4.

It opens as its own tab at the end of Canary7's tab bar. Everything that changes Canary7 shows what
it will do and asks first. Writes only happen in warehouse 10 (Darra).

## Returns

Type the container (licence plate) first.

- **Check in all returns...** finds every open return receipt whose lines are all still to check
  in. It lists the lines and books each one onto the container with the **Check-in and Locate**
  profile (12).
  - Returns with no lines are left as they are. Lines already received are not booked again.
  - Every line is booked in eaches, using the item's Each unit of measure.
  - A batch-tracked item asks for its batch number, and an expiry if it has one. **Skip this line**
    leaves that line alone. **Stop here** ends the run.
  - Afterwards the receipts are read again, and the result says how many lines Canary7 confirms.
  - The container does not have to exist in Canary7 first. Tested on MA-TRL on 9 Dec 2026.
- **Check out container...** lists every record still putaway-pending on that container. For each
  one it unlocates the record and then deletes it. Those receipts go back to check-in pending.
  - A blank container is refused. Canary7 ignores a blank plate and would return every container
    in the warehouse.
  - A record held by an open putaway job is skipped and listed. Cancel or finish the job, then run
    it again.
  - Unlocating leaves the putaway job behind, empty. The Retool app did the same.

## Soft allocation

Pick the **Company**. Optionally type an **Item code** to work only on shipments holding that item.
The whole shipment is still allocated or freed, not just that item.

- **Run** needs a sort as well (**Shipment number** or **Created**). It takes the part-allocated and
  unallocated shipments in the pool and soft allocates them, 200 at a time, in that order. It then
  counts how many are now fully allocated. Run it after every receival.
- **Remove Soft Allocation** takes soft allocation off every part or fully allocated shipment in the
  Darra pool. It asks first.

If Canary7 returns a shipment for a different company, or one that does not hold exactly the item
code typed, the shipment is left out. Canary7's own item filter also matches longer codes (WBT-00
finds WBT-001). A different company stops the run before anything changes.

## Cycle counts

**Close short-pick cycle counts...** closes every open plan Canary7 made for a short pick (named
`user_initiated_job_...`). Plans made in Malpa Cycle Count (`user_initiated_<time>`) are not touched.

## Today's replen

Today's replenishment plans, open and finished, split into the **6:00** wave (before 10:00
Brisbane time) and the **12:00** wave. **Refresh** reads them again. Little Ripples UOM Replen plans
are left out, and so are their moves in the replenishers table.

- **Replenishers today**: everyone who finished a replen move in today's plans, with how many,
  their last move (time, item, to-location) and their **rate per hour**. Only the time between
  moves made within **10 minutes** of each other counts: a longer gap (a break, other work, the
  wait between the 6:00 and 12:00 waves) is left out, and so is the move straight after it, since
  how long that one took is unknown. There is no minimum time, so a short run reads high (two
  moves a minute apart is 60/h). No rate until two moves land within 10 minutes of each other.
  Hover the rate to see how many moves and minutes it is based on. **Click a replenisher** to
  open their moves: each one's time, the gap since the move before, item, from, to, quantity,
  plan, and whether it counted in the rate (first move, gap over 10 minutes, or counted). Moves made in Malpa Replen and in Canary7's own replen
  screen both count.
- **Each plan opens** to its jobs: item, from, to, quantity, status, who it is assigned to, and
  who finished it and when. Open jobs come first. The bar shows how much of the plan is done.
- **Open Malpa Replen** opens the handheld replen screen, when Malpa Replen is installed on the
  same browser.

Read-only: nothing in this section writes to Canary7.

## Fixed from the Retool app

- The replen list showed open plans only (Retool sent `close=1`), so a plan vanished as soon as
  it was finished.

- Paging no longer loops forever when a client has exactly 100, 200, ... shipments. Past the last
  page, Canary7 serves the last page again.
- Check-in no longer uses the first unit of measure it finds, which could be a carton, and no longer
  falls back to a hard-coded one.
- Fully received lines are no longer received again.
- The batch number is now actually sent.
- Check out can no longer run on a blank container, and it asks first.
- Remove soft allocation and Close cycle counts now ask first.

## Not ported

These were in the export, but no button on its screen used them:

- the replen run queries (templates 7 Default, 13 Lou Lou, 15 Ecoy)
- the replen delete query
- the two "vagrants" warnings, whose queries did not exist

## Checking a change

There are no test files in the repo. Run `node --check malpa-invtools.user.js` for syntax, then try
the change in Canary7 with the console open. Writes go on MA-TRL (company 46) only.
`window.__malpaInvTools` exposes the state, the pure functions and the flows.
