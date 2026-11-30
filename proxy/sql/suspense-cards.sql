-- =============================================================================
-- Malpa Suspense - the two Metabase cards behind canary7-proxy /suspense/*
--
-- DRAFTS. Table and column names come from the SONAR engine's queries
-- (inventory, location, item, company, shipment_header, shipment_detail,
-- soft_allocated_qty, leading_status_id, suspended_quantity) and are believed
-- right. The ones marked VERIFY were not seen in any query in the repos -
-- check them with metabase_describe_table before saving the card.
--
-- Save both as NATIVE questions in collection 83 ("Tamper Monkey"), which the
-- proxy's Metabase key can already read, then put their ids in proxy.env:
--   SUSPENSE_LIST_CARD_ID=<id>     SUSPENSE_LIST_CARD_TAGS=warehouse_id
--   SUSPENSE_ORDERS_CARD_ID=<id>   SUSPENSE_ORDERS_CARD_TAGS=item_id,location_id,company_id
-- Template tags are type Number. The proxy finds columns BY NAME - keep the aliases.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- CARD 1: "Suspense - suspended inventory"     tag: {{warehouse_id}} (Number, required)
-- One row per inventory record with suspended stock. Columns the script reads:
--   inventory_id, location_id, location_code, item_id, item_code, description,
--   company_id, company_code, item_unit_of_measure_id, factor, uom,
--   suspended_quantity, on_hand_quantity, allocated_quantity, inventory_status,
--   suspended_at, suspended_by (optional), orders_unable_to_allocate
-- suspended_by may be left NULL: the handheld then reads it from the inventory
-- log (the user who short-picked). If the log is in this database too, join it
-- here instead and the handheld skips that call.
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
  inv.item_unit_of_measure_id,                                   -- VERIFY column name
  COALESCE(iuom.factor, 1)                 AS factor,            -- VERIFY table item_unit_of_measure
  uom.name                                 AS uom,               -- VERIFY table unit_of_measure
  inv.suspended_quantity,
  inv.on_hand_quantity,
  COALESCE(inv.allocated_quantity, 0)      AS allocated_quantity,
  inv.inventory_status,                                          -- VERIFY (may be a status id)
  inv.updated_at                           AS suspended_at,      -- unix seconds; the time the record last changed,
                                                                 -- normally the short pick. The log time wins when found.
  NULL                                     AS suspended_by,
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
WHERE COALESCE(inv.suspended_quantity, 0) > 0
  AND l.warehouse_id = {{warehouse_id}}                          -- VERIFY location.warehouse_id
ORDER BY inv.updated_at, l.location_code;


-- -----------------------------------------------------------------------------
-- CARD 2: "Suspense - affected orders"
--   tags: {{item_id}} (Number, required), {{company_id}} (Number, optional),
--         {{location_id}} (Number, optional - see the note on `kind`)
-- One row per order. Columns the script reads:
--   shipment_header_id, shipment_number, company_id, leading_status_id,
--   quantity, unallocated_qty, on_hold, created_at, kind ('allocated' | 'unallocated')
--
-- `kind`:
--   unallocated = in the pool with this item short (the "unable to allocate" count)
--   allocated   = In Wave / Pick Pending holding this item. "Send back to pool"
--                 acts on these. Ideally only orders whose pick instruction is
--                 FROM this location: if job_instruction (VERIFY) carries
--                 from_location_id + shipment_detail_id, swap the EXISTS below
--                 in so the list is exactly the orders allocated to this record.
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
  CASE WHEN sh.leading_status_id = 1 THEN 'unallocated' ELSE 'allocated' END AS kind
FROM shipment_header sh
JOIN shipment_detail sd ON sd.shipment_header_id = sh.id
WHERE sd.item_id = {{item_id}}
  [[ AND sh.company_id = {{company_id}} ]]
  AND sh.leading_status_id IN (1, 2, 3)
  AND sh.shipment_number NOT LIKE '%##%'
  AND (
        sh.leading_status_id IN (2, 3)
     OR (sd.quantity - COALESCE(sd.soft_allocated_qty, 0)) > 0
  )
  -- Location-exact version of the allocated half (VERIFY job_instruction columns):
  -- [[ AND (sh.leading_status_id = 1 OR EXISTS (
  --        SELECT 1 FROM job_instruction ji
  --        WHERE ji.shipment_detail_id = sd.id AND ji.from_location_id = {{location_id}})) ]]
GROUP BY sh.id, sh.shipment_number, sh.company_id, sh.leading_status_id, sh.on_hold, sh.created_at
ORDER BY kind, sh.created_at;
