-- =============================================================================
-- Malpa Suspense - the Metabase cards behind canary7-proxy /suspense/*
--
-- 0.4.0 (saved 4 Dec 2026, collection 69, database 3) - THE PROXY'S DEFAULTS NOW:
--   card 1173  "Suspense - suspended inventory v2"  tag warehouse_id          (1161 + orders_blocked, available_elsewhere)
--   card 1172  "Suspense - affected orders v2"      tags item_id, inventory_id (required), company_id, warehouse_id
--   card 1174  "Suspense - other locations"         tags item_id (required), inventory_id, warehouse_id
-- Their SQL is at the END of this file. 1161/1162 below stay saved and untouched, so a proxy that
-- has not been redeployed keeps working.
--
-- LIVE (saved 1 Dec 2026, database 3 "Canary7 malpa"):
--   card 1161  "Suspense - suspended inventory"   tag warehouse_id
--   card 1162  "Suspense - affected orders"       tags item_id, company_id, inventory_id (+ location_id fallback)
-- Every column was checked against information_schema and both cards were run
-- against live data before saving. They were saved to collection 69 (Claude
-- Questions) because the Claude key cannot curate collection 83 - MOVE BOTH to
-- collection 83 ("Tamper Monkey") so the proxy's Metabase key can read them.
-- The proxy defaults to these ids; SUSPENSE_LIST_CARD_ID / SUSPENSE_ORDERS_CARD_ID
-- in proxy.env override them. Template tags are type Number. The proxy finds
-- columns BY NAME - keep the aliases.
--
-- How a short pick shows up in the database (measured 1 Dec 2026 on
-- A7-B11-S206 / RK600-MIDNIGHT-S and A5-B02-S205 / SCUPT-ZIP-BDY-BLK-XL):
--   * the picker's job_instruction against that inventory record closes with
--     status_id = 3 within ~2 s of inventory.updated_at, updated_by = picker;
--   * Canary7 then raises an item-less cycle-count instruction at the bin;
--   * inventory.updated_by is NOT the picker - do not use it;
--   * shipment_detail_child.reason_code is usually empty for these, so it can't
--     be the source either;
--   * the logging service records transaction_type "short pick" (direction
--     "from" at the bin) - the handheld's fallback when the card has no name.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- CARD 1161: "Suspense - suspended inventory"   tag: {{warehouse_id}} (Number, required, default 10)
-- -----------------------------------------------------------------------------
SELECT
  inv.id                                   AS inventory_id,
  inv.location_id,
  l.location_code,
  inv.item_id,
  i.item_code,
  i.description,
  i.company_id,
  co.company_code,
  inv.item_unit_of_measure_id,
  COALESCE(iuom.factor, 1)                 AS factor,
  uom.name                                 AS uom,
  inv.suspended_quantity,
  inv.on_hand_quantity,
  COALESCE(inv.allocated_quantity, 0)      AS allocated_quantity,
  inv.inventory_status,
  COALESCE(sp.updated_at, inv.updated_at)  AS suspended_at,
  u.name                                   AS suspended_by,
  sp.updated_by                            AS suspended_by_user_id,
  sp.reference_number                      AS short_pick_order,
  (
    SELECT COUNT(DISTINCT sh.id)
    FROM shipment_detail sd
    JOIN shipment_header sh ON sh.id = sd.shipment_header_id
    WHERE sd.item_id = inv.item_id
      AND sh.company_id = i.company_id
      AND sh.leading_status_id = 1
      AND (sd.quantity - COALESCE(sd.soft_allocated_qty, 0)) > 0
      AND sh.shipment_number NOT LIKE '%##%'
  )                                        AS orders_unable_to_allocate
FROM inventory inv
JOIN location l   ON l.id = inv.location_id
JOIN item i       ON i.id = inv.item_id
JOIN company co   ON co.id = i.company_id
LEFT JOIN item_unit_of_measure iuom ON iuom.id = inv.item_unit_of_measure_id
LEFT JOIN unit_of_measure uom       ON uom.id = iuom.unit_of_measure_id
LEFT JOIN job_instruction sp ON sp.id = (
  SELECT ji.id FROM job_instruction ji FORCE INDEX (fk_job_detail_from_location)
  WHERE ji.from_location_id = inv.location_id
    AND ji.inventory_id = inv.id
    AND ji.status_id = 3
    AND ji.updated_at <= inv.updated_at + 60
  ORDER BY ji.updated_at DESC, ji.id DESC
  LIMIT 1)
LEFT JOIN users u ON u.id = sp.updated_by
WHERE COALESCE(inv.suspended_quantity, 0) > 0
  AND l.warehouse_id = {{warehouse_id}}
ORDER BY suspended_at, l.location_code;


-- -----------------------------------------------------------------------------
-- CARD 1162: "Suspense - affected orders"
--   tags: {{item_id}} (Number, required), {{company_id}} (Number, optional),
--         {{inventory_id}} (Number, optional - the proxy sends it),
--         {{location_id}} (Number, optional - older fallback, no longer sent)
-- kind:
--   unallocated = In Pool with this item short (the "unable to allocate" count)
--   allocated   = In Wave / Pick Pending with a line hard-allocated
--                 (shipment_detail_child.inventory_id) to THIS inventory record
--                 (Zaynne, 1 Dec 2026). Measured: every Pick Pending child carries an
--                 inventory_id; In Wave children mostly do not yet, so an In Wave
--                 order appears here only once it is hard-allocated to the record.
-- shipment_detail_ids = this item's line ids on the order (comma list). The handheld
-- sends ONLY these lines back to the pool (shipment-detail/send-to-pool), never the
-- whole order.
-- -----------------------------------------------------------------------------
SELECT
  sh.id                                    AS shipment_header_id,
  sh.shipment_number,
  sh.company_id,
  sh.leading_status_id,
  SUM(sd.quantity)                         AS quantity,
  SUM(sd.quantity - COALESCE(sd.soft_allocated_qty, 0)) AS unallocated_qty,
  sh.on_hold,
  sh.created_at,
  CASE WHEN sh.leading_status_id = 1 THEN 'unallocated' ELSE 'allocated' END AS kind,
  GROUP_CONCAT(DISTINCT sd.id ORDER BY sd.id) AS shipment_detail_ids
FROM shipment_header sh
JOIN shipment_detail sd ON sd.shipment_header_id = sh.id
WHERE sd.item_id = {{item_id}}
  [[ AND sh.company_id = {{company_id}} ]]
  AND sh.leading_status_id IN (1, 2, 3)
  AND sh.shipment_number NOT LIKE '%##%'
  AND (
       (sh.leading_status_id = 1 AND (sd.quantity - COALESCE(sd.soft_allocated_qty, 0)) > 0)
    OR (sh.leading_status_id IN (2, 3) AND EXISTS (
          SELECT 1
          FROM shipment_detail_child sdc
          JOIN inventory ai ON ai.id = sdc.inventory_id
          WHERE sdc.shipment_detail_id = sd.id
            [[ AND sdc.inventory_id = {{inventory_id}} ]]
            [[ AND ai.location_id = {{location_id}} ]]
       ))
  )
GROUP BY sh.id, sh.shipment_number, sh.company_id, sh.leading_status_id, sh.on_hold, sh.created_at
ORDER BY kind, sh.created_at;


-- -----------------------------------------------------------------------------
-- CARD 1163: "Suspense - Zendesk requesters"   (database 2, Gideon Supabase; no tags)
-- Canary7 company id -> Zendesk organization + requester, from the Retool mirror.
-- retool.zd_company_requester.id IS the Canary7 company id (checked row by row
-- against company.id, 1 Dec 2026). Ids are 14-digit text; the proxy casts them.
-- -----------------------------------------------------------------------------
SELECT
  id                AS company_id,
  organization_id,
  zd_requester      AS requester_id,
  organization_name,
  company
FROM retool.zd_company_requester
WHERE zd_requester IS NOT NULL
  AND zd_requester <> ''
  AND zd_requester <> '9999'
ORDER BY id;


-- =============================================================================
-- 0.4.0 CARDS
-- =============================================================================


-- -----------------------------------------------------------------------------
-- CARD 1172: "Suspense - affected orders v2"
--   tags: {{item_id}}, {{inventory_id}} (Number, required), {{company_id}}, {{warehouse_id}} (Number, optional)
--   One row per open order (leading status 1-8; 9 Awaiting Dispatch is shipped in practice) with kind:
--     short_picked  this item's line was short-picked against THIS record (child left with inventory_id NULL
--                   and a reason; a closed pick instruction on the record references the order)
--     picking       an open pick instruction (job_instruction.status_id 1/2) on this record, any header status
--     soft          In Pool / In Wave, fully soft-allocated, no hard allocation yet
--     unallocated   In Pool, item short
--   short_picked / picking / soft need the line FULLY allocated (soft_allocated_qty >= quantity).
--   covered_elsewhere = 1 when other available stock covers the order, oldest order first (running total of
--   need against available_elsewhere): it can still ship once this record is dealt with (Zaynne, 4 Dec).
--   Available elsewhere / other locations (Zaynne, 4 Dec 2026), one rule in all three cards:
--     free = on_hand - allocated - suspended > 0, inventory_status available, not this record, same warehouse,
--     and either location class 1 (Inventory) not of type Quarantine, or a tote: a licence plate in a
--     class 9 (User) location with nothing allocated. Never packing desks (6), DES (4), receiving (3),
--     system (11) or a user location without a tote.
-- -----------------------------------------------------------------------------
WITH
item_lines AS (
  SELECT sd.id AS sd_id, sd.shipment_header_id, sd.quantity, COALESCE(sd.soft_allocated_qty, 0) AS soft
  FROM shipment_detail sd
  JOIN shipment_header sh ON sh.id = sd.shipment_header_id
  WHERE sd.item_id = {{item_id}}
    [[ AND sh.company_id = {{company_id}} ]]
    AND sh.leading_status_id BETWEEN 1 AND 8
    AND sh.shipment_number NOT LIKE '%##%'
),
picking AS (
  SELECT ln.sd_id, SUM(sdc.quantity) AS need
  FROM item_lines ln
  JOIN shipment_detail_child sdc ON sdc.shipment_detail_id = ln.sd_id
  JOIN job_instruction ji ON ji.id = sdc.job_instruction_id
  WHERE sdc.inventory_id = {{inventory_id}} AND ji.status_id IN (1, 2)
  GROUP BY ln.sd_id
),
shorted AS (
  SELECT ln.sd_id, SUM(sdc.quantity) AS need
  FROM item_lines ln
  JOIN shipment_header sh ON sh.id = ln.shipment_header_id
  JOIN shipment_detail_child sdc ON sdc.shipment_detail_id = ln.sd_id
  WHERE sdc.inventory_id IS NULL AND COALESCE(sdc.reason_code, '') <> ''
    AND EXISTS (SELECT 1 FROM job_instruction ji
                WHERE ji.inventory_id = {{inventory_id}} AND ji.item_id = {{item_id}}
                  AND ji.status_id = 3 AND ji.reference_number = sh.shipment_number)
  GROUP BY ln.sd_id
),
hard AS (
  SELECT DISTINCT sdc.shipment_detail_id AS sd_id
  FROM item_lines ln JOIN shipment_detail_child sdc ON sdc.shipment_detail_id = ln.sd_id
  WHERE sdc.inventory_id IS NOT NULL
),
tagged AS (
  SELECT ln.*, sh.shipment_number, sh.company_id, sh.leading_status_id, sh.on_hold, sh.created_at,
    CASE
      WHEN s.sd_id IS NOT NULL AND ln.soft >= ln.quantity THEN 'short_picked'
      WHEN p.sd_id IS NOT NULL AND ln.soft >= ln.quantity THEN 'picking'
      WHEN sh.leading_status_id = 1 AND ln.soft < ln.quantity THEN 'unallocated'
      WHEN sh.leading_status_id IN (1, 2) AND h.sd_id IS NULL AND ln.soft >= ln.quantity THEN 'soft'
    END AS kind,
    COALESCE(s.need, p.need, ln.quantity) AS need
  FROM item_lines ln
  JOIN shipment_header sh ON sh.id = ln.shipment_header_id
  LEFT JOIN shorted s ON s.sd_id = ln.sd_id
  LEFT JOIN picking p ON p.sd_id = ln.sd_id
  LEFT JOIN hard h ON h.sd_id = ln.sd_id
),
orders AS (
  SELECT shipment_header_id, shipment_number, company_id, leading_status_id, on_hold, created_at,
    MIN(CASE kind WHEN 'short_picked' THEN 1 WHEN 'picking' THEN 2 WHEN 'soft' THEN 3 ELSE 4 END) AS k,
    SUM(quantity) AS quantity, SUM(GREATEST(quantity - soft, 0)) AS unallocated_qty, SUM(need) AS need_qty,
    GROUP_CONCAT(DISTINCT sd_id ORDER BY sd_id) AS shipment_detail_ids
  FROM tagged WHERE kind IS NOT NULL
  GROUP BY shipment_header_id, shipment_number, company_id, leading_status_id, on_hold, created_at
),
elsewhere AS (
  SELECT COALESCE(SUM(GREATEST(inv.on_hand_quantity - COALESCE(inv.allocated_quantity, 0) - COALESCE(inv.suspended_quantity, 0), 0)), 0) AS qty
  FROM inventory inv
  JOIN location l ON l.id = inv.location_id
  LEFT JOIN location_type lt ON lt.id = l.location_type_id
  WHERE inv.item_id = {{item_id}} AND inv.id <> {{inventory_id}}
    [[ AND l.warehouse_id = {{warehouse_id}} ]]
    AND COALESCE(inv.inventory_status, 'available') = 'available'
    AND (
         (l.location_class_id = 1 AND COALESCE(lt.name, '') <> 'Quarantine')
      OR (l.location_class_id = 9 AND COALESCE(inv.license_plate_no, '') <> '' AND COALESCE(inv.allocated_quantity, 0) = 0)
    )
)
SELECT o.shipment_header_id, o.shipment_number, o.company_id, o.leading_status_id, o.quantity, o.unallocated_qty,
  o.on_hold, o.created_at,
  CASE o.k WHEN 1 THEN 'short_picked' WHEN 2 THEN 'picking' WHEN 3 THEN 'soft' ELSE 'unallocated' END AS kind,
  o.shipment_detail_ids, o.need_qty,
  e.qty AS available_elsewhere,
  CASE WHEN o.k = 4 THEN NULL
       ELSE SUM(CASE WHEN o.k < 4 THEN o.need_qty ELSE 0 END) OVER (ORDER BY o.k = 4, o.created_at, o.shipment_header_id ROWS UNBOUNDED PRECEDING)
  END AS cum_need,
  CASE WHEN o.k = 4 THEN 0
       WHEN SUM(CASE WHEN o.k < 4 THEN o.need_qty ELSE 0 END) OVER (ORDER BY o.k = 4, o.created_at, o.shipment_header_id ROWS UNBOUNDED PRECEDING) <= e.qty THEN 1
       ELSE 0
  END AS covered_elsewhere
FROM orders o CROSS JOIN elsewhere e
ORDER BY o.k, o.created_at


-- -----------------------------------------------------------------------------
-- CARD 1173: "Suspense - suspended inventory v2"
--   tag: {{warehouse_id}} (Number, required, default 10). Card 1161 plus:
--     orders_blocked      short_picked + picking orders on the record (fully allocated lines) that other
--                         stock does not cover - the table's "Orders Blocked" column and default sort
--     available_elsewhere other available stock of the item, base units
--   Available elsewhere / other locations (Zaynne, 4 Dec 2026), one rule in all three cards:
--     free = on_hand - allocated - suspended > 0, inventory_status available, not this record, same warehouse,
--     and either location class 1 (Inventory) not of type Quarantine, or a tote: a licence plate in a
--     class 9 (User) location with nothing allocated. Never packing desks (6), DES (4), receiving (3),
--     system (11) or a user location without a tote.
-- -----------------------------------------------------------------------------
WITH
susp AS (
  SELECT inv.id AS r_id, inv.item_id, i.company_id, l.warehouse_id
  FROM inventory inv
  JOIN location l ON l.id = inv.location_id
  JOIN item i ON i.id = inv.item_id
  WHERE COALESCE(inv.suspended_quantity, 0) > 0
    AND l.warehouse_id = {{warehouse_id}}
),
elsewhere AS (
  SELECT s.r_id,
    COALESCE(SUM(GREATEST(o.on_hand_quantity - COALESCE(o.allocated_quantity, 0) - COALESCE(o.suspended_quantity, 0), 0)), 0) AS qty
  FROM susp s
  LEFT JOIN inventory o ON o.item_id = s.item_id AND o.id <> s.r_id
    AND COALESCE(o.inventory_status, 'available') = 'available'
    AND EXISTS (
      SELECT 1 FROM location ol LEFT JOIN location_type olt ON olt.id = ol.location_type_id
      WHERE ol.id = o.location_id AND ol.warehouse_id = s.warehouse_id
        AND ((ol.location_class_id = 1 AND COALESCE(olt.name, '') <> 'Quarantine')
          OR (ol.location_class_id = 9 AND COALESCE(o.license_plate_no, '') <> '' AND COALESCE(o.allocated_quantity, 0) = 0)))
  GROUP BY s.r_id
),
picking AS (
  SELECT s.r_id, sh.id AS sh_id, sh.created_at, SUM(sdc.quantity) AS need
  FROM susp s
  JOIN shipment_detail_child sdc ON sdc.inventory_id = s.r_id
  JOIN job_instruction ji ON ji.id = sdc.job_instruction_id AND ji.status_id IN (1, 2)
  JOIN shipment_detail sd ON sd.id = sdc.shipment_detail_id
  JOIN shipment_header sh ON sh.id = sd.shipment_header_id
  WHERE sh.leading_status_id BETWEEN 1 AND 8
    AND COALESCE(sd.soft_allocated_qty, 0) >= sd.quantity
  GROUP BY s.r_id, sh.id, sh.created_at
),
shorted AS (
  SELECT s.r_id, sh.id AS sh_id, sh.created_at, SUM(sdc.quantity) AS need
  FROM susp s
  JOIN shipment_detail sd ON sd.item_id = s.item_id
  JOIN shipment_header sh ON sh.id = sd.shipment_header_id AND sh.company_id = s.company_id
  JOIN shipment_detail_child sdc ON sdc.shipment_detail_id = sd.id
  WHERE sh.leading_status_id BETWEEN 1 AND 8
    AND sh.shipment_number NOT LIKE '%##%'
    AND COALESCE(sd.soft_allocated_qty, 0) >= sd.quantity
    AND sdc.inventory_id IS NULL AND COALESCE(sdc.reason_code, '') <> ''
    AND EXISTS (SELECT 1 FROM job_instruction ji
                WHERE ji.inventory_id = s.r_id AND ji.item_id = s.item_id
                  AND ji.status_id = 3 AND ji.reference_number = sh.shipment_number)
  GROUP BY s.r_id, sh.id, sh.created_at
),
blocked AS (
  SELECT r_id, sh_id, created_at, MAX(need) AS need
  FROM (SELECT * FROM picking UNION ALL SELECT * FROM shorted) u
  GROUP BY r_id, sh_id, created_at
),
blocked_cum AS (
  SELECT b.r_id, b.sh_id,
    SUM(b.need) OVER (PARTITION BY b.r_id ORDER BY b.created_at, b.sh_id ROWS UNBOUNDED PRECEDING) AS cum
  FROM blocked b
),
blocked_n AS (
  SELECT c.r_id, SUM(c.cum > COALESCE(e.qty, 0)) AS orders_blocked
  FROM blocked_cum c LEFT JOIN elsewhere e ON e.r_id = c.r_id
  GROUP BY c.r_id
)
SELECT
  inv.id                                   AS inventory_id,
  inv.location_id,
  l.location_code,
  inv.item_id,
  i.item_code,
  i.description,
  i.company_id,
  co.company_code,
  inv.item_unit_of_measure_id,
  COALESCE(iuom.factor, 1)                 AS factor,
  uom.name                                 AS uom,
  inv.suspended_quantity,
  inv.on_hand_quantity,
  COALESCE(inv.allocated_quantity, 0)      AS allocated_quantity,
  inv.inventory_status,
  COALESCE(sp.updated_at, inv.updated_at)  AS suspended_at,
  u.name                                   AS suspended_by,
  sp.updated_by                            AS suspended_by_user_id,
  sp.reference_number                      AS short_pick_order,
  (
    SELECT COUNT(DISTINCT sh.id)
    FROM shipment_detail sd
    JOIN shipment_header sh ON sh.id = sd.shipment_header_id
    WHERE sd.item_id = inv.item_id
      AND sh.company_id = i.company_id
      AND sh.leading_status_id = 1
      AND (sd.quantity - COALESCE(sd.soft_allocated_qty, 0)) > 0
      AND sh.shipment_number NOT LIKE '%##%'
  )                                        AS orders_unable_to_allocate,
  COALESCE(bn.orders_blocked, 0)           AS orders_blocked,
  COALESCE(e.qty, 0)                       AS available_elsewhere
FROM inventory inv
JOIN susp s       ON s.r_id = inv.id
JOIN location l   ON l.id = inv.location_id
JOIN item i       ON i.id = inv.item_id
JOIN company co   ON co.id = i.company_id
LEFT JOIN item_unit_of_measure iuom ON iuom.id = inv.item_unit_of_measure_id
LEFT JOIN unit_of_measure uom       ON uom.id = iuom.unit_of_measure_id
LEFT JOIN job_instruction sp ON sp.id = (
  SELECT ji.id FROM job_instruction ji FORCE INDEX (fk_job_detail_from_location)
  WHERE ji.from_location_id = inv.location_id
    AND ji.inventory_id = inv.id
    AND ji.status_id = 3
    AND ji.updated_at <= inv.updated_at + 60
  ORDER BY ji.updated_at DESC, ji.id DESC
  LIMIT 1)
LEFT JOIN users u ON u.id = sp.updated_by
LEFT JOIN blocked_n bn ON bn.r_id = inv.id
LEFT JOIN elsewhere e  ON e.r_id = inv.id
ORDER BY suspended_at, l.location_code


-- -----------------------------------------------------------------------------
-- CARD 1174: "Suspense - other locations"
--   tags: {{item_id}} (Number, required), {{inventory_id}}, {{warehouse_id}} (Number, optional)
--   The row accordion. Ordered shelves first, most available first. LIMIT 50.
--   Available elsewhere / other locations (Zaynne, 4 Dec 2026), one rule in all three cards:
--     free = on_hand - allocated - suspended > 0, inventory_status available, not this record, same warehouse,
--     and either location class 1 (Inventory) not of type Quarantine, or a tote: a licence plate in a
--     class 9 (User) location with nothing allocated. Never packing desks (6), DES (4), receiving (3),
--     system (11) or a user location without a tote.
-- -----------------------------------------------------------------------------
SELECT
  inv.id                                   AS inventory_id,
  l.id                                     AS location_id,
  l.location_code,
  lc.name                                  AS location_class,
  lt.name                                  AS location_type,
  NULLIF(inv.license_plate_no, '')         AS license_plate_no,
  CASE WHEN l.location_class_id = 9 THEN 1 ELSE 0 END AS is_tote,
  inv.on_hand_quantity,
  COALESCE(inv.allocated_quantity, 0)      AS allocated_quantity,
  COALESCE(inv.suspended_quantity, 0)      AS suspended_quantity,
  GREATEST(inv.on_hand_quantity - COALESCE(inv.allocated_quantity, 0) - COALESCE(inv.suspended_quantity, 0), 0) AS available_quantity,
  COALESCE(iuom.factor, 1)                 AS factor,
  uom.name                                 AS uom
FROM inventory inv
JOIN location l ON l.id = inv.location_id
LEFT JOIN location_class lc ON lc.id = l.location_class_id
LEFT JOIN location_type lt  ON lt.id = l.location_type_id
LEFT JOIN item_unit_of_measure iuom ON iuom.id = inv.item_unit_of_measure_id
LEFT JOIN unit_of_measure uom       ON uom.id = iuom.unit_of_measure_id
WHERE inv.item_id = {{item_id}}
  [[ AND inv.id <> {{inventory_id}} ]]
  [[ AND l.warehouse_id = {{warehouse_id}} ]]
  AND COALESCE(inv.inventory_status, 'available') = 'available'
  AND inv.on_hand_quantity - COALESCE(inv.allocated_quantity, 0) - COALESCE(inv.suspended_quantity, 0) > 0
  AND (
       (l.location_class_id = 1 AND COALESCE(lt.name, '') <> 'Quarantine')
    OR (l.location_class_id = 9 AND COALESCE(inv.license_plate_no, '') <> '' AND COALESCE(inv.allocated_quantity, 0) = 0)
  )
ORDER BY is_tote, available_quantity DESC, l.location_code
LIMIT 50
