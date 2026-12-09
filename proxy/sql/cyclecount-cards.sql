-- =============================================================================
-- Malpa Cycle Count - the Metabase cards behind canary7-proxy /cyclecount/*
--
-- SAVED 9 Dec 2026 to database 3 ("Canary7 malpa"), collection 69 ("Claude Questions"), and set in
-- /etc/canary7-proxy/proxy.env:
--   CYCLECOUNT_UNIVERSE_CARD_ID=1190      CYCLECOUNT_UNIVERSE_CARD_TAGS=warehouse_id
--   CYCLECOUNT_COMPANY_CARD_ID=1191       CYCLECOUNT_COMPANY_CARD_TAGS=inventory_id,item_id
--   CYCLECOUNT_SHORTPICK_CARD_ID=1192     CYCLECOUNT_SHORTPICK_CARD_TAGS=warehouse_id
-- Change a query here AND in its card.
-- Template tags are type Number. The proxy reads columns BY NAME - keep the aliases.
--
-- All three were run against live data on 9 Dec 2026 before this file was written:
--   universe, warehouse 10: 15,690 rows / 9,245 locations, 650 rows already in an open plan.
--   That is over Metabase's silent 2,000-row cap, so the proxy reads this card through the
--   export endpoint (/api/card/:id/query/json), never /query.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- UNIVERSE: every class-1 (Inventory) record with stock, joined to its location, plus one row per
-- empty class-1 location (inventory_id NULL, on_hand_quantity 0) - malpa-cyclecount 1.9.0 and later
-- bring those in only for a step with a Quantity condition ("Quantity = 0"). Changed 10 Dec 2026;
-- warehouse 10 then: 25,922 rows, 19,492 locations, 10,264 of them empty.
-- tag {{warehouse_id}} (Number, required, default 10)
-- The recipe preview runs entirely on these rows in the browser. open_plan = the location is
-- already in a cycle-count plan that is not Closed (leading_status_id < 4: 1 Count Pending,
-- 2 Reconciliation Pending, 3 Confirmation Pending - configuration/config/get-cc-plan-status).
-- template_field_4 is carried because Canary7's own job-creation rule 7 (Wave Pick) reads it.
-- -----------------------------------------------------------------------------
SELECT
  inv.id                         AS inventory_id,
  l.id                           AS location_id,
  l.location_code,
  l.template_field_1             AS aisle,
  l.template_field_2             AS bay,
  l.template_field_3             AS shelf,
  l.template_field_4             AS level4,
  l.location_type_id,
  lt.name                        AS location_type,
  l.work_zone_id,
  l.allocation_zone_id,
  l.pick_sequence,
  l.last_cycle_count_date,
  inv.item_id,
  i.item_code,
  i.description                  AS item_description,
  i.company_id,
  c.company_code,
  COALESCE(inv.on_hand_quantity, 0) AS on_hand_quantity,
  inv.item_unit_of_measure_id,
  iu.factor,
  u.name                         AS uom,
  IF(op.location_id IS NULL, 0, 1) AS open_plan
FROM location l
LEFT JOIN inventory inv       ON inv.location_id = l.id AND inv.on_hand_quantity > 0
LEFT JOIN item i              ON i.id = inv.item_id
LEFT JOIN company c           ON c.id = i.company_id
LEFT JOIN location_type lt    ON lt.id = l.location_type_id
LEFT JOIN item_unit_of_measure iu ON iu.id = inv.item_unit_of_measure_id
LEFT JOIN unit_of_measure u   ON u.id = iu.unit_of_measure_id
-- A correlated EXISTS here timed Metabase out (HTTP 500, 9 Dec 2026); the derived table does not.
LEFT JOIN (SELECT DISTINCT location_id FROM cc_plan_location WHERE leading_status_id < 4) op
                              ON op.location_id = l.id
WHERE l.warehouse_id = {{warehouse_id}}
  AND l.location_class_id = 1
  AND l.status = 1
ORDER BY l.pick_sequence, l.location_code, i.item_code;


-- -----------------------------------------------------------------------------
-- COMPANY: which client an adjustment is about (the "client fully counted" guard).
-- tags {{inventory_id}}, {{item_id}} (Number, both optional - the proxy sends one)
-- -----------------------------------------------------------------------------
SELECT i.company_id, c.company_code, i.id AS item_id, i.item_code
FROM item i
JOIN company c ON c.id = i.company_id
WHERE 1 = 1
  [[ AND i.id = (SELECT inv.item_id FROM inventory inv WHERE inv.id = {{inventory_id}}) ]]
  [[ AND i.id = {{item_id}} ]]
LIMIT 1;


-- -----------------------------------------------------------------------------
-- SHORTPICK: short-pick cycle counts still waiting (approved default 7, 9 Dec 2026: left alone,
-- listed for Receivers; a Receiver may close the ones that never got a job).
-- tag {{warehouse_id}} (Number, required, default 10)
-- Short-pick plans have no template and are not user-initiated. Run 9 Dec 2026, warehouse 10:
-- 464 locations at Count Pending, every one with a job instruction (so "close the ones with no job"
-- has nothing to close today; the action stays for when it does).
-- -----------------------------------------------------------------------------
SELECT
  p.id                 AS plan_id,
  p.plan_no,
  p.created_at,
  pl.id                AS plan_location_id,
  pl.location_id,
  l.location_code,
  pl.job_instruction_id,
  ji.job_id,
  j.job_type_id,
  j.user_id            AS job_user_id
FROM cc_plan p
JOIN cc_plan_location pl     ON pl.plan_id = p.id
JOIN location l              ON l.id = pl.location_id
LEFT JOIN job_instruction ji ON ji.id = pl.job_instruction_id
LEFT JOIN job j              ON j.id = ji.job_id
WHERE p.warehouse_id = {{warehouse_id}}
  AND p.template_id IS NULL
  AND pl.user_initiated IS NULL
  AND pl.leading_status_id = 1
ORDER BY p.created_at DESC
LIMIT 2000;
