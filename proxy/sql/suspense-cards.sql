-- =============================================================================
-- Malpa Suspense - the two Metabase cards behind canary7-proxy /suspense/*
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
