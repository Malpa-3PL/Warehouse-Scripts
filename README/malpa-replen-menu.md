# malpa-replen-menu.user.js — Malpa Replen

A Tampermonkey userscript that adds a **Malpa Replen** item to the Canary7 sidebar on the Zebra
TC51 handhelds. It replaces Canary7's *Replenishment Job Execution* screen with a faster one.
Version 1.7.2.

It does not touch Canary7's own replen screen. The older `malpa-replen.user.js` (which annotates
that screen) can stay installed alongside it; they use different prefixes (`mrp-` here).

---

## What the operator does

1. Tap **Malpa Replen** in the sidebar. It opens as a **Malpa Replen** tab at the end of Canary7's tab
   bar, like Malpa Pick and Malpa Transfer. Tap a profile: the first job is on screen at once.
2. Scan the **item** (item code or any of its barcodes).
3. **Units** are pre-filled with the job quantity. Press Enter, or change them with − / +.
4. Scan the **check digit** on the to-location. The move saves in the background and the next job
   is already showing.

Canary7's screen needs about six actions per job, with a fixed 0.5 s delay before every step. This
needs three, with no waiting.

On the job screen:

| Control | What it does |
|---|---|
| **% bar** (top bar) | Progress for the **selected profile only**: done today / (done today + open), e.g. "90/191 today · Replenishment Profile 47%". Tap it to open your next jobs, five rows tall with its own scroll. |
| **Scan row** (bottom) | One slim field docked above Exit / Skip, always on screen. It never opens the keyboard by itself, so the job stays visible; tap the field if you need to type. |
| **Pencil** beside the to-location | Change the to-location. The bin field opens in the bottom dock (not over the screen), so the job stays visible; scan the bin or type part of its code (`%` is a wildcard) and pick from the list. |
| **NEW to-location** | When Canary7's locating rule says `NEW` (the item has no home), the to-location shows **NEW** and the job runs as normal: item, units, then the dock asks for the location you put it in. Scan the bin's label (or pick it from the typed list), then **scan its check digit** as usual: choosing a bin never replaces the check digit. |
| **To-location contents** | Every SKU already in that bin and its quantity in EA. The job's item is marked "This item". |
| **One job, one operator** | Same rule as Canary7's own screen. A job can be worked only once a fresh read from Canary7 shows it assigned to you. Until then the card says "Checking this job is yours..." and scans are refused. A free job is claimed and then read back; if someone else got it first, the app says who has it and moves on. A job assigned to anyone else never appears in your queue. Every save checks again just before it is sent: if the job has been closed or given to someone else, nothing is sent and History says so ("Not saved: Canary7 gave this job to ..."). |
| **Update banner** | Tampermonkey only checks for updates about once a day. The app checks the published copy when it opens and every 30 minutes, and shows "Malpa Replen X is out - tap here to update" when there is a newer one. |
| **Live quantities** | The from-location on-hand and the to-bin contents are re-read every 30 seconds while a job is on screen, and again whenever you come back to the replen tab or the browser. A failed re-read keeps the last good figures. The step you are on and the units you typed are not touched. |
| **Live job queue** | The job list is re-read from Canary7 as each job starts and every 30 seconds, after any save still on its way has landed. Jobs done elsewhere or reassigned to someone else drop out, and jobs newly assigned to you appear. If the job on screen is done or given to someone else, it says so ("now assigned to Calvin") and moves to your next job. A job is only claimed after that check, so it never takes one off a colleague. A job this handheld has already saved never comes back, even if Canary7's list is a moment behind. The "no jobs" screen picks up new work by itself. |
| **Busy-database retry** | When Canary7's database is too busy to take a save (a "deadlock" error), the app sends the save again by itself up to 3 times over about 10 seconds. That error means nothing moved, so sending it again is safe. If it still fails, History shows "Canary7 was busy and did not save this" with **Check and retry**, and the job is not offered again, since the stock has already been moved. |
| **Skip job** | Takes the job off you, asks who should get it (everyone with the Receiver role, search as you type), then starts your next job. **Leave unassigned** puts it back in the pool. |
| **Back** | Steps back one step on this job: from the check digit to units (to change the quantity) or, on a NEW job, to the location step (the location is emptied so a different one can be scanned); from units to the item. Nothing is saved by going back. With the change-location field open, Back just closes it. |
| **Exit** | Releases the current job (same as Canary7's Exit) and goes back to the profiles. |
| **Malpa Replen tab** | Tap another Canary7 tab to switch away and the job waits. Tap the Malpa Replen tab (or the sidebar item) to come back to the same job. The **x** on the tab (or Esc) closes it; nothing is unassigned, and reopening resumes the same job. |
| **History** | Today's moves, with **Mine** and **Everyone** tabs: Saving, Saved, Failed, Check, Skipped. Every finished move is sent to Supabase (`replen.moves`) through canary7-proxy `POST /replen-history`, so history survives a cleared browser and operators see each other's moves. This handheld keeps its own copy too, and resends anything the proxy missed. |
| **Orange quantities** | The on-hand at the from-location and this item's quantity already in the to-location show as orange chips. When the units entered differ from the job (e.g. 12 against a job of 11), the entered amount shows as an orange chip and the job's own quantity gets a thin line through it, so it is clear the orange number is the one being moved. |
| **Copy text** | Long-press (or drag) any code on the screen, such as a location, item or barcode, to select and copy it. While text is selected the script stops pulling focus back to the scan field and holds its background refreshes, so the selection stays until you copy it. Tap anywhere to deselect and scanning carries on. |
| **Sun / moon** (top bar) | Switches between light and dark mode. The choice is remembered on that handheld; until someone chooses, it follows the device's own setting. Dark uses the Malpa Portal's dark palette. |

---

## How it works

Everything here was confirmed on 30 Nov 2026 from Canary7's own app code (the
`ReplenishmentJobExecutionComponent` in its Angular bundle) and read-only probes. The header
comment of the script lists each endpoint and the evidence. **Don't change one without
re-probing.**

