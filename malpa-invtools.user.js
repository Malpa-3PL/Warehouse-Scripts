// ==UserScript==
// @name         Malpa Inventory Tools
// @namespace    https://malpa.canary7.com
// @version      1.1.5
// @description  Inventory supervisor tools inside Canary7 - book returns onto a container, un-receive a container, run or remove soft allocation, close Canary7's short-pick cycle counts, today's replen waves. Replaces the Retool "Inventory Tool Dashboard".
// @author       Malpa 3PL
// @homepageURL  https://github.com/Malpa-3PL/Warehouse-Scripts
// @supportURL   https://github.com/Malpa-3PL/Warehouse-Scripts/issues
// @updateURL    https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-invtools.user.js
// @downloadURL  https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-invtools.user.js
// @match        https://*.canary7.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/* =============================================================================
 * MALPA INVENTORY TOOLS - a port of the Retool app "Inventory Tool Dashboard".
 *
 *  Returns          Check in: every open return receipt is booked onto one container (licence
 *                   plate) with the Check-in and Locate profile. Check out: every putaway-pending
 *                   record on that container is un-received (unlocate, then delete).
 *  Soft allocation  Run it for one client (part + unallocated shipments in the pool), or remove it
 *                   (part + fully allocated); optionally only the shipments holding one item code.
 *                   Run after every receival.
 *  Cycle counts     Close every open plan Canary7 made for a short pick (user_initiated_job_*).
 *  Replen           Today's replenishment plans, split into the 6:00 and 12:00 waves. Each plan
 *                   opens into its jobs (assigned to, done by, when), and a table shows every
 *                   replenisher's moves today, their last move and their rate per hour.
 *
 * Every call goes out with the operator's own Canary7 session; nothing here holds a key.
 *
 * -----------------------------------------------------------------------------
 * CALLS - copied from the Retool export (resource "C7 V2" = the legacy monolith), and checked
 * read-only on 9 Dec 2026 where noted. Writes are exactly the Retool app's, except as listed
 * under CHANGED FROM RETOOL.
 *
 *  RETURNS     GET receiving/receipt-header&close=1&receipt_type_id=2&leading_status=101
 *              &trailing_status=101 - open returns, all lines still to check in. Filters bind
 *              (9 Dec: 18 rows, every one type 2). Many returns have NO lines (Ret-BP108408,
 *              Ret-BP109047): nothing to book, they are skipped.
 *  LINES       GET receiving/receipt-detail&receipt_header_id=&expand=item
 *  UOM         GET configuration/item-unit-of-measure&item_code=  -> rows carry item_id and
 *              factor (WBT-001: id 39 Each factor 1, id 13528 Carton factor 6).
 *  PROFILE     GET configuration/receiving-profile/my-list -> 12 "Check-in and Locate",
 *              check_in_by 1, dock REC-01 (55944).
 *  CHECK IN    POST receiving/receiving/checkin {check_in_by, item_id, item_unit_of_measure_id,
 *              license_plate_no, quantity, receipt_id: <receipt_num>, receiving_profile_id}
 *              The Retool body. CONFIRMED 9 Dec 2026 on MA-TRL (Ret-TESTING-INVTOOLS-1, WBT-001 x1,
 *              plate SC-TESTINV1, which did not exist beforehand): 200 {location, license_plate_no};
 *              open_quantity 1 -> 0, receipt 101 -> 103, receipt-container 55798 status 103 with uom 39,
 *              to A11-B08-S11, putaway job 2220631. The plate needs no container record.
 *              quantity is in the UOM named by the id (malpa-receiving 2.6.1),
 *              so the Each UOM is always used and the quantity is eaches.
 *              Batch items also send batch_no + batch_expiry - without batch_no Canary7 answers
 *              500 'Undefined array key "batch_no"' before writing anything (check-in-locate).
 *              'Undefined array key "company"' comes AFTER the stock is committed: it is a
 *              success, never retried (malpa-receiving C7_COMMIT_THEN_FAIL).
 *  CONTAINER   GET receiving/receipt-container&status_id=103&license_plate_no=  EXACT match
 *              (SC-600 -> 0 rows, SC-6007 -> its rows). A BLANK plate is ignored and returns
 *              every putaway-pending record in the warehouse (364 on 9 Dec), so a blank plate is
 *              refused here and every row is re-checked against the plate.
 *  UNLOCATE    GET receiving/receipt-container/unlocate&id=  (GET that mutates, 103 -> 102)
 *              CONFIRMED 9 Dec 2026 on the record above, straight after check-in: 200, status 102,
 *              job and location cleared; delete -> {status:204}; receipt back to 101, open 1. It
 *              leaves the putaway job (2220631) behind with 0 instructions, as Retool's did.
 *  DELETE      DELETE receiving/receipt-container/delete&id=  - done as a pair per record, one at
 *              a time (unlocate-receipt). 500 naming fk_job_detail_job = an open putaway job holds
 *              the record: skipped and listed, never retried.
 *  SHIPMENTS   GET shipment/shipment-header&status_id=1&soft_allocation_status=1|2|3&company_id=
 *              (no close = open only). company_id and soft_allocation_status bind. item_code is a
 *              CONTAINS match (9 Dec: WBT-00 -> 181, WBT-001 -> 168) and each row's `items` is its
 *              item codes, so the optional item filter is re-checked exactly here.
 *  SOFT RUN    POST shipment/shipment-detail/soft-allocation-multiple-shipments&per-page=1000
 *              body = the shipment rows as read, up to 200 a call.
 *  SOFT REMOVE POST outbound shipment/shipment-detail/remove-soft-allocation-multiple-shipments
 *              body = the shipment rows as read, up to 200 a call.
 *  CC PLANS    GET cycle-count/cc-plan&close=1&per-page=200  (name filter is ignored, so all
 *              pages are read and filtered here)   CLOSE  GET cycle-count/cc-plan/close&id=
 *  REPLEN      GET inventory/replenishment-plan-header&sort=-created_at&per-page=100
 *              Retool sent close=1, which means OPEN plans only (checked 9 Dec 2026): finished
 *              plans vanished from the list. Not sent here; today's plans are filtered locally.
 *  REPLEN JOBS GET inventory/replenishment-detail&replenishment_plan_id=&expand=job,job.user,
 *              job.jobInstructions,job.jobInstructions.item,job.jobInstructions.toLocation,fromLocation
 *              The filter is replenishment_plan_id; replenishment_plan_header_id is silently
 *              ignored (all 54,000 rows). Detail status 1 open, 3 done, 4 no job made.
 *              Done by = the done instruction's updated_by (job.user_id is cleared on
 *              completion). An open instruction's updated_by is whoever ran the plan: not used.
 *  USERS       GET configuration/user&fields=id,name   (names for updated_by)
 *
 * CHANGED FROM RETOOL (each one a way the Retool app could do damage):
 *  - Paging stops on x-pagination-page-count, or on a short page, or on a page with no new ids.
 *    Past the last page Canary7 re-serves the last page, so Retool's "until a short page" loop
 *    never ended when a client had exactly 100, 200, ... shipments.
 *  - Check-in uses the item's Each UOM. Retool took the first UOM row for the code, falling back
 *    to a hard-coded id 18708; a carton row would have booked factor-times the stock.
 *  - Lines already fully received (open_quantity 0) are skipped. Retool re-posted their full
 *    quantity, and the profile allows over-receiving.
 *  - Retool asked for a batch number and then never sent it.
 *  - Check-out refuses a blank plate (see CONTAINER) and asks first. Retool did neither.
 *  - Remove soft allocation and Close cycle counts ask first and say how many.
 *  - The cycle-count filter matches the plan NAME only. Retool also matched any text field.
 *  - Writes are refused outside warehouse 10: the Retool queries hard-coded it.
 *
 * NOT PORTED - present in the export but not reachable from its screen: the replen run queries
 * (templates 7 Default, 13 Lou Lou, 15 Ecoy) and delete; the "vagrants" confirm dialogs, whose
 * queries (Starting_Process2, Book_Out_Vagrants) do not exist.
 * ========================================================================== */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 0. CONSTANTS
  // ---------------------------------------------------------------------------
  const VERSION = '1.1.5';
  const TAG = '[Malpa Inventory Tools]';
  const API = 'https://stgauth.canary7.com/index.php?r=';
  const OUTBOUND = 'https://malpa.canary7.com/outbound/api/wms/v1/';
  const LIVE_WAREHOUSE = '10';
  const WAREHOUSE_CODE = { 10: 'Darra' };
  const RETURN_RECEIPT_TYPE = 2;
  const RETURN_PROFILE_ID = 12;          // Check-in and Locate
  const SHIP_PER_PAGE = 100;
  const SOFT_BATCH = 200;
  const CC_PER_PAGE = 200;
  const CC_TARGET = 'user_initiated_job';
  const CC_CONCURRENCY = 3;
  const PACE_MS = 250;                    // between un-receive pairs
  const PAGE_GUARD = 200;
  const SHIP_FIELDS = 'id,customer_order_reference,reject_reason,company.soft_allocation_status,event_status_id,leading_status_id,trailing_status_id,company.shipment_delete_reason_class,company.shipment_hold_reason_class,on_hold,hold_comment,company.shipment_cancel_reason_class,itemImages,soft_allocation_status,shipment_type.name,shipment_number,items,warehouse.warehouse_code,company.company_code,address.ship_to_name,address.ship_to_city,address.country.name,address.ship_to_instructions,carrier.name,carrier_service.name,shipmentDetailCount,detailQuantities,created_at,planned_dispatch_date,inPoolDetailsCount,total_quantity,routing_code,customer_code';
  const SHIP_EXPAND = 'carrier,items,itemImages,company,warehouse,address.country,detailQuantities,inPoolDetailsCount,shipmentDetailCount,carrier_service,eventStatus,shipment_type';
  const REPLEN_ORDER = ['Default Replenishment Template', 'Lou Lou Replenishment Template', 'Ecoy Replen'];
  const REPLEN_HIDDEN = ['little ripples uom replen'];   // template names left out of Today's replen (lower case)
  const REPLEN_CONCURRENCY = 3;
  const RATE_MAX_GAP = 1200;              // seconds (20 min): a longer gap between two moves is a break, not replen time
  const BNE_OFF = 10 * 3600;              // Brisbane, UTC+10, no daylight saving
  const DETAIL_EXPAND = 'job,job.user,job.jobInstructions,job.jobInstructions.item,job.jobInstructions.toLocation,fromLocation';
  const DETAIL_FIELDS = 'id,replenishment_plan_id,quantity,status_id,job_id,job.user_id,job.user.name,job.jobInstructions.status_id,job.jobInstructions.updated_at,' +
    'job.jobInstructions.updated_by,job.jobInstructions.quantity,job.jobInstructions.item.item_code,job.jobInstructions.toLocation.location_code,fromLocation.location_code';

  // ---------------------------------------------------------------------------
  // 1. AUTH + API
  // ---------------------------------------------------------------------------
  function getToken() {
    for (const store of [localStorage, sessionStorage]) {
      try {
        for (const key of ['access_token', 'token', 'id_token', 'auth_token']) {
          const v = store.getItem(key);
          if (v && v.length > 20) return v.trim().replace(/^"|"$/g, '').replace(/^Bearer\s+/i, '').trim();
        }
      } catch (_) {}
    }
    return null;
  }
  function warehouseId() {
    try { const w = (localStorage.getItem('warehouse_id') || '').replace(/"/g, '').trim(); if (/^\d+$/.test(w)) return w; } catch (_) {}
    return LIVE_WAREHOUSE;
  }
  function headers(json) {
    const h = { Accept: 'application/json', Authorization: 'Bearer ' + getToken(), 'x-warehouse-id': warehouseId() };
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }
  function qs(params) {
    return Object.keys(params || {}).filter(k => params[k] !== undefined && params[k] !== null)
      .map(k => '&' + encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('');
  }
  function intHeader(res, name) {
    try { const n = parseInt(res.headers.get(name), 10); return Number.isFinite(n) && n > 0 ? n : null; } catch (_) { return null; }
  }

  /** One call. Resolves {data, pageCount}; throws an Error with status, raw (C7's own message) and c7code. */
  async function call(method, url, body) {
    if (R.expired) { const e = new Error('Your Canary7 session has expired. Sign in again.'); e.code = 'SESSION_EXPIRED'; throw e; }
    let res;
    try { res = await fetch(url, { method, headers: headers(body !== undefined), body: body !== undefined ? JSON.stringify(body) : undefined }); }
    catch (_) { const e = new Error('No connection to Canary7 - check the network.'); e.network = true; throw e; }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (res.ok) return { data, pageCount: intHeader(res, 'x-pagination-page-count') };
    const raw = String((data && data.message) || (typeof data === 'string' ? data.slice(0, 400) : ''));
    const e = new Error(friendly(res.status, raw));
    e.status = res.status; e.body = data; e.raw = raw;
    e.c7code = data && (data['error-info'] != null ? data['error-info'] : data.code);
    if (res.status === 401 || /jwt expired/i.test(raw)) { e.code = 'SESSION_EXPIRED'; markExpired(); }
    console.warn(TAG, method, url.replace(API, ''), res.status, raw);
    throw e;
  }
  const legacy = (method, route, params, body) => call(method, API + route + qs(params), body);
  const outbound = (method, path, body) => call(method, OUTBOUND + path, body);

  /** Canary7 messages are often stack traces. Show a sentence; keep the original in e.raw and the console. */
  function friendly(status, m) {
    m = String(m || '');
    if (status === 401 || /jwt expired/i.test(m)) return 'Your Canary7 session has expired. Sign in again.';
    if (status === 403) return 'Canary7 refused this (403). You may not have permission, or the session has expired.';
    if (/fk_job_detail_job/i.test(m)) return 'An open putaway job still holds this record.';
    if (m && m.length < 160 && !/exception|stack|sql|\.php/i.test(m)) return m;
    return 'Canary7 could not do that (HTTP ' + status + ').';
  }

  // ---------------------------------------------------------------------------
  // 2. PURE LOGIC  (no DOM, no network)
  // ---------------------------------------------------------------------------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmt(n) { return Number(n || 0).toLocaleString('en-AU'); }
  function plural(n, one, many) { return fmt(n) + ' ' + (Number(n) === 1 ? one : (many || one + 's')); }
  function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }
  function rowsOf(d) { if (Array.isArray(d)) return d; if (d && Array.isArray(d.data)) return d.data; if (d && Array.isArray(d.items)) return d.items; return []; }
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  /**
   * Every page of a list. fetchPage(p) -> {data, pageCount}. Stops on the page count when Canary7
   * sends one, else on a short page, else on a page that adds no new id (Canary7 re-serves the
   * last page past the end). Rows are de-duplicated by id.
   */
  async function collectPages(fetchPage, perPage, onPage) {
    const out = [], seen = new Set();
    let pageCount = null;
    for (let p = 1; p <= PAGE_GUARD; p++) {
      const r = await fetchPage(p);
      const rows = rowsOf(r && r.data);
      if (pageCount === null && r && r.pageCount) pageCount = r.pageCount;
      let fresh = 0;
      for (const row of rows) {
        const id = row && row.id;
        if (id == null) { out.push(row); fresh++; continue; }
        if (!seen.has(id)) { seen.add(id); out.push(row); fresh++; }
      }
      if (onPage) onPage(p, pageCount, out.length);
      if (pageCount ? p >= pageCount : (rows.length < perPage || fresh === 0)) break;
    }
    return out;
  }

  /** The quantity to book for a receipt line, in eaches. Never-touched lines may carry a null open_quantity. */
  function lineQty(d) {
    const open = d ? d.open_quantity : null;
    const q = (open === null || open === undefined || open === '') ? d && d.quantity : open;
    const n = Number(q);
    return Number.isFinite(n) ? n : 0;
  }

  /**
   * The UOM to book a line in, and the quantity in that UOM. Eaches (factor 1) whenever the item has
   * them; otherwise the smallest UOM that divides the quantity exactly; otherwise an error.
   */
  function uomFor(uomRows, itemId, qty) {
    const mine = (uomRows || []).filter(r => Number(r.item_id) === Number(itemId))
      .sort((a, b) => (Number(a.factor) || 1) - (Number(b.factor) || 1));
    if (!mine.length) return { error: 'No unit of measure found for this item.' };
    for (const r of mine) {
      const f = Number(r.factor) || 1;
      if (qty % f === 0) return { uom: r, quantity: qty / f };
    }
    return { error: 'No unit of measure fits ' + fmt(qty) + ' (smallest is ' + ((mine[0].unit_of_measure || mine[0].unitOfMeasure || {}).name || 'factor ' + mine[0].factor) + ').' };
  }

  function needsBatch(item) { return Number(item && item.enable_batch) === 1; }

  /** YYYY-MM-DD (or blank) -> the "YYYY-MM-DD 00:00:00" Canary7 accepts, or null. */
  function expiryValue(s) {
    s = String(s || '').trim();
    if (!s) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    return m ? s + ' 00:00:00' : undefined;
  }

  /** The Retool check-in body, plus batch fields for a batch item. */
  function checkinBody(line, plate, profile, batch) {
    const body = {
      check_in_by: (profile && profile.check_in_by) || 1,
      item_id: line.itemId,
      item_unit_of_measure_id: line.uomId,
      license_plate_no: plate,
      quantity: line.quantity,
      receipt_id: line.receiptNum,
      receiving_profile_id: (profile && profile.id) || RETURN_PROFILE_ID
    };
    if (batch) { body.batch_no = batch.batch; body.batch_expiry = expiryValue(batch.expiry) || null; }
    return body;
  }

  /** Check-in committed the stock and then failed: a success, never to be retried. */
  function isCommitThenFail(err) { return /undefined array key\s+["']?company["']?/i.test(String((err && (err.raw || err.message)) || '')); }
  function isOpenJob(err) { return /fk_job_detail_job/i.test(String((err && (err.raw || err.message)) || '')); }
  function isFatal(err) { return !!err && (err.code === 'SESSION_EXPIRED' || err.status === 403 || err.network); }

  function normPlate(s) { return String(s == null ? '' : s).trim().toUpperCase(); }
  function onPlate(rows, plate) { const p = normPlate(plate); return p ? (rows || []).filter(r => normPlate(r && r.license_plate_no) === p) : []; }

  function normName(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]+/g, '_'); }
  /** Canary7's short-pick plans: user_initiated_job_<time>. Malpa Cycle Count's own are user_initiated_<time> and are not touched. */
  function isShortPickPlan(plan) { return normName(plan && plan.name).includes(CC_TARGET); }

  const _coll = (typeof Intl !== 'undefined' && Intl.Collator) ? new Intl.Collator('en', { numeric: true, sensitivity: 'base' }) : null;
  function sortShipments(rows, mode) {
    return rows.slice().sort((a, b) => mode === 'shipment_number'
      ? ((_coll ? _coll.compare(String(a.shipment_number || ''), String(b.shipment_number || '')) : String(a.shipment_number || '').localeCompare(String(b.shipment_number || ''))) || (a.id - b.id))
      : a.id - b.id);
  }
  /** C7's item_code filter on shipments is a contains match (WBT-00 finds WBT-001): keep only shipments holding exactly this item. */
  function hasItem(ship, code) {
    const want = String(code || '').trim().toUpperCase();
    if (!want) return true;
    const list = Array.isArray(ship && ship.items) ? ship.items.map(i => (i && (i.item_code || i)) || '') : String((ship && ship.items) || '').split(',');
    return list.some(x => String(x).trim().toUpperCase() === want);
  }
  function foreignRows(rows, companyCode) { return rows.filter(s => ((s.company || {}).company_code) !== companyCode); }

  /** Today's replen plans (Brisbane, UTC+10, no daylight saving) split at 10:00 into the two waves. */
  function replenWaves(plans, nowSec) {
    if (!Array.isArray(plans)) return { wave1: [], wave2: [] };
    const OFF = BNE_OFF, day = bneDay;
    const hour = (t) => new Date((t + OFF) * 1000).getUTCHours();
    const today = day(nowSec);
    const hidden = (p) => REPLEN_HIDDEN.includes(String(((p.replenishment_template || {}).name) || '').trim().toLowerCase());
    const mine = plans.filter(p => p && p.created_at && day(p.created_at) === today && !hidden(p));
    const rank = (p) => { const i = REPLEN_ORDER.indexOf(((p.replenishment_template || {}).name) || ''); return i < 0 ? 99 : i; };
    const flat = (arr) => arr.slice().sort((a, b) => rank(a) - rank(b) || a.created_at - b.created_at).map(p => ({
      id: p.id,
      template: (p.replenishment_template || {}).name || '',
      jobs: p.replenishmentDetailsCount,
      status: (p.replenishment_status || {}).description || '',
      by: (p.users || {}).name || '',
      time: new Date((p.created_at + OFF) * 1000).toISOString().slice(11, 16)
    }));
    return { wave1: flat(mine.filter(p => hour(p.created_at) < 10)), wave2: flat(mine.filter(p => hour(p.created_at) >= 10)) };
  }

  const bneDay = (t) => new Date((t + BNE_OFF) * 1000).toISOString().slice(0, 10);
  const bneTime = (t) => t ? new Date((t + BNE_OFF) * 1000).toISOString().slice(11, 16) : '';
  const bneTimeSec = (t) => t ? new Date((t + BNE_OFF) * 1000).toISOString().slice(11, 19) : '';
  const DETAIL_STATUS = { 1: 'Open', 2: 'In progress', 3: 'Done', 4: 'No job' };

  /** One replen-detail row -> what the accordion shows. users: {id: name}. */
  function replenJob(d, users) {
    const job = (d && d.job) || null;
    const ins = (job && job.jobInstructions) || [];
    const first = ins[0] || {};
    const done = ins.filter(i => Number(i.status_id) === 3).sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0))[0];
    const name = (id) => id == null ? '' : ((users && users[id]) || 'User ' + id);
    const st = Number(d && d.status_id);
    return {
      id: d && d.id,
      item: ((first.item || {}).item_code) || '',
      from: ((d && d.fromLocation) || {}).location_code || '',
      to: ((first.toLocation || {}).location_code) || '',
      qty: Number((d && d.quantity) != null ? d.quantity : first.quantity) || 0,
      status: DETAIL_STATUS[st] || (st ? 'Status ' + st : ''),
      done: st === 3 || !!done,
      assigned: job ? (((job.user || {}).name) || name(job.user_id)) : '',
      doneById: done ? done.updated_by : null,
      doneBy: done ? name(done.updated_by) : '',
      doneAt: done ? done.updated_at : null
    };
  }

  /**
   * Each replenisher's day, from the jobs of today's plans: moves done today, their last move and a
   * rate. Only gaps of 20 minutes or less between two moves count as replen time; a longer gap
   * (a break, other work, the wait between waves) is left out, and the move after it is not
   * counted in the rate either, since its time is unknown. Rate = moves that came within 20
   * minutes of the previous one / the time those gaps add up to. No minimum time: two moves a
   * minute apart read 60/h. No such move (or only same-second moves): no rate.
   */
  function replenUsers(jobs, nowSec) {
    const today = bneDay(nowSec), by = {};
    for (const j of jobs || []) {
      if (!j || !j.done || !j.doneAt || j.doneById == null || bneDay(j.doneAt) !== today) continue;
      const u = by[j.doneById] || (by[j.doneById] = { id: j.doneById, name: j.doneBy, done: 0, first: j.doneAt, last: j.doneAt, lastJob: j, moves: [] });
      u.done++;
      u.moves.push(j);
      if (j.doneAt < u.first) u.first = j.doneAt;
      if (j.doneAt >= u.last) { u.last = j.doneAt; u.lastJob = j; }
    }
    return Object.keys(by).map(k => {
      const u = by[k];
      // moves: oldest first, each with its gap since the one before and whether it counts in the rate
      u.moves = u.moves.slice().sort((a, b) => a.doneAt - b.doneAt || (a.id || 0) - (b.id || 0))
        .map((j, i, arr) => { const gap = i ? j.doneAt - arr[i - 1].doneAt : null; return { job: j, at: j.doneAt, gap, counted: gap !== null && gap <= RATE_MAX_GAP }; });
      let paced = 0, secs = 0, skipped = 0, skippedSecs = 0;
      for (const m of u.moves) { if (m.counted) { paced++; secs += m.gap; } else if (m.gap !== null) { skipped++; skippedSecs += m.gap; } }
      u.paced = paced; u.activeSecs = secs; u.gapsLeftOut = skipped; u.gapSecsLeftOut = skippedSecs;
      u.rate = paced && secs > 0 ? Math.round(paced / (secs / 3600) * 10) / 10 : null;
      return u;
    }).sort((a, b) => b.done - a.done || b.last - a.last);
  }

  // ---------------------------------------------------------------------------
  // 3. STATE
  // ---------------------------------------------------------------------------
  const S = {
    plate: '', company: '', item: '', sort: '',
    prog: {},        // section -> {pct, text}
    result: {},      // section -> {kind, text, list[]}
    waves: null, wavesErr: null, wavesAt: 0,
    planJobs: {},    // plan id -> [replenJob]
    jobsErr: null, jobsLoading: false,
    openPlans: {},   // plan id -> true while its accordion is open
    openUsers: {}    // user id -> true while their moves are showing
  };
  const R = { open: false, busy: null, expired: false, companies: null, profile: null, modal: null, users: null };

  // ---------------------------------------------------------------------------
  // 4. CSS  (the internalsoft tokens, as in malpa-cyclecount; prefix mit-)
  // ---------------------------------------------------------------------------
  const TOKENS_LIGHT = '--bg-page:#f3f4f7;--bg-surface:#fff;--bg-subtle:#f8f9fb;--bg-hover:#eef0f4;' +
    '--border:#e2e4ea;--border-strong:#c9cdd6;--text:#14153f;--text-muted:#5f6372;--text-faint:#9497a3;' +
    '--brand:#f26247;--brand-hover:#e0543b;--brand-subtle:#fdece7;--brand-on-subtle:#a52f19;--on-brand:var(--text);--focus:#4f7cff;' +
    '--ok-bg:#def4e6;--ok-fg:#186a3c;--warn-bg:#fbeecf;--warn-fg:#855400;--crit-bg:#fde2de;--crit-fg:#a3261a;--info-bg:#e0eafc;--info-fg:#2a4f9e;' +
    '--pop-shadow:0 2px 6px rgb(20 21 63/.08),0 16px 40px -16px rgb(20 21 63/.28);--scrim:rgb(20 21 63/.45);';
  const TOKENS_DARK = '--bg-page:#0f1114;--bg-surface:#15181c;--bg-subtle:#1a1e23;--bg-hover:#1e2329;' +
    '--border:rgb(255 255 255/.08);--border-strong:rgb(255 255 255/.16);--text:#edeff2;--text-muted:#9ea4ad;--text-faint:#646b75;' +
    '--brand:#f5836a;--brand-hover:#ff9a84;--brand-subtle:rgb(245 131 106/.14);--brand-on-subtle:#ffb4a3;--on-brand:#0f1114;--focus:#6ea8ff;' +
    '--ok-bg:rgb(52 199 120/.14);--ok-fg:#7fe0a8;--warn-bg:rgb(240 180 40/.14);--warn-fg:#f3c76b;--crit-bg:rgb(240 90 70/.16);--crit-fg:#ff9b8c;--info-bg:rgb(110 168 255/.14);--info-fg:#9cc2ff;' +
    '--pop-shadow:0 2px 6px rgb(0 0 0/.4),0 16px 40px -16px rgb(0 0 0/.7);--scrim:rgb(0 0 0/.6);';
  const TOKENS_FIXED = '--r:8px;--r-sm:6px;--t-xs:11px;--t-sm:13px;--t-base:14px;--t-lg:16px;--fw-medium:500;--fw-semibold:600;--h-row:34px;--h-control:32px;' +
    '--sans:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace;';
  const CSS = `
#mit-root{${TOKENS_FIXED}${TOKENS_LIGHT}font-family:var(--sans);font-size:var(--t-base);color:var(--text);line-height:1.4;-webkit-font-smoothing:antialiased;background:var(--bg-page);display:flex;flex-direction:column;height:100%;min-height:420px;position:relative}
#mit-root[data-theme=dark]{${TOKENS_DARK}color-scheme:dark}
#mit-root[data-theme=light]{color-scheme:light}
#mit-root *{box-sizing:border-box}
#mit-tab-view.tab-pane.active{display:block!important;padding:0!important}
.mit-overlay{position:fixed;inset:0;z-index:1040}
.mit-bar{display:flex;align-items:center;gap:8px;padding:0 8px 0 14px;height:44px;background:var(--bg-surface);border-bottom:1px solid var(--border);flex:0 0 auto}
.mit-title{font-weight:var(--fw-semibold);font-size:var(--t-lg)}
.mit-ver{font-size:var(--t-xs);color:var(--text-faint)}
.mit-spacer{flex:1}
.mit-body{flex:1;overflow:auto}
.mit-wrap{max-width:1280px;margin:0 auto;padding:14px;display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:14px;align-items:start}
.mit-wrap>.full{grid-column:1/-1}
.mit-panel{background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r);min-width:0}
.mit-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--border)}
.mit-head h2{margin:0;font-size:var(--t-base);font-weight:var(--fw-semibold)}
.mit-pad{padding:12px 14px;display:flex;flex-direction:column;gap:10px}
.mit-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mit-hint{font-size:var(--t-sm);color:var(--text-muted);margin:0}
.mit-label{display:block;font-size:var(--t-sm);color:var(--text-muted);margin:0 0 4px}
.mit-inp,.mit-sel{height:var(--h-control);padding:0 8px;background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r-sm);color:var(--text);font:inherit;min-width:0;width:100%}
.mit-inp:hover,.mit-sel:hover{border-color:var(--border-strong)}
#mit-root select.mit-sel{background:var(--bg-surface)!important;color:var(--text)!important;border:1px solid var(--border)!important;border-radius:var(--r-sm)!important;-webkit-appearance:menulist!important;appearance:auto!important;font:inherit!important;padding:0 8px!important;box-shadow:none!important;opacity:1!important}
#mit-root select.mit-sel:hover{border-color:var(--border-strong)!important}
#mit-root select.mit-sel:disabled{background:var(--bg-subtle)!important;color:var(--text-faint)!important}
#mit-root select.mit-sel option{background:var(--bg-surface);color:var(--text)}
#mit-root input.mit-inp{background:var(--bg-surface)!important;color:var(--text)!important;box-shadow:none!important}
#mit-root input.mit-inp:disabled{background:var(--bg-subtle)!important;color:var(--text-faint)!important}
.mit-inp.mono{font-family:var(--mono);text-transform:uppercase}
.mit-inp.mono::placeholder{text-transform:none}
.mit-btn{height:var(--h-control);padding:0 12px;border-radius:var(--r-sm);border:1px solid var(--border);background:var(--bg-surface);color:var(--text);cursor:pointer;display:inline-flex;align-items:center;gap:6px;font:inherit;font-weight:var(--fw-medium);white-space:nowrap}
.mit-btn:hover:not(:disabled){background:var(--bg-hover);border-color:var(--border-strong)}
.mit-btn:disabled{opacity:.5;cursor:not-allowed}
.mit-btn.primary{background:var(--brand);border-color:var(--brand);color:var(--on-brand)}
.mit-btn.primary:hover:not(:disabled){background:var(--brand-hover);border-color:var(--brand-hover)}
.mit-btn.danger{color:var(--crit-fg)}
.mit-btn.danger.solid{background:var(--crit-fg);border-color:var(--crit-fg);color:var(--bg-surface)}
.mit-btn.ghost{border-color:transparent;background:transparent}
.mit-btn.sm{height:26px;padding:0 8px;font-size:var(--t-sm)}
#mit-root :focus-visible{outline:2px solid var(--focus);outline-offset:1px}
.mit-card .mit-pad{padding:14px;gap:10px}
.mit-card-title{margin:0 0 2px;font-size:var(--t-base);font-weight:var(--fw-semibold)}
.mit-sa1{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.mit-sa2{display:grid;grid-template-columns:1fr auto auto;gap:8px}
.mit-card .mit-sel,.mit-card .mit-inp,.mit-card .mit-btn{height:36px}
.mit-inp:disabled{background:var(--bg-subtle);color:var(--text-faint);cursor:not-allowed}
.mit-inp::placeholder{color:var(--text-faint)}
.mit-btn.brand-outline{color:var(--brand);border-color:var(--brand-subtle)}
.mit-btn.brand-outline:hover:not(:disabled){background:var(--brand-subtle);border-color:var(--brand)}
.mit-callout{border-radius:var(--r-sm);padding:8px 10px;background:var(--warn-bg);color:var(--warn-fg);font-size:var(--t-sm)}
.mit-callout.ok{background:var(--ok-bg);color:var(--ok-fg)}.mit-callout.err{background:var(--crit-bg);color:var(--crit-fg)}.mit-callout.info{background:var(--info-bg);color:var(--info-fg)}
.mit-callout ul{margin:6px 0 0;padding-left:18px;max-height:160px;overflow:auto}
.mit-prog{display:flex;flex-direction:column;gap:4px}
.mit-prog .track{height:6px;border-radius:999px;background:var(--bg-hover);overflow:hidden}
.mit-prog .fill{height:100%;background:var(--brand);transition:width .2s}
.mit-prog .txt{font-size:var(--t-xs);color:var(--text-muted)}
.mit-table{width:100%;border-collapse:collapse;font-size:var(--t-sm)}
.mit-table th{font-size:var(--t-xs);text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted);font-weight:var(--fw-semibold);text-align:left;padding:0 10px;height:30px;border-bottom:1px solid var(--border);background:var(--bg-subtle);white-space:nowrap}
.mit-table td{padding:4px 10px;height:var(--h-row);border-bottom:1px solid var(--border)}
.mit-table tr:last-child td{border-bottom:0}
.mit-table .num{text-align:right;font-variant-numeric:tabular-nums}
.mit-table .mono{font-family:var(--mono)}
.mit-scroll{max-height:320px;overflow:auto;border:1px solid var(--border);border-radius:var(--r-sm)}
.mit-empty{padding:18px;text-align:center;color:var(--text-muted);font-size:var(--t-sm)}
.mit-acc{border:1px solid var(--border);border-radius:var(--r);overflow:hidden;margin-bottom:12px}
.mit-plan+.mit-plan{border-top:1px solid var(--border)}
.mit-plan-head{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:10px;width:100%;min-height:40px;padding:6px 12px;cursor:pointer;font-size:var(--t-sm);color:var(--text)}
.mit-plan-head:hover{background:var(--bg-hover)}
.mit-plan-head:focus-visible{outline:2px solid var(--focus);outline-offset:-2px}
.mit-plan-head .t{color:var(--text-muted);width:42px}
.mit-plan-head .tpl{flex:1;font-weight:var(--fw-medium);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mit-plan-head .cnt{color:var(--text-muted);font-variant-numeric:tabular-nums;white-space:nowrap}
.mit-plan-head .cnt b{color:var(--text)}
.mit-chev{width:8px;height:8px;border-right:2px solid var(--text-muted);border-bottom:2px solid var(--text-muted);transform:rotate(-45deg);transition:transform .15s;flex-shrink:0;margin-right:2px}
.mit-plan.open .mit-chev{transform:rotate(45deg)}
.mit-mini{width:60px;height:4px;border-radius:2px;background:var(--bg-hover);overflow:hidden;flex-shrink:0}
.mit-mini i{display:block;height:100%;background:var(--ok-fg)}
.mit-plan-body{padding:4px 12px 12px;background:var(--bg-subtle);border-top:1px solid var(--border);overflow-x:auto}
.mit-sub{font-size:var(--t-xs);color:var(--text-muted);margin:4px 0 6px}
.mit-tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:var(--t-xs);font-weight:var(--fw-semibold);background:var(--bg-hover);color:var(--text-muted);white-space:nowrap}
.mit-tag.ok{background:var(--ok-bg);color:var(--ok-fg)}
.mit-tag.warn{background:var(--warn-bg);color:var(--warn-fg)}
.mit-table td.mono,.mit-table td.nw{white-space:nowrap}
.mit-faint{color:var(--text-faint)}
.mit-table tr.dim td{color:var(--text-faint)}
.mit-users tr.mit-user-row{cursor:pointer}
.mit-users tr.mit-user-row:hover td{background:var(--bg-hover)}
.mit-users tr.mit-user-row.open td{background:var(--bg-subtle);border-bottom-color:transparent}
.mit-users .mit-user-btn{all:unset;display:inline-flex;align-items:center;gap:8px;cursor:pointer;color:var(--text)}
.mit-users .mit-user-btn:focus-visible{outline:2px solid var(--focus);outline-offset:2px;border-radius:4px}
.mit-users tr.mit-user-row.open .mit-chev{transform:rotate(45deg)}
.mit-users tr.mit-user-detail>td{padding:0;height:auto}
.mit-users tr.mit-user-detail .mit-plan-body{border-top:0}
.mit-moves td{height:30px}
.mit-moves td.mit-gap-long{color:var(--warn-fg);font-weight:var(--fw-semibold)}
.mit-head .mit-btn+.mit-btn{margin-left:6px}
.mit-eyebrow{font-size:var(--t-xs);text-transform:uppercase;letter-spacing:.07em;color:var(--text-muted);font-weight:var(--fw-semibold);margin:4px 0}
.mit-pill{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:999px;font-size:var(--t-xs);font-weight:var(--fw-semibold);background:var(--warn-bg);color:var(--warn-fg)}
.mit-iconbtn{width:32px;height:32px;display:inline-grid;place-items:center;border:0;background:none;border-radius:var(--r-sm);color:var(--text-muted);cursor:pointer;font-size:16px}
.mit-iconbtn:hover{background:var(--bg-hover);color:var(--text)}
#mit-layer:empty{display:none}
.mit-scrim{position:absolute;inset:0;background:var(--scrim);z-index:20;display:grid;place-items:center;padding:16px}
.mit-modal{background:var(--bg-surface);border-radius:var(--r);box-shadow:var(--pop-shadow);width:min(640px,100%);max-height:90%;display:flex;flex-direction:column}
.mit-modal h3{margin:0;padding:14px 16px 0;font-size:var(--t-lg);font-weight:var(--fw-semibold)}
.mit-modal .mb{padding:10px 16px;overflow:auto;display:flex;flex-direction:column;gap:10px}
.mit-modal .mf{display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid var(--border)}
.mit-crash{white-space:pre-wrap;font-family:var(--mono);font-size:12px;padding:12px;background:var(--crit-bg);color:var(--crit-fg);border-radius:var(--r)}
#mit-nav-li{order:-1}
#mit-nav{display:flex!important;align-items:center;gap:10px;padding:10px 12px;color:#f5836a!important;font-weight:600;cursor:pointer;transition:background .1s;text-decoration:none!important;position:relative}
#mit-nav:hover{background:rgb(245 131 106/.12)}
#mit-nav .mit-nav-icon{width:20px;height:20px;flex-shrink:0;display:flex;align-items:center;justify-content:center}
#mit-nav .mit-nav-icon svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
#mit-nav .mit-nav-label{font-size:17px;font-weight:600}
`;
  function injectCSS() {
    if (document.getElementById('mit-css')) return;
    const st = document.createElement('style');
    st.id = 'mit-css';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  // ---------------------------------------------------------------------------
  // 5. SIDEBAR NAV + SHELL  (a real C7 tab - malpa-cyclecount's framework, ids mit-)
  //    Angular switches tabs with the .active CLASS; an inline display:none beats it, so every
  //    C7 pane we hide keeps its previous value on its dataset and gets it back.
  // ---------------------------------------------------------------------------
  let _navClick = false;
  function attachNavClick() {
    if (_navClick) return;
    _navClick = true;
    document.addEventListener('click', (e) => {
      const nav = document.getElementById('mit-nav');
      if (nav && (nav === e.target || nav.contains(e.target))) { e.preventDefault(); e.stopPropagation(); open(); }
    }, true);
  }
  function injectNav() {
    attachNavClick();
    injectCSS(); // idempotent; the MutationObserver path can add the nav after tryInject has given up
    if (document.getElementById('mit-nav')) return;
    const ul = document.querySelector('div.sidebar nav ul.nav');
    if (!ul) return;
    const li = document.createElement('li');
    li.id = 'mit-nav-li'; li.className = 'nav-item ng-star-inserted';
    const a = document.createElement('a');
    a.id = 'mit-nav'; a.className = 'nav-link ng-star-inserted'; a.setAttribute('href', 'javascript:void(0)');
    a.innerHTML = '<span class="mit-nav-icon"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8 12 3 3 8v8l9 5 9-5Z"/><path d="m3 8 9 5 9-5M12 13v8"/></svg></span><span class="mit-nav-label">Malpa Inventory Tools</span>';
    li.appendChild(a);
    ul.insertBefore(li, ul.firstChild);
  }

  const T7 = { mode: null, bar: null, content: null, prevLi: null, prevPanel: null, obs: null, net: null, activatedAt: 0, syncing: false };
  function measureHeight() {
    const panel = document.getElementById('mit-tab-view');
    if (!panel || T7.mode !== 'tab') return;
    const vv = window.visualViewport;
    const h = Math.floor((vv ? vv.height : window.innerHeight) - panel.getBoundingClientRect().top);
    if (h > 100) { panel.style.height = h + 'px'; panel.style.maxHeight = h + 'px'; }
  }
  function otherPanels() { return T7.content ? Array.from(T7.content.querySelectorAll(':scope > tab, :scope > .tab-pane')).filter(p => p.id !== 'mit-tab-view') : []; }
  function otherLis() { return T7.bar ? Array.from(T7.bar.querySelectorAll('li.nav-item')).filter(li => li.id !== 'mit-tab-li') : []; }
  function setLiActive(li, on) {
    if (!li) return;
    li.classList.toggle('active', on);
    const a = li.querySelector('a.nav-link');
    if (a) { a.classList.toggle('active', on); a.setAttribute('aria-selected', on ? 'true' : 'false'); }
  }
  function hideOthers() { otherPanels().forEach(p => { if (p.dataset.mitPrevDisplay === undefined) p.dataset.mitPrevDisplay = p.style.display || ''; p.style.display = 'none'; }); }
  function restoreOthers() { otherPanels().forEach(p => { if (p.dataset.mitPrevDisplay !== undefined) { p.style.display = p.dataset.mitPrevDisplay; delete p.dataset.mitPrevDisplay; } }); }
  function showOurs() {
    const li = document.getElementById('mit-tab-li'), panel = document.getElementById('mit-tab-view');
    if (!li || !panel || T7.mode !== 'tab') return;
    T7.syncing = true;
    otherLis().forEach(o => setLiActive(o, false));
    hideOthers();
    setLiActive(li, true);
    panel.classList.add('active'); panel.style.display = '';
    T7.activatedAt = Date.now(); T7.syncing = false;
    setTimeout(measureHeight, 30);
  }
  function hideOurs() {
    const li = document.getElementById('mit-tab-li'), panel = document.getElementById('mit-tab-view');
    if (!li || !panel || T7.mode !== 'tab') return;
    T7.syncing = true;
    setLiActive(li, false);
    panel.classList.remove('active'); panel.style.display = 'none';
    restoreOthers();
    T7.syncing = false;
  }
  function syncTabs() {
    if (T7.syncing || T7.mode !== 'tab') return;
    const li = document.getElementById('mit-tab-li');
    if (!li) return;
    const others = otherLis().filter(o => o.classList.contains('active'));
    if (others.length && li.classList.contains('active') && Date.now() - T7.activatedAt < 1200) { showOurs(); return; }
    if (others.length) hideOurs();
  }
  function onTabBarClick(e) {
    const li = e.target.closest ? e.target.closest('li.nav-item') : null;
    if (!li || li.id === 'mit-tab-li') return;
    hideOurs();
    setLiActive(li, true);
  }
  function watchTabs() {
    if (T7.obs || !T7.bar) return;
    T7.obs = new MutationObserver(syncTabs);
    T7.obs.observe(T7.bar, { attributes: true, subtree: true, attributeFilter: ['class'] });
    if (T7.content) T7.obs.observe(T7.content, { childList: true });
    T7.bar.addEventListener('click', onTabBarClick, true);
    T7.net = setInterval(syncTabs, 400);
  }

  function buildShell() {
    let root = document.getElementById('mit-root');
    if (root) return root;
    const panel = document.createElement('div');
    panel.id = 'mit-tab-view';
    root = document.createElement('div');
    root.id = 'mit-root';
    root.innerHTML =
      '<div class="mit-bar"><span class="mit-title">Inventory tools</span><span class="mit-ver">v' + VERSION + '</span><span class="mit-spacer"></span>' +
      '<button class="mit-iconbtn" data-act="theme" id="mit-theme-btn" aria-label="Switch theme">&#9680;</button></div>' +
      '<div class="mit-body" id="mit-body"></div><div id="mit-layer"></div>';
    panel.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onInput);
    root.addEventListener('keydown', onKey);
    const bar = document.querySelector('ul.nav.nav-tabs[role="tablist"]');
    const content = document.querySelector('div.tab-content');
    if (bar && content) {
      T7.mode = 'tab'; T7.bar = bar; T7.content = content;
      T7.prevLi = bar.querySelector('li.nav-item.active');
      T7.prevPanel = content.querySelector(':scope > .tab-pane.active, :scope > tab.active');
      const li = document.createElement('li');
      li.id = 'mit-tab-li'; li.className = 'nav-item';
      li.innerHTML = '<a class="nav-link" aria-selected="false" href="javascript:void(0)" style="display:inline-flex;align-items:center;gap:6px;padding-right:8px;">' +
        'Inventory Tools<span id="mit-tab-close" title="Close" style="display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;font-size:14px;line-height:1;color:#384042;cursor:pointer;opacity:.6;margin-left:2px;">x</span></a>';
      bar.appendChild(li);
      li.querySelector('#mit-tab-close').addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); closeUI(); });
      li.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#mit-tab-close')) return; e.preventDefault(); showOurs(); });
      panel.className = 'tab-pane';
      content.appendChild(panel);
      watchTabs();
      window.addEventListener('resize', measureHeight);
      if (window.visualViewport) window.visualViewport.addEventListener('resize', measureHeight);
    } else {
      T7.mode = 'overlay';
      panel.className = 'mit-overlay';
      const x = document.createElement('button');
      x.className = 'mit-iconbtn'; x.setAttribute('data-act', 'close'); x.setAttribute('aria-label', 'Close Malpa Inventory Tools'); x.textContent = '✕';
      root.querySelector('.mit-bar').appendChild(x);
      document.body.appendChild(panel);
    }
    return root;
  }

  /** Close the tab. A job still running carries on; reopening shows where it got to. */
  function closeUI() {
    if (T7.obs) { T7.obs.disconnect(); T7.obs = null; }
    if (T7.net) { clearInterval(T7.net); T7.net = null; }
    if (T7.bar) T7.bar.removeEventListener('click', onTabBarClick, true);
    window.removeEventListener('resize', measureHeight);
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', measureHeight);
    T7.syncing = true;
    const li = document.getElementById('mit-tab-li');
    const wasActive = !!(li && li.classList.contains('active'));
    if (T7.mode === 'tab') restoreOthers();
    if (li) li.remove();
    const panel = document.getElementById('mit-tab-view');
    if (panel) panel.remove();
    if (T7.mode === 'tab' && wasActive) {
      const lis = T7.bar ? Array.from(T7.bar.querySelectorAll('li.nav-item')) : [];
      const panes = T7.content ? Array.from(T7.content.querySelectorAll(':scope > tab, :scope > .tab-pane')) : [];
      const pli = T7.prevLi && document.contains(T7.prevLi) ? T7.prevLi : lis[lis.length - 1];
      const ppn = T7.prevPanel && document.contains(T7.prevPanel) ? T7.prevPanel : panes[panes.length - 1];
      setLiActive(pli, true);
      if (ppn) { ppn.classList.add('active'); ppn.style.display = ''; }
    }
    T7.syncing = false; T7.mode = null; T7.bar = null; T7.content = null;
    if (R.modal) { const m = R.modal; R.modal = null; m.resolve(null); }
    R.open = false;
  }

  function currentTheme() {
    try { const t = localStorage.getItem('mit_theme'); if (t === 'light' || t === 'dark') return t; } catch (_) {}
    try { if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'; } catch (_) {}
    return 'light';
  }
  function applyTheme() { const el = document.getElementById('mit-root'); if (el) el.dataset.theme = currentTheme(); }
  function toggleTheme() { try { localStorage.setItem('mit_theme', currentTheme() === 'dark' ? 'light' : 'dark'); } catch (_) {} applyTheme(); }

  function markExpired() { if (R.expired) return; R.expired = true; render(); }

  // ---------------------------------------------------------------------------
  // 6. MODALS  (promise-based, inside our own root)
  // ---------------------------------------------------------------------------
  function modal(opts) {
    return new Promise((resolve) => {
      if (R.modal) R.modal.resolve(null);
      R.modal = Object.assign({}, opts, { resolve: (v) => { R.modal = null; paintModal(); resolve(v); } });
      paintModal();
    });
  }
  function paintModal() {
    const layer = document.getElementById('mit-layer');
    if (!layer) return;
    const m = R.modal;
    if (!m) { layer.innerHTML = ''; return; }
    const fields = (m.fields || []).map(f =>
      '<label><span class="mit-label">' + esc(f.label) + '</span><input class="mit-inp' + (f.mono ? ' mono' : '') + '" data-field="' + esc(f.key) + '" ' +
      (f.type ? 'type="' + esc(f.type) + '" ' : 'type="text" ') + 'autocomplete="off" spellcheck="false" placeholder="' + esc(f.placeholder || '') + '"></label>').join('');
    layer.innerHTML = '<div class="mit-scrim"><div class="mit-modal" role="dialog" aria-modal="true">' +
      '<h3>' + esc(m.title) + '</h3><div class="mb">' + (m.html || '') + fields + '<div class="mit-callout err" id="mit-modal-err" hidden></div></div>' +
      '<div class="mf">' + (m.alt ? '<button class="mit-btn" data-act="modal-alt">' + esc(m.alt) + '</button>' : '') +
      '<button class="mit-btn ghost" data-act="modal-no">' + esc(m.cancel || 'Cancel') + '</button>' +
      '<button class="mit-btn ' + (m.danger ? 'danger solid' : 'primary') + '" data-act="modal-yes">' + esc(m.ok || 'Continue') + '</button></div></div></div>';
    const first = layer.querySelector('input');
    if (first) setTimeout(() => { try { first.focus(); } catch (_) {} }, 30);
  }
  function modalYes() {
    const m = R.modal;
    if (!m) return;
    if (!m.fields) { m.resolve(true); return; }
    const vals = {};
    document.querySelectorAll('#mit-layer [data-field]').forEach(i => { vals[i.dataset.field] = String(i.value || '').trim(); });
    const err = m.validate ? m.validate(vals) : null;
    if (err) { const e = document.getElementById('mit-modal-err'); if (e) { e.textContent = err; e.hidden = false; } return; }
    m.resolve(vals);
  }
  const confirmBox = (title, html, ok, danger) => modal({ title, html, ok, danger });

  // ---------------------------------------------------------------------------
  // 7. PROGRESS + RESULTS
  // ---------------------------------------------------------------------------
  function setProg(sec, pct, text) {
    S.prog[sec] = pct == null ? null : { pct: Math.max(0, Math.min(100, Math.round(pct))), text: text || '' };
    const el = document.getElementById('mit-prog-' + sec);
    const fill = el && el.querySelector('.fill'), txt = el && el.querySelector('.txt');
    if (fill && txt && S.prog[sec]) { fill.style.width = S.prog[sec].pct + '%'; txt.textContent = S.prog[sec].text; }
    else render();
  }
  function setResult(sec, kind, text, list) { S.result[sec] = text ? { kind, text, list: list || [] } : null; render(); }

  /** Run one job at a time; any throw becomes the section's red result. */
  async function job(sec, fn) {
    if (R.busy) return;
    if (warehouseId() !== LIVE_WAREHOUSE) { setResult(sec, 'err', 'These tools only write in warehouse ' + LIVE_WAREHOUSE + ' (Darra). Switch warehouse in Canary7 first.'); return; }
    R.busy = sec; S.result[sec] = null; render();
    try { await fn(); }
    catch (err) {
      console.error(TAG, sec, err);
      setResult(sec, 'err', (err && err.message) || String(err));
    } finally {
      R.busy = null; S.prog[sec] = null; render();
    }
  }

  // ---------------------------------------------------------------------------
  // 8. DATA
  // ---------------------------------------------------------------------------
  async function loadCompanies() {
    if (R.companies) return R.companies;
    const r = await legacy('GET', 'configuration/company', { 'per-page': 1000, page: 1, status: 1 });
    R.companies = rowsOf(r.data).map(c => ({ id: c.id, code: c.company_code })).sort((a, b) => String(a.code).localeCompare(String(b.code)));
    return R.companies;
  }
  async function loadProfile() {
    if (R.profile) return R.profile;
    const r = await legacy('GET', 'configuration/receiving-profile/my-list');
    const p = rowsOf(r.data).find(x => Number(x.id) === RETURN_PROFILE_ID);
    if (!p) throw new Error('The Check-in and Locate receiving profile (' + RETURN_PROFILE_ID + ') is not available to you.');
    R.profile = p;
    return p;
  }
  async function loadWaves() {
    try {
      const r = await legacy('GET', 'inventory/replenishment-plan-header', {
        expand: 'replenishmentDetailsCount,replenishment_template,replenishment_status,users,warehouse', 'per-page': 100, page: 1, sort: '-created_at',
        fields: 'id,replenishment_template.name,replenishmentDetailsCount,replenishment_status.description,created_at,users.name,warehouse.warehouse_code'
      });
      S.waves = replenWaves(rowsOf(r.data), Date.now() / 1000); S.wavesErr = null; S.wavesAt = Date.now();
    } catch (e) { S.wavesErr = e.message; }
    render();
    if (S.waves) await loadReplenJobs();
  }
  /** Read again on every refresh (one call): a cached list would show a new starter as "User 412". */
  async function loadUsers() {
    const rows = await collectPages((p) => legacy('GET', 'configuration/user', { 'per-page': 400, page: p, fields: 'id,name' }), 400);
    const map = {};
    rows.forEach(u => { if (u && u.id != null) map[u.id] = u.name || ('User ' + u.id); });
    R.users = map;
    return map;
  }
  /** Every job of today's plans, three plans at a time. A plan that fails keeps its last good list. */
  async function loadReplenJobs() {
    if (S.jobsLoading || !S.waves) return;
    S.jobsLoading = true; S.jobsErr = null; render();
    try {
      const users = await loadUsers().catch(() => R.users || {});
      const plans = S.waves.wave1.concat(S.waves.wave2);
      const failed = [];
      for (const group of chunk(plans, REPLEN_CONCURRENCY)) {
        const res = await Promise.allSettled(group.map(pl => collectPages((p) => legacy('GET', 'inventory/replenishment-detail', {
          replenishment_plan_id: pl.id, expand: DETAIL_EXPAND, fields: DETAIL_FIELDS, 'per-page': 200, page: p
        }), 200)));
        res.forEach((x, i) => {
          if (x.status === 'fulfilled') S.planJobs[group[i].id] = x.value.filter(d => Number(d.replenishment_plan_id || group[i].id) === Number(group[i].id)).map(d => Object.assign(replenJob(d, users), { planId: group[i].id, plan: group[i].template }));
          else { failed.push(group[i].id); if (isFatal(x.reason)) throw x.reason; }
        });
      }
      if (failed.length) S.jobsErr = 'Could not read the jobs of ' + plural(failed.length, 'plan') + ' (' + failed.join(', ') + ').';
    } catch (e) { S.jobsErr = e.message; }
    S.jobsLoading = false;
    render();
  }
  /** Malpa Replen's own sidebar entry, when it is installed on this browser. */
  function openMalpaReplen() {
    const a = document.getElementById('mrp-nav');
    if (a) a.click();
  }
  function shipmentPage(status, companyId, itemCode) {
    return (p) => legacy('GET', 'shipment/shipment-header', {
      expand: SHIP_EXPAND, status_id: 1, 'per-page': SHIP_PER_PAGE, page: p, sort: 'shipment_number', fields: SHIP_FIELDS,
      soft_allocation_status: status, company_id: companyId, item_code: itemCode || undefined
    });
  }
  async function shipments(statuses, companyId, sec, from, to, itemCode) {
    const out = [], seen = new Set();
    const step = (to - from) / statuses.length;
    for (let i = 0; i < statuses.length; i++) {
      const rows = await collectPages(shipmentPage(statuses[i], companyId, itemCode), SHIP_PER_PAGE,
        (p, pc, n) => setProg(sec, from + step * i + step * (pc ? p / pc : 0.5), 'Reading shipments... ' + fmt(n)));
      rows.forEach(r => { if (!seen.has(r.id) && hasItem(r, itemCode)) { seen.add(r.id); out.push(r); } });
    }
    setProg(sec, to, 'Read ' + plural(out.length, 'shipment'));
    return out;
  }
  function selectedCompany() { return (R.companies || []).find(c => String(c.id) === String(S.company)) || null; }

  // ---------------------------------------------------------------------------
  // 9. RETURNS - CHECK IN
  // ---------------------------------------------------------------------------
  async function planCheckin(sec) {
    const profile = await loadProfile();
    setProg(sec, 2, 'Finding open returns...');
    const receipts = await collectPages((p) => legacy('GET', 'receiving/receipt-header', {
      expand: 'company,warehouse,openLines,totalLines,openContainers,receiving_status', 'per-page': 100, page: p, sort: '-receipt_date',
      fields: 'id,trailing_status,leading_status,receipt_num,order_number,company.company_code,warehouse.warehouse_code,receipt_date,totalLines,openLines,openContainers',
      close: 1, receipt_type_id: RETURN_RECEIPT_TYPE, leading_status: 101, trailing_status: 101
    }), 100);
    const lines = [], skipped = [];
    let empty = 0;
    for (let i = 0; i < receipts.length; i++) {
      const rc = receipts[i];
      setProg(sec, 5 + 45 * (i / Math.max(1, receipts.length)), 'Reading lines of ' + rc.receipt_num + ' (' + (i + 1) + '/' + receipts.length + ')');
      const r = await legacy('GET', 'receiving/receipt-detail', { expand: 'item', receipt_header_id: rc.id, 'per-page': 1000, page: 1 });
      const details = rowsOf(r.data);
      if (!details.length) { empty++; continue; }
      for (const d of details) {
        const qty = lineQty(d), item = d.item || {};
        const base = { receiptId: rc.id, receiptNum: rc.receipt_num, client: (rc.company || {}).company_code || '', detailId: d.id, itemId: d.item_id, itemCode: item.item_code || ('item ' + d.item_id), item, eaches: qty };
        if (qty <= 0) { skipped.push(Object.assign(base, { why: 'already received' })); continue; }
        lines.push(base);
      }
    }
    // One UOM lookup per item.
    const codes = {};
    lines.forEach(l => { codes[l.itemId] = l.item.item_code; });
    const ids = Object.keys(codes), uoms = {};
    for (let i = 0; i < ids.length; i++) {
      setProg(sec, 50 + 40 * (i / Math.max(1, ids.length)), 'Units of measure ' + (i + 1) + '/' + ids.length);
      if (!codes[ids[i]]) { uoms[ids[i]] = []; continue; }
      const r = await legacy('GET', 'configuration/item-unit-of-measure', {
        expand: 'item,unitOfMeasure,unit_of_measure', 'per-page': 20, page: 1, item_code: codes[ids[i]],
        fields: 'id,item_id,item.item_code,unit_of_measure.name,factor'
      });
      uoms[ids[i]] = rowsOf(r.data);
    }
    const ready = [];
    for (const l of lines) {
      const u = uomFor(uoms[l.itemId], l.itemId, l.eaches);
      if (u.error) { skipped.push(Object.assign(l, { why: u.error })); continue; }
      ready.push(Object.assign(l, { uomId: u.uom.id, factor: Number(u.uom.factor) || 1, quantity: u.quantity, uomName: ((u.uom.unit_of_measure || u.uom.unitOfMeasure || {}).name) || '', batch: needsBatch(l.item) }));
    }
    setProg(sec, 95, 'Ready');
    return { profile, receipts, empty, ready, skipped };
  }

  function linesTable(rows, withWhy) {
    if (!rows.length) return '';
    return '<div class="mit-scroll"><table class="mit-table"><thead><tr><th>Receipt</th><th>Client</th><th>Item</th><th class="num">Qty</th><th>' + (withWhy ? 'Why' : '') + '</th></tr></thead><tbody>' +
      rows.map(l => '<tr><td class="mono">' + esc(l.receiptNum) + '</td><td>' + esc(l.client) + '</td><td class="mono">' + esc(l.itemCode) + '</td><td class="num">' + fmt(l.eaches) + '</td><td>' +
        (withWhy ? esc(l.why) : (l.batch ? '<span class="mit-pill">batch</span>' : '')) + '</td></tr>').join('') + '</tbody></table></div>';
  }

  async function runCheckin() {
    const plate = normPlate(S.plate);
    if (!plate) { setResult('returns', 'err', 'Enter the container (licence plate) to book the returns onto.'); return; }
    await job('returns', async () => {
      const plan = await planCheckin('returns');
      if (!plan.ready.length) {
        setResult('returns', 'warn', 'Nothing to check in. ' + plural(plan.receipts.length, 'open return') + ', ' + plan.empty + ' with no lines.', plan.skipped.map(l => l.receiptNum + ' ' + l.itemCode + ': ' + l.why));
        return;
      }
      const receiptsWithLines = new Set(plan.ready.map(l => l.receiptNum)).size;
      const batchN = plan.ready.filter(l => l.batch).length;
      const ok = await confirmBox('Book returns onto ' + plate + '?',
        '<p class="mit-hint">' + plural(plan.ready.length, 'line') + ' from ' + plural(receiptsWithLines, 'return') + ' will be checked in to <b>' + esc(plate) + '</b> (Check-in and Locate).' +
        (batchN ? ' ' + plural(batchN, 'batch item') + ' will ask for a batch number.' : '') +
        (plan.empty ? ' ' + plural(plan.empty, 'return has', 'returns have') + ' no lines and will stay as they are.' : '') + '</p>' +
        linesTable(plan.ready, false) +
        (plan.skipped.length ? '<div class="mit-eyebrow">Not booked</div>' + linesTable(plan.skipped, true) : ''),
        'Check in ' + plural(plan.ready.length, 'line'));
      if (!ok) { setResult('returns', 'warn', 'Cancelled - nothing was checked in.'); return; }

      const done = [], failed = [], notes = [];
      for (let i = 0; i < plan.ready.length; i++) {
        const l = plan.ready[i];
        setProg('returns', 100 * i / plan.ready.length, 'Checking in ' + l.itemCode + ' (' + (i + 1) + '/' + plan.ready.length + ')');
        let batch = null;
        if (l.batch) {
          batch = await modal({
            title: 'Batch for ' + l.itemCode,
            html: '<p class="mit-hint">' + esc(l.receiptNum) + ' - ' + fmt(l.eaches) + ' ' + esc(l.uomName || 'each') + '. This item is batch tracked.</p>',
            fields: [{ key: 'batch', label: 'Batch number', mono: true }, { key: 'expiry', label: 'Expiry (optional)', type: 'date' }],
            ok: 'Check in', cancel: 'Stop here', alt: 'Skip this line',
            validate: (v) => !v.batch ? 'Enter the batch number, or skip this line.' : (expiryValue(v.expiry) === undefined ? 'Expiry must be a date.' : null)
          });
          if (batch === null) { notes.push('Stopped at ' + l.receiptNum + ' ' + l.itemCode + '.'); break; }
          if (batch === 'skip') { failed.push(l.receiptNum + ' ' + l.itemCode + ': skipped (no batch)'); continue; }
        }
        try {
          await legacy('POST', 'receiving/receiving/checkin', undefined, checkinBody(l, plate, plan.profile, batch));
          done.push(l);
        } catch (err) {
          if (isCommitThenFail(err)) { done.push(l); notes.push(l.receiptNum + ' ' + l.itemCode + ': Canary7 booked it and then reported an error - not retried.'); continue; }
          failed.push(l.receiptNum + ' ' + l.itemCode + ': ' + err.message);
          if (isFatal(err)) { notes.push('Stopped: ' + err.message); break; }
        }
      }
      // Read back: a line is in when its open quantity has dropped.
      setProg('returns', 98, 'Checking what Canary7 now has...');
      let confirmed = 0;
      const touched = Array.from(new Set(done.map(l => l.receiptId)));
      for (const hid of touched) {
        try {
          const r = await legacy('GET', 'receiving/receipt-detail', { receipt_header_id: hid, 'per-page': 1000, page: 1 });
          const byId = {}; rowsOf(r.data).forEach(d => { byId[d.id] = d; });
          done.filter(l => l.receiptId === hid).forEach(l => { const d = byId[l.detailId]; if (d && lineQty(d) < l.eaches) confirmed++; });
        } catch (_) {}
      }
      const kind = failed.length ? (done.length ? 'warn' : 'err') : 'ok';
      setResult('returns', kind,
        plural(done.length, 'line') + ' checked in to ' + plate + ' (' + confirmed + ' confirmed by re-reading the receipts)' + (failed.length ? ', ' + failed.length + ' not' : '') + '.',
        notes.concat(failed));
    });
  }

  // ---------------------------------------------------------------------------
  // 10. RETURNS - CHECK OUT  (un-receive everything still putaway-pending on the plate)
  // ---------------------------------------------------------------------------
  async function containerRows(plate) {
    const rows = await collectPages((p) => legacy('GET', 'receiving/receipt-container', {
      expand: 'item,batch,receipt_header,location', 'per-page': 200, page: p,
      fields: 'id,status_id,license_plate_no,receipt_header.receipt_num,item.item_code,quantity,location.location_code,batch.batch_number',
      status_id: 103, license_plate_no: plate
    }), 200);
    return onPlate(rows, plate);
  }

  async function runCheckout() {
    const plate = normPlate(S.plate);
    if (!plate) { setResult('returns', 'err', 'Enter the container (licence plate) to check out. A blank plate would match every container in the warehouse.'); return; }
    await job('returns', async () => {
      setProg('returns', 5, 'Reading ' + plate + '...');
      const rows = await containerRows(plate);
      if (!rows.length) { setResult('returns', 'warn', 'Nothing putaway-pending on ' + plate + '.'); return; }
      const table = '<div class="mit-scroll"><table class="mit-table"><thead><tr><th>Receipt</th><th>Item</th><th class="num">Qty</th><th>Batch</th><th>Location</th></tr></thead><tbody>' +
        rows.map(r => '<tr><td class="mono">' + esc((r.receipt_header || r.receiptHeader || {}).receipt_num) + '</td><td class="mono">' + esc((r.item || {}).item_code) + '</td><td class="num">' + fmt(r.quantity) +
          '</td><td>' + esc((r.batch || {}).batch_number || '') + '</td><td class="mono">' + esc((r.location || {}).location_code || '') + '</td></tr>').join('') + '</tbody></table></div>';
      const ok = await confirmBox('Un-receive ' + plate + '?',
        '<p class="mit-hint">' + plural(rows.length, 'record') + ' on <b>' + esc(plate) + '</b> will be unlocated and deleted, taking the stock back off the receipts. Their receipts go back to check-in pending. This cannot be undone here.</p>' + table,
        'Un-receive ' + plural(rows.length, 'record'), true);
      if (!ok) { setResult('returns', 'warn', 'Cancelled - nothing was changed.'); return; }

      let done = 0;
      const failed = [], held = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i], label = ((r.item || {}).item_code || 'record') + ' (' + r.id + ')';
        setProg('returns', 100 * i / rows.length, 'Un-receiving ' + (i + 1) + '/' + rows.length);
        try {
          await legacy('GET', 'receiving/receipt-container/unlocate', { id: r.id });
          await legacy('DELETE', 'receiving/receipt-container/delete', { id: r.id });
          done++;
        } catch (err) {
          if (isOpenJob(err)) held.push(label + ': an open putaway job holds it - cancel or finish the job first.');
          else failed.push(label + ': ' + err.message);
          if (isFatal(err)) { failed.push('Stopped: ' + err.message); break; }
        }
        await sleep(PACE_MS);
      }
      setProg('returns', 99, 'Checking ' + plate + '...');
      let left = null;
      try { left = (await containerRows(plate)).length; } catch (_) {}
      const bad = failed.length + held.length;
      setResult('returns', bad ? (done ? 'warn' : 'err') : 'ok',
        plural(done, 'record') + ' un-received from ' + plate + (left != null ? '; ' + plural(left, 'record') + ' still putaway-pending there' : '') + '.',
        held.concat(failed));
    });
  }

  // ---------------------------------------------------------------------------
  // 11. SOFT ALLOCATION
  // ---------------------------------------------------------------------------
  async function runSoft() {
    const co = selectedCompany();
    if (!co) { setResult('soft', 'err', 'Pick a company first.'); return; }
    if (!S.sort) { setResult('soft', 'err', 'Pick a sort first.'); return; }
    const item = String(S.item || '').trim().toUpperCase(), scope = co.code + (item ? ' (' + item + ')' : '');
    await job('soft', async () => {
      const before = await shipments([2, 1], co.id, 'soft', 0, 40, item);
      const foreign = foreignRows(before, co.code);
      if (foreign.length) throw new Error('Stopped: Canary7 returned ' + plural(foreign.length, 'shipment') + ' for other clients (e.g. ' + foreign[0].shipment_number + '). Nothing was run.');
      if (!before.length) { setResult('soft', 'ok', scope + ': nothing to allocate.'); return; }
      const batches = chunk(sortShipments(before, S.sort), SOFT_BATCH), failed = [];
      for (let b = 0; b < batches.length; b++) {
        setProg('soft', 40 + 50 * b / batches.length, 'Soft allocating batch ' + (b + 1) + '/' + batches.length + ' (' + batches[b].length + ')');
        try { await legacy('POST', 'shipment/shipment-detail/soft-allocation-multiple-shipments', { 'per-page': 1000 }, batches[b]); }
        catch (err) { failed.push('Batch ' + (b + 1) + ' (from ' + batches[b][0].shipment_number + '): ' + err.message); if (isFatal(err)) break; }
      }
      const after = await shipments([2, 1], co.id, 'soft', 90, 100, item);
      const got = before.length - after.length;
      setResult('soft', failed.length ? 'warn' : 'ok',
        scope + ': ' + plural(got, 'shipment') + ' fully allocated across ' + plural(batches.length, 'batch', 'batches') + ' (' + batches.map(x => x.length).join(', ') + '); ' +
        plural(after.length, 'shipment') + ' still part or un-allocated.', failed);
    });
  }

  async function removeSoft() {
    const co = selectedCompany();
    if (!co) { setResult('soft', 'err', 'Pick a company first.'); return; }
    const item = String(S.item || '').trim().toUpperCase(), scope = co.code + (item ? ' (' + item + ')' : '');
    await job('soft', async () => {
      const whCode = WAREHOUSE_CODE[warehouseId()];
      const all = await shipments([2, 3], co.id, 'soft', 0, 40, item);
      const foreign = foreignRows(all, co.code);
      if (foreign.length) throw new Error('Stopped: Canary7 returned ' + plural(foreign.length, 'shipment') + ' for other clients (e.g. ' + foreign[0].shipment_number + '). Nothing was removed.');
      const targets = all.filter(s => (s.warehouse || {}).warehouse_code === whCode);
      const otherWh = all.length - targets.length;
      if (!targets.length) { setResult('soft', 'ok', scope + ': no soft allocation in the ' + whCode + ' pool to remove.'); return; }
      const ok = await confirmBox('Remove soft allocation for ' + scope + '?',
        '<p class="mit-hint">Soft allocation comes off <b>' + plural(targets.length, 'shipment') + '</b> in the ' + esc(whCode) + ' pool (part and fully allocated, held or not)' +
        (item ? ', every shipment holding ' + esc(item) + '. The whole shipment is freed, not just that item' : '') + '. The stock goes back to free stock until soft allocation runs again.</p>',
        'Remove from ' + plural(targets.length, 'shipment'), true);
      if (!ok) { setResult('soft', 'warn', 'Cancelled - nothing was changed.'); return; }
      const batches = chunk(targets, SOFT_BATCH), failed = [];
      for (let b = 0; b < batches.length; b++) {
        setProg('soft', 40 + 50 * b / batches.length, 'Removing batch ' + (b + 1) + '/' + batches.length);
        try { await outbound('POST', 'shipment/shipment-detail/remove-soft-allocation-multiple-shipments', batches[b]); }
        catch (err) { failed.push('Batch ' + (b + 1) + ' (from ' + batches[b][0].shipment_number + '): ' + err.message); if (isFatal(err)) break; }
      }
      const left = (await shipments([2, 3], co.id, 'soft', 90, 100, item)).filter(s => (s.warehouse || {}).warehouse_code === whCode).length;
      setResult('soft', failed.length ? 'warn' : 'ok',
        scope + ': soft allocation removed from ' + plural(targets.length - left, 'shipment') + ' of ' + fmt(targets.length) +
        (left ? '; ' + fmt(left) + ' still show as allocated' : '') + (otherWh ? '; ' + fmt(otherWh) + ' skipped (not ' + whCode + ')' : '') + '.', failed);
    });
  }

  // ---------------------------------------------------------------------------
  // 12. CYCLE COUNTS
  // ---------------------------------------------------------------------------
  async function closeShortPickCounts() {
    await job('cc', async () => {
      const plans = await collectPages((p) => legacy('GET', 'cycle-count/cc-plan', {
        expand: 'cc_plan_status,users,totalCcLocation,countedLocation,warehouse', 'per-page': CC_PER_PAGE, page: p,
        fields: 'id,plan_no,name,warehouse.warehouse_code,totalCcLocation,countedLocation,created_at,users.name', close: 1
      }), CC_PER_PAGE, (p, pc, n) => setProg('cc', 40 * (pc ? p / pc : 0.5), 'Reading plans... ' + fmt(n)));
      const targets = plans.filter(isShortPickPlan);
      if (!targets.length) { setResult('cc', 'ok', 'No open short-pick cycle counts (' + plural(plans.length, 'open plan') + ' checked).'); return; }
      const ok = await confirmBox('Close ' + plural(targets.length, 'cycle count') + '?',
        '<p class="mit-hint">Every open plan Canary7 made for a short pick (named user_initiated_job_...) is closed: ' + plural(targets.length, 'plan') + ' of ' + fmt(plans.length) + ' open. ' +
        'Plans made in Malpa Cycle Count are not touched.</p>', 'Close ' + plural(targets.length, 'plan'), true);
      if (!ok) { setResult('cc', 'warn', 'Cancelled - nothing was closed.'); return; }
      let closed = 0, stop = null;
      const failed = [], groups = chunk(targets, CC_CONCURRENCY);
      for (let g = 0; g < groups.length && !stop; g++) {
        const res = await Promise.allSettled(groups[g].map(pl => legacy('GET', 'cycle-count/cc-plan/close', { id: pl.id })));
        res.forEach((r, i) => {
          if (r.status === 'fulfilled') closed++;
          else { failed.push((groups[g][i].plan_no || groups[g][i].id) + ': ' + r.reason.message); if (isFatal(r.reason)) stop = r.reason; }
        });
        setProg('cc', 40 + 60 * (g + 1) / groups.length, 'Closed ' + fmt(closed) + '/' + fmt(targets.length));
      }
      if (stop) failed.push('Stopped: ' + stop.message);
      setResult('cc', failed.length ? 'warn' : 'ok', plural(closed, 'short-pick cycle count') + ' closed' + (failed.length ? ', ' + failed.length + ' not' : '') + '.', failed);
    });
  }

  // ---------------------------------------------------------------------------
  // 13. RENDER
  // ---------------------------------------------------------------------------
  function progHtml(sec) {
    const p = S.prog[sec];
    if (!p) return '';
    return '<div class="mit-prog" id="mit-prog-' + sec + '"><div class="track"><div class="fill" style="width:' + p.pct + '%"></div></div><div class="txt">' + esc(p.text) + '</div></div>';
  }
  function resultHtml(sec) {
    const r = S.result[sec];
    if (!r) return '';
    const cls = r.kind === 'ok' ? 'ok' : r.kind === 'err' ? 'err' : '';
    return '<div class="mit-callout ' + cls + '">' + esc(r.text) + (r.list && r.list.length ? '<ul>' + r.list.map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' : '') + '</div>';
  }
  function wavesTable(rows) {
    if (!rows.length) return '<div class="mit-empty">No plans yet.</div>';
    return '<div class="mit-acc">' + rows.map(planRow).join('') + '</div>';
  }
  function planRow(r) {
    const jobs = S.planJobs[r.id], isOpen = !!S.openPlans[r.id];
    const doneN = jobs ? jobs.filter(j => j.done).length : null;
    const live = jobs ? jobs.filter(j => j.status !== 'No job').length : null;
    const count = jobs ? '<b>' + fmt(doneN) + '</b> / ' + fmt(live) + ' done' : fmt(r.jobs) + ' jobs';
    const pctDone = jobs && live ? Math.round(doneN / live * 100) : 0;
    return '<div class="mit-plan' + (isOpen ? ' open' : '') + '">' +
      '<button class="mit-plan-head" data-act="plan" data-id="' + esc(r.id) + '" aria-expanded="' + isOpen + '">' +
        '<span class="mit-chev" aria-hidden="true"></span><span class="mono t">' + esc(r.time) + '</span>' +
        '<span class="tpl">' + esc(r.template) + '</span>' +
        '<span class="mit-tag ' + (/closed/i.test(r.status) ? 'ok' : '') + '">' + esc(r.status || '-') + '</span>' +
        '<span class="cnt">' + count + '</span>' +
        '<span class="mit-mini" aria-hidden="true"><i style="width:' + pctDone + '%"></i></span>' +
      '</button>' +
      (isOpen ? '<div class="mit-plan-body">' + planJobsHtml(r, jobs) + '</div>' : '') +
    '</div>';
  }
  function planJobsHtml(r, jobs) {
    if (!jobs) return '<div class="mit-empty">' + (S.jobsLoading ? 'Loading jobs...' : 'Jobs not loaded.') + '</div>';
    if (!jobs.length) return '<div class="mit-empty">No jobs in this plan.</div>';
    const order = { Open: 0, 'In progress': 0, Done: 1, 'No job': 2 };
    const sorted = jobs.slice().sort((a, b) => (order[a.status] ?? 1) - (order[b.status] ?? 1) || (b.doneAt || 0) - (a.doneAt || 0));
    return '<div class="mit-sub">Plan ' + esc(r.id) + (r.by ? ' &middot; run by ' + esc(r.by) : '') + '</div>' +
      '<table class="mit-table"><thead><tr><th>Item</th><th>From</th><th>To</th><th class="num">Qty</th><th>Status</th><th>Assigned to</th><th>Done by</th><th>At</th></tr></thead><tbody>' +
      sorted.map(j => '<tr' + (j.status === 'No job' ? ' class="dim"' : '') + '><td class="mono">' + esc(j.item || '-') + '</td><td class="mono">' + esc(j.from) + '</td><td class="mono">' + esc(j.to) + '</td>' +
        '<td class="num">' + fmt(j.qty) + '</td><td><span class="mit-tag ' + (j.done ? 'ok' : j.status === 'Open' ? 'warn' : '') + '">' + esc(j.status) + '</span></td>' +
        '<td>' + (j.assigned ? esc(j.assigned) : (j.done || j.status === 'No job' ? '' : '<span class="mit-faint">Nobody</span>')) + '</td>' +
        '<td class="nw">' + esc(j.doneBy) + '</td><td class="mono">' + esc(bneTime(j.doneAt)) + '</td></tr>').join('') +
      '</tbody></table>';
  }
  /** 34 min 39 s / 3 min 1 s / 43 s */
  function dur(secs) {
    secs = Math.round(Number(secs) || 0);
    const h = Math.floor(secs / 3600), m = Math.floor(secs % 3600 / 60), x = secs % 60;
    return h ? h + ' h ' + m + ' min' : m ? m + ' min' + (x ? ' ' + x + ' s' : '') : x + ' s';
  }
  /** 0:43 / 31:08 / 1:02:10 */
  function clock(secs) {
    secs = Math.round(Number(secs) || 0);
    const h = Math.floor(secs / 3600), m = Math.floor(secs % 3600 / 60), x = String(secs % 60).padStart(2, '0');
    return h ? h + ':' + String(m).padStart(2, '0') + ':' + x : m + ':' + x;
  }
  function rateWhy(u) {
    if (u.rate == null) return 'No two moves within 20 minutes of each other yet, so no rate.';
    return plural(u.paced, 'move') + ' over ' + dur(u.activeSecs) + ' of replen time = ' + u.rate.toFixed(1) + ' per hour.' +
      (u.gapsLeftOut ? ' Left out: the first move and ' + plural(u.gapsLeftOut, 'move') + ' after a gap over 20 minutes (' + dur(u.gapSecsLeftOut) + ').' : ' The first move is left out: there is nothing to time it against.');
  }
  function userMovesHtml(u) {
    return '<div class="mit-sub">' + esc(rateWhy(u)) + '</div>' +
      '<table class="mit-table mit-moves"><thead><tr><th class="num">#</th><th>Time</th><th class="num">Gap</th><th>Item</th><th>From</th><th>To</th><th class="num">Qty</th><th>Plan</th><th>In the rate</th></tr></thead><tbody>' +
      u.moves.map((m, i) => {
        const j = m.job, long = m.gap !== null && !m.counted;
        return '<tr' + (m.counted ? '' : ' class="dim"') + '><td class="num">' + (i + 1) + '</td><td class="mono">' + esc(bneTimeSec(m.at)) + '</td>' +
          '<td class="num mono' + (long ? ' mit-gap-long' : '') + '">' + (m.gap === null ? '' : esc(clock(m.gap))) + '</td>' +
          '<td class="mono">' + esc(j.item || '-') + '</td><td class="mono">' + esc(j.from) + '</td><td class="mono">' + esc(j.to) + '</td>' +
          '<td class="num">' + fmt(j.qty) + '</td><td class="nw">' + esc(j.plan || '') + '</td>' +
          '<td class="nw">' + (m.counted ? '<span class="mit-tag ok">Counted</span>' : m.gap === null ? '<span class="mit-faint">First move</span>' : '<span class="mit-tag warn">Gap over 20 min</span>') + '</td></tr>';
      }).join('') + '</tbody></table>';
  }
  function replenUsersHtml() {
    const all = [];
    Object.keys(S.planJobs).forEach(k => all.push.apply(all, S.planJobs[k]));
    const users = replenUsers(all, Date.now() / 1000);
    if (!users.length) return '<div class="mit-empty">' + (S.jobsLoading ? 'Loading jobs...' : 'No replen moves done today yet.') + '</div>';
    return '<table class="mit-table mit-users"><thead><tr><th>Replenisher</th><th class="num">Done today</th><th>Last replen</th><th class="num">Per hour</th></tr></thead><tbody>' +
      users.map(u => {
        const isOpen = !!S.openUsers[u.id];
        return '<tr class="mit-user-row' + (isOpen ? ' open' : '') + '" data-act="user" data-id="' + esc(u.id) + '"><td><button class="mit-user-btn" data-act="user" data-id="' + esc(u.id) + '" aria-expanded="' + isOpen + '">' +
            '<span class="mit-chev" aria-hidden="true"></span>' + esc(u.name) + '</button></td><td class="num">' + fmt(u.done) + '</td>' +
          '<td><span class="mono">' + esc(bneTime(u.last)) + '</span> <span class="mit-faint">' + esc(u.lastJob.item) + (u.lastJob.to ? ' &rarr; ' + esc(u.lastJob.to) : '') + '</span></td>' +
          '<td class="num" title="' + esc(rateWhy(u)) + '">' + (u.rate == null ? '<span class="mit-faint">-</span>' : '<b>' + u.rate.toFixed(1) + '</b>') + '</td></tr>' +
          (isOpen ? '<tr class="mit-user-detail"><td colspan="4"><div class="mit-plan-body">' + userMovesHtml(u) + '</div></td></tr>' : '');
      }).join('') +
      '</tbody></table>';
  }

  function render() {
    const body = document.getElementById('mit-body');
    if (!body) return;
    const busy = !!R.busy, dis = busy ? ' disabled' : '';
    const wrongWh = warehouseId() !== LIVE_WAREHOUSE;
    const coOpts = '<option value="">' + (R.companies ? 'Company' : 'Loading companies...') + '</option>' +
      (R.companies || []).map(c => '<option value="' + esc(c.id) + '"' + (String(c.id) === String(S.company) ? ' selected' : '') + '>' + esc(c.code) + '</option>').join('');
    body.innerHTML = '<div class="mit-wrap">' +
      (R.expired ? '<div class="mit-callout err full">Your Canary7 session has expired. Sign in again, then reopen Inventory Tools. <button class="mit-btn sm" data-act="reload">Reload page</button></div>' : '') +
      (wrongWh ? '<div class="mit-callout full">You are in warehouse ' + esc(warehouseId()) + '. These tools only write in ' + LIVE_WAREHOUSE + ' (Darra).</div>' : '') +

      '<section class="mit-panel"><div class="mit-head"><h2>Returns</h2></div><div class="mit-pad">' +
        '<label><span class="mit-label">Container (licence plate)</span><input class="mit-inp mono" id="mit-plate" data-model="plate" value="' + esc(S.plate) + '" placeholder="e.g. SC-6007" autocomplete="off" spellcheck="false"></label>' +
        '<div class="mit-row"><button class="mit-btn primary" data-act="checkin"' + dis + '>Check in all returns...</button>' +
        '<button class="mit-btn danger" data-act="checkout"' + dis + '>Check out container...</button></div>' +
        '<p class="mit-hint">Check in books every open return (Check-in and Locate) onto the container. Check out un-receives everything still putaway-pending on it. Both show you the list first.</p>' +
        progHtml('returns') + resultHtml('returns') +
      '</div></section>' +

      '<section class="mit-panel mit-card" id="mit-soft"><div class="mit-pad">' +
        '<h2 class="mit-card-title">Soft Allocation</h2>' +
        '<div class="mit-sa1">' +
          '<select class="mit-sel" data-model="company" aria-label="Company">' + coOpts + '</select>' +
          '<input class="mit-inp" data-model="item" value="' + esc(S.item) + '" aria-label="Item code" autocomplete="off" spellcheck="false" placeholder="' +
            (S.company ? 'Item code (optional)' : 'Item code (choose a company first)') + '"' + (S.company && !busy ? '' : ' disabled') + '>' +
        '</div>' +
        '<div class="mit-sa2">' +
          '<select class="mit-sel" data-model="sort" aria-label="Sort">' +
            '<option value=""' + (S.sort ? '' : ' selected') + '>Pick a sort</option>' +
            '<option value="shipment_number"' + (S.sort === 'shipment_number' ? ' selected' : '') + '>Shipment number</option>' +
            '<option value="shipment_header_id"' + (S.sort === 'shipment_header_id' ? ' selected' : '') + '>Created (shipment id)</option>' +
          '</select>' +
          '<button class="mit-btn primary" data-act="soft-run"' + (busy || !S.company || !S.sort ? ' disabled' : '') + '>Run</button>' +
          '<button class="mit-btn brand-outline" data-act="soft-remove"' + (busy || !S.company ? ' disabled' : '') + '>Remove Soft Allocation</button>' +
        '</div>' +
        '<p class="mit-hint">Run after every receival. With an item code, only shipments holding that item are touched, but the whole shipment is allocated or freed. Remove asks first.</p>' +
        progHtml('soft') + resultHtml('soft') +
      '</div></section>' +

      '<section class="mit-panel"><div class="mit-head"><h2>Cycle counts</h2></div><div class="mit-pad">' +
        '<div class="mit-row"><button class="mit-btn danger" data-act="cc-close"' + dis + '>Close short-pick cycle counts...</button></div>' +
        '<p class="mit-hint">Closes the open plans Canary7 makes for short picks (user_initiated_job_...). Malpa Cycle Count plans are left alone.</p>' +
        progHtml('cc') + resultHtml('cc') +
      '</div></section>' +

      '<section class="mit-panel full"><div class="mit-head"><h2>Today\'s replen</h2><span class="mit-spacer"></span>' +
        (document.getElementById('mrp-nav') ? '<button class="mit-btn sm brand-outline" data-act="open-replen">Open Malpa Replen</button>' : '') +
        '<button class="mit-btn sm ghost" data-act="waves"' + (S.jobsLoading ? ' disabled' : '') + '>' + (S.jobsLoading ? 'Loading...' : 'Refresh') + '</button></div><div class="mit-pad">' +
        (S.wavesErr ? '<div class="mit-callout err">' + esc(S.wavesErr) + '</div>' : '') +
        (S.jobsErr ? '<div class="mit-callout err">' + esc(S.jobsErr) + '</div>' : '') +
        (S.waves ? '<div class="mit-eyebrow">Replenishers today</div>' + replenUsersHtml() +
            '<p class="mit-hint">Per hour counts only the time between moves made within 20 minutes of each other: breaks, other work and the wait between waves are left out. Counts the jobs of today\'s plans, done in Malpa Replen or Canary7\'s own screen.</p>' +
            '<div class="mit-eyebrow">6:00 replen</div>' + wavesTable(S.waves.wave1) + '<div class="mit-eyebrow">12:00 replen</div>' + wavesTable(S.waves.wave2)
          : (S.wavesErr ? '' : '<div class="mit-empty">Loading...</div>')) +
      '</div></section>' +
    '</div>';
    // The modal lives in #mit-layer, outside the body, so a background refresh never wipes what is typed in it.
  }

  // ---------------------------------------------------------------------------
  // 14. EVENTS
  // ---------------------------------------------------------------------------
  function onClick(e) {
    const t = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!t || t.disabled) return;
    const act = t.dataset.act;
    if (act === 'modal-yes') return modalYes();
    if (act === 'modal-no') return R.modal && R.modal.resolve(null);
    if (act === 'modal-alt') return R.modal && R.modal.resolve('skip');
    if (act === 'close') return closeUI();
    if (act === 'theme') return toggleTheme();
    if (act === 'reload') return location.reload();
    if (act === 'checkin') return runCheckin();
    if (act === 'checkout') return runCheckout();
    if (act === 'soft-run') return runSoft();
    if (act === 'soft-remove') return removeSoft();
    if (act === 'cc-close') return closeShortPickCounts();
    if (act === 'waves') return loadWaves();
    if (act === 'open-replen') return openMalpaReplen();
    if (act === 'user') { const id = t.dataset.id; if (S.openUsers[id]) delete S.openUsers[id]; else S.openUsers[id] = true; return render(); }
    if (act === 'plan') { const id = t.dataset.id; if (S.openPlans[id]) delete S.openPlans[id]; else S.openPlans[id] = true; return render(); }
  }
  function onInput(e) {
    const m = e.target && e.target.dataset && e.target.dataset.model;
    if (!m) return;
    S[m] = e.target.value;
    if (m === 'company' && !S.company) S.item = '';
    if ((m === 'company' || m === 'sort') && e.type === 'change') render();
  }
  function onKey(e) {
    if (R.modal && e.key === 'Escape') { e.preventDefault(); R.modal.resolve(null); return; }
    if (R.modal && e.key === 'Enter' && e.target && e.target.dataset && e.target.dataset.field !== undefined) { e.preventDefault(); modalYes(); }
  }

  // ---------------------------------------------------------------------------
  // 15. OPEN + CRASH SHIELD
  // ---------------------------------------------------------------------------
  function open() {
    try {
      if (R.open) { showOurs(); render(); return; }
      buildShell();
      R.open = true;
      showOurs();
      applyTheme();
      render();
      loadCompanies().then(render, e => { setResult('soft', 'err', 'Could not read the client list: ' + e.message); });
      loadWaves();
    } catch (err) { crash(err); }
  }
  function crash(err) {
    console.error(TAG, err);
    const b = document.getElementById('mit-body');
    if (b) b.innerHTML = '<div class="mit-wrap"><div class="mit-crash full">Malpa Inventory Tools ' + VERSION + ' hit an error. Screenshot this for support.\n\n' + esc(err && err.message) + '\n' + esc(err && err.stack) + '</div></div>';
  }

  // ---------------------------------------------------------------------------
  // 16. DEBUG HANDLE + BOOT
  // ---------------------------------------------------------------------------
  window.__malpaInvTools = {
    VERSION, S, R, T7, open, closeUI, render,
    collectPages, lineQty, uomFor, needsBatch, expiryValue, checkinBody, isCommitThenFail, isOpenJob, isFatal,
    normPlate, onPlate, isShortPickPlan, sortShipments, hasItem, foreignRows, replenWaves, replenJob, replenUsers, chunk, friendly,
    loadWaves, loadReplenJobs,
    runCheckin, runCheckout, runSoft, removeSoft, closeShortPickCounts, modalYes
  };

  let _tries = 0;
  function tryInject() {
    if (document.querySelector('div.sidebar nav li.nav-item')) { injectCSS(); injectNav(); return; }
    if (++_tries < 80) setTimeout(tryInject, 500);
  }
  new MutationObserver(() => {
    if (!document.getElementById('mit-nav') && document.querySelector('div.sidebar nav li.nav-item')) injectNav();
  }).observe(document.body, { childList: true, subtree: true });
  tryInject();
  console.log(TAG, 'loaded v' + VERSION);
})();