| Step | Call |
|---|---|
| Profiles | `configuration/replenishment-profile&expand=replenishmentProfileJobTypes,replenishmentProfileVerifications` |
| Job list | `inventory/replenishment-detail/get-replenishment-jobs&profile_id=&location_id=&per-page=400` |
| Start a job | `inventory/replenishment-detail/assign-replenishment-job&job_id=` (only if nobody holds it) |
| Save | `inventory/replenishment-detail/execute-replenishment-job&job_instruction_id=&container_no=&location_id=&quantity=&profile_id=` |
| Short move | `cycle-count/cc-plan/create-plan-after-picking-last&location_id=<from>` (what Canary7 does) |
| Skip / Exit | `job/job/unassign-job&job_id=`, then `job/job/assign-job&job_id=&user_id=` |
| Skip list | `configuration/user&status=1&per-page=400&expand=roles`, filtered to role 11 (Receiver) |
| Bin contents / live on-hand | `inventory/inventory&location_code=` (prefix match, filtered on `location_id`) |

### Why it is fast

- **Job lists are prefetched** for every profile the moment the menu opens, so tapping a profile
  shows the first job without a wait.
- **Saves run in the background**, one at a time, while the next job is already on screen.
- **Check digits are checked on the device**, exactly as Canary7 does. There is no call to wait for.
- The start location is the operator's **last to-location**, remembered per warehouse. It only
  sets the job order (`order_by = start_position`), so it is safe to fill in automatically.

### Rules you must not break

1. **Quantity is base units on the save.** `quantity = units × itemUnitOfMeasure.factor`. Canary7
   does the same. Sending cartons as eaches moves the wrong amount.
2. **`location_id` on the save is the to-location.** A changed location is just a different id.
3. **Never re-send a save blind.** Execute is not idempotent. *Check and retry* re-reads the job
   list first: if the instruction is gone or closed, it marks the entry Saved without sending.
4. **A Canary7 refusal (HTTP 500 with a numeric `code`) is final.** It is shown as Failed with
   Canary7's reason and is never retried automatically.
5. **Fail open on unknown stock.** The over-move guard (units × factor must not exceed live
   on-hand) only blocks when the on-hand figure is known. A lookup miss allows the move. This is
   the lesson from `malpa-replen` Incident 3: a wrong block stops the floor.
6. **An empty job list is HTTP 500 code 1150**, not `[]`. It means "no jobs", not an error.
7. **Follow the profile's verifications.** 1 = to check digit, 2 = units, 3 = item. A profile with
   none (UOM Adjust) saves straight after units. Verification id 7 on profile 7 is ignored, as
   Canary7's own screen ignores it.

---

## Testing and shipping

```bash
node malpa-replen-menu.test.js
```

It must print `ALL n CHECKS PASSED` (223 at 1.7.2). The harness runs the real script in a stubbed DOM with
payloads shaped like the live ones. It covers the units maths, the execute parameters, short moves
raising a cycle count, refusals not being retried, retry checking Canary7 first, skip and
reassign, the 1150 empty list, profiles with no verifications, the light / dark toggle, and the tab
framework (Canary7's panes hidden and restored with dataset bookkeeping, the grace window, close
handing the screen back to the tab that was active).

Ship with the `release-userscript` skill. Bump `@version` **and** the `VERSION` constant together,
or Tampermonkey will not update the handhelds.

---

## Known gaps

- **The % bar shows only your own list for now.** Team progress (done today ÷ done + open, per
  profile) is read from `GET http://192.168.1.27:8790/replen-progress?warehouse_id=` on the
  canary7-proxy. **That route doesn't exist yet.** Until it does, the bar shows "Your list: done /
  to go". The route should return `{ ok: true, profiles: { "7": { done, open }, ... } }`. Source:
  Metabase db 3, `replenishment_detail` (status 1/2 open, 3 closed) joined to `job.job_type_id`
  and `replenishment_profile_job_type`, for jobs created today in that warehouse.
- **Shared history needs the Supabase setup.** Run `canary7-proxy/sql/replen-history.sql` (Virtual-Machine
  repo) and put the `replen_writer` DSN on the VM. Until then the proxy spools moves to disk and the
  Everyone tab says shared history is unavailable; each handheld still keeps its own.
- **Labour tracking.** Canary7's screen calls `startInstructionActivity` for shift users. This
  screen doesn't yet.
- **Exit and Skip unassign the job.** Jobs are often pre-assigned to an operator when the replen
  runs. Exit releases it, the same as Canary7's own Exit button. Closing or switching tabs keeps it.
- **Not yet tried on a TC51.** Everything above is checked offline and against Canary7's code. The
  first live run should be one job on the MA-TRL test account or a low-risk bin, with the console
  open.
