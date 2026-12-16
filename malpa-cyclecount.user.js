// ==UserScript==
// @name         Malpa Cycle Count
// @namespace    https://malpa.canary7.com
// @version      1.10.2
// @description  Cycle counting for Canary7 WMS - blind scan-and-count on the TC51, recipe-style count builder with a live preview, cycle count captain, and "client fully counted" adjustment warnings
// @author       Malpa 3PL
// @homepageURL  https://github.com/Malpa-3PL/Warehouse-Scripts
// @supportURL   https://github.com/Malpa-3PL/Warehouse-Scripts/issues
// @updateURL    https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-cyclecount.user.js
// @downloadURL  https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-cyclecount.user.js
// @match        https://*.canary7.com/*
// @grant        GM_xmlhttpRequest
// @connect      192.168.1.27
// @run-at       document-idle
// ==/UserScript==

/* =============================================================================
 * MALPA CYCLE COUNT - replaces Canary7's cycle count menus.
 *
 *  Everyone      Count: pick a profile, go to the bin, scan it, scan each item, key the count.
 *                The items and the system quantity are never shown (a blind count).
 *  Receivers     also Recipes (build counts with drag-and-drop conditions and see, live, which
 *                bins and which profiles they land in), Plans (confirm, reconcile, short-pick
 *                counts), Captain and Clients.
 *  Everywhere    a warning before any stock adjustment for a client a Receiver declared fully
 *                counted (it names the date and who declared it).
 *
 * The look follows the internalsoft design system (docs/design/DESIGN-SYSTEM.md in
 * wms.internalsoft.com): its tokens.css values, its recipe editor (rw.css) for the builder,
 * hairlines not shadows, 36px rows, one primary action per screen, pills with a dot.
 *
 * -----------------------------------------------------------------------------
 * CONFIRMED 8-9 Dec 2026 - Canary7's bundle (CycleCountJobExecutionComponent, CcPlanService)
 * plus live probes. The write probes ran on MA-TRL (company 46) bin A0-B07-S32, plan CC4130,
 * and left its stock as it was. Do not change without re-probing.
 *
 *  CREATE      POST cycle-count/cc-plan/create-and-run-user-initiated  {location_ids:[...]}
 *              -> {created, plan_id, plan_no, included_location_ids, skipped}. Needs permission
 *              create_user_initiated_cycle_count. One plan, one plan-location + one job per bin.
 *  JOB TYPE    NOT always 70. A user-initiated plan goes through Canary7's own job-creation
 *              rules (configuration/cc-job-creation, by sequence, first match wins):
 *                6 Pick Face  -> type 93  where location.allocation_zone_id = 119
 *                7 Wave Pick  -> type 94  where (template_field_4 >= 'S500' OR allocation_zone 120)
 *                                          AND (work_zone 1 OR 2)
 *                8 Forklift   -> type 95  where allocation_zone_id <> 'Pick Zone' AND work_zone <> 1
 *              A0-B07-S32 (allocation zone 121) became type 95. Short-pick counts are type 70.
 *              The preview reads these rules live and evaluates them here, MySQL-style.
 *  PROFILES    cycle-count/cc-profile&expand=jobTypes,jobZones. A job shows in a profile when
 *              the profile has its job type AND its work zone (zone_id = location.work_zone_id).
 *              10 Ground Level {93,70}, 11 Wave Pick {94}, 12 Forklift {95}; zones 106,114-118.
 *  NEXT JOB    GET cycle-count/cc-plan/get-next-job-instruction&profile_id=[&job_id=]&expand=...
 *              -> [jobInstruction]. ASSIGNS the job to the caller and moves the instruction to
 *              status 2. No job = HTTP 500 error-info 1150 "No Jobs Available For Selected Profile".
 *  BIN STOCK   GET configuration/item/check-cc-inventory&location_id=&plan_id=&uom_id=
 *              uom_id is REQUIRED (400 without) and is item_unit_of_measure_id; the native screen
 *              sends the instruction's. A wrong id returns []. Rows: inventory_id, item_id,
 *              item_code, on_hand_quantity, item_unit_of_measure_id, unit_of_measure_name, factor,
 *              batch_number, license_plate_no, allow_partial_units, Counted (0/1).
 *              So the bin's UOMs come from inventory/inventory&location_code= (a PREFIX match,
 *              location_id ignored - malpa-replen-menu) and this is called once per UOM.
 *  BARCODES    configuration/item&id=<id>&expand=itemUnitOfMeasures.itemUnitOfMeasureReference
 *              (id binds). reference -> its UOM.
 *  ANY ITEM    GET configuration/item/get-all-items-cc&item_code=<scan>&expand=company,
 *              itemUnitOfMeasures.unitOfMeasure (confirmed 9 Dec 2026, read-only). Matches an item
 *              code OR a barcode, across every client. A barcode match comes back with
 *              item_unit_of_measure_id set and only that UOM ('yenahyenah' -> WBT-001 Carton of 6).
 *              Canary7's own count screen uses it (getItemList) for anything scanned.
 *  COUNT       POST cycle-count/cc-plan-location/create-cc-record
 *                {job_instruction_id, count, item_id, inventory_id, quantity_entry_mode:"units"}
 *              count is in the RECORD's UOM. The response echoes the instruction (useless):
 *              read back. Matching count -> cc_plan_count status 3; different -> status 2 at once
 *              (Canary7's "count again" is client-side only, as it is here).
 *  RECOUNT     GET cycle-count/cc-plan-count/recount&cc_plan_count_id=&plan_id=&location_id=
 *              -> {status:200}. DELETES that count; the row reads Counted 0 again; same job,
 *              same instruction, still assigned. That is how a bin goes to the captain.
 *  COMPLETE    POST cycle-count/cc-plan-location/complete-location-count {job_instruction_id}
 *              -> instruction status 3, plan-location leading_status 3.
 *  CONFIRM     GET cycle-count/cc-plan/confirm-plan&plan_id= -> plan, then leading_status 4,
 *              location.last_cycle_count_date set. Stock changes apply HERE, for the whole plan.
 *  STATUSES    configuration/config/get-cc-plan-status: 1 Count Pending, 2 Reconciliation
 *              Pending, 3 Confirmation Pending, 4 Closed (counts, plan-locations, plans).
 *  ASSIGN      GET job/job/assign-job&job_id=&user_id= / job/job/unassign-job&job_id=
 *              (malpa-replen-menu, confirmed 30 Nov 2026). 1.10.0 uses it to give a plan's count
 *              jobs to people when it is made and from the Plans tab, and reads the jobs back.
 *  ADD MORE    1.10.0: an item scanned again after it was counted in this bin sends a second
 *              create-cc-record with the new total. CONFIRMED 10 Dec 2026 on MA-TRL A0-B01-S31
 *              (plan CC4148, stock 56, left as it was): the second call UPDATES the same count
 *              (19727: 55 status 2 -> 56 status 3, difference 0); no second count is made. The
 *              screen still reads the counts back and stops on anything but one count of the total.
 *  ME          GET configuration/user/me&expand=roles -> {id, name, username, roles:[{id}]}.
 *              Receiver = role 11.
 *
 * RECONCILE - Canary7's own Reconcile dialog (app_cycle_reconcile), read from the bundle 9 Dec 2026:
 *  RECONCILE   POST cycle-count/cc-plan-count/reconcile {inventory_id, item_id, location_id,
 *              item_unit_of_measure_id, adjustment_type_id, inventory_status, batch_no,
 *              license_plate_no, id, new_on_hand_quantity, quantity_entry_mode, reason_id, comment}
 *              new_on_hand_quantity is the CHANGE, not the new total, whatever its name says:
 *              the dialog seeds its "Adjustment Amount" with the signed difference. The count
 *              stores difference_at_count as system - counted (CC3664: 43 on hand, 1 counted ->
 *              42), so the change offered is -difference_at_count. inventory_status, batch_no
 *              (the record's batch_id) and license_plate_no come from the count's inventory.
 *  NO ADJUST   POST cycle-count/cc-plan-count/no-adjustment {inventory_id, new_on_hand_quantity:0,
 *              id, quantity_entry_mode} - Canary7 only enables it when the amount is 0.
 *  DELETE      DELETE cycle-count/cc-plan-count/delete-count&cc_plan_count_id=  (count enquiry grid)
 *  TYPES       configuration/adjustment-type&adjustment_class=1 -> Malpa has one: 8 "Adjustment".
 *  REASONS     configuration/reason, reason_class_id 1 ("Cycle Count" is 26). Required only when the
 *              count's company has adjustment_reason_class 1 (Ecoy does; MA-TRL does not).
 *              Success = none of the counts reads status 2 afterwards.
 *  PLAN VIEW   GET cycle-count/cc-plan/view&id= -> {leading_status_id}. Status 3 (nothing left to
 *              count or reconcile) -> confirm-plan straight away, so a plan whose counts all match
 *              closes on its own.
 *
 * UNVERIFIED - from the bundle only; each is behind a confirm and read back:
 *  NEW RECORD  CONFIRMED 9 Dec 2026 (MA-TRL A0-B07-S32, plan CC4135, stock unchanged):
 *              POST cycle-count/cc-plan/create-inventory&expand=batch {location_id, item_id,
 *              item_unit_of_measure_id, batch_no, batch_expiry, license_plate_no, inventory_status,
 *              job_instruction_id} -> the new inventory record (on hand 0). Exactly what Canary7's
 *              screen sends for an item not on record in the bin (createInventory); the count then
 *              goes against it with create-cc-record and the plan's confirm books the stock in.
 *              Status is always 'available'; batch_no when the item has enable_batch; licence plate
 *              when the bin has enable_license_plate. Read back via check-cc-inventory in that UOM.
 *              Returned {id, on_hand_quantity:0, ...}; check-cc-inventory and inventory/inventory
 *              both list the new record (so a recount sees it). Count 0 -> cc_plan_count status 3;
 *              the record stays in the bin at 0 after the plan closes.
 *  BY JOB      get-next-job-instruction&profile_id=&job_id= returns exactly that job and assigns
 *              it (confirmed 9 Dec 2026) - how the captain picks up a recount.
 *  SEND BACK   CONFIRMED 9 Dec 2026 on CC3664 (A14-B11-S101, stock unchanged): recount on a count
 *              in Reconciliation pending (the bin already completed) deletes the count, leaves a
 *              status-1 placeholder, and sets the plan-location recount:1 with a NEW
 *              job_instruction_id (3655375) on a NEW job (2217091, type 93 by the job-creation
 *              rules, unassigned). A second recount in the same bin reuses that instruction.
 *              job/job-instruction/view&id= -> {job_id}; job/job/view&id= -> {job_type_id};
 *              assign-job&job_id=&user_id= -> {code:200}, job.user_id then reads the captain.
 *  COUNTING    cc-plan-location&plan_id=&expand=jobInstruction,jobInstruction.job,jobInstruction.job.user
 *              gives each bin's job and the user it is assigned to (read 9 Dec 2026). Canary7 assigns
 *              the whole JOB (one per profile per plan, many bins) when someone opens it with
 *              get-next-job-instruction, and the script unassigns it when they leave, so an assigned
 *              job with unfinished instructions (status 1 or 2; 3 = counted) is one being counted.
 *              The bin they are on is the job's status-2 instruction, else its lowest sequence left.
 *  PROFILES    A plan has no profile: each bin's job type (and the bin's work zone) picks it, so one
 *              plan can sit under Ground Level and Forklift at once (CC4136, 9 Dec 2026).
 *  CAPTAINS    Several, each with conditions built in the recipe editor (Client, Item code, Aisle,
 *              Bay, Shelf; AND/OR; brackets), kept on the Malpa server (/cyclecount/captains, rules).
 *              A differing bin goes to the first captain, top to bottom, whose conditions match one of
 *              its differing items; a captain with no conditions takes the rest; never the counter
 *              themself. With no match it goes straight to reconcile. Aisles/clients saved by 1.7.0
 *              read as "Aisle is ..." OR "Client is ...".
 *  CAPTAIN     When the captain finishes a recount: an item matching the system is fine as it is;
 *  RULES       every differing item matching the first count is accepted at once (reconcile as
 *              counted, reason Cycle Count); any item matching neither sends the bin back to the
 *              team - its counts are recounted (Canary7 deletes them, the job stays open) and the
 *              job is unassigned so the profile hands it out again. No first count to compare
 *              (an old escalation) leaves it for a Receiver, as before.
 *  ACCEPT      Ready to reconcile: tick bins (or all) and Accept as counted: each count is
 *              reconciled with the change Canary7 offers (counted - system), Adjustment, Cycle
 *              Count; 0 is No adjustment. Auto reconcile does the same for every bin whose items
 *              are all within N% of the system quantity (a system of 0 never is).
 *  OUR PLANS   Plans made here are named user_initiated_<time>; Canary7's own short-pick plans are
 *              user_initiated_job_<time> (job type 70) and are ~95 of the newest 100. cc-plan
 *              ignores name and leading_status_id filters, so the plan ids come from the Malpa
 *              server's record of recipe runs (/cyclecount/runs) and are read with cc-plan/view.
 *              A captain recount is assigned the moment it is sent, so for those the Malpa server
 *              records when the captain opens and leaves it (/cyclecount/escalations/start).
 *
 * ADJUSTMENT GUARD - XMLHttpRequest.prototype (still reachable from the sandbox; window.fetch is
 * not). Watched: POST inventory/inventory/adjust and multi-adjust (except adjustment_type 7,
 * Transfer, and status-only changes), cycle-count/cc-plan-count/reconcile and match-quantity.
 * The send is held, the client looked up, and a fully counted client gets a modal. If the
 * check cannot answer in 4 s the adjustment goes ahead with an amber notice and is logged.
 * Cancel fires the request's own 'error' event, so nothing reaches Canary7.
 * ========================================================================== */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 0. CONSTANTS
  // ---------------------------------------------------------------------------
  const VERSION = '1.10.2';
  const TAG = '[Malpa Cycle Count]';
  const API = 'https://stgauth.canary7.com/index.php?r=';
  const PROXY = 'http://192.168.1.27:8790';
  const RECEIVER_ROLE_ID = 11;
  const MAX_COUNTS = 4;              // approved default 1: then it goes to the captain anyway
  const PLAN_CHUNK = 100;            // most bins in one user-initiated plan (Bins per plan goes up to this)
  const GUARD_WAIT_MS = 4000;        // approved default 5
  const STATE_TTL = 5 * 60000;
  const NO_JOBS = 1150;
  const ADJ_TYPE_NAME = 'Adjustment', ADJ_REASON_NAME = 'Cycle Count', ADJ_COMMENT = 'Malpa Cycle Count';
  const NEXT_EXPAND = 'ccPlanLocation.plan,fromLocation,location.location_type';

  // ---------------------------------------------------------------------------
  // 1. AUTH + API
  // ---------------------------------------------------------------------------
  function getToken() {
    for (const store of [localStorage, sessionStorage]) {
      try {
        for (const key of ['access_token', 'token', 'id_token', 'auth_token']) {
          const v = store.getItem(key);
          if (v && v.length > 20) return v.replace(/^"|"$/g, '').replace(/^Bearer\s+/i, '');
        }
      } catch (_) {}
    }
    return null;
  }
  function warehouseId() {
    try { const w = (localStorage.getItem('warehouse_id') || '').replace(/"/g, '').trim(); if (/^\d+$/.test(w)) return w; } catch (_) {}
    return '10';
  }

  let _sessionId = null;
  const _xhr = { open: null, send: null, set: null };
  function headers(json) {
    const h = { Accept: 'application/json', Authorization: 'Bearer ' + getToken(), 'x-warehouse-id': warehouseId() };
    if (json) h['Content-Type'] = 'application/json';
    if (_sessionId) h['x-session-id'] = _sessionId;
    return h;
  }
  function qs(params) {
    return Object.keys(params || {}).filter(k => params[k] !== undefined && params[k] !== null)
      .map(k => '&' + encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('');
  }

  /** Legacy call. Throws an Error with status, c7code and a friendly message; never a raw C7 string on screen. */
  async function api(method, route, params, body) {
    const url = API + route + qs(params);
    let res;
    try { res = await fetch(url, { method, headers: headers(body !== undefined), body: body !== undefined ? JSON.stringify(body) : undefined }); }
    catch (_) { const e = new Error('No connection - check the Wi-Fi.'); e.network = true; throw e; }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    if (res.ok) return data;
    const e = new Error(friendly(res.status, data));
    e.status = res.status; e.body = data;
    e.c7code = data && (data['error-info'] != null ? data['error-info'] : data.code);
    if (res.status === 401 || /jwt expired/i.test(String(data && data.message))) { e.code = 'SESSION_EXPIRED'; R.expired = true; softRender(); }
    console.warn(TAG, method, route, res.status, data && data.message);
    throw e;
  }
  const apiGet = (route, params) => api('GET', route, params);
  const apiPost = (route, body, params) => api('POST', route, params, body);

  /** Canary7 messages are often stack traces. Show a sentence; keep the original in the console. */
  function friendly(status, data) {
    const m = String((data && data.message) || '');
    if (status === 401 || /jwt expired/i.test(m)) return 'Your Canary7 session has expired. Sign in again.';
    if (status === 403) return 'Canary7 refused this. You may not have permission, or the session has expired.';
    if (/No Jobs Available/i.test(m)) return 'No counts waiting in this profile.';
    if (m && m.length < 140 && !/exception|stack|sql|\.php/i.test(m)) return m;
    return 'Canary7 could not do that (HTTP ' + status + '). Try again.';
  }

  /** canary7-proxy with the operator's own bearer. Resolves {ok, status, body}; never throws. */
  function proxy(method, path, body, timeout) {
    return new Promise((resolve) => {
      const fail = (status, error) => resolve({ ok: false, status: status || 0, body: { error: error || 'The Malpa server did not answer.' } });
      try {
        if (typeof GM_xmlhttpRequest !== 'function') { fail(0, 'The Malpa server is not reachable from this browser.'); return; }
        const sep = path.indexOf('?') < 0 ? '?' : '&';
        GM_xmlhttpRequest({
          method, url: PROXY + path + sep + 'warehouse_id=' + warehouseId(), timeout: timeout || 15000,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + getToken(), 'x-warehouse-id': warehouseId() },
          data: body !== undefined ? JSON.stringify(body) : undefined,
          onload: (r) => { let j = null; try { j = JSON.parse(r.responseText); } catch (_) {} resolve({ ok: r.status >= 200 && r.status < 300 && !!(j && j.ok), status: r.status, body: j || {} }); },
          onerror: () => fail(0), ontimeout: () => fail(0, 'The Malpa server took too long to answer.')
        });
      } catch (_) { fail(0); }
    });
  }
  const proxyGet = (p, t) => proxy('GET', p, undefined, t);
  const proxyPost = (p, b, t) => proxy('POST', p, b, t);
  function audit(kind, data) { proxyPost('/cyclecount/audit', Object.assign({ kind, v: VERSION, user: R.me && R.me.id, at: Date.now() }, data || {})); }

  // ---------------------------------------------------------------------------
  // 2. PURE LOGIC  (no DOM, no network)
  // ---------------------------------------------------------------------------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmt(n) { return Number(n || 0).toLocaleString('en-AU'); }
  function uid() { return Math.random().toString(36).slice(2, 9); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function dateText(t) {
    if (!t) return '';
    const d = new Date(t < 1e12 ? t * 1000 : t);
    return d.getDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + ' ' + d.getFullYear();
  }

  /** 9:05 am: the time of day a recount started. */
  function timeText(t) {
    if (!t) return '';
    const d = new Date(t < 1e12 ? t * 1000 : t), h = d.getHours();
    return ((h + 11) % 12 + 1) + ':' + String(d.getMinutes()).padStart(2, '0') + (h < 12 ? ' am' : ' pm');
  }

  /** Natural order: A2 < A10, S101 < S1001. */
  function natCmp(a, b) {
    const x = String(a == null ? '' : a).toUpperCase().match(/\d+|\D+/g) || [];
    const y = String(b == null ? '' : b).toUpperCase().match(/\d+|\D+/g) || [];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === undefined) return -1;
      if (y[i] === undefined) return 1;
      const nx = /^\d/.test(x[i]), ny = /^\d/.test(y[i]);
      if (nx && ny) { const d = Number(x[i]) - Number(y[i]); if (d) return d < 0 ? -1 : 1; }
      else if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    }
    return 0;
  }

  /** Universe card columns -> one row object the conditions read. */
  function rowsFrom(cols, rows) {
    const ix = {}; (cols || []).forEach((c, i) => { ix[c] = i; });
    const g = (r, k) => (ix[k] === undefined ? null : r[ix[k]]);
    return (rows || []).map(r => {
      const factor = Number(g(r, 'factor')) || 1, qty = Number(g(r, 'on_hand_quantity')) || 0;
      return {
        inv: g(r, 'inventory_id'), loc: g(r, 'location_id'), code: g(r, 'location_code') || '',
        aisle: g(r, 'aisle') || '', bay: g(r, 'bay') || '', shelf: g(r, 'shelf') || '', l4: g(r, 'level4') || '',
        ltype: g(r, 'location_type_id'), ltypeName: g(r, 'location_type') || '', wz: g(r, 'work_zone_id'), az: g(r, 'allocation_zone_id'),
        seq: Number(g(r, 'pick_sequence')) || 0, lastcc: Number(g(r, 'last_cycle_count_date')) || 0,
        item: g(r, 'item_id'), itemCode: g(r, 'item_code') || '', co: g(r, 'company_id'), coCode: g(r, 'company_code') || '',
        qty, factor, units: qty / factor, uom: g(r, 'uom') || '', open: !!Number(g(r, 'open_plan')),
        empty: g(r, 'inventory_id') == null
      };
    });
  }

  /* Conditions. Groups colour the stripe, as in the internalsoft recipe editor:
     who = brand, what = st-pick (blue), where = st-pack (purple), size = st-consign (teal). */
  const LISTOPS = ['is any of', 'is none of'];
  const CODEOPS = ['is any of', 'is none of', 'between', 'starts with'];
  const NUMOPS = ['>', '<', '=', '≥', '≤'];
  const FIELDS = {
    client: { label: 'Client', group: 'who', kind: 'list', ops: LISTOPS, key: 'co', opts: () => optsOf('co', 'coCode') },
    item: { label: 'Item code', group: 'what', kind: 'code', ops: CODEOPS, key: 'itemCode', mono: true, opts: () => optsOf('itemCode') },
    aisle: { label: 'Aisle', group: 'where', kind: 'code', ops: CODEOPS, key: 'aisle', mono: true, opts: () => optsOf('aisle') },
    bay: { label: 'Bay', group: 'where', kind: 'code', ops: CODEOPS, key: 'bay', mono: true, opts: () => optsOf('bay') },
    shelf: { label: 'Shelf', group: 'where', kind: 'code', ops: CODEOPS, key: 'shelf', mono: true, opts: () => optsOf('shelf') },
    ltype: { label: 'Location type', group: 'where', kind: 'list', ops: LISTOPS, key: 'ltype', opts: () => optsOf('ltype', 'ltypeName') },
    qty: { label: 'Quantity', group: 'size', kind: 'num', ops: NUMOPS, key: 'qty' },
    age: { label: 'Days since counted', group: 'size', kind: 'num', ops: ['>', '<', '≥', '≤'], key: 'age' }
  };
  const OP_LABEL = { 'is any of': 'is', 'is none of': 'is not', between: 'is between', 'starts with': 'starts with' };
  let _optRows = [];
  function setOptionRows(rows) { _optRows = rows || []; _optCache = {}; }
  let _optCache = {};
  function optsOf(key, labelKey) {
    const ck = key + '|' + (labelKey || '');
    if (_optCache[ck]) return _optCache[ck];
    const seen = new Map();
    _optRows.forEach(r => { const v = r[key]; if (v !== null && v !== '' && !seen.has(v)) seen.set(v, labelKey ? (r[labelKey] || String(v)) : String(v)); });
    return (_optCache[ck] = Array.from(seen, ([v, l]) => ({ v, l })).sort((a, b) => natCmp(a.l, b.l)));
  }
  function newBlock(field) {
    const F = FIELDS[field];
    return { id: uid(), field, op: F.ops[0], value: F.kind === 'num' ? '' : [], join: 'AND', open: 0, close: 0 };
  }
  function complete(b) {
    const F = FIELDS[b.field]; if (!F) return false;
    if (F.kind === 'num') return b.value !== '' && b.value !== null && !isNaN(b.value);
    if (b.op === 'between') return Array.isArray(b.value) && b.value.length === 2 && b.value[0] !== '' && b.value[1] !== '';
    if (b.op === 'starts with') return Array.isArray(b.value) && b.value.length === 1 && String(b.value[0]).trim() !== '';
    return Array.isArray(b.value) && b.value.length > 0;
  }
  function rowAge(r, now) { return r.lastcc ? Math.floor((now - r.lastcc * 1000) / 86400000) : 99999; }
  /** An incomplete condition takes nothing away (as in the recipe editor). */
  function evalBlock(b, r, now) {
    if (!complete(b)) return true;
    const F = FIELDS[b.field];
    if (F.kind === 'num') {
      const x = b.field === 'age' ? rowAge(r, now || Date.now()) : Number(r[F.key]) || 0, n = Number(b.value);
      return b.op === '>' ? x > n : b.op === '<' ? x < n : b.op === '=' ? x === n : b.op === '≥' ? x >= n : x <= n;
    }
    const x = r[F.key];
    if (b.op === 'between') { const lo = b.value[0], hi = b.value[1]; return natCmp(x, lo) >= 0 && natCmp(x, hi) <= 0; }
    if (b.op === 'starts with') return String(x).toUpperCase().indexOf(String(b.value[0]).trim().toUpperCase()) === 0;
    const hit = b.value.some(v => String(v).toUpperCase() === String(x).toUpperCase());
    return b.op === 'is any of' ? hit : !hit;
  }
  /* Brackets: balance first, then AND binds tighter than OR (as in SQL). Ported from the recipe editor. */
  function bracketState(blocks) {
    let d = 0, minD = 0; const depth = [];
    blocks.forEach(b => { d += b.open; depth.push(d); d -= b.close; minD = Math.min(minD, d); });
    return { ok: d === 0 && minD >= 0, open: d, depth, neg: minD < 0 };
  }
  /** The conditions that take part: unfinished ones drop out (an empty "OR Item code" would otherwise
      match every bin), handing their brackets to the neighbours so the grouping stays the same. */
  function liveBlocks(blocks) {
    const out = []; let carryOpen = 0;
    (blocks || []).forEach(b => {
      if (complete(b)) { out.push(Object.assign({}, b, { open: b.open + carryOpen })); carryOpen = 0; return; }
      carryOpen += b.open;
      let close = b.close;
      // A ")" on a dropped condition closes what it opened first, then goes on the last kept one.
      const cancel = Math.min(close, carryOpen); carryOpen -= cancel; close -= cancel;
      if (close && out.length) out[out.length - 1] = Object.assign({}, out[out.length - 1], { close: out[out.length - 1].close + close });
    });
    return out;
  }
  function compile(blocks, evalFn) {
    const ev = evalFn || evalBlock;
    const toks = [];
    blocks.forEach((b, i) => { if (i) toks.push({ t: b.join }); for (let k = 0; k < b.open; k++) toks.push({ t: '(' }); toks.push({ t: 'c', b }); for (let k = 0; k < b.close; k++) toks.push({ t: ')' }); });
    let p = 0;
    const prim = () => { const tk = toks[p++]; if (!tk) return () => true; if (tk.t === '(') { const e = orE(); p++; return e; } return (o, n) => ev(tk.b, o, n); };
    const andE = () => { let l = prim(); while (toks[p] && toks[p].t === 'AND') { p++; const a = l, r = prim(); l = (o, n) => a(o, n) && r(o, n); } return l; };
    const orE = () => { let l = andE(); while (toks[p] && toks[p].t === 'OR') { p++; const a = l, r = andE(); l = (o, n) => a(o, n) || r(o, n); } return l; };
    return orE();
  }

  /* Canary7's own job-creation rules, evaluated the way MySQL would: a number column compared
     with text uses the text's leading number (so 'Pick Zone' is 0), text compares case-blind. */
  const C7COL = { 'location.allocation_zone_id': ['az', 1], 'location.work_zone_id': ['wz', 1], 'location.location_type_id': ['ltype', 1],
    'location.template_field_1': ['aisle', 0], 'location.template_field_2': ['bay', 0], 'location.template_field_3': ['shelf', 0], 'location.template_field_4': ['l4', 0] };
  function sqlCmp(x, op, v, numeric) {
    let a = x, b = v;
    if (numeric) { a = Number(x) || 0; b = parseFloat(v); if (isNaN(b)) b = 0; }
    else { a = String(x == null ? '' : x).toUpperCase(); b = String(v == null ? '' : v).toUpperCase(); }
    switch (op) {
      case '=': return a === b; case '<>': case '!=': return a !== b;
      case '>': return a > b; case '<': return a < b; case '>=': return a >= b; case '<=': return a <= b;
      default: return false;
    }
  }
  function c7Rule(rule) {
    const clauses = ((rule.whereCondition && rule.whereCondition.whereClauses) || []).slice().sort((a, b) => a.sequence - b.sequence);
    const blocks = clauses.map(c => ({ c, join: c.binary_operator === 'OR' ? 'OR' : 'AND', open: Number(c.opening_parenthesis) || 0, close: Number(c.closing_parenthesis) || 0 }));
    // C7 stores the joiner on the clause BEFORE the one it joins.
    const joined = blocks.map((b, i) => Object.assign({}, b, { join: i ? blocks[i - 1].join : 'AND' }));
    const known = clauses.every(c => C7COL[c.column]);
    const fn = compile(joined, (b, loc) => { const m = C7COL[b.c.column]; return m ? sqlCmp(loc[m[0]], b.c.comparision_operator, b.c.value, !!m[1]) : false; });
    return { id: rule.id, name: rule.name, jobType: Number(rule.job_type_id), seq: Number(rule.sequence) || 0, known, test: fn };
  }
  function jobTypeFor(loc, rules) {
    for (const r of rules) if (r.test(loc)) return r.jobType;
    return 70;
  }
  function profileFor(jobType, wz, profiles) {
    return (profiles || []).find(p => (p.jobTypes || []).some(t => Number(t.job_type_id) === jobType) &&
      (p.jobZones || []).some(z => Number(z.zone_id) === Number(wz))) || null;
  }

  /**
   * The preview. Steps run in order; the first step that matches a bin claims it (the recipe
   * editor's waterfall). "Every bin for these items" adds, one hop, every other bin holding an
   * item the step matched (the brief: count all of an item's locations, even outside the range).
   * Bins already in an open plan are left out - Canary7 would skip them anyway.
   */
  function runPreview(recipe, rows, ctx) {
    ctx = ctx || {};
    const now = ctx.now || Date.now(), rules = ctx.rules || [], profiles = ctx.profiles || [];
    const byLoc = new Map(), byItem = new Map();
    rows.forEach(r => {
      if (!byLoc.has(r.loc)) byLoc.set(r.loc, []);
      byLoc.get(r.loc).push(r);
      if (r.empty) return;
      if (!byItem.has(r.item)) byItem.set(r.item, new Set());
      byItem.get(r.item).add(r.loc);
    });
    const used = new Map(), steps = [], profOf = new Map();
    const profileOfLoc = (loc) => {
      if (profOf.has(loc)) return profOf.get(loc);
      const r = byLoc.get(loc)[0], jt = jobTypeFor(r, rules), p = profileFor(jt, r.wz, profiles);
      const v = { jobType: jt, profileId: p ? p.id : null };
      profOf.set(loc, v); return v;
    };
    (recipe.steps || []).forEach((s, idx) => {
      const out = { s, idx, matched: 0, added: 0, taken: 0, busy: 0, locs: [], extra: new Set(), records: 0, units: 0, byProfile: {}, unreachable: 0 };
      if (s.active === false) { out.skipped = true; steps.push(out); return; }
      const bs = bracketState(s.blocks || []);
      if (!bs.ok) { out.broken = true; steps.push(out); return; }
      const live = liveBlocks(s.blocks), fn = compile(live);
      // An empty bin (quantity 0) comes in only when the step asks about Quantity: "Quantity = 0".
      const wantsEmpty = live.some(b => b.field === 'qty');
      const hit = new Set(), items = new Set();
      rows.forEach(r => { if (r.empty && !wantsEmpty) return; if (fn(r, now)) { hit.add(r.loc); if (!r.empty) items.add(r.item); } });
      out.empty = 0;
      const all = new Set(hit);
      if (s.expand !== false) items.forEach(it => byItem.get(it).forEach(l => all.add(l)));
      out.matched = hit.size; out.added = all.size - hit.size;
      Array.from(all).sort((a, b) => (byLoc.get(a)[0].seq - byLoc.get(b)[0].seq) || natCmp(byLoc.get(a)[0].code, byLoc.get(b)[0].code)).forEach(loc => {
        if (used.has(loc)) { out.taken++; return; }
        const recs = byLoc.get(loc);
        // 1.10.1: a bin already in an open plan is counted anyway (Canary7's "Exclude locations within
        // a Plan that is Not Closed" is off), and said.
        if (recs.some(r => r.open)) out.busy++;
        used.set(loc, idx);
        out.locs.push(loc);
        if (!hit.has(loc)) out.extra.add(loc);
        const stock = recs.filter(r => !r.empty);
        if (!stock.length) out.empty++;
        out.records += stock.length;
        out.units += stock.reduce((a, r) => a + r.qty, 0);
        const pf = profileOfLoc(loc);
        if (pf.profileId == null) out.unreachable++;
        else out.byProfile[pf.profileId] = (out.byProfile[pf.profileId] || 0) + 1;
      });
      steps.push(out);
    });
    const live = steps.filter(x => !x.skipped && !x.broken), byProfile = {};
    live.forEach(x => Object.keys(x.byProfile).forEach(k => { byProfile[k] = (byProfile[k] || 0) + x.byProfile[k]; }));
    return {
      steps, byProfile, used, byLoc, profOf,
      locs: live.reduce((a, x) => a.concat(x.locs), []),
      records: live.reduce((a, x) => a + x.records, 0),
      units: live.reduce((a, x) => a + x.units, 0),
      unreachable: live.reduce((a, x) => a + x.unreachable, 0),
      busy: live.reduce((a, x) => a + x.busy, 0)
    };
  }
  function chunk(arr, n) { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; }

  /**
   * One record's counts so far -> what happens next (approved default 1).
   *   match      the newest count equals the system         -> send it, done
   *   confirmed  the newest count equals the one before it  -> send it; it differs, so it escalates
   *   again      neither                                    -> count again
   *   cap        MAX_COUNTS reached without agreement       -> send the newest; it escalates
   */
  function countDecision(stock, counts) {
    const n = counts.length, last = counts[n - 1];
    if (!n) return { state: 'again' };
    if (sameQty(last, stock)) return { state: 'match', value: last };
    if (n >= 2 && sameQty(last, counts[n - 2])) return { state: 'confirmed', value: last };
    if (n >= MAX_COUNTS) return { state: 'cap', value: last };
    return { state: 'again' };
  }
  function sameQty(a, b) { return Math.abs(Number(a) - Number(b)) < 1e-9; }
  /** The record's own UOM: what Canary7 compares a count with (on_hand is base units). */
  function stockUnits(rec) { const f = Number(rec.factor) || 1; return (Number(rec.on_hand_quantity) || 0) / f; }
  function validCount(raw, rec) {
    const s = String(raw == null ? '' : raw).trim();
    if (!/^\d+(\.\d+)?$/.test(s)) return { ok: false, error: 'Enter the number you counted.' };
    const n = Number(s);
    if (n > 999999) return { ok: false, error: 'That is more than this screen accepts.' };
    if (!Number(rec.allow_partial_units) && Math.floor(n) !== n) return { ok: false, error: 'Count whole ' + uomText(rec, n) + ' only.' };
    return { ok: true, value: n };
  }
  function uomText(rec, n) {
    const name = String(rec.unit_of_measure_name || 'Each');
    const f = Number(rec.factor) || 1;
    const base = /^each$/i.test(name) ? (n === 1 ? 'each' : 'each') : name.toLowerCase() + (n === 1 ? '' : 's');
    return f > 1 ? base + ' of ' + f : base;
  }
  /** Which uncounted records a scan points at. A carton barcode picks the carton record. */
  function matchScan(scan, recs, refs) {
    const v = String(scan || '').trim().toUpperCase();
    if (!v) return [];
    const byRef = (refs || []).filter(x => String(x.ref).toUpperCase() === v);
    const items = new Set(byRef.map(x => x.itemId));
    const hits = recs.filter(r => String(r.item_code).toUpperCase() === v || items.has(r.item_id));
    const uoms = new Set(byRef.map(x => x.iuomId).filter(Boolean));
    if (!uoms.size) return hits;
    // A barcode names one UOM. If this bin has no record in that UOM, it is a new record - never
    // count cartons against the each record.
    return hits.filter(r => uoms.has(r.item_unit_of_measure_id));
  }
  /** The bin opens on its check digit only. A bin with no check digit set falls back to its code. */
  function locMatches(loc, scan) {
    const v = String(scan || '').trim().toUpperCase();
    if (!v || !loc) return false;
    const cd = String(loc.check_digit == null ? '' : loc.check_digit).trim().toUpperCase();
    if (cd) return v === cd;
    return v === String(loc.location_code || '').toUpperCase();
  }
  function isLocLabel(loc, scan) {
    return !!loc && String(scan || '').trim().toUpperCase() === String(loc.location_code || '').toUpperCase();
  }
  /**
   * get-all-items-cc rows -> what a scanned item that is not on record here could be: [{item, uom}].
   * A barcode match comes back with item_unit_of_measure_id set (that UOM only); an item code
   * offers every UOM. A non-batch item/UOM the bin already holds is left out (it is not new).
   */
  function foundOptions(items, recs) {
    const have = new Set((recs || []).map(r => r.item_id + ':' + r.item_unit_of_measure_id));
    const out = [];
    (items || []).forEach(it => {
      const uoms = (it.itemUnitOfMeasures || []).filter(u => !it.item_unit_of_measure_id || Number(u.id) === Number(it.item_unit_of_measure_id));
      uoms.forEach(u => { if (Number(it.enable_batch) === 1 || !have.has(it.id + ':' + u.id)) out.push({ item: it, uom: u }); });
    });
    return out;
  }
  function optionText(o) {
    const name = (o.uom.unitOfMeasure && o.uom.unitOfMeasure.name) || 'Each', f = Number(o.uom.factor) || 1;
    return ((o.item.company && o.item.company.company_code) || '') + ' · ' + o.item.item_code + ' · ' + (f > 1 ? name + ' of ' + f : name);
  }
  function isReceiver(me) { return !!(me && (me.roles || []).some(r => Number(r.id) === RECEIVER_ROLE_ID)); }
  function storedPlanSize() { try { const v = Math.floor(Number(localStorage.getItem('mcc_plansize'))); return v >= 1 && v <= PLAN_CHUNK ? v : PLAN_CHUNK; } catch (_) { return PLAN_CHUNK; } }
  function storedPct() { try { const v = Number(localStorage.getItem('mcc_autopct')); return Number.isFinite(v) && v >= 0 && v <= 100 && localStorage.getItem('mcc_autopct') !== null ? v : 5; } catch (_) { return 5; } }
  function userFilter(list, q) {
    const t = String(q || '').trim().toLowerCase();
    return (list || []).filter(u => !t || String(u.name || '').toLowerCase().includes(t) || String(u.username || '').toLowerCase().includes(t)).slice(0, 60);
  }

  /** Is this request a stock adjustment the guard should check? -> {ids:[{inventory_id|item_id}]} or null. */
  function guardTargets(method, url, bodyText) {
    if (String(method).toUpperCase() !== 'POST') return null;
    const u = String(url || '');
    const adj = /[?&]r=inventory(%2F|\/)inventory(%2F|\/)(multi-)?adjust(&|$)/i.test(u);
    const cc = /[?&]r=cycle-count(%2F|\/)cc-plan-count(%2F|\/)(reconcile|match-quantity)(&|$)/i.test(u);
    if (!adj && !cc) return null;
    let body; try { body = typeof bodyText === 'string' ? JSON.parse(bodyText) : bodyText; } catch (_) { return null; }
    const list = Array.isArray(body) ? body : [body];
    const out = [];
    list.forEach(b => {
      if (!b || typeof b !== 'object') return;
      if (adj) {
        if (String(b.adjustment_type_id) === '7') return;                         // transfer
        const q = Number(b.quantity);
        if (b.quantity === undefined || (!q && b.inventory_status !== undefined)) return;   // status-only
        if (b.item_id) out.push({ item_id: b.item_id }); else if (b.id) out.push({ inventory_id: b.id });
      } else if (b.item_id) out.push({ item_id: b.item_id }); else if (b.inventory_id) out.push({ inventory_id: b.inventory_id });
    });
    return out.length ? { ids: out } : null;
  }

  // ---------------------------------------------------------------------------
  // 3. STATE  (S = what the screen shows; R = runtime that is not drawn)
  // ---------------------------------------------------------------------------
  const S = {
    tab: 'count',
    msg: null,                      // { kind: ok|warn|err, text }
    sheet: null,                    // modal: { kind, ... }
    // count
    screen: 'home',                 // home | locate | scan | found | qty   (a finished bin goes straight to the next)
    found: null,                    // { scan, opts:[{item,uom}], pick, batch, lp } - an item not on record here
    job: null,                      // { jiId, jobId, planId, profileId, loc, escalation }
    recs: [],                       // check-cc-inventory rows for the bin
    refs: [],                       // { ref, itemId, iuomId }
    entries: {},                    // inventory_id -> { counts:[], state, value, sent }
    queue: [],                      // records waiting for a count after one scan
    missing: 0,                     // "Nothing else here" taps this bin
    keypad: '',
    busy: false,
    lastBin: null,                  // summary of the bin just finished
    // receivers
    recipes: [], recipeId: null, draft: null, dirty: false, stepId: null, pvOpen: new Set(), pvProf: null, planSize: storedPlanSize(),
    runResult: null, running: null, adding: false, plSel: new Set(),
    plans: null, planCounts: {}, planBins: null, planOpen: new Set(), capDraft: null, capId: null, capDirty: false, capFrom: null, capSaving: false, rcSel: new Set(), autoPct: storedPct(), escalations: null, ready: null, withCaptain: null,
    userQ: '', clientQ: ''
  };
  const R = {
    open: false, me: null, receiver: false, expired: false,
    profiles: null, rules: null, users: null, companies: null,
    universe: null, universeAt: 0, universeErr: null, universeLoading: false,
    state: null, stateAt: 0, stateErr: null, queue: [],
    pendingRender: null, lastLive: null
  };

  // ---------------------------------------------------------------------------
  // 4. AUDIO + HAPTICS
  // ---------------------------------------------------------------------------
  let _actx = null;
  function tone(freqs, type, dur) {
    try {
      _actx = _actx || new (window.AudioContext || window.webkitAudioContext)();
      let t = _actx.currentTime;
      freqs.forEach(f => {
        const o = _actx.createOscillator(), g = _actx.createGain();
        o.type = type; o.frequency.value = f;
        g.gain.setValueAtTime(0.08, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
        o.connect(g); g.connect(_actx.destination); o.start(t); o.stop(t + dur + 0.02);
        t += dur * 0.8;
      });
    } catch (_) {}
  }
  function vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (_) {} }
  const sound = {
    scan: () => { tone([1320], 'sine', 0.09); vibrate([30]); },
    ok: () => { tone([660, 990], 'sine', 0.12); vibrate([30]); },
    warn: () => { tone([520, 520], 'triangle', 0.14); vibrate([60, 30, 60]); },
    err: () => { tone([300, 180], 'sawtooth', 0.22); vibrate([120, 60, 120]); }
  };

  // ---------------------------------------------------------------------------
  // 5. CSS  (internalsoft tokens.css values + the recipe editor's rw.css, prefixed mcc-)
  //    Fonts: the stack only - a userscript loads no webfont.
  // ---------------------------------------------------------------------------
  const TOKENS_LIGHT = '--bg-page:#f3f4f7;--bg-surface:#fff;--bg-subtle:#f8f9fb;--bg-hover:#eef0f4;--bg-sunken:#e8eaef;' +
    '--border:#e2e4ea;--border-strong:#c9cdd6;--text:#14153f;--text-muted:#5f6372;--text-faint:#9497a3;--text-inverse:#fff;' +
    '--brand:#f26247;--brand-hover:#e0543b;--brand-subtle:#fdece7;--brand-on-subtle:#a52f19;--on-brand:var(--text);--focus:#4f7cff;' +
    '--ok-bg:#def4e6;--ok-fg:#186a3c;--warn-bg:#fbeecf;--warn-fg:#855400;--crit-bg:#fde2de;--crit-fg:#a3261a;--info-bg:#e0eafc;--info-fg:#2a4f9e;' +
    '--st-pool-bg:#eaecf1;--st-pool-fg:#565b68;--st-pick-bg:#e0eafc;--st-pick-fg:#2a4f9e;--st-pack-bg:#eae4fc;--st-pack-fg:#5a3fb5;--st-consign-bg:#d9f2ef;--st-consign-fg:#0f6d66;' +
    '--row-selected:#e5eefd;--shadow:0 1px 2px rgb(20 21 63/.06),0 8px 24px -12px rgb(20 21 63/.18);--pop-shadow:0 2px 6px rgb(20 21 63/.08),0 16px 40px -16px rgb(20 21 63/.28);' +
    '--scrim:rgb(20 21 63/.45);';
  const TOKENS_DARK = '--bg-page:#0f1114;--bg-surface:#15181c;--bg-subtle:#1a1e23;--bg-hover:#1e2329;--bg-sunken:#0b0d10;' +
    '--border:rgb(255 255 255/.08);--border-strong:rgb(255 255 255/.16);--text:#edeff2;--text-muted:#9ea4ad;--text-faint:#646b75;--text-inverse:#0f1114;' +
    '--brand:#f5836a;--brand-hover:#ff9a84;--brand-subtle:rgb(245 131 106/.14);--brand-on-subtle:#ffb4a3;--on-brand:var(--text-inverse);--focus:#6ea8ff;' +
    '--ok-bg:rgb(52 199 120/.14);--ok-fg:#7fe0a8;--warn-bg:rgb(240 180 40/.14);--warn-fg:#f3c76b;--crit-bg:rgb(240 90 70/.16);--crit-fg:#ff9b8c;--info-bg:rgb(110 168 255/.14);--info-fg:#9cc2ff;' +
    '--st-pool-bg:rgb(255 255 255/.06);--st-pool-fg:#b4bac3;--st-pick-bg:rgb(110 168 255/.14);--st-pick-fg:#9cc2ff;--st-pack-bg:rgb(160 130 255/.16);--st-pack-fg:#c3b0ff;--st-consign-bg:rgb(60 200 185/.14);--st-consign-fg:#7fded2;' +
    '--row-selected:rgb(110 168 255/.12);--shadow:0 1px 2px rgb(0 0 0/.4),0 8px 24px -12px rgb(0 0 0/.6);--pop-shadow:0 2px 6px rgb(0 0 0/.4),0 16px 40px -16px rgb(0 0 0/.7);' +
    '--scrim:rgb(0 0 0/.6);';
  const TOKENS_FIXED = '--r:8px;--r-sm:6px;--ease:cubic-bezier(.2,.8,.2,1);--dur:180ms;--t-xs:11px;--t-sm:13px;--t-base:14px;--t-lg:16px;--t-xl:20px;--t-2xl:24px;' +
    '--fw-medium:500;--fw-semibold:600;--h-row:36px;--h-control:32px;--h-badge:20px;' +
    '--sans:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;--mono:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace;';

  const CSS = `
#mcc-root,#mcc-guard{${TOKENS_FIXED}${TOKENS_LIGHT}font-family:var(--sans);font-size:var(--t-base);color:var(--text);line-height:1.4;-webkit-font-smoothing:antialiased}
#mcc-root[data-theme=dark],#mcc-guard[data-theme=dark]{${TOKENS_DARK}}
#mcc-root *,#mcc-guard *{box-sizing:border-box}
#mcc-root{background:var(--bg-page);display:flex;flex-direction:column;height:100%;min-height:420px;position:relative}
#mcc-tab-view.tab-pane.active{display:block!important;padding:0!important}
.mcc-overlay{position:fixed;inset:0;z-index:1040}
.mcc-bar{display:flex;align-items:center;gap:8px;padding:0 8px 0 12px;height:44px;background:var(--bg-surface);border-bottom:1px solid var(--border);flex:0 0 auto}
.mcc-title{font-weight:var(--fw-semibold);font-size:var(--t-lg);white-space:nowrap}
.mcc-tabs{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none;flex:1;min-width:0;height:100%}
.mcc-tabs button{border:0;background:none;font:inherit;font-size:var(--t-sm);font-weight:var(--fw-medium);color:var(--text-muted);padding:0 10px;cursor:pointer;border-bottom:2px solid transparent;white-space:nowrap;display:inline-flex;align-items:center;gap:6px}
.mcc-tabs button:hover{color:var(--text)}
.mcc-tabs button[aria-selected=true]{color:var(--text);border-bottom-color:var(--brand)}
.mcc-tabs .n{font-size:var(--t-xs);background:var(--brand-subtle);color:var(--brand-on-subtle);border-radius:999px;padding:0 6px;font-variant-numeric:tabular-nums}
.mcc-spacer{flex:1}
.mcc-body{flex:1;overflow:auto;-webkit-overflow-scrolling:touch}
.mcc-wrap{max-width:560px;margin:0 auto;padding:12px;display:flex;flex-direction:column;gap:12px}
.mcc-wrap.wide{max-width:1280px}
.mcc-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.mcc-muted{color:var(--text-muted)}.mcc-hint{font-size:var(--t-sm);color:var(--text-muted)}.mcc-mono{font-family:var(--mono)}.mcc-num{text-align:right;font-variant-numeric:tabular-nums}
.mcc-eyebrow{font-size:var(--t-xs);text-transform:uppercase;letter-spacing:.07em;color:var(--text-muted);font-weight:var(--fw-semibold)}
.mcc-btn{height:var(--h-control);padding:0 12px;border-radius:var(--r-sm);border:1px solid var(--border);background:var(--bg-surface);color:var(--text);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;font:inherit;font-weight:var(--fw-medium);white-space:nowrap}
.mcc-btn:hover{background:var(--bg-hover);border-color:var(--border-strong)}
.mcc-btn:disabled{opacity:.5;cursor:not-allowed}
.mcc-btn.primary{background:var(--brand);border-color:var(--brand);color:var(--on-brand)}
.mcc-btn.primary:hover:not(:disabled){background:var(--brand-hover);border-color:var(--brand-hover)}
.mcc-btn.danger{color:var(--crit-fg)}.mcc-btn.danger.solid{background:var(--crit-fg);border-color:var(--crit-fg);color:var(--bg-surface)}
.mcc-btn.ghost{border-color:transparent;background:transparent}.mcc-btn.ghost:hover{background:var(--bg-hover)}
.mcc-btn.sm{height:26px;padding:0 8px;font-size:var(--t-sm)}
.mcc-btn.big{height:52px;font-size:var(--t-lg);width:100%}
#mcc-root :focus-visible,#mcc-guard :focus-visible{outline:2px solid var(--focus);outline-offset:1px}
.mcc-iconbtn{width:32px;height:32px;display:inline-grid;place-items:center;border:0;background:none;border-radius:var(--r-sm);color:var(--text-muted);cursor:pointer;flex:0 0 auto}
.mcc-iconbtn:hover,.mcc-iconbtn[aria-expanded=true]{background:var(--bg-hover);color:var(--text)}
:where(#mcc-root,#mcc-guard,#mcc-layer) svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;flex:0 0 auto}
.mcc-iconbtn svg,.mcc-btn svg,.mcc-pcard svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round;flex:0 0 auto}
.mcc-inp{height:var(--h-control);padding:0 8px;background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r-sm);color:var(--text);font:inherit;min-width:0;width:100%}
.mcc-inp:hover{border-color:var(--border-strong)}
.mcc-pill{display:inline-flex;align-items:center;gap:5px;height:var(--h-badge);padding:0 8px;border-radius:999px;font-size:var(--t-xs);font-weight:var(--fw-semibold);white-space:nowrap;background:var(--st-pool-bg);color:var(--st-pool-fg)}
.mcc-pill::before{content:'';width:6px;height:6px;border-radius:50%;background:currentColor}
button.mcc-pill{border:0;font-family:inherit;cursor:pointer}button.mcc-pill[aria-pressed="true"]{box-shadow:0 0 0 2px currentColor}
.mcc-planrow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:10px 0}.mcc-planrow .mcc-inp{width:84px}
.mcc-runtypes .mcc-tok{max-width:220px;overflow:hidden;text-overflow:ellipsis}
.mcc-pill.ok{background:var(--ok-bg);color:var(--ok-fg)}.mcc-pill.warn{background:var(--warn-bg);color:var(--warn-fg)}.mcc-pill.crit{background:var(--crit-bg);color:var(--crit-fg)}
.mcc-pill.brand{background:var(--brand-subtle);color:var(--brand-on-subtle)}.mcc-pill.pick{background:var(--st-pick-bg);color:var(--st-pick-fg)}.mcc-pill.pack{background:var(--st-pack-bg);color:var(--st-pack-fg)}.mcc-pill.consign{background:var(--st-consign-bg);color:var(--st-consign-fg)}
.mcc-panel{background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r);min-width:0}
.mcc-panel-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.mcc-panel-head h2{margin:0;font-size:var(--t-base);font-weight:var(--fw-semibold)}
.mcc-callout{border-radius:var(--r-sm);padding:8px 10px;background:var(--warn-bg);color:var(--warn-fg);font-size:var(--t-sm)}
.mcc-callout.ok{background:var(--ok-bg);color:var(--ok-fg)}.mcc-callout.err{background:var(--crit-bg);color:var(--crit-fg)}.mcc-callout.info{background:var(--brand-subtle);color:var(--brand-on-subtle)}
.mcc-empty{padding:28px 16px;text-align:center;color:var(--text-muted);font-size:var(--t-sm)}
.mcc-skel{height:var(--h-row);border-radius:var(--r-sm);margin:6px 0;background:linear-gradient(90deg,var(--bg-subtle),var(--bg-hover),var(--bg-subtle));background-size:200% 100%;animation:mcc-sk 1.2s infinite}
@keyframes mcc-sk{to{background-position:-200% 0}}
.mcc-tablewrap{overflow-x:auto}
.mcc-table{width:100%;border-collapse:collapse;font-size:var(--t-sm)}
.mcc-table th{font-size:var(--t-xs);text-transform:uppercase;letter-spacing:.05em;color:var(--text-muted);font-weight:var(--fw-semibold);text-align:left;padding:0 10px;height:32px;border-bottom:1px solid var(--border);background:var(--bg-subtle);white-space:nowrap}
.mcc-table th.mcc-num{text-align:right}
.mcc-table td{padding:4px 10px;height:var(--h-row);border-bottom:1px solid var(--border);vertical-align:middle}
.mcc-table tr:last-child td{border-bottom:0}
.mcc-table tbody tr:hover td{background:var(--bg-hover)}
.mcc-sub{display:block;font-size:var(--t-xs);color:var(--text-muted)}
.mcc-pcard{display:flex;align-items:center;gap:12px;width:100%;padding:14px;background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r);cursor:pointer;font:inherit;color:inherit;text-align:left}
.mcc-pcard:hover{border-color:var(--border-strong);background:var(--bg-hover)}
.mcc-pcard b{display:block;font-size:var(--t-lg);font-weight:var(--fw-semibold)}
.mcc-pcard .go{margin-left:auto;color:var(--text-faint)}
.mcc-pcard.cap{border-left:4px solid var(--brand)}
.mcc-pcard[aria-pressed=true]{border-color:var(--brand);background:var(--brand-subtle);color:var(--brand-on-subtle)}
.mcc-pcard.opt{padding:10px 12px;font-family:var(--mono)}
.mcc-flabel{display:block;font-size:var(--t-sm);color:var(--text-muted);margin:0 0 4px}
.mcc-seg{display:flex;width:100%;border:1px solid var(--border);border-radius:var(--r-sm);overflow:hidden}
.mcc-seg button{flex:1;height:var(--h-control);padding:0 8px;white-space:nowrap;border:0;border-right:1px solid var(--border);background:var(--bg-surface);color:var(--text);font:inherit;font-size:var(--t-sm);cursor:pointer}
.mcc-seg button:last-child{border-right:0}
.mcc-seg button[aria-pressed=true]{background:var(--brand-subtle);color:var(--brand-on-subtle);font-weight:var(--fw-semibold)}
.mcc-seg button[data-mode=delete][aria-pressed=true]{background:var(--crit-bg);color:var(--crit-fg)}
.mcc-rcamt{display:flex;align-items:flex-end;gap:10px;margin-top:8px}
.mcc-rcamt label{width:110px}
.mcc-rcform{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:12px 0}
.mcc-rcform .wide{grid-column:1 / -1}
.mcc-ro{display:flex;align-items:center;background:var(--bg-hover)}
.mcc-acc.inpanel{margin:10px 12px 12px}
.mcc-acc-head .mcc-counting{font-size:12px;color:var(--text-muted)}
.mcc-counting{display:flex;align-items:center;gap:6px;white-space:nowrap}
.mcc-counting .mcc-sub{display:inline;margin:0}
.mcc-dot{width:7px;height:7px;border-radius:50%;background:var(--ok-fg,#3fb950);flex:none}
.mcc-binacts{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
.mcc-rclist{display:flex;flex-direction:column;gap:10px}
.mcc-rcitem{border:1px solid var(--border);border-radius:var(--r);padding:10px 12px;background:var(--bg-surface)}
.mcc-rchead{display:flex;justify-content:space-between;gap:10px;margin-bottom:8px}
.mcc-rcnums{display:flex;gap:14px;white-space:nowrap;color:var(--text-muted);font-size:var(--t-sm)}
.mcc-rcnums b{color:var(--text);font-size:var(--t-lg);font-variant-numeric:tabular-nums}
.mcc-loccard{background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r);padding:16px;text-align:center}
.mcc-loccode{font-family:var(--mono);font-size:34px;font-weight:var(--fw-semibold);letter-spacing:.02em;line-height:1.15;word-break:break-all}
.mcc-stepper{display:flex;gap:4px;justify-content:center;margin-top:10px}
.mcc-stepper i{width:28px;height:4px;border-radius:2px;background:var(--bg-sunken)}.mcc-stepper i.on{background:var(--brand)}
.mcc-scan{height:52px;font-size:var(--t-xl);font-family:var(--mono);text-align:center;border:2px solid var(--border-strong);border-radius:var(--r);width:100%;background:var(--bg-surface);color:var(--text)}
.mcc-scan:focus{border-color:var(--focus);outline:0}
.mcc-qtyhead{display:flex;align-items:baseline;gap:8px;justify-content:center;flex-wrap:wrap;text-align:center}
.mcc-qtyhead b{font-family:var(--mono);font-size:var(--t-xl)}
.mcc-display{height:64px;display:grid;place-items:center;font-size:36px;font-weight:var(--fw-semibold);font-variant-numeric:tabular-nums;background:var(--bg-surface);border:2px solid var(--focus);border-radius:var(--r);width:100%;text-align:center;color:var(--text);font-family:var(--sans)}
.mcc-display.again{border-color:var(--warn-fg);background:var(--warn-bg)}
.mcc-keypad{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.mcc-keypad button{height:56px;border:1px solid var(--border);border-radius:var(--r);background:var(--bg-surface);font:inherit;font-size:var(--t-2xl);font-weight:var(--fw-semibold);color:var(--text);cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation}
.mcc-keypad button:active{background:var(--bg-hover)}
.mcc-keypad .ok{background:var(--brand);border-color:var(--brand);color:var(--on-brand);font-size:var(--t-lg)}
.mcc-dock{display:flex;gap:8px;padding:10px 12px;background:var(--bg-surface);border-top:1px solid var(--border);flex:0 0 auto}
.mcc-dock .mcc-btn{flex:1 1 0;min-width:0;height:44px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcc-qrow{display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:1px solid var(--border);cursor:pointer}
.mcc-qrow:last-child{border-bottom:0}.mcc-qrow:hover{background:var(--bg-hover)}
.mcc-qrow b{font-family:var(--mono);white-space:nowrap}.mcc-qrow .mcc-hint{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.mcc-qrow>svg{color:var(--text-faint)}
.mcc-rgrid{display:grid;grid-template-columns:320px minmax(0,1fr);gap:12px;align-items:start}
@media (max-width:899px){.mcc-rgrid{grid-template-columns:minmax(0,1fr)}}
.mcc-editbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--border);background:var(--brand-subtle);color:var(--brand-on-subtle);border-radius:var(--r) var(--r) 0 0;font-size:var(--t-sm);font-weight:var(--fw-medium)}
.mcc-stepl{list-style:none;margin:0;padding:8px;display:flex;flex-direction:column;gap:6px}
.mcc-step{display:flex;align-items:center;gap:8px;padding:8px 10px 8px 4px;border-radius:var(--r-sm);border:1px solid var(--border);cursor:pointer;background:var(--bg-surface);transition:border-color var(--dur) var(--ease),background var(--dur) var(--ease)}
.mcc-step:hover{border-color:var(--border-strong);background:var(--bg-hover)}
.mcc-step[aria-current=true]{border-color:var(--brand);box-shadow:var(--shadow);background:var(--brand-subtle)}
.mcc-step.off{opacity:.5}
.mcc-step .seq{display:grid;place-items:center;width:22px;height:22px;border-radius:50%;font-size:var(--t-xs);font-weight:var(--fw-semibold);background:var(--bg-subtle);font-variant-numeric:tabular-nums;flex:0 0 auto}
.mcc-step .nm{flex:1;min-width:0}
.mcc-step .nm b{display:block;font-weight:var(--fw-semibold);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcc-step .nm span{display:block;font-size:var(--t-xs);color:var(--text-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mcc-step .got{font-size:var(--t-xs);text-align:right;color:var(--text-muted);font-variant-numeric:tabular-nums;flex:0 0 auto}
.mcc-step .got b{display:inline-block;padding:1px 8px;border-radius:999px;background:var(--brand-subtle);color:var(--brand-on-subtle);font-size:var(--t-sm);font-weight:var(--fw-semibold)}
.mcc-step .got.none b{background:none;color:var(--text-muted)}
.mcc-grip{color:var(--text-faint);cursor:grab;display:grid;place-items:center;width:18px;height:28px;flex:0 0 auto;border-radius:4px;touch-action:none}
.mcc-grip svg{width:12px;height:12px;fill:currentColor}
.mcc-bhead{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--border)}
.mcc-stepname{flex:1;min-width:0;border:0;border-bottom:1px dashed transparent;background:none;font:inherit;font-size:var(--t-lg);font-weight:var(--fw-semibold);padding:2px 0;color:var(--text)}
.mcc-stepname:hover,.mcc-stepname:focus{border-bottom-color:var(--border-strong);outline:0}
.mcc-builder{display:flex;flex-direction:column;gap:20px;padding:14px}
.mcc-sect{display:flex;flex-direction:column;gap:8px;border:1px solid var(--border);border-radius:var(--r);padding:0 10px 10px;background:var(--bg-surface)}
.mcc-sect>.mcc-eyebrow{margin:0 -10px;padding:7px 10px;border-bottom:1px solid var(--border);border-radius:var(--r) var(--r) 0 0;background:var(--brand-subtle);color:var(--brand-on-subtle)}
.mcc-blocks{display:flex;flex-direction:column}
.mcc-blk{--depth:0;display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-height:40px;padding:4px 6px 4px 4px;margin-left:calc(var(--depth)*20px);background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r);transition:margin-left .22s var(--ease),border-color var(--dur) var(--ease)}
.mcc-blk:hover{border-color:var(--border-strong)}
.mcc-blk[data-group]{border-left-width:4px;border-left-color:var(--g,var(--border));background:color-mix(in srgb,var(--g,transparent) 7%,var(--bg-surface))}
.mcc-blk[data-group=who]{--g:var(--brand)}.mcc-blk[data-group=what]{--g:var(--st-pick-fg)}.mcc-blk[data-group=where]{--g:var(--st-pack-fg)}.mcc-blk[data-group=size]{--g:var(--st-consign-fg)}
.mcc-blk[data-group] .mcc-tok.field{font-weight:var(--fw-semibold);color:color-mix(in srgb,var(--g) 70%,var(--text))}
.mcc-blk.incomplete{border-style:dashed;border-color:var(--warn-fg)}
.mcc-blk .end{margin-left:auto}
.mcc-tok{display:inline-flex;align-items:center;height:28px;border:0;background:none;padding:0 8px;border-radius:5px;font:inherit;font-size:var(--t-sm);cursor:pointer;color:inherit;max-width:100%}
.mcc-tok:hover,.mcc-tok[aria-expanded=true]{background:var(--bg-hover)}
.mcc-tok.op{font-size:var(--t-base);font-weight:var(--fw-semibold);color:var(--text);box-shadow:inset 0 0 0 1px var(--border-strong)}
.mcc-tok.val{background:var(--brand-subtle);color:var(--brand-on-subtle);font-weight:var(--fw-medium)}
.mcc-tok.val:hover,.mcc-tok.val[aria-expanded=true]{box-shadow:inset 0 0 0 1px var(--brand)}
.mcc-tok.val.empty{background:none;color:var(--warn-fg);box-shadow:inset 0 0 0 1px var(--warn-fg)}
.mcc-tok.mono{font-family:var(--mono);font-size:12px}
.mcc-tok.num,.mcc-tok.txt{cursor:text;background:var(--brand-subtle);color:var(--brand-on-subtle);font-weight:var(--fw-medium);border:1px dashed var(--brand)}
.mcc-tok.num{width:72px;text-align:center;font-variant-numeric:tabular-nums}
.mcc-tok.txt{width:96px;font-family:var(--mono);font-size:12px}
.mcc-tok.num:hover,.mcc-tok.txt:hover,.mcc-tok.num:focus,.mcc-tok.txt:focus{border-style:solid;outline:0}
.mcc-paren{font-family:var(--mono);font-weight:var(--fw-semibold);font-size:17px;line-height:1;padding:0 1px;color:var(--brand);user-select:none}
.mcc-paren.d1{color:var(--brand-on-subtle)}.mcc-paren.d2{color:var(--brand-hover)}
.mcc-joinw{align-self:flex-start;margin:3px 0 3px calc(var(--depth)*20px + 28px);border:0;padding:3px 10px;border-radius:5px;font:inherit;font-size:var(--t-sm);font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--text);background:var(--bg-sunken);box-shadow:inset 0 0 0 1px var(--border-strong);cursor:pointer}
.mcc-joinw.or{background:var(--brand-subtle);color:var(--brand-on-subtle);box-shadow:inset 0 0 0 1px var(--brand)}
.mcc-joinw.fixed{cursor:default}
.mcc-menu button.current{font-weight:var(--fw-semibold);background:var(--bg-hover)}
.mcc-pnote{padding:6px 10px;font-size:var(--t-sm);color:var(--text-muted);border-bottom:1px solid var(--border)}
.mcc-acc{display:flex;flex-direction:column;border:1px solid var(--border);border-radius:var(--r-sm);overflow:hidden;margin-top:4px}
.mcc-acc-item+.mcc-acc-item{border-top:1px solid var(--border)}
.mcc-acc-head{display:flex;align-items:center;gap:10px;width:100%;min-height:36px;padding:6px 10px;border:0;background:var(--bg-surface);color:var(--text);font:inherit;text-align:left;cursor:pointer}
.mcc-acc-head:hover{background:var(--bg-hover)}
.mcc-acc-head .chev{width:12px;color:var(--text-muted)}
.mcc-acc-head[aria-expanded=true]{background:var(--bg-sunken)}
.mcc-acc-body{max-height:420px;overflow:auto;border-top:1px solid var(--border)}
.mcc-acc-body tr.first td{border-top:1px solid var(--border-strong)}
.mcc-warnbar{border-radius:var(--r-sm);padding:6px 10px;font-size:var(--t-sm);background:var(--warn-bg);color:var(--warn-fg)}
.mcc-pvline{font-size:var(--t-base)}
.mcc-pvn{font-weight:var(--fw-semibold);font-variant-numeric:tabular-nums;transition:color .4s}.mcc-pvn.bump{color:var(--brand)}
.mcc-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:1px;background:var(--border);border:1px solid var(--border);border-radius:var(--r-sm);overflow:hidden}
.mcc-kpi{background:var(--bg-surface);padding:8px 10px}.mcc-kpi .v{font-size:var(--t-lg);font-weight:var(--fw-semibold);font-variant-numeric:tabular-nums}.mcc-kpi .l{font-size:var(--t-xs);color:var(--text-muted)}
.mcc-switch{display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:var(--t-sm);font-weight:var(--fw-medium);user-select:none}
.mcc-switch input{appearance:none;-webkit-appearance:none;width:34px;height:20px;border-radius:999px;background:var(--bg-sunken);border:1px solid var(--border-strong);position:relative;margin:0;cursor:pointer;flex:0 0 auto}
.mcc-switch input::after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:var(--bg-surface);box-shadow:0 1px 2px rgb(0 0 0/.3);transition:transform var(--dur) var(--ease)}
.mcc-switch input:checked{background:var(--brand);border-color:var(--brand)}.mcc-switch input:checked::after{transform:translateX(14px)}
.mcc-runbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--border)}
.mcc-bar-p{height:6px;border-radius:3px;background:var(--bg-sunken);overflow:hidden;flex:1;min-width:80px}.mcc-bar-p i{display:block;height:100%;background:var(--brand);transition:width var(--dur) var(--ease)}
.mcc-menu{position:fixed;z-index:100;min-width:200px;max-width:min(360px,calc(100vw - 16px));background:var(--bg-surface);border:1px solid var(--border);border-radius:var(--r);box-shadow:var(--pop-shadow);padding:4px;display:flex;flex-direction:column}
.mcc-menu>button,.mcc-plist button{border:0;background:none;text-align:left;padding:8px 10px;border-radius:4px;font:inherit;font-size:var(--t-sm);cursor:pointer;display:flex;align-items:center;gap:8px;color:var(--text);min-height:34px}
.mcc-menu>button:hover,.mcc-plist button:hover{background:var(--bg-hover)}
.mcc-menu>button.danger{color:var(--crit-fg)}
.mcc-menu hr{border:0;border-top:1px solid var(--border);margin:4px 2px}
.mcc-picker{padding:6px;min-width:240px}.mcc-picker .mcc-inp{margin-bottom:4px}
.mcc-plist{max-height:280px;overflow:auto;display:flex;flex-direction:column}
.mcc-ck{width:14px;color:var(--brand);font-weight:700;flex:0 0 auto}
.mcc-pfoot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:6px;margin-top:4px;border-top:1px solid var(--border)}
.mcc-scrim{position:fixed;inset:0;background:var(--scrim);z-index:1000}
.mcc-modal{position:fixed;z-index:1001;left:50%;top:50%;transform:translate(-50%,-50%);width:min(500px,calc(100% - 24px));max-height:calc(100% - 32px);overflow:auto;background:var(--bg-surface);border-radius:var(--r);box-shadow:var(--pop-shadow);color:var(--text)}
.mcc-modal h3{margin:0;font-size:var(--t-lg);font-weight:var(--fw-semibold)}
.mcc-modal .mb{padding:18px 18px 8px;display:flex;flex-direction:column;gap:10px;font-size:var(--t-sm)}
.mcc-modal .mf{display:flex;justify-content:flex-end;gap:8px;padding:12px 18px 18px;flex-wrap:wrap}
.mcc-toast{position:absolute;z-index:1100;left:50%;transform:translateX(-50%);bottom:76px;background:var(--text);color:var(--bg-surface);padding:10px 16px;border-radius:var(--r);font-size:var(--t-sm);box-shadow:var(--pop-shadow);opacity:0;pointer-events:none;transition:opacity var(--dur);max-width:calc(100% - 24px)}
.mcc-toast[data-show="1"]{opacity:1}
.mcc-ghost{position:fixed!important;z-index:95;pointer-events:none;margin:0!important;box-shadow:0 6px 12px rgb(20 21 63/.12),0 22px 44px -18px rgb(20 21 63/.38)!important}
.mcc-ph{border:2px dashed var(--border-strong);border-radius:var(--r);background:var(--bg-subtle)}
body.mcc-dragging,body.mcc-dragging *{cursor:grabbing!important;user-select:none}
.mcc-crash{white-space:pre-wrap;font-family:var(--mono);font-size:12px;padding:12px;background:var(--crit-bg);color:var(--crit-fg);border-radius:var(--r)}
.mcc-amber{position:fixed;z-index:1100;left:50%;transform:translateX(-50%);top:12px;width:min(520px,calc(100% - 24px));padding:10px 14px;border-radius:var(--r);background:var(--warn-bg);color:var(--warn-fg);box-shadow:var(--pop-shadow);font-size:var(--t-sm)}
/* Sidebar nav item: the same as Malpa Replen and Suspense */
#mcc-nav-li{order:-1}
#mcc-nav{display:flex!important;align-items:center;gap:10px;padding:10px 12px;color:#f5836a!important;font-weight:600;cursor:pointer;transition:background .1s;text-decoration:none!important;position:relative}
#mcc-nav:hover{background:rgb(245 131 106/.12)}
#mcc-nav .mcc-nav-icon{width:20px;height:20px;flex-shrink:0;display:flex;align-items:center;justify-content:center}
#mcc-nav .mcc-nav-icon svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
#mcc-nav .mcc-nav-label{font-size:17px;font-weight:600}
/* Ready to reconcile: ticks, the accept bar and auto reconcile */
.mcc-table th.mcc-ckcol,.mcc-table td.mcc-ckcol{width:34px;padding-right:0}
.mcc-table input[type=checkbox]{width:16px;height:16px;accent-color:var(--brand,#f26247);cursor:pointer;margin:0}
.mcc-bulk{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 12px;background:var(--bg-sunken);border-bottom:1px solid var(--border)}
.mcc-autorc{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid var(--border);font-size:var(--t-sm)}
.mcc-autorc input{width:72px;text-align:right}
.mcc-acclist{max-height:260px;overflow:auto;margin:8px 0;border:1px solid var(--border);border-radius:var(--r-sm)}
.mcc-acclist div{padding:6px 10px;border-bottom:1px solid var(--border);font-size:var(--t-sm)}
.mcc-acclist div:last-child{border-bottom:0}

.mcc-short .mcc-keypad button{height:44px}.mcc-short .mcc-loccode{font-size:26px}.mcc-short .mcc-display{height:48px;font-size:28px}
`;
  function injectCSS() {
    if (document.getElementById('mcc-css')) return;
    const st = document.createElement('style');
    st.id = 'mcc-css';
    st.textContent = CSS;
    (document.head || document.documentElement).appendChild(st);
  }

  /* Icons: 24x24 stroke, drawn at 16px, stroke 1.6, round caps (DESIGN-SYSTEM.md). */
  const ICON = {
    grip: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="4" cy="2.5" r="1.1"/><circle cx="8" cy="2.5" r="1.1"/><circle cx="4" cy="6" r="1.1"/><circle cx="8" cy="6" r="1.1"/><circle cx="4" cy="9.5" r="1.1"/><circle cx="8" cy="9.5" r="1.1"/></svg>',
    dots: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
    sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    moon: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>',
    close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    flag: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 21V4M5 4h11l-2 4 2 4H5"/></svg>',
    box: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 8 12 3 3 8v8l9 5 9-5Z"/><path d="m3 8 9 5 9-5M12 13v8"/></svg>',
    nav: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6M9 4a2 2 0 0 0-2 2v0h10v0a2 2 0 0 0-2-2M7 6H5v15h14V6h-2"/><path d="m9 13 2 2 4-4"/></svg>'
  };

  // ---------------------------------------------------------------------------
  // 6. SIDEBAR NAV + SHELL  (a real C7 tab - the malpa-replen-menu framework, ids mcc-)
  //    Angular switches tabs with the .active CLASS; an inline display:none beats it, so every
  //    C7 pane we hide keeps its previous value on its dataset and gets it back.
  // ---------------------------------------------------------------------------
  let _navClick = false;
  function attachNavClick() {
    if (_navClick) return;
    _navClick = true;
    document.addEventListener('click', (e) => {
      const nav = document.getElementById('mcc-nav');
      if (nav && (nav === e.target || nav.contains(e.target))) { e.preventDefault(); e.stopPropagation(); open(); }
    }, true);
  }
  function injectNav() {
    attachNavClick();
    injectCSS(); // idempotent; the MutationObserver path can add the nav after tryInject has given up
    if (document.getElementById('mcc-nav')) return;
    const ul = document.querySelector('div.sidebar nav ul.nav');
    if (!ul) return;
    const li = document.createElement('li');
    li.id = 'mcc-nav-li'; li.className = 'nav-item ng-star-inserted';
    const a = document.createElement('a');
    a.id = 'mcc-nav'; a.className = 'nav-link ng-star-inserted'; a.setAttribute('href', 'javascript:void(0)');
    a.innerHTML = '<span class="mcc-nav-icon">' + ICON.nav + '</span><span class="mcc-nav-label">Malpa Cycle Count</span>';
    li.appendChild(a);
    ul.insertBefore(li, ul.firstChild);
  }

  const T7 = { mode: null, bar: null, content: null, prevLi: null, prevPanel: null, obs: null, net: null, activatedAt: 0, syncing: false, sbMin: false, brMin: false };
  function measureHeight() {
    const panel = document.getElementById('mcc-tab-view');
    if (!panel || T7.mode !== 'tab') return;
    const vv = window.visualViewport;
    const h = Math.floor((vv ? vv.height : window.innerHeight) - panel.getBoundingClientRect().top);
    if (h > 100) { panel.style.height = h + 'px'; panel.style.maxHeight = h + 'px'; }
    const root = document.getElementById('mcc-root');
    if (root) root.classList.toggle('mcc-short', h > 0 && h < 520);
  }
  function otherPanels() { return T7.content ? Array.from(T7.content.querySelectorAll(':scope > tab, :scope > .tab-pane')).filter(p => p.id !== 'mcc-tab-view') : []; }
  function otherLis() { return T7.bar ? Array.from(T7.bar.querySelectorAll('li.nav-item')).filter(li => li.id !== 'mcc-tab-li') : []; }
  function setLiActive(li, on) {
    if (!li) return;
    li.classList.toggle('active', on);
    const a = li.querySelector('a.nav-link');
    if (a) { a.classList.toggle('active', on); a.setAttribute('aria-selected', on ? 'true' : 'false'); }
  }
  function hideOthers() { otherPanels().forEach(p => { if (p.dataset.mccPrevDisplay === undefined) p.dataset.mccPrevDisplay = p.style.display || ''; p.style.display = 'none'; }); }
  function restoreOthers() { otherPanels().forEach(p => { if (p.dataset.mccPrevDisplay !== undefined) { p.style.display = p.dataset.mccPrevDisplay; delete p.dataset.mccPrevDisplay; } }); }
  function ourTabActive() {
    if (T7.mode === 'overlay') return true;
    const p = document.getElementById('mcc-tab-view');
    return !!(p && p.classList.contains('active'));
  }
  function showOurs() {
    const li = document.getElementById('mcc-tab-li'), panel = document.getElementById('mcc-tab-view');
    if (!li || !panel || T7.mode !== 'tab') return;
    T7.syncing = true;
    otherLis().forEach(o => setLiActive(o, false));
    hideOthers();
    setLiActive(li, true);
    panel.classList.add('active'); panel.style.display = '';
    T7.activatedAt = Date.now(); T7.syncing = false;
    setTimeout(measureHeight, 30);
    focusLater();
  }
  function hideOurs() {
    const li = document.getElementById('mcc-tab-li'), panel = document.getElementById('mcc-tab-view');
    if (!li || !panel || T7.mode !== 'tab') return;
    T7.syncing = true;
    setLiActive(li, false);
    panel.classList.remove('active'); panel.style.display = 'none';
    restoreOthers();
    T7.syncing = false;
  }
  function syncTabs() {
    if (T7.syncing || T7.mode !== 'tab') return;
    const li = document.getElementById('mcc-tab-li');
    if (!li) return;
    const others = otherLis().filter(o => o.classList.contains('active'));
    if (others.length && li.classList.contains('active') && Date.now() - T7.activatedAt < 1200) { showOurs(); return; }
    if (others.length) hideOurs();
  }
  function onTabBarClick(e) {
    const li = e.target.closest ? e.target.closest('li.nav-item') : null;
    if (!li || li.id === 'mcc-tab-li') return;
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
    let root = document.getElementById('mcc-root');
    if (root) return root;
    const panel = document.createElement('div');
    panel.id = 'mcc-tab-view';
    root = document.createElement('div');
    root.id = 'mcc-root';
    root.innerHTML =
      '<div class="mcc-bar"><span class="mcc-title" id="mcc-title">Cycle count</span><nav class="mcc-tabs" id="mcc-tabs" role="tablist"></nav>' +
      '<button class="mcc-iconbtn" data-act="theme" id="mcc-theme-btn"></button></div>' +
      '<div class="mcc-body" id="mcc-body"></div><div class="mcc-dock" id="mcc-dock" hidden></div>' +
      '<div id="mcc-layer"></div><div class="mcc-toast" id="mcc-toast" data-show="0" role="status" aria-live="polite"></div>';
    panel.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', onKey);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
    root.addEventListener('pointerdown', onPointerDown);
    const bar = document.querySelector('ul.nav.nav-tabs[role="tablist"]');
    const content = document.querySelector('div.tab-content');
    if (bar && content) {
      T7.mode = 'tab'; T7.bar = bar; T7.content = content;
      T7.prevLi = bar.querySelector('li.nav-item.active');
      T7.prevPanel = content.querySelector(':scope > .tab-pane.active, :scope > tab.active');
      const li = document.createElement('li');
      li.id = 'mcc-tab-li'; li.className = 'nav-item';
      li.innerHTML = '<a class="nav-link" aria-selected="false" href="javascript:void(0)" style="display:inline-flex;align-items:center;gap:6px;padding-right:8px;">' +
        'Cycle Count<span id="mcc-tab-close" title="Close" style="display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;font-size:14px;line-height:1;color:#384042;cursor:pointer;opacity:.6;margin-left:2px;">x</span></a>';
      bar.appendChild(li);
      li.querySelector('#mcc-tab-close').addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); closeUI(); });
      li.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#mcc-tab-close')) return; e.preventDefault(); showOurs(); });
      panel.className = 'tab-pane';
      content.appendChild(panel);
      watchTabs();
      window.addEventListener('resize', measureHeight);
      if (window.visualViewport) window.visualViewport.addEventListener('resize', measureHeight);
    } else {
      T7.mode = 'overlay';
      panel.className = 'mcc-overlay';
      const x = document.createElement('button');
      x.className = 'mcc-iconbtn'; x.setAttribute('data-act', 'close'); x.setAttribute('aria-label', 'Close Malpa Cycle Count'); x.innerHTML = ICON.close;
      root.querySelector('.mcc-bar').appendChild(x);
      document.body.appendChild(panel);
    }
    T7.sbMin = document.body.classList.contains('sidebar-minimized');
    T7.brMin = document.body.classList.contains('brand-minimized');
    document.body.classList.add('sidebar-minimized', 'brand-minimized');
    return root;
  }

  /** Close the tab. A bin in progress stays assigned and in memory, so reopening resumes it. */
  function closeUI() {
    if (T7.obs) { T7.obs.disconnect(); T7.obs = null; }
    if (T7.net) { clearInterval(T7.net); T7.net = null; }
    if (T7.bar) T7.bar.removeEventListener('click', onTabBarClick, true);
    window.removeEventListener('resize', measureHeight);
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', measureHeight);
    T7.syncing = true;
    if (!T7.sbMin) document.body.classList.remove('sidebar-minimized');
    if (!T7.brMin) document.body.classList.remove('brand-minimized');
    const li = document.getElementById('mcc-tab-li');
    const wasActive = !!(li && li.classList.contains('active'));
    if (T7.mode === 'tab') restoreOthers();
    if (li) li.remove();
    const panel = document.getElementById('mcc-tab-view');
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
    S.sheet = null; closeMenu();
    R.open = false;
  }

  function currentTheme() {
    try { const t = localStorage.getItem('mcc_theme'); if (t === 'light' || t === 'dark') return t; } catch (_) {}
    try { if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'; } catch (_) {}
    return 'light';
  }
  function applyTheme() {
    const t = currentTheme();
    ['mcc-root', 'mcc-guard'].forEach(id => { const el = document.getElementById(id); if (el) el.dataset.theme = t; });
    const b = document.getElementById('mcc-theme-btn');
    if (b) { b.innerHTML = t === 'dark' ? ICON.sun : ICON.moon; b.setAttribute('aria-label', t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'); }
  }
  function toggleTheme() { try { localStorage.setItem('mcc_theme', currentTheme() === 'dark' ? 'light' : 'dark'); } catch (_) {} applyTheme(); }

  let _toastT = null;
  function toast(text) {
    const t = document.getElementById('mcc-toast');
    if (!t) return;
    t.textContent = text; t.dataset.show = '1';
    clearTimeout(_toastT); _toastT = setTimeout(() => { t.dataset.show = '0'; }, 2600);
  }
  function say(kind, text) { S.msg = text ? { kind, text } : null; }

  // ---------------------------------------------------------------------------
  // 7. DATA
  // ---------------------------------------------------------------------------
  /** The signed-in user. Read again whenever the Canary7 session changes (a shared handheld changes hands). */
  async function loadMe() {
    const tok = getToken();
    if (R.me && R.meTok === tok) return R.me;
    const me = await apiGet('configuration/user/me', { expand: 'roles', fields: 'id,username,name,roles' });
    R.me = me; R.meTok = tok; R.receiver = isReceiver(me);
    return me;
  }
  async function loadProfiles() {
    if (R.profiles) return R.profiles;
    const rows = await apiGet('cycle-count/cc-profile', { expand: 'jobTypes,jobZones', 'per-page': 50 });
    R.profiles = (Array.isArray(rows) ? rows : []).filter(p => (p.jobTypes || []).length && (p.jobZones || []).length);
    return R.profiles;
  }
  async function loadRules() {
    if (R.rules) return R.rules;
    const rows = await apiGet('configuration/cc-job-creation', { expand: 'whereCondition.whereClauses', 'per-page': 50 });
    R.rules = (Array.isArray(rows) ? rows : []).map(c7Rule).sort((a, b) => a.seq - b.seq);
    return R.rules;
  }
  async function loadState(force) {
    if (!force && R.state && Date.now() - R.stateAt < STATE_TTL) return R.state;
    const r = await proxyGet('/cyclecount/state');
    if (r.ok) {
      R.state = r.body; R.stateAt = Date.now(); R.stateErr = null;
      S.recipes = r.body.recipes || [];
    } else R.stateErr = proxyError(r);
    return R.state;
  }
  async function loadQueue() {
    const r = await proxyGet('/cyclecount/queue');
    R.queue = r.ok ? r.body.rows || [] : [];
    return R.queue;
  }
  function proxyError(r) {
    if (r.body && r.body.not_configured) return 'The Malpa server is missing ' + r.body.not_configured + '. Ask Zaynne to set it.';
    return (r.body && r.body.error) || 'The Malpa server did not answer.';
  }
  function profileName(id) { const p = (R.profiles || []).find(x => Number(x.id) === Number(id)); return p ? p.name.replace(/\s*Cycle Count\s*$/i, '') : 'No profile'; }

  // ---------------------------------------------------------------------------
  // 8. COUNT FLOW
  // ---------------------------------------------------------------------------
  function resetBin() { S.adding = false; S.job = null; S.recs = []; S.refs = []; S.entries = {}; S.queue = []; S.missing = 0; S.keypad = ''; S.binLoaded = false; S.found = null; }

  async function startProfile(profileId) {
    if (S.busy) return;
    S.busy = true; say(null); render();
    try {
      const rows = await apiGet('cycle-count/cc-plan/get-next-job-instruction', { profile_id: profileId, expand: NEXT_EXPAND });
      const ji = Array.isArray(rows) ? rows[0] : null;
      if (!ji) { say('warn', 'No counts waiting in ' + profileName(profileId) + '.'); return; }
      await openJob(ji, profileId, null);
    } catch (e) {
      say(e.c7code === NO_JOBS ? 'warn' : 'err', e.c7code === NO_JOBS ? 'No counts waiting in ' + profileName(profileId) + '.' : e.message);
    } finally { S.busy = false; render(); }
  }
  async function startEscalation(id) {
    const esc = (R.queue || []).find(x => Number(x.id) === Number(id));
    if (!esc || S.busy) return;
    S.busy = true; say(null); render();
    try {
      const rows = await apiGet('cycle-count/cc-plan/get-next-job-instruction', { job_id: esc.job_id, profile_id: esc.profile_id, expand: NEXT_EXPAND });
      const ji = Array.isArray(rows) ? rows[0] : null;
      if (!ji || Number(ji.job_id) !== Number(esc.job_id)) { say('warn', 'That recount is no longer open in Canary7.'); return; }
      await openJob(ji, esc.profile_id, esc);
    } catch (e) { say('err', e.message); }
    finally { S.busy = false; render(); }
  }
  async function openJob(ji, profileId, escalation) {
    resetBin();
    const pl = ji.ccPlanLocation || {};
    S.job = { jiId: ji.id, jobId: ji.job_id, planId: pl.plan_id || (pl.plan && pl.plan.id), profileId, loc: ji.fromLocation || {}, escalation };
    S.screen = 'locate';
    try { localStorage.setItem('mcc_job', JSON.stringify({ jobId: ji.job_id, profileId, escalation: escalation && escalation.id })); } catch (_) {}
    if (escalation && escalation.id) proxyPost('/cyclecount/escalations/start', { id: escalation.id, started: true });
    sound.ok();
    loadBin().then(render, (e) => { say('err', 'Could not read the bin: ' + e.message); render(); });
  }

  /** The bin's records (every UOM) with Canary7's Counted flag, and the barcodes of its items. */
  async function loadBin() {
    const job = S.job;
    const inv = await apiGet('inventory/inventory', { location_code: job.loc.location_code, 'per-page': 100 });
    const here = (Array.isArray(inv) ? inv : []).filter(r => Number(r.location_id) === Number(job.loc.id));
    // A record added during the count starts at 0 on hand; the recount names its UOM so it is read back too.
    const escUoms = ((job.escalation && job.escalation.items) || []).map(x => x.item_unit_of_measure_id);
    const uoms = Array.from(new Set(here.map(r => r.item_unit_of_measure_id).concat(escUoms).filter(Boolean)));
    const lists = await Promise.all(uoms.map(u => apiGet('configuration/item/check-cc-inventory', { location_id: job.loc.id, plan_id: job.planId, uom_id: u })));
    const seen = new Set(), recs = [];
    lists.forEach(l => (Array.isArray(l) ? l : []).forEach(r => { if (!seen.has(r.inventory_id)) { seen.add(r.inventory_id); recs.push(r); } }));
    const items = Array.from(new Set(recs.map(r => r.item_id)));
    const refs = [];
    await Promise.all(items.map(id => apiGet('configuration/item', { id, expand: 'itemUnitOfMeasures.itemUnitOfMeasureReference', fields: 'id,item_code,itemUnitOfMeasures' })
      .then(rows => (rows || []).forEach(it => (it.itemUnitOfMeasures || []).forEach(u => (u.itemUnitOfMeasureReference || []).forEach(x => { if (x && x.reference) refs.push({ ref: String(x.reference), itemId: it.id, iuomId: u.id }); }))))
      .catch(() => {})));
    if (S.job !== job) return;
    S.recs = recs; S.refs = refs; S.binLoaded = true;
    recs.forEach(r => { S.entries[r.inventory_id] = { counts: [], state: Number(r.Counted) ? 'before' : 'todo', value: null }; });
  }
  function todoRecs() { return S.recs.filter(r => S.entries[r.inventory_id] && S.entries[r.inventory_id].state === 'todo'); }
  function curRec() { const id = S.queue[0]; return S.recs.find(r => r.inventory_id === id) || null; }

  function handleScan(raw) {
    const v = String(raw || '').trim();
    if (!v || S.busy) return;
    if (S.screen === 'locate') {
      if (locMatches(S.job.loc, v)) { S.screen = 'scan'; S.lastBin = null; say(null); sound.ok(); }
      else if (isLocLabel(S.job.loc, v)) { say('warn', 'Scan the check digit on ' + S.job.loc.location_code + ', not the location label.'); sound.warn(); }
      else { say('err', 'That is not the check digit for ' + S.job.loc.location_code + '. Go to ' + S.job.loc.location_code + ' and scan its check digit.'); sound.err(); }
      render(); return;
    }
    if (S.screen !== 'scan') return;
    if (locMatches(S.job.loc, v) || isLocLabel(S.job.loc, v)) { toast('Bin already scanned - now scan the items.'); return; }
    if (!S.binLoaded) { toast('Still reading the bin - scan again in a moment.'); sound.warn(); return; }
    const hits = matchScan(v, todoRecs(), S.refs);
    if (hits.length) {
      S.queue = hits.map(r => r.inventory_id); S.keypad = ''; S.adding = false; S.screen = 'qty'; say(null); sound.scan(); render(); return;
    }
    // Counted earlier in this bin and found more: what is entered is added to that count.
    const more = matchScan(v, S.recs, S.refs).filter(r => ['match', 'differs'].includes(S.entries[r.inventory_id].state));
    if (more.length) {
      S.queue = more.map(r => r.inventory_id); S.keypad = ''; S.adding = true; S.screen = 'qty'; say(null); sound.scan(); render(); return;
    }
    if (matchScan(v, S.recs, S.refs).length) { toast('Already counted.'); sound.warn(); return; }
    lookupFound(v);
  }

  /**
   * A scan that is none of the bin's records: any item Canary7 knows, any client. Canary7's own
   * screen does the same - it creates an empty inventory record in the bin and counts against it,
   * so the plan's confirm books the stock in.
   */
  async function lookupFound(v) {
    S.busy = true; render();
    try {
      const rows = await apiGet('configuration/item/get-all-items-cc', { item_code: v, expand: 'company,itemUnitOfMeasures.unitOfMeasure' });
      const opts = foundOptions(Array.isArray(rows) ? rows : [], S.recs);
      if (!opts.length) {
        if (Array.isArray(rows) && rows.length) { toast('Already counted.'); sound.warn(); return; }
        say('err', v + ' is not an item in Canary7. Scan the barcode on the item or its packaging.'); sound.err(); return;
      }
      S.found = { scan: v, opts, pick: opts.length === 1 ? 0 : null, batch: '', lp: '' };
      S.screen = 'found'; say(null); sound.scan();
    } catch (e) {
      say('err', 'Could not look up ' + v + ': ' + e.message); sound.err();
    } finally { S.busy = false; render(); }
  }
  function foundNeeds(o) {
    return { batch: !!o && Number(o.item.enable_batch) === 1, lp: !!(S.job && S.job.loc && Number(S.job.loc.enable_license_plate)) };
  }
  async function addFound() {
    const f = S.found, o = f && f.pick != null ? f.opts[f.pick] : null;
    if (!o || S.busy) return;
    const need = foundNeeds(o);
    const batch = String(f.batch || '').trim(), lp = String(f.lp || '').trim();
    if (need.batch && !batch) { say('err', 'Enter the batch number on the item.'); sound.err(); render(); return; }
    if (need.lp && !lp) { say('err', 'Scan or type the licence plate.'); sound.err(); render(); return; }
    const job = S.job;
    S.busy = true; say(null); render();
    try {
      // Same body Canary7's own count screen sends (CycleCountJobExecutionComponent.createInventory).
      const made = await apiPost('cycle-count/cc-plan/create-inventory', {
        location_id: job.loc.id, item_id: o.item.id, item_unit_of_measure_id: o.uom.id,
        batch_no: need.batch ? batch : null, batch_expiry: null, license_plate_no: need.lp ? lp : null,
        inventory_status: 'available', job_instruction_id: job.jiId
      }, { expand: 'batch' });
      const newId = made && Number(made.id);
      // Never trust a write's answer: read the bin's records in that UOM back and find it.
      const rows = await apiGet('configuration/item/check-cc-inventory', { location_id: job.loc.id, plan_id: job.planId, uom_id: o.uom.id });
      const rec = (Array.isArray(rows) ? rows : []).find(r => Number(r.inventory_id) === newId) ||
        (Array.isArray(rows) ? rows : []).find(r => Number(r.item_id) === Number(o.item.id) && !Number(r.Counted) && !S.entries[r.inventory_id] &&
          (!need.batch || String(r.batch_number || '') === batch));
      if (S.job !== job) return;
      if (!rec) throw new Error('Canary7 did not add it to this bin. Put it to one side and tell a Receiver.');
      rec.found = true;
      if (!rec.item_description) rec.item_description = o.item.description;
      S.recs.push(rec);
      S.refs.push({ ref: f.scan, itemId: o.item.id, iuomId: o.uom.id });
      S.entries[rec.inventory_id] = { counts: [], state: 'todo', value: null };
      S.queue = [rec.inventory_id]; S.keypad = ''; S.found = null; S.screen = 'qty';
      audit('found_added', { location: job.loc.location_code, plan_id: job.planId, job_id: job.jobId, item_id: o.item.id, iuom_id: o.uom.id, inventory_id: rec.inventory_id, scan: f.scan });
      sound.ok();
    } catch (e) {
      say('err', e.message); sound.err();
    } finally { S.busy = false; render(); }
  }

  function keypadPress(k) {
    if (S.screen !== 'qty') return;
    if (k === 'back') S.keypad = S.keypad.slice(0, -1);
    else if (k === 'ok') { confirmCount(); return; }
    else if (k === '.' ) { if (S.keypad.indexOf('.') < 0) S.keypad = (S.keypad || '0') + '.'; }
    else if (/^\d$/.test(k) && S.keypad.length < 7) S.keypad = S.keypad === '0' ? k : S.keypad + k;
    const d = document.getElementById('mcc-qty');
    if (d) d.value = S.keypad; else render();
  }

  async function confirmCount() {
    const rec = curRec();
    if (!rec || S.busy) return;
    if (S.adding) { await addMore(rec); return; }
    const ok = validCount(S.keypad, rec);
    if (!ok.ok) { say('err', ok.error); sound.err(); render(); return; }
    const e = S.entries[rec.inventory_id];
    e.counts.push(ok.value);
    S.keypad = '';
    const d = countDecision(stockUnits(rec), e.counts);
    if (d.state === 'again') { say('warn', 'Count it again.'); sound.warn(); render(); return; }
    say(null);
    const sent = await sendCount(rec, d);
    if (!sent) { render(); return; }
    S.queue.shift();
    S.screen = S.queue.length ? 'qty' : 'scan';
    render();
  }

  /**
   * A second scan of an item counted earlier in this bin: what is entered is added to that count and
   * Canary7's count becomes the total (no blind recount: more were found). Read back afterwards.
   */
  async function addMore(rec) {
    const e = S.entries[rec.inventory_id], ok = validCount(S.keypad, rec);
    if (!ok.ok) { say('err', ok.error); sound.err(); render(); return; }
    if (!(ok.value > 0)) { say('err', 'Enter how many more you found.'); sound.err(); render(); return; }
    const before = Number(e.value) || 0, total = Math.round((before + ok.value) * 1e6) / 1e6;
    const okTotal = validCount(String(total), rec);
    if (!okTotal.ok) { say('err', okTotal.error); sound.err(); render(); return; }
    S.keypad = '';
    e.counts.push(total);
    const d = { state: sameQty(total, stockUnits(rec)) ? 'match' : 'confirmed', value: total };
    say(null);
    if (!(await sendCount(rec, d))) { e.state = e.state === 'todo' ? 'differs' : e.state; e.value = before; render(); return; }
    try {
      const rows = await apiGet('cycle-count/cc-plan-count', { plan_id: S.job.planId, 'per-page': 200 });
      const mine = (Array.isArray(rows) ? rows : []).filter(c => Number(c.inventory_id) === Number(rec.inventory_id) && Number(c.location_id) === Number(S.job.loc.id) && [2, 3].includes(Number(c.status_id)));
      const f = Number(rec.factor) || 1;
      if (mine.length !== 1 || !sameQty((Number(mine[0].counted_quantity) || 0) / f, total)) {
        audit('add_more_mismatch', { location: S.job.loc.location_code, plan_id: S.job.planId, inventory_id: rec.inventory_id, before, total, counts: mine.map(c => [c.id, c.counted_quantity]) });
        say('err', 'Canary7 holds ' + (mine.length === 1 ? fmt((Number(mine[0].counted_quantity) || 0) / f) : mine.length + ' counts') + ' for ' + rec.item_code + ', not ' + fmt(total) + '. Tell a Receiver before finishing this bin.');
        sound.err(); render(); return;
      }
    } catch (err) { say('warn', 'Sent ' + fmt(total) + ', but it could not be read back: ' + err.message); }
    audit('add_more', { location: S.job.loc.location_code, plan_id: S.job.planId, inventory_id: rec.inventory_id, before, added: ok.value, total });
    toast(rec.item_code + ': ' + fmt(before) + ' + ' + fmt(ok.value) + ' = ' + fmt(total));
    S.queue.shift();
    if (!S.queue.length) { S.adding = false; S.screen = 'scan'; }
    render();
  }

  async function sendCount(rec, d) {
    const e = S.entries[rec.inventory_id];
    S.busy = true; render();
    try {
      await apiPost('cycle-count/cc-plan-location/create-cc-record', { job_instruction_id: S.job.jiId, count: d.value, item_id: rec.item_id, inventory_id: rec.inventory_id, quantity_entry_mode: 'units' });
      e.state = d.state === 'match' ? 'match' : 'differs'; e.value = d.value;
      sound.ok();
      return true;
    } catch (err) {
      e.counts.pop();
      say('err', 'Count not saved: ' + err.message + ' Enter it again.');
      sound.err();
      return false;
    } finally { S.busy = false; }
  }

  /** "Nothing else here": every record not scanned counts as 0. A second tap confirms it. */
  async function nothingElse() {
    if (S.busy) return;
    if (!S.binLoaded) { toast('Still reading the bin.'); return; }
    const missing = todoRecs();
    if (!missing.length) { await finishBin(); return; }
    S.missing++;
    const again = [];
    for (const rec of missing) {
      const e = S.entries[rec.inventory_id];
      e.counts.push(0);
      const d = countDecision(stockUnits(rec), e.counts);
      if (d.state === 'again') again.push(rec);
      else if (!(await sendCount(rec, d))) { render(); return; }
    }
    if (again.length) {
      say('warn', 'Canary7 expects more in this bin. Look again - scan anything you find, or tap Nothing else here again.');
      sound.warn(); render(); return;
    }
    await finishBin();
  }

  async function finishBin() {
    const job = S.job;
    const differs = S.recs.filter(r => S.entries[r.inventory_id].state === 'differs');
    const counted = S.recs.filter(r => ['match', 'differs'].includes(S.entries[r.inventory_id].state)).length;
    S.busy = true; render();
    let note = '', advance = false;
    try {
      // Who the captain is decides where a differing bin goes - make sure we know (cached for STATE_TTL).
      if (differs.length) await loadState().catch(() => null);
      if (!differs.length) {
        await apiPost('cycle-count/cc-plan-location/complete-location-count', { job_instruction_id: job.jiId });
        if (job.escalation) await resolveEscalation(job.escalation.id, 'matched');
        const fin = await confirmIfDone(job.planId);
        note = (counted ? 'Every count matched.' : 'Bin is empty, as expected.') + (fin ? ' ' + fin + ' is finished.' : '');
      } else if (job.escalation) {
        note = await captainDone(differs);
      } else if (!captainForRows(binRows(job.loc, differs), R.me && R.me.id)) {
        // No captain covers this bin: it waits in Reconciliation Pending for a Receiver.
        try { await apiPost('cycle-count/cc-plan-location/complete-location-count', { job_instruction_id: job.jiId }); } catch (_) {}
        await raiseEscalation(differs, null);
        note = differs.length + ' count' + (differs.length > 1 ? 's differ' : ' differs') + ' - waiting for a Receiver to reconcile.';
      } else {
        const cap = captainForRows(binRows(job.loc, differs), R.me && R.me.id);
        await handToCaptain(differs, cap);
        note = differs.length + ' count' + (differs.length > 1 ? 's' : '') + ' sent to ' + cap.name + ' for a recount.';
      }
      S.lastBin = { code: job.loc.location_code, counted, differs: differs.length, note };
      say(null); advance = true;
      try { localStorage.removeItem('mcc_job'); } catch (_) {}
      sound.ok();
      audit('bin_done', { location: job.loc.location_code, plan_id: job.planId, job_id: job.jobId, counted, differs: differs.length, captain: !!job.escalation });
    } catch (e) {
      say('err', 'The bin is not finished: ' + e.message + ' Tap Nothing else here to try again.');
      sound.err();
    } finally { S.busy = false; render(); }
    if (advance) await nextBin();
  }

  /** The captains: several since 1.7.0; one set before that reads as one that takes everything. */
  function captainsList() {
    const s = R.state || {};
    return Array.isArray(s.captains) ? s.captains : s.captain ? [Object.assign({ aisles: [], clients: [] }, s.captain)] : [];
  }
  /** Conditions a captain can have: what is known about a bin at the moment it is counted. */
  const CAP_FIELDS = ['client', 'item', 'aisle', 'bay', 'shelf'];
  /** A captain's conditions: recipe-editor blocks (1.8.0), or aisles and clients from 1.7.0 as "Aisle is ..." OR "Client is ...". */
  function capRules(c) {
    if (Array.isArray(c.blocks)) return c.blocks;
    if (Array.isArray(c.rules) && c.rules.length) return c.rules;
    const out = [];
    if ((c.aisles || []).length) out.push({ id: 'a' + c.user_id, field: 'aisle', op: 'is any of', value: c.aisles.map(String), join: 'AND', open: 0, close: 0 });
    if ((c.clients || []).length) out.push({ id: 'c' + c.user_id, field: 'client', op: 'is any of', value: c.clients.map(x => Number(x.company_id)), join: out.length ? 'OR' : 'AND', open: 0, close: 0 });
    return out;
  }
  function isCatchAll(c) { return !liveBlocks(capRules(c)).length; }
  /** rows -> does this captain's conditions take the bin. Brackets that do not match take nothing. */
  function capTester(c) {
    const bl = capRules(c), live = liveBlocks(bl);
    if (!live.length || !bracketState(bl).ok) return () => false;
    const fn = compile(live), now = Date.now();
    return (rows) => rows.some(r => fn(r, now));
  }
  /** Who recounts a bin: the first captain whose conditions take it, else the first with none. Never the counter. */
  function captainForRows(rows, notUserId) {
    const caps = captainsList().filter(c => Number(c.user_id) !== Number(notUserId));
    return caps.find(c => !isCatchAll(c) && capTester(c)(rows)) || caps.find(isCatchAll) || null;
  }
  function aisleOf(loc) { return String((loc && (loc.template_field_1 || String(loc.location_code || '').split('-')[0])) || ''); }
  function uniLoc(code) {
    if (!R.universe) return null;
    if (R._uniBy !== R.universe) { R._uniMap = new Map(); R.universe.forEach(r => { if (!R._uniMap.has(r.code)) R._uniMap.set(r.code, r); }); R._uniBy = R.universe; }
    return R._uniMap.get(code) || null;
  }
  /** One row per record, in the shape the conditions read (as the stock list's rows). */
  function binRows(loc, recs) {
    const u = uniLoc(loc.location_code), p = String(loc.location_code || '').split('-');
    const base = u ? { code: u.code, aisle: u.aisle, bay: u.bay, shelf: u.shelf, ltype: u.ltype }
      : { code: loc.location_code || '', aisle: String(loc.template_field_1 || p[0] || ''), bay: String(loc.template_field_2 || p[1] || ''), shelf: String(loc.template_field_3 || p[2] || ''), ltype: loc.location_type_id };
    return ((recs && recs.length) ? recs : [{}]).map(r => Object.assign({}, base, { co: r.company_id, coCode: r.company_code || '', itemCode: r.item_code || '', item: r.item_id }));
  }
  function captainFor() { return S.job ? captainForRows(binRows(S.job.loc, S.recs), R.me && R.me.id) : null; }
  /** The captain a bin waiting to be reconciled would go to (not whoever counted it). */
  function captainForReady(b) {
    const c0 = b.counts[0] || {};
    const recs = b.counts.map(c => ({ company_id: c.company && c.company.id, company_code: c.company && c.company.company_code, item_code: itemCode(c), item_id: c.item_id }));
    return captainForRows(binRows({ location_code: b.location_code }, recs), c0.counted_user || (c0.countedUser && c0.countedUser.id));
  }
  function escalationItems(recs) {
    return recs.map(r => ({ inventory_id: r.inventory_id, item_id: r.item_id, item_code: r.item_code, item_unit_of_measure_id: r.item_unit_of_measure_id, uom: r.unit_of_measure_name, factor: r.factor, found: !!r.found,
      stock: stockUnits(r), counts: S.entries[r.inventory_id].counts.slice() }));
  }
  async function raiseEscalation(recs, cap) {
    const job = S.job;
    const r = await proxyPost('/cyclecount/escalations', {
      plan_id: job.planId, job_id: job.jobId, job_instruction_id: job.jiId, profile_id: job.profileId,
      location_id: job.loc.id, location_code: job.loc.location_code, items: escalationItems(recs),
      captain_user_id: cap ? cap.user_id : null, captain_name: cap ? cap.name : ''
    });
    if (r.ok && !cap) await resolveEscalation(r.body.id, 'reconcile');
    return r.ok;
  }
  async function resolveEscalation(id, outcome) { return proxyPost('/cyclecount/escalations/resolve', { id, outcome }); }

  /** Recount each differing record in the open bin: Canary7 deletes the count and the job stays open for it. */
  async function recountDiffers(recs) {
    const job = S.job;
    const counts = await apiGet('cycle-count/cc-plan-count', { plan_id: job.planId, 'per-page': 200 });
    const ids = new Set(recs.map(r => r.inventory_id));
    const mine = (Array.isArray(counts) ? counts : []).filter(c => Number(c.location_id) === Number(job.loc.id) && ids.has(c.inventory_id) && Number(c.status_id) === 2);
    for (const c of mine) await apiGet('cycle-count/cc-plan-count/recount', { cc_plan_count_id: c.id, plan_id: job.planId, location_id: job.loc.id });
  }
  /** Recount each differing record, then give the job to the captain. */
  async function handToCaptain(recs, cap) {
    const job = S.job;
    await recountDiffers(recs);
    await apiGet('job/job/assign-job', { job_id: job.jobId, user_id: cap.user_id });
    const ok = await raiseEscalation(recs, cap);
    if (!ok) throw new Error('The recount is in Canary7 for ' + cap.name + ', but the Malpa server did not record it, so it will not show on their list.');
  }

  function lastOf(a) { return Array.isArray(a) && a.length ? Number(a[a.length - 1]) : null; }
  /**
   * The captain's recount against the first count, item by item (only items that differ from the system):
   * 'agree' every one matches the first count; 'requeue' one matches neither; 'unknown' no first count to compare.
   */
  function captainVerdict(differs, items) {
    let unknown = false;
    for (const r of differs) {
      const it = (items || []).find(x => x.inventory_id && Number(x.inventory_id) === Number(r.inventory_id)) ||
        (items || []).find(x => !x.inventory_id && Number(x.item_id) === Number(r.item_id) && Number(x.item_unit_of_measure_id) === Number(r.item_unit_of_measure_id));
      const first = it ? lastOf(it.counts) : null, mine = lastOf(S.entries[r.inventory_id].counts);
      if (first === null) { unknown = true; continue; }
      if (first !== mine) return 'requeue';
    }
    return unknown ? 'unknown' : 'agree';
  }
  /** The captain finished a recount with counts that differ from the system. Returns the note for the bin. */
  async function captainDone(differs) {
    const job = S.job, esc = job.escalation, who = esc.by_name || 'the first count';
    const verdict = captainVerdict(differs, esc.items);
    if (verdict === 'requeue') {
      await recountDiffers(differs);
      try { await apiGet('job/job/unassign-job', { job_id: job.jobId }); } catch (_) {}
      await resolveEscalation(esc.id, 'requeued');
      audit('captain_requeue', { plan_id: job.planId, location: job.loc.location_code, job_id: job.jobId, escalation: esc.id });
      return 'Your count differs from the system and from ' + who + ', so the bin goes back to the team to count again.';
    }
    try { await apiPost('cycle-count/cc-plan-location/complete-location-count', { job_instruction_id: job.jiId }); } catch (_) {}
    if (verdict === 'agree') {
      try {
        const res = await acceptBins([{ key: job.planId + ':' + job.loc.id, plan_id: job.planId, location_id: job.loc.id, location_code: job.loc.location_code, plan_no: '', esc }], 'the captain agreed with ' + who);
        return 'Your count agrees with ' + who + ', so it is accepted and stock is updated.' + (res.finished.length ? ' ' + res.finished.join(', ') + ' is finished.' : '');
      } catch (e) {
        await resolveEscalation(esc.id, 'reconcile');
        return 'Your count agrees with ' + who + ', but stock was not updated (' + e.message + '). It waits for a Receiver to reconcile.';
      }
    }
    await resolveEscalation(esc.id, 'reconcile');
    return differs.length + ' count' + (differs.length > 1 ? 's differ' : ' differs') + ' - waiting for a Receiver to reconcile.';
  }

  /** Straight on to the next bin: the same profile's next job, or the captain's next recount. */
  async function nextBin() {
    const pid = S.job ? S.job.profileId : null;
    const wasCaptain = S.job && S.job.escalation;
    resetBin(); S.screen = 'home';
    if (wasCaptain) {
      await loadQueue();
      const q = R.queue || [];
      if (q.length) { await startEscalation(q[0].id); return; }
      say('ok', 'No more recounts for you.'); render(); return;
    }
    if (pid) await startProfile(pid); else render();
  }
  /** One line about the bin just finished, shown above the next one until its check digit is scanned. */
  function lastBinHtml() {
    const b = S.lastBin;
    if (!b) return '';
    return '<div class="mcc-callout ' + (b.differs ? '' : 'ok') + '" role="status"><b>' + esc(b.code) + '</b> done · ' + esc(b.note) + '</div>';
  }
  async function leaveBin(confirmed) {
    if (!S.job) { S.screen = 'home'; render(); return; }
    const sent = S.recs.some(r => ['match', 'differs'].includes((S.entries[r.inventory_id] || {}).state));
    if (sent && !confirmed) { S.sheet = { kind: 'leave' }; render(); return; }
    S.sheet = null;
    const job = S.job;
    resetBin(); S.screen = 'home';
    try { localStorage.removeItem('mcc_job'); } catch (_) {}
    render();
    try {
      if (!job.escalation) await apiGet('job/job/unassign-job', { job_id: job.jobId });
      else proxyPost('/cyclecount/escalations/start', { id: job.escalation.id, started: false });
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // 9. RENDER - shell + count
  // ---------------------------------------------------------------------------
  function render() {
    const body = document.getElementById('mcc-body');
    if (!body) return;
    try {
      renderTabs();
      const dock = document.getElementById('mcc-dock');
      let html = '', dk = '';
      if (S.tab === 'count') { const v = countView(); html = v.body; dk = v.dock; }
      else if (S.tab === 'recipes') html = recipesView();
      else if (S.tab === 'plans') html = plansView();
      else if (S.tab === 'captain') html = captainView();
      else if (S.tab === 'clients') html = clientsView();
      body.innerHTML = html;
      dock.innerHTML = dk; dock.hidden = !dk;
      renderLayer();
      focusLater();
    } catch (err) { crash(err); }
  }
  function renderTabs() {
    const el = document.getElementById('mcc-tabs');
    if (!el) return;
    const tabs = R.receiver ? [['count', 'Count'], ['recipes', 'Recipes'], ['plans', 'Plans'], ['captain', 'Captain'], ['clients', 'Clients']] : [];
    const rec = readyCount();
    el.innerHTML = tabs.map(([k, l]) => '<button role="tab" data-act="tab" data-tab="' + k + '" aria-selected="' + (S.tab === k) + '">' + l +
      (k === 'plans' && rec ? '<span class="n">' + rec + '</span>' : '') + '</button>').join('');
  }
  function msgHtml() {
    if (R.expired) return '<div class="mcc-callout err" role="alert">Your Canary7 session has expired. Sign in to Canary7 again, then reopen Malpa Cycle Count.</div>';
    return S.msg ? '<div class="mcc-callout ' + (S.msg.kind === 'ok' ? 'ok' : S.msg.kind === 'err' ? 'err' : '') + '" role="' + (S.msg.kind === 'err' ? 'alert' : 'status') + '">' + esc(S.msg.text) + '</div>' : '';
  }
  function stepper(n) { return '<div class="mcc-stepper" aria-hidden="true">' + [1, 2, 3].map(i => '<i class="' + (i <= n ? 'on' : '') + '"></i>').join('') + '</div>'; }

  function countView() {
    const m = msgHtml();
    if (S.screen === 'home' || !S.job) {
      const profs = R.profiles;
      const q = R.queue || [];
      let h = '<div class="mcc-wrap">' + lastBinHtml() + m;
      if (q.length) {
        h += '<div class="mcc-panel"><div class="mcc-panel-head"><h2>Your recounts</h2><span class="mcc-pill brand">' + q.length + '</span></div>' +
          q.map(e => '<div class="mcc-qrow" data-act="esc" data-id="' + e.id + '" role="button" tabindex="0"><b>' + esc(e.location_code) + '</b>' +
            '<span class="mcc-hint">from ' + esc(e.by_name || 'a counter') + ' · ' + esc(dateText(e.created_at)) + '</span><span class="mcc-spacer"></span>' + ICON.chev + '</div>').join('') + '</div>';
      }
      h += '<div class="mcc-eyebrow">Count by profile</div>';
      if (!profs) h += '<div class="mcc-skel"></div><div class="mcc-skel"></div><div class="mcc-skel"></div>';
      else if (!profs.length) h += '<div class="mcc-empty">No cycle count profiles are set up in Canary7.</div>';
      else h += profs.map(p => '<button class="mcc-pcard" data-act="profile" data-id="' + p.id + '"' + (S.busy ? ' disabled' : '') + '>' + ICON.box +
        '<span><b>' + esc(profileName(p.id)) + '</b></span><span class="go">' + ICON.chev + '</span></button>').join('');
      return { body: h + '</div>', dock: '' };
    }
    const code = esc(S.job.loc.location_code);
    if (S.screen === 'locate') {
      return {
        body: '<div class="mcc-wrap">' + lastBinHtml() + m + '<div class="mcc-loccard"><div class="mcc-eyebrow">Go to</div><div class="mcc-loccode">' + code + '</div>' +
          '<div class="mcc-hint">' + esc(profileName(S.job.profileId)) + (S.job.escalation ? ' · recount' : '') + '</div>' + stepper(1) + '</div>' +
          '<input class="mcc-scan" id="mcc-scan" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Scan the check digit" aria-label="Scan or type the check digit of this bin"></div>',
        dock: '<button class="mcc-btn ghost" data-act="leave">Leave bin</button>'
      };
    }
    if (S.screen === 'scan') {
      const done = S.recs.filter(r => ['match', 'differs'].includes(S.entries[r.inventory_id].state)).length;
      return {
        body: '<div class="mcc-wrap">' + m + '<div class="mcc-loccard"><div class="mcc-loccode">' + code + '</div>' + stepper(2) + '</div>' +
          '<input class="mcc-scan" id="mcc-scan" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Scan an item" aria-label="Scan an item">' +
          '<div class="mcc-row" style="justify-content:center">' + (done ? '<span class="mcc-pill ok">' + done + ' counted</span><span class="mcc-hint">Found more of one? Scan it again to add.</span>' : '<span class="mcc-hint">Scan each item in the bin.</span>') + '</div></div>',
        dock: '<button class="mcc-btn ghost" data-act="leave"' + (S.busy ? ' disabled' : '') + '>Leave bin</button>' +
          '<button class="mcc-btn primary" data-act="nothing"' + (S.busy || !S.job ? ' disabled' : '') + '>Nothing else here</button>'
      };
    }
    if (S.screen === 'found') {
      const f = S.found;
      if (!f) { S.screen = 'scan'; return countView(); }
      const o = f.pick != null ? f.opts[f.pick] : null, need = foundNeeds(o);
      let h = '<div class="mcc-wrap">' + m + '<div class="mcc-loccard"><div class="mcc-loccode">' + code + '</div>' + stepper(2) + '</div>' +
        '<div class="mcc-callout info">' + esc(f.scan) + ' is not on record in this bin. Add it, then count it.</div>';
      if (f.opts.length > 1) h += '<div class="mcc-eyebrow">Which one is it?</div>' + f.opts.map((x, i) => '<button class="mcc-pcard opt" data-act="found-pick" data-id="' + i + '" aria-pressed="' + (f.pick === i) + '">' + esc(optionText(x)) + '</button>').join('');
      else h += '<div class="mcc-qtyhead"><b>' + esc(o.item.item_code) + '</b><span class="mcc-muted">' + esc(optionText(o).split(' · ').slice(-1)[0]) + ' · ' + esc((o.item.company && o.item.company.company_code) || '') + '</span></div>' +
        (o.item.description ? '<div class="mcc-hint" style="text-align:center">' + esc(o.item.description) + '</div>' : '');
      if (need.batch) h += '<label><span class="mcc-flabel">Batch number</span><input class="mcc-inp" id="mcc-batch" autocomplete="off" autocapitalize="characters" spellcheck="false" value="' + esc(f.batch) + '"></label>';
      if (need.lp) h += '<label><span class="mcc-flabel">Licence plate</span><input class="mcc-inp" id="mcc-lp" autocomplete="off" autocapitalize="characters" spellcheck="false" value="' + esc(f.lp) + '"></label>';
      return {
        body: h + '</div>',
        dock: '<button class="mcc-btn ghost" data-act="found-back"' + (S.busy ? ' disabled' : '') + '>Back</button>' +
          '<button class="mcc-btn primary" data-act="found-add"' + (S.busy || !o ? ' disabled' : '') + '>Add to bin</button>'
      };
    }
    if (S.screen === 'qty') {
      const rec = curRec();
      if (!rec) { S.screen = 'scan'; return countView(); }
      const e = S.entries[rec.inventory_id], n = e.counts.length;
      const adding = S.adding && ['match', 'differs'].includes(e.state), again = !adding && n > 0;
      const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'back', '0', 'ok'].concat(Number(rec.allow_partial_units) ? ['.'] : []);
      return {
        body: '<div class="mcc-wrap">' + m + '<div class="mcc-qtyhead"><b>' + esc(rec.item_code) + '</b><span class="mcc-muted">' + esc(uomText(rec, 2)) +
          (rec.batch_number ? ' · batch ' + esc(rec.batch_number) : '') + (rec.license_plate_no ? ' · LP ' + esc(rec.license_plate_no) : '') + '</span></div>' +
          (rec.item_description ? '<div class="mcc-hint" style="text-align:center">' + esc(rec.item_description) + '</div>' : '') +
          (adding ? '<div class="mcc-callout info" style="text-align:center">' + fmt(e.value) + ' counted already. Enter how many more you found.</div>' : '') +
          '<input class="mcc-display' + (again ? ' again' : '') + '" id="mcc-qty" inputmode="none" autocomplete="off" value="' + esc(S.keypad) + '" aria-label="' + (adding ? 'How many more' : again ? 'Count it again' : 'How many') + '" placeholder="' + (adding ? '+0' : again ? 'Again' : '0') + '">' +
          (adding && Number(S.keypad) > 0 ? '<div class="mcc-hint" style="text-align:center">Total ' + fmt(Math.round((Number(e.value) + Number(S.keypad)) * 1e6) / 1e6) + '</div>' : '') +
          (again ? '<div class="mcc-hint" style="text-align:center">Count ' + (n + 1) + ' of up to ' + MAX_COUNTS + '</div>' : '') +
          '<div class="mcc-keypad">' + keys.map(k => '<button data-act="key" data-k="' + k + '"' + (k === 'ok' ? ' class="ok"' : '') + (S.busy ? ' disabled' : '') + ' aria-label="' + (k === 'back' ? 'Delete' : k === 'ok' ? 'Enter count' : k) + '">' +
            (k === 'back' ? '&#9003;' : k === 'ok' ? 'Enter' : k) + '</button>').join('') + '</div></div>',
        dock: '<button class="mcc-btn ghost" data-act="qty-back">Back</button>'
      };
    }
    return { body: '', dock: '' };
  }

  // ---------------------------------------------------------------------------
  // 10. RECIPES  (Receivers) - the internalsoft recipe editor, for cycle counts
  // ---------------------------------------------------------------------------
  function defaultRecipe() {
    return { id: null, name: 'New count', version: 0, steps: [{ id: uid(), name: 'Step 1', active: true, expand: true, blocks: [newBlock('client')] }] };
  }
  function curStep() { return S.draft && (S.draft.steps.find(s => s.id === S.stepId) || S.draft.steps[0]) || null; }
  function selectRecipe(id) {
    const r = S.recipes.find(x => Number(x.id) === Number(id));
    S.draft = r ? clone(r) : defaultRecipe();
    S.recipeId = r ? r.id : null; S.dirty = !r; S.stepId = S.draft.steps[0] && S.draft.steps[0].id; S.runResult = null;
    R.lastLive = null;
  }
  function touch() { if (S.tab === 'captain') { S.capDirty = true; _capMemo = null; return; } S.dirty = true; _pvMemo = null; }
  /** What the condition editor is working on: the recipe step, or on the Captain tab the captain. */
  function blockOwner() { return S.tab === 'captain' ? curCaptain() : curStep(); }
  function fieldKeys() { return S.tab === 'captain' ? CAP_FIELDS : Object.keys(FIELDS); }

  async function loadUniverse(fresh) {
    if (R.universeLoading) return;
    R.universeLoading = true; R.universeErr = null; render();
    const r = await proxyGet('/cyclecount/universe' + (fresh ? '?fresh=1' : ''), 60000);
    R.universeLoading = false;
    if (r.ok) {
      R.universe = rowsFrom(r.body.cols, r.body.rows); R.universeAt = r.body.as_of * 1000; R.universeStale = !!r.body.stale;
      setOptionRows(R.universe); _pvMemo = null;
    } else R.universeErr = proxyError(r);
    render();
  }

  let _pvMemo = null;
  function preview() {
    if (!S.draft || !R.universe || !R.rules || !R.profiles) return null;
    const sig = JSON.stringify(S.draft.steps) + '|' + R.universeAt;
    if (_pvMemo && _pvMemo.sig === sig) return _pvMemo.pv;
    const pv = runPreview(S.draft, R.universe, { rules: R.rules, profiles: R.profiles });
    _pvMemo = { sig, pv };
    return pv;
  }
  /** A step's bins grouped by aisle, natural order, each bin with its records. */
  /** which: 'hit' (the bins the conditions match), 'extra' (added by Also count) or all. */
  function aisleGroups(p, byLoc, which) {
    const m = new Map();
    p.locs.forEach(loc => {
      if ((which === 'hit' && p.extra.has(loc)) || (which === 'extra' && !p.extra.has(loc))) return;
      const recs = byLoc.get(loc) || [], stock = recs.filter(r => !r.empty), a = (recs[0] && recs[0].aisle) || '-';
      if (!m.has(a)) m.set(a, { aisle: a, locs: [], records: 0, units: 0, empty: 0 });
      const g = m.get(a);
      g.locs.push(loc); g.records += stock.length; g.units += stock.reduce((x, r) => x + r.qty, 0);
      if (!stock.length) g.empty++;
    });
    return Array.from(m.values()).sort((x, y) => natCmp(x.aisle, y.aisle));
  }
  const AISLE_ROWS = 400;
  function aisleAccordion(s, p, byLoc) {
    const hit = aisleGroups(p, byLoc, 'hit'), extra = aisleGroups(p, byLoc, 'extra');
    if (!hit.length && !extra.length) return '';
    const n = extra.reduce((a, g) => a + g.locs.length, 0);
    return aisleList(s, p, byLoc, hit, 'm') +
      (extra.length ? '<div class="mcc-eyebrow" style="margin-top:12px">Also counted · ' + fmt(n) + ' other bin' + (n === 1 ? '' : 's') + ' holding the same items</div>' +
        '<div class="mcc-hint">From "Every other bin these items are in". These bins do not match the conditions; switch it off to count only the bins above.</div>' + aisleList(s, p, byLoc, extra, 'x') : '');
  }
  function aisleList(s, p, byLoc, groups, tag) {
    if (!groups.length) return '';
    return '<div class="mcc-acc">' + groups.map(g => {
      const key = s.id + '|' + tag + '|' + g.aisle, open = S.pvOpen.has(key);
      let body = '';
      if (open) {
        const rows = [];
        g.locs.forEach(loc => (byLoc.get(loc) || []).slice().sort((a, b) => natCmp(a.itemCode, b.itemCode)).forEach((r, k) => rows.push({ r, first: k === 0, loc })));
        body = '<div class="mcc-acc-body"><table class="mcc-table"><thead><tr><th>Location</th><th>Item code</th><th>Client</th><th class="mcc-num">Quantity</th></tr></thead><tbody>' +
          rows.slice(0, AISLE_ROWS).map(x => '<tr' + (x.first ? ' class="first"' : '') + '><td class="mcc-mono">' + (x.first ? esc(x.r.code) : '') + '</td>' +
            (x.r.empty ? '<td class="mcc-muted">Empty</td><td></td><td class="mcc-num">0</td></tr>'
              : '<td class="mcc-mono">' + esc(x.r.itemCode) + '</td><td>' + esc(x.r.coCode) + '</td><td class="mcc-num">' + fmt(x.r.units) + (x.r.uom ? ' <span class="mcc-muted">' + esc(x.r.uom) + '</span>' : '') + '</td></tr>')).join('') +
          '</tbody></table>' + (rows.length > AISLE_ROWS ? '<div class="mcc-hint" style="padding:6px 10px">' + fmt(rows.length - AISLE_ROWS) + ' more records in ' + esc(g.aisle) + ' are not listed here. They are still counted.</div>' : '') + '</div>';
      }
      return '<div class="mcc-acc-item"><button class="mcc-acc-head" data-act="aisle" data-id="' + esc(key) + '" aria-expanded="' + open + '">' +
        '<span class="chev" aria-hidden="true">' + (open ? '▾' : '▸') + '</span><b class="mcc-mono">' + esc(g.aisle) + '</b>' +
        '<span class="mcc-muted">' + fmt(g.locs.length) + ' bin' + (g.locs.length === 1 ? '' : 's') + (g.empty ? ' (' + fmt(g.empty) + ' empty)' : '') + ' · ' + fmt(g.records) + ' records · ' + fmt(g.units) + ' units</span></button>' + body + '</div>';
    }).join('') + '</div>';
  }
  function runnableLocs(pv) {
    return pv.locs.filter(l => { const r = pv.byLoc.get(l)[0]; return profileFor(jobTypeFor(r, R.rules), r.wz, R.profiles); });
  }
  /** clickable: each pill shows only that job type's bins in the preview (click again for all). */
  function profilePills(byProfile, clickable) {
    const ids = Object.keys(byProfile).sort((a, b) => byProfile[b] - byProfile[a]);
    const tone = ['pick', 'pack', 'consign', 'brand'];
    return ids.map((id, i) => clickable
      ? '<button class="mcc-pill ' + tone[i % tone.length] + '" data-act="pv-prof" data-id="' + esc(id) + '" aria-pressed="' + (String(S.pvProf) === String(id)) + '" title="Show only these bins">' + esc(profileName(id)) + ' ' + fmt(byProfile[id]) + '</button>'
      : '<span class="mcc-pill ' + tone[i % tone.length] + '">' + esc(profileName(id)) + ' ' + fmt(byProfile[id]) + '</span>').join(' ');
  }
  /** The bins of one job type, when a pill is chosen. */
  function profFilter(p, profOf) {
    if (S.pvProf == null || !profOf) return p;
    return Object.assign({}, p, { locs: p.locs.filter(l => { const v = profOf.get(l); return v && String(v.profileId) === String(S.pvProf); }) });
  }
  function valText(b) {
    const F = FIELDS[b.field];
    if (F.kind === 'num') return '';
    if (!b.value.length) return 'Choose…';
    const opts = F.opts();
    const ls = b.value.map(v => (opts.find(o => String(o.v) === String(v)) || { l: v }).l);
    return ls.length > 2 ? ls.slice(0, 2).join(', ') + ' +' + (ls.length - 2) : ls.join(', ');
  }
  function blockSummary(b) {
    const F = FIELDS[b.field];
    if (!complete(b)) return F.label + ' …';
    if (F.kind === 'num') return F.label + ' ' + b.op + ' ' + b.value;
    if (b.op === 'between') return F.label + ' ' + b.value[0] + '–' + b.value[1];
    return F.label + ' ' + (OP_LABEL[b.op] || b.op) + ' ' + valText(b);
  }

  function recipesView() {
    const m = msgHtml();
    if (!S.draft) selectRecipe(S.recipes[0] && S.recipes[0].id);
    const pv = preview(), s = curStep(), bs = s ? bracketState(s.blocks) : { ok: true };
    const runLocs = pv ? runnableLocs(pv) : [];
    let h = '<div class="mcc-wrap wide">' + m;
    if (R.stateErr) h += '<div class="mcc-callout">Recipes cannot be saved: ' + esc(R.stateErr) + ' You can still build a count and create it.</div>';
    h += '<div class="mcc-panel">';
    if (S.dirty) h += '<div class="mcc-editbar"><span>Unsaved changes</span><span class="mcc-spacer"></span>' +
      '<button class="mcc-btn sm ghost" data-act="discard">Discard</button>' +
      '<button class="mcc-btn sm primary" data-act="save"' + (allBalanced() && !R.stateErr ? '' : ' disabled') + '>Save</button></div>';
    h += '<div class="mcc-runbar"><button class="mcc-tok val" data-act="recipe-pick" aria-haspopup="menu">' + esc(S.draft.name) + '</button>' +
      '<button class="mcc-iconbtn" data-act="recipe-menu" aria-label="Recipe options" aria-haspopup="menu">' + ICON.dots + '</button><span class="mcc-spacer"></span>';
    if (pv) h += '<span class="mcc-pvline"><span class="mcc-pvn">' + fmt(runLocs.length) + '</span> bins</span>' + profilePills(pv.byProfile, true);
    h += '<button class="mcc-btn ' + (S.dirty ? '' : 'primary') + '" data-act="run"' + (pv && runLocs.length && !S.running ? '' : ' disabled') + '>Create counts</button></div>';
    if (S.running) h += '<div class="mcc-runbar"><span class="mcc-hint">Creating plans ' + S.running.done + ' of ' + S.running.total + '</span><div class="mcc-bar-p"><i style="width:' + Math.round(S.running.done / Math.max(1, S.running.total) * 100) + '%"></i></div></div>';
    h += '<div class="mcc-rgrid" style="padding:12px"><div>' + stepsHtml(pv) + '</div><div class="mcc-panel">' + (s ? builderHtml(s, pv, bs) : '') + '</div></div></div>';
    if (S.runResult) h += runResultHtml();
    return h + '</div>';
  }
  function allBalanced() { return S.draft.steps.every(s => bracketState(s.blocks).ok) && String(S.draft.name || '').trim(); }
  function stepsHtml(pv) {
    return '<ol class="mcc-stepl" data-sortable="steps">' + S.draft.steps.map((s, i) => {
      const p = pv && pv.steps[i], n = p ? p.locs.length : 0;
      const meta = s.blocks.filter(complete).map(blockSummary).join(' · ') || 'Every bin';
      return '<li class="mcc-step' + (s.active === false ? ' off' : '') + '" data-item="' + s.id + '" data-act="step" data-id="' + s.id + '" aria-current="' + (s.id === (curStep() || {}).id) + '">' +
        '<span class="mcc-grip" data-grip title="Drag to move">' + ICON.grip + '</span><span class="seq">' + (i + 1) + '</span>' +
        '<span class="nm"><b>' + esc(s.name) + '</b><span>' + esc(meta) + '</span></span>' +
        '<span class="got' + (n ? '' : ' none') + '"><b>' + (p && p.broken ? '!' : fmt(n)) + '</b></span></li>';
    }).join('') + '</ol><div style="padding:0 8px 8px"><button class="mcc-btn sm ghost" data-act="add-step">' + ICON.plus + ' Add step</button></div>';
  }
  function builderHtml(s, pv, bs) {
    const i = S.draft.steps.indexOf(s), p = pv && pv.steps[i];
    const rules = rulesHtml(s.blocks, bs);
    let pvh;
    if (!R.universe) pvh = R.universeErr ? '<div class="mcc-callout err">' + esc(R.universeErr) + '</div><div><button class="mcc-btn sm" data-act="universe">Try again</button></div>'
      : '<div class="mcc-skel"></div><div class="mcc-hint">Reading the stock list…</div>';
    else if (!R.rules || !R.profiles) pvh = '<div class="mcc-skel"></div>';
    else if (!p || p.broken) pvh = '<span class="mcc-hint">Fix the brackets to see the preview.</span>';
    else if (p.skipped) pvh = '<span class="mcc-hint">This step is off, so it takes nothing.</span>';
    else {
      const cur = { locs: p.locs.length, records: p.records, units: p.units };
      const prev = R.lastLive && R.lastLive.id === s.id ? R.lastLive.v : null; R.lastLive = { id: s.id, v: cur };
      const n = (k, label) => '<span class="mcc-pvn' + (prev && prev[k] !== cur[k] ? ' bump' : '') + '">' + fmt(cur[k]) + '</span> ' + label;
      const bits = [fmt(p.matched) + ' bins match'];
      if (p.extra.size) bits.push('+' + fmt(p.extra.size) + ' other bin' + (p.extra.size === 1 ? '' : 's') + ' holding the same items (Also count)');
      if (p.empty) bits.push(fmt(p.empty) + ' empty');
      if (p.taken) bits.push(fmt(p.taken) + ' taken by earlier steps');
      if (p.busy) bits.push(fmt(p.busy) + ' also in an open plan');
      pvh = '<div class="mcc-pvline">' + n('locs', p.locs.length === 1 ? 'bin' : 'bins') + ' · ' + n('records', 'records') + ' · ' + n('units', 'units') + '</div>' +
        '<div class="mcc-hint">' + bits.join(' · ') + '</div><div class="mcc-row">' + profilePills(p.byProfile, true) + '</div>' +
        (S.pvProf != null ? '<div class="mcc-row"><span class="mcc-hint">Showing only ' + esc(profileName(S.pvProf)) + ': ' + fmt(profFilter(p, pv.profOf).locs.length) + ' of ' + fmt(p.locs.length) + ' bins.</span><button class="mcc-btn sm ghost" data-act="pv-prof" data-id="' + esc(S.pvProf) + '">Show all</button></div>' : '') +
        (p.unreachable ? '<div class="mcc-warnbar">' + fmt(p.unreachable) + ' bin' + (p.unreachable > 1 ? 's have' : ' has') + ' no profile that would show the job. They are left out when counts are created.</div>' : '') +
        (R.universeStale ? '<div class="mcc-hint">Stock list from ' + esc(new Date(R.universeAt).toLocaleTimeString()) + ' (the latest could not be read).</div>' : '') +
        aisleAccordion(s, profFilter(p, pv.profOf), pv.byLoc);
    }
    return '<div class="mcc-bhead"><input class="mcc-stepname" id="mcc-stepname" value="' + esc(s.name) + '" data-act="s-name" aria-label="Step name">' +
      '<label class="mcc-switch"><input type="checkbox" data-act="s-active"' + (s.active !== false ? ' checked' : '') + '> Active</label>' +
      '<button class="mcc-iconbtn" data-act="step-menu" aria-label="Step options" aria-haspopup="menu">' + ICON.dots + '</button></div>' +
      '<div class="mcc-builder"><div class="mcc-sect"><div class="mcc-eyebrow">Stock where</div>' +
      (bs.ok ? '' : '<div class="mcc-warnbar">' + (bs.neg ? 'A closing bracket comes before its opening bracket.' : bs.open + ' opening bracket' + (bs.open > 1 ? 's are' : ' is') + ' not closed.') + ' This step takes nothing until they match.</div>') +
      '<div class="mcc-blocks" data-sortable="blocks">' + (rules || '<div class="mcc-hint">No conditions: every bin with stock.</div>') + '</div>' +
      '<div><button class="mcc-btn sm ghost" data-act="add-block" aria-haspopup="menu">' + ICON.plus + ' Add condition</button></div></div>' +
      '<div class="mcc-sect"><div class="mcc-eyebrow">Also count</div><label class="mcc-switch" style="padding-top:2px"><input type="checkbox" data-act="s-expand"' + (s.expand !== false ? ' checked' : '') + '> Every other bin these items are in</label></div>' +
      '<div class="mcc-sect"><div class="mcc-eyebrow">Preview</div>' + pvh + '</div></div>';
  }
  function rulesHtml(blocks, bs) {
    return blocks.map((b, k) => '<div data-item="' + b.id + '">' +
      (k === 0 ? '' : '<button class="mcc-joinw' + (b.join === 'OR' ? ' or' : '') + '" style="--depth:' + Math.max(0, bs.depth[k] - b.open) + '" data-act="join" data-id="' + b.id + '" aria-haspopup="menu" aria-label="' + (b.join === 'AND' ? 'And' : 'Or') + ': change how this condition joins the one above">' + (b.join === 'AND' ? 'AND' : 'OR') + '</button>') +
      blockHtml(b, bs.depth[k] || 0) + '</div>').join('');
  }
  function blockHtml(b, depth) {
    const F = FIELDS[b.field], base = Math.max(0, depth - b.open);
    let val;
    if (F.kind === 'num') val = '<input class="mcc-tok num" type="number" min="0" inputmode="numeric" aria-label="' + esc(F.label) + ' value" value="' + esc(b.value) + '" data-act="b-num" data-id="' + b.id + '" placeholder="?">';
    else if (b.op === 'between') val = '<input class="mcc-tok txt" data-act="b-lo" data-id="' + b.id + '" value="' + esc(b.value[0] || '') + '" placeholder="from" aria-label="' + esc(F.label) + ' from">' +
      '<span class="mcc-muted">and</span><input class="mcc-tok txt" data-act="b-hi" data-id="' + b.id + '" value="' + esc(b.value[1] || '') + '" placeholder="to" aria-label="' + esc(F.label) + ' to">';
    else if (b.op === 'starts with') val = '<input class="mcc-tok txt" data-act="b-pre" data-id="' + b.id + '" value="' + esc(b.value[0] || '') + '" placeholder="text" aria-label="' + esc(F.label) + ' starts with">';
    else val = '<button class="mcc-tok val' + (b.value.length ? '' : ' empty') + (F.mono ? ' mono' : '') + '" data-act="pick-val" data-id="' + b.id + '" aria-haspopup="listbox">' + esc(valText(b)) + '</button>';
    return '<div class="mcc-blk' + (complete(b) ? '' : ' incomplete') + '" data-group="' + F.group + '" style="--depth:' + base + '">' +
      '<span class="mcc-grip" data-grip title="Drag to move">' + ICON.grip + '</span>' +
      Array.from({ length: b.open }, (_, k) => '<span class="mcc-paren d' + ((base + k) % 3) + '">(</span>').join('') +
      '<button class="mcc-tok field" data-act="pick-field" data-id="' + b.id + '" aria-haspopup="listbox">' + esc(F.label) + '</button>' +
      '<button class="mcc-tok op" data-act="pick-op" data-id="' + b.id + '" aria-haspopup="listbox">' + esc(OP_LABEL[b.op] || b.op) + '</button>' + val +
      Array.from({ length: b.close }, (_, k) => '<span class="mcc-paren d' + (Math.max(0, depth - 1 - k) % 3) + '">)</span>').join('') +
      '<span class="end"><button class="mcc-iconbtn" data-act="block-menu" data-id="' + b.id + '" aria-label="Condition options" aria-haspopup="menu">' + ICON.dots + '</button></span></div>';
  }
  function runResultHtml() {
    const r = S.runResult;
    return '<div class="mcc-panel"><div class="mcc-panel-head"><h2>' + (r.error ? 'Stopped' : 'Counts created') + '</h2><span class="mcc-spacer"></span>' +
      '<button class="mcc-iconbtn" data-act="run-clear" aria-label="Dismiss">' + ICON.close + '</button></div>' +
      (r.error ? '<div style="padding:10px 12px"><div class="mcc-callout err">' + esc(r.error) + '</div></div>' : '') +
      '<div class="mcc-tablewrap"><table class="mcc-table"><thead><tr><th>Plan</th><th>Job type</th><th class="mcc-num">Bins</th><th class="mcc-num">Skipped</th><th>Assigned to</th></tr></thead><tbody>' +
      r.plans.map(p => '<tr><td class="mcc-mono">' + esc(p.plan_no) + '</td><td>' + (p.profile_id ? esc(profileName(p.profile_id)) : '') + '</td><td class="mcc-num">' + fmt(p.included) + '</td><td class="mcc-num">' + fmt(p.skipped) + '</td>' +
        '<td>' + (p.assigned_to ? esc(p.assigned_to) + (p.assign_note && !/^to /.test(p.assign_note) ? '<span class="mcc-sub">' + esc(p.assign_note) + '</span>' : '') : '<span class="mcc-sub">Nobody</span>') + '</td></tr>').join('') +
      '</tbody></table></div></div>';
  }

  /* Recipe edits (each one marks the draft dirty and redraws). */
  function findBlock(id) { const s = blockOwner(); return s && s.blocks.find(b => b.id === id); }
  function edit(fn) { fn(); touch(); render(); }

  async function saveRecipe() {
    if (!allBalanced()) return;
    const r = await proxyPost('/cyclecount/recipes/save', { id: S.draft.id, version: S.draft.version, name: S.draft.name, steps: S.draft.steps });
    if (!r.ok) { say('err', r.status === 409 ? 'Someone else saved this recipe since you opened it. Discard to load theirs, or copy your steps into a new recipe.' : proxyError(r)); render(); return; }
    S.recipes = r.body.recipes || S.recipes;
    R.state && (R.state.recipes = S.recipes);
    const saved = S.recipes.find(x => Number(x.id) === Number(r.body.id));
    const keep = S.stepId;
    S.draft = saved ? clone(saved) : S.draft; S.recipeId = r.body.id; S.dirty = false; S.stepId = keep;
    toast('Recipe saved.'); render();
  }
  async function deleteRecipe() {
    S.sheet = null;
    if (!S.draft.id) { selectRecipe(S.recipes[0] && S.recipes[0].id); render(); return; }
    const r = await proxyPost('/cyclecount/recipes/delete', { id: S.draft.id, version: S.draft.version });
    if (!r.ok) { say('err', proxyError(r)); render(); return; }
    S.recipes = r.body.recipes || [];
    selectRecipe(S.recipes[0] && S.recipes[0].id); toast('Recipe deleted.'); render();
  }

  /**
   * The plans a run makes: the bins by job type (profile), so each plan holds one job type and so
   * one job to hand out, then split into plans of `size` bins, in pick order. skip: profile ids left out.
   */
  function planParts(pv, size, skip) {
    const by = new Map(), n = Math.max(1, Math.min(PLAN_CHUNK, Math.floor(Number(size)) || PLAN_CHUNK));
    runnableLocs(pv).forEach(l => {
      const pid = String(pv.profOf.get(l).profileId);
      if (skip && skip.has(pid)) return;
      if (!by.has(pid)) by.set(pid, []);
      by.get(pid).push(l);
    });
    const out = [];
    by.forEach((locs, pid) => chunk(locs, n).forEach(ids => out.push({ profileId: pid, ids })));
    return out;
  }
  function userName(id) { const u = (R.users || []).find(x => String(x.id) === String(id)); return u ? u.name : 'user ' + id; }
  /**
   * Give a plan's count jobs to someone (userId null: to nobody). Only the jobs of profile pid when
   * given. A job someone has started stays with them. Reads the jobs back.
   * -> { done, held:[names], bad:[messages] }
   */
  async function assignPlanJobs(planId, userId, pid) {
    // A recount with a captain keeps its job: the captain's list depends on it.
    const recount = new Map((S.escalations || []).filter(e => e.status === 'open').map(e => [e.plan_id + ':' + e.location_id, e]));
    const read = async () => {
      const rows = await apiGet('cycle-count/cc-plan-location', { plan_id: planId, 'per-page': 200, expand: PL_EXPAND });
      const jobs = new Map();
      (Array.isArray(rows) ? rows : []).forEach(pl => {
        const b = binOf(Object.assign({ plan_id: planId }, pl), new Set()), job = (pl.jobInstruction && pl.jobInstruction.job) || {};
        if (!b.job_id || (pid != null && String(b.profile_id) !== String(pid))) return;
        if (!jobs.has(b.job_id)) jobs.set(b.job_id, { bins: [], userId: job.user_id ? Number(job.user_id) : null, holder: null, captain: null });
        const j = jobs.get(b.job_id);
        j.bins.push(b);
        if (!j.holder && b.user) j.holder = b.user;
        const esc = recount.get(planId + ':' + b.location_id);
        if (esc) j.captain = esc.captain_name || 'the captain';
      });
      return jobs;
    };
    const out = { done: 0, held: [], bad: [] }, sent = [];
    const jobs = await read();
    for (const [jobId, j] of jobs) {
      if (j.bins.every(b => b.done)) continue;
      if (j.captain) { out.held.push(j.captain); continue; }
      const want = userId == null ? null : Number(userId);
      if (j.userId === want) { out.done++; continue; }
      if (j.userId !== null && j.bins.some(b => b.started || b.done)) { out.held.push((j.holder && j.holder.name) || 'someone'); continue; }
      try {
        if (want === null) await apiGet('job/job/unassign-job', { job_id: jobId });
        else await apiGet('job/job/assign-job', { job_id: jobId, user_id: want });
        sent.push(jobId);
      } catch (e) { out.bad.push(e.message); }
    }
    if (sent.length) {
      // Never trust a write's answer: read the jobs back.
      const after = await read();
      sent.forEach(id => { const j = after.get(id); if (j && j.userId === (userId == null ? null : Number(userId))) out.done++; else out.bad.push('job ' + id + ' did not change'); });
    }
    return out;
  }
  function assignNote(r, name) {
    return [r.done ? (name ? 'to ' + name : 'cleared') : '', r.held.length ? 'left with ' + r.held.join(', ') : '', r.bad.length ? 'not assigned: ' + r.bad[0] : ''].filter(Boolean).join('; ');
  }
  /** Create the counts: Bins per plan at a time, one job type per plan, in order; each plan's job to the next person chosen for its job type. Stops at the first failure. */
  async function runCounts() {
    const sh = S.sheet && S.sheet.kind === 'run' ? S.sheet : { skip: new Set(), assign: {} };
    S.sheet = null;
    const pv = preview(); if (!pv) return;
    const parts = planParts(pv, S.planSize, sh.skip), turn = {};
    S.running = { done: 0, total: parts.length }; S.runResult = null; render();
    const plans = []; let error = null;
    for (const part of parts) {
      try {
        const res = await apiPost('cycle-count/cc-plan/create-and-run-user-initiated', { location_ids: part.ids });
        if (!res || !res.plan_id) throw new Error('Canary7 did not return a plan.');
        const plan = { plan_id: res.plan_id, plan_no: res.plan_no, profile_id: Number(part.profileId), included: (res.included_location_ids || []).length, skipped: (res.skipped || []).length };
        plans.push(plan);
        const who = sh.assign[part.profileId] || [];
        if (who.length) {
          const k = turn[part.profileId] || 0; turn[part.profileId] = k + 1;
          const uid = who[k % who.length];
          plan.assigned_to = userName(uid);
          try { plan.assign_note = assignNote(await assignPlanJobs(res.plan_id, uid, null), plan.assigned_to); }
          catch (e) { plan.assign_note = 'not assigned: ' + e.message; }
        }
      } catch (e) { error = e.message + ' ' + fmt(plans.reduce((a, p) => a + p.included, 0)) + ' bins were created before it stopped.'; break; }
      S.running.done++; render();
    }
    S.running = null; S.runResult = { plans, error };
    proxyPost('/cyclecount/runs', { recipe_id: S.draft.id, recipe_version: S.draft.version, plans, locations: plans.reduce((a, p) => a + p.included, 0), by_profile: pv.byProfile });
    audit('run', { recipe_id: S.draft.id, plans: plans.map(p => p.plan_id), plan_size: S.planSize, assigned: plans.filter(p => p.assigned_to).map(p => [p.plan_id, p.assigned_to]), error });
    render();
    loadUniverse(true);
  }

  // ---------------------------------------------------------------------------
  // 11. MENUS + PICKERS  (one floating host; search over 8 options; ticks + Done for multi)
  // ---------------------------------------------------------------------------
  let _menu = null;
  function closeMenu() {
    if (!_menu) return;
    if (_menu.anchor) _menu.anchor.setAttribute('aria-expanded', 'false');
    if (_menu.el) _menu.el.remove();
    _menu = null;
  }
  function placeMenu(el, anchor) {
    const r = anchor.getBoundingClientRect();
    el.style.left = Math.min(window.innerWidth - el.offsetWidth - 8, Math.max(8, r.left)) + 'px';
    let top = r.bottom + 4; if (top + el.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - el.offsetHeight - 4);
    el.style.top = top + 'px';
  }
  function openMenu(anchor, items, onPick) {
    closeMenu();
    const root = document.getElementById('mcc-root'); if (!root) return;
    const el = document.createElement('div');
    el.className = 'mcc-menu'; el.setAttribute('role', 'menu');
    el.innerHTML = items.map((it, i) => it === '-' ? '<hr>' : '<button role="menuitem" data-mi="' + i + '"' + (it.danger ? ' class="danger"' : it.current ? ' class="current"' : '') + (it.current ? ' aria-current="true"' : '') + (it.disabled ? ' disabled' : '') + '>' + esc(it.label) + '</button>').join('');
    root.appendChild(el); placeMenu(el, anchor);
    anchor.setAttribute('aria-expanded', 'true');
    _menu = { el, anchor };
    el.addEventListener('click', (e) => { const b = e.target.closest('[data-mi]'); if (!b) return; e.stopPropagation(); const it = items[Number(b.dataset.mi)]; closeMenu(); onPick(it); });
    const f = el.querySelector('button'); if (f) f.focus();
  }
  function openPicker(anchor, opts, selected, multi, onChange, note) {
    closeMenu();
    const root = document.getElementById('mcc-root'); if (!root) return;
    const sel = new Set(selected.map(String));
    const el = document.createElement('div');
    el.className = 'mcc-menu mcc-picker'; el.setAttribute('role', 'listbox'); if (multi) el.setAttribute('aria-multiselectable', 'true');
    const many = opts.length > 8, LIMIT = 200;
    const list = (q) => {
      const t = String(q || '').toLowerCase();
      const hits = opts.filter(o => !t || String(o.l).toLowerCase().includes(t));
      return hits.slice(0, LIMIT).map(o => '<button role="option" data-pv="' + esc(o.v) + '" aria-selected="' + sel.has(String(o.v)) + '"><span class="mcc-ck">' + (sel.has(String(o.v)) ? '✓' : '') + '</span>' + esc(o.l) + '</button>').join('') +
        (hits.length > LIMIT ? '<div class="mcc-hint" style="padding:6px 10px">' + fmt(hits.length - LIMIT) + ' more - keep typing</div>' : '') + (hits.length ? '' : '<div class="mcc-hint" style="padding:6px 10px">No match</div>');
    };
    el.innerHTML = (note ? '<div class="mcc-pnote">' + esc(note) + '</div>' : '') + (many ? '<input class="mcc-inp" type="search" placeholder="Search" aria-label="Search options">' : '') + '<div class="mcc-plist">' + list('') + '</div>' +
      (multi ? '<div class="mcc-pfoot"><span class="mcc-hint">' + (sel.size ? sel.size + ' chosen' : 'Pick as many as you need') + '</span><button class="mcc-btn sm primary" data-pdone>Done</button></div>' : '');
    root.appendChild(el); placeMenu(el, anchor);
    anchor.setAttribute('aria-expanded', 'true');
    _menu = { el, anchor };
    const q = el.querySelector('input');
    (q || el.querySelector('[data-pv]') || el).focus();
    if (q) q.addEventListener('input', () => { el.querySelector('.mcc-plist').innerHTML = list(q.value); });
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target.closest('[data-pdone]')) { closeMenu(); render(); return; }
      const b = e.target.closest('[data-pv]'); if (!b) return;
      const o = opts.find(x => String(x.v) === b.dataset.pv); if (!o) return;
      if (multi) {
        const now = !sel.has(String(o.v)); if (now) sel.add(String(o.v)); else sel.delete(String(o.v));
        b.setAttribute('aria-selected', now); b.querySelector('.mcc-ck').textContent = now ? '✓' : '';
        const h = el.querySelector('.mcc-pfoot .mcc-hint'); if (h) h.textContent = sel.size ? sel.size + ' chosen' : 'Pick as many as you need';
        onChange(o.v, now);
      } else { closeMenu(); onChange(o.v, true); }
    });
  }
  document.addEventListener('pointerdown', (e) => { if (_menu && !_menu.el.contains(e.target) && e.target !== _menu.anchor) { closeMenu(); render(); } }, true);

  function pickField(anchor, b) {
    openPicker(anchor, fieldKeys().map(k => ({ v: k, l: FIELDS[k].label })), [b.field], false, v => {
      if (v !== b.field) edit(() => { const nb = newBlock(v); b.field = v; b.op = nb.op; b.value = nb.value; });
    });
  }
  function pickOp(anchor, b) {
    const F = FIELDS[b.field];
    openPicker(anchor, F.ops.map(o => ({ v: o, l: OP_LABEL[o] || o })), [b.op], false, v => edit(() => {
      const wasList = b.op === 'is any of' || b.op === 'is none of', isList = v === 'is any of' || v === 'is none of';
      b.op = v;
      if (F.kind !== 'num' && !(wasList && isList)) b.value = v === 'between' ? ['', ''] : v === 'starts with' ? [''] : [];
    }));
  }
  /** Item codes held by the clients the step's own Client conditions allow. null when no client is chosen. */
  function itemOptsFor(s) {
    const cb = ((s && s.blocks) || []).filter(x => x.field === 'client' && complete(x));
    if (!cb.length) return null;
    const inc = cb.filter(x => x.op === 'is any of'), exc = cb.filter(x => x.op === 'is none of');
    const allow = inc.length ? new Set([].concat(...inc.map(x => x.value.map(String)))) : null, deny = new Set([].concat(...exc.map(x => x.value.map(String))));
    const keep = new Set();
    _optRows.forEach(r => { const c = String(r.co); if ((!allow || allow.has(c)) && !deny.has(c)) keep.add(r.itemCode); });
    const names = inc.length ? [].concat(...inc.map(x => x.value)).map(v => (optsOf('co', 'coCode').find(o => String(o.v) === String(v)) || { l: v }).l) : [];
    return { opts: optsOf('itemCode').filter(o => keep.has(o.v)), note: inc.length ? 'Items held by ' + names.join(', ') : 'Items of the clients not excluded' };
  }
  function pickVal(anchor, b) {
    const f = b.field === 'item' ? itemOptsFor(blockOwner()) : null;
    const opts = f ? f.opts : FIELDS[b.field].opts();
    if (!FIELDS[b.field].opts().length) { toast('The stock list is still loading.'); return; }
    if (!opts.length) { toast('No item codes for that client in stock.'); return; }
    openPicker(anchor, opts, b.value, true, (v, on) => {
      const k = String(v);
      b.value = on ? b.value.filter(x => String(x) !== k).concat([v]) : b.value.filter(x => String(x) !== k);
      touch();
      anchor.textContent = valText(b); anchor.classList.toggle('empty', !b.value.length);
    }, f && f.note);
  }
  const JOIN_MENU = [{ v: 'AND', label: 'AND · must also match' }, { v: 'OR', label: 'OR · can match instead' }];
  function blockMenu(anchor, b) {
    const s = blockOwner();
    openMenu(anchor, [
      { label: 'Add opening bracket', fn: () => { b.open++; } },
      { label: 'Add closing bracket', fn: () => { b.close++; } },
      { label: 'Remove brackets', fn: () => { b.open = 0; b.close = 0; }, disabled: !b.open && !b.close },
      '-',
      { label: 'Delete condition', danger: true, fn: () => { s.blocks = s.blocks.filter(x => x !== b); } }
    ], it => edit(it.fn));
  }
  function stepMenu(anchor) {
    const s = curStep();
    openMenu(anchor, [
      { label: 'Duplicate step', fn: () => { const c = clone(s); c.id = uid(); c.name = s.name + ' copy'; c.blocks.forEach(x => { x.id = uid(); }); S.draft.steps.splice(S.draft.steps.indexOf(s) + 1, 0, c); S.stepId = c.id; } },
      '-',
      { label: 'Delete step', danger: true, disabled: S.draft.steps.length < 2, fn: () => { const i = S.draft.steps.indexOf(s); S.draft.steps.splice(i, 1); S.stepId = (S.draft.steps[Math.max(0, i - 1)] || {}).id; } }
    ], it => edit(it.fn));
  }
  function recipePick(anchor) {
    const items = S.recipes.map(r => ({ label: r.name, id: r.id })).concat(S.recipes.length ? ['-'] : [], [{ label: 'New recipe', id: null }]);
    openMenu(anchor, items, it => {
      if (S.dirty && !confirmDiscard()) return;
      if (it.id == null) { S.draft = defaultRecipe(); S.recipeId = null; S.dirty = true; S.stepId = S.draft.steps[0].id; }
      else selectRecipe(it.id);
      _pvMemo = null; render();
    });
  }
  function confirmDiscard() { try { return window.confirm('Discard your unsaved changes?'); } catch (_) { return true; } }
  function recipeMenu(anchor) {
    openMenu(anchor, [
      { label: 'Rename', fn: () => { S.sheet = { kind: 'rename', value: S.draft.name }; } },
      { label: 'Duplicate', fn: () => { const c = clone(S.draft); c.id = null; c.version = 0; c.name = S.draft.name + ' copy'; S.draft = c; S.dirty = true; } },
      '-',
      { label: 'Delete recipe', danger: true, fn: () => { S.sheet = { kind: 'delrecipe' }; } }
    ], it => { it.fn(); render(); });
  }

  // ---------------------------------------------------------------------------
  // 12. DRAG  (pointer events, no library; .mcc-grip starts it; 5px threshold; dashed placeholder)
  // ---------------------------------------------------------------------------
  let _drag = null;
  function onPointerDown(e) {
    const grip = e.target.closest && e.target.closest('[data-grip]');
    if (!grip) return;
    const item = grip.closest('[data-item]'), list = item && item.parentElement;
    if (!item || !list || !list.dataset.sortable) return;
    e.preventDefault();
    _drag = { item, list, kind: list.dataset.sortable, x: e.clientX, y: e.clientY, started: false, ghost: null, ph: null, dy: 0 };
    document.addEventListener('pointermove', onDragMove);
    document.addEventListener('pointerup', onDragEnd, { once: true });
    document.addEventListener('pointercancel', onDragEnd, { once: true });
  }
  function onDragMove(e) {
    const d = _drag; if (!d) return;
    if (!d.started) {
      if (Math.abs(e.clientY - d.y) < 5 && Math.abs(e.clientX - d.x) < 5) return;
      const r = d.item.getBoundingClientRect();
      d.started = true; d.dy = e.clientY - r.top;
      d.ph = document.createElement('div'); d.ph.className = 'mcc-ph'; d.ph.style.height = r.height + 'px'; d.ph.style.margin = '3px 0';
      d.ghost = d.item.cloneNode(true); d.ghost.classList.add('mcc-ghost'); d.ghost.style.width = r.width + 'px'; d.ghost.style.left = r.left + 'px';
      d.list.insertBefore(d.ph, d.item); d.item.style.display = 'none';
      document.getElementById('mcc-root').appendChild(d.ghost);
      document.body.classList.add('mcc-dragging');
    }
    d.ghost.style.top = (e.clientY - d.dy) + 'px';
    const sibs = Array.from(d.list.children).filter(c => c !== d.item && c !== d.ph && c.dataset && c.dataset.item);
    const before = sibs.find(c => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    if (before) d.list.insertBefore(d.ph, before); else d.list.appendChild(d.ph);
    const body = document.getElementById('mcc-body');
    if (body) { const br = body.getBoundingClientRect(); if (e.clientY < br.top + 70) body.scrollTop -= 12; else if (e.clientY > br.bottom - 70) body.scrollTop += 12; }
  }
  function onDragEnd() {
    document.removeEventListener('pointermove', onDragMove);
    const d = _drag; _drag = null;
    if (!d || !d.started) return;
    const order = Array.from(d.list.children).map(c => (c === d.ph ? d.item.dataset.item : c.dataset && c.dataset.item)).filter((v, i, a) => v && a.indexOf(v) === i);
    d.ghost.remove(); d.ph.remove(); d.item.style.display = '';
    document.body.classList.remove('mcc-dragging');
    if (d.kind === 'steps') reorder(S.draft.steps, order);
    else if (d.kind === 'blocks') { const s = blockOwner(); reorder(s.blocks, order); s.blocks.forEach((b, i) => { if (i === 0) b.join = 'AND'; }); }
    else if (d.kind === 'caps') reorder(S.capDraft, order);
    touch(); render();
  }
  function reorder(arr, ids) {
    const byId = new Map(arr.map(x => [x.id, x]));
    const out = ids.map(id => byId.get(id)).filter(Boolean);
    arr.forEach(x => { if (out.indexOf(x) < 0) out.push(x); });
    arr.splice(0, arr.length, ...out);
  }

  // ---------------------------------------------------------------------------
  // 13. PLANS, CAPTAIN, CLIENTS  (Receivers)
  // ---------------------------------------------------------------------------
  const PLAN_STATUS = { 1: ['Count pending', 'pick'], 2: ['Reconciliation pending', 'warn'], 3: ['Confirmation pending', 'consign'], 4: ['Closed', ''] };
  function statusPill(id) { const s = PLAN_STATUS[id] || ['Unknown', '']; return '<span class="mcc-pill ' + s[1] + '">' + s[0] + '</span>'; }
  const COUNT_EXPAND = 'location,item,company,itemUnitOfMeasure.unitOfMeasure,inventory,countedUser,plan';
  /** Plans made here, every count waiting to be reconciled on them (by bin), and the recounts with the captain. */
  async function loadPlans() {
    S.plans = null; S.ready = null; S.planBins = null; render();
    const [plans, pend, escR, runR] = await Promise.all([
      apiGet('cycle-count/cc-plan', { 'per-page': 100, sort: '-id', expand: 'totalCcLocation,countedLocation' }).catch(e => { say('err', 'Could not read the plans: ' + e.message); return []; }),
      apiGet('cycle-count/cc-plan-count', { status_id: 2, 'per-page': 200, sort: '-id', expand: COUNT_EXPAND }).catch(e => { say('err', 'Could not read the counts waiting: ' + e.message); return []; }),
      proxyGet('/cyclecount/escalations?status=all'),
      proxyGet('/cyclecount/runs?days=' + PLAN_DAYS)
    ]);
    const escs = escR.ok ? escR.body.rows || [] : [];
    S.escalations = escs;
    S.withCaptain = escs.filter(e => e.status === 'open' && e.captain_user_id);
    S.ready = readyBins(Array.isArray(pend) ? pend : [], escs);
    const still = new Set(S.ready.map(b => b.key)); [...S.rcSel].forEach(k => { if (!still.has(k)) S.rcSel.delete(k); });
    S.plSel.clear();
    S.plans = await ourPlans(Array.isArray(plans) ? plans : [], runR.ok ? runR.body.rows || [] : []);
    render();
    await loadProfiles().catch(() => null);
    S.planBins = await loadPlanBins(S.plans.map(p => p.id), escs);
    render();
  }
  const PLAN_DAYS = 30, PLAN_MAX = 40;
  function isOurPlan(p) { return /^user_initiated_\d+$/.test((p && p.name) || ''); }
  /** Open plans made here: those the run record names (read one by one) and any on Canary7's first page. */
  async function ourPlans(page, runs) {
    const have = new Map(page.filter(isOurPlan).map(p => [Number(p.id), p]));
    const ids = [];
    runs.forEach(r => (r.plans || []).forEach(x => { const id = Number(x.plan_id); if (id && !have.has(id) && !ids.includes(id)) ids.push(id); }));
    const more = await Promise.all(ids.sort((a, b) => b - a).slice(0, PLAN_MAX).map(id =>
      apiGet('cycle-count/cc-plan/view', { id, expand: 'totalCcLocation,countedLocation' }).catch(() => null)));
    more.filter(isOurPlan).forEach(p => have.set(Number(p.id), p));
    return [...have.values()].filter(p => Number(p.leading_status_id) < 4).sort((a, b) => b.id - a.id).slice(0, PLAN_MAX);
  }
  const PL_EXPAND = 'jobInstruction,jobInstruction.job,jobInstruction.job.user,location';
  /** The user a plan bin's job is with while it is being counted, or null. */
  function counterOf(pl) {
    const ji = pl && pl.jobInstruction, job = ji && ji.job;
    if (!job || !job.user_id || ![1, 2].includes(Number(ji.status_id))) return null;
    return { id: Number(job.user_id), name: (job.user && job.user.name) || 'user ' + job.user_id };
  }
  /** One plan bin as Canary7 has it: its profile (job type + work zone), whether it is counted, and who has its job. */
  function binOf(pl, recount) {
    const ji = pl.jobInstruction || {}, job = ji.job || {}, loc = pl.location || {}, st = Number(ji.status_id);
    const prof = job.job_type_id ? profileFor(Number(job.job_type_id), loc.work_zone_id, R.profiles) : null;
    return { plan_id: Number(pl.plan_id), location_id: Number(pl.location_id), code: loc.location_code || String(pl.location_id),
      profile_id: prof ? Number(prof.id) : 0, job_id: job.id || null, seq: Number(ji.sequence) || 0, done: st >= 3, started: st === 2,
      user: recount.has(pl.plan_id + ':' + pl.location_id) ? null : counterOf(pl) };
  }
  /** Every bin of each plan, by plan id; null where Canary7 could not be read. Recounts with the captain carry no counter: the Malpa server says when those start. */
  async function loadPlanBins(planIds, escs) {
    const recount = new Set((escs || []).filter(e => e.status === 'open').map(e => e.plan_id + ':' + e.location_id));
    const out = {};
    await Promise.all(planIds.map(id => apiGet('cycle-count/cc-plan-location', { plan_id: id, 'per-page': 200, expand: PL_EXPAND })
      .then(rows => { out[id] = (Array.isArray(rows) ? rows : []).map(pl => binOf(Object.assign({ plan_id: id }, pl), recount)); }, () => { out[id] = null; })));
    return out;
  }
  /** Who is counting among some bins: one entry per job someone has, with the bin they are on and how many are left. */
  function countersFor(bins) {
    const jobs = new Map();
    bins.filter(b => !b.done && b.user).forEach(b => { if (!jobs.has(b.job_id)) jobs.set(b.job_id, []); jobs.get(b.job_id).push(b); });
    return [...jobs.values()].map(bs => {
      const on = bs.find(b => b.started) || bs.slice().sort((a, b) => a.seq - b.seq)[0];
      return { user: on.user, current: on.code, left: bs.length };
    });
  }
  /** Open plans by profile, in the Count tab's order: each profile's plans with only that profile's bins. */
  function profileGroups(plans, planBins) {
    const order = (R.profiles || []).map(p => Number(p.id)), groups = new Map();
    const group = (pid) => { if (!groups.has(pid)) groups.set(pid, { profile_id: pid, rows: [], total: 0, done: 0, counters: new Map() }); return groups.get(pid); };
    plans.forEach(p => {
      const bins = planBins && planBins[p.id];
      if (!Array.isArray(bins)) { group(-1).rows.push({ plan: p, bins: null, counting: [] }); return; }
      const byProf = new Map();
      bins.forEach(b => { if (!byProf.has(b.profile_id)) byProf.set(b.profile_id, []); byProf.get(b.profile_id).push(b); });
      byProf.forEach((bs, pid) => {
        const g = group(pid), counting = countersFor(bs);
        g.rows.push({ plan: p, bins: bs, counting });
        g.total += bs.length; g.done += bs.filter(b => b.done).length;
        counting.forEach(c => g.counters.set(c.user.id, c.user.name));
      });
    });
    const rank = (pid) => pid === -1 ? 1e6 : pid === 0 ? 1e5 : (order.indexOf(pid) + 1 || 1e4);
    return [...groups.values()].sort((a, b) => rank(a.profile_id) - rank(b.profile_id));
  }
  function groupName(pid) { return pid === -1 ? 'Not read' : pid === 0 ? 'No profile' : profileName(pid); }
  /** "Sam  A15-B26-S302 · 7 left" per job being counted. */
  function countingHtml(list) {
    if (!list.length) return '<span class="mcc-sub">Nobody</span>';
    return list.map(c => '<div class="mcc-counting"><span class="mcc-dot"></span><b>' + esc(c.user.name) + '</b> <span class="mcc-mono mcc-sub">' +
      esc(c.current) + (c.left > 1 ? ' · ' + c.left + ' left' : '') + '</span></div>').join('');
  }
  function openPlansHtml() {
    if (S.plans === null || (S.plans.length && S.planBins === null)) return SKEL2;
    if (!S.plans.length) return '<div class="mcc-empty">No open plans made here. Canary7\'s own short-pick counts are not shown.</div>';
    return '<div class="mcc-acc inpanel">' + profileGroups(S.plans, S.planBins).map(g => {
      const open = S.planOpen.has(g.profile_id), names = [...g.counters.values()];
      let body = '';
      if (open) {
        body = '<div class="mcc-acc-body"><table class="mcc-table"><thead><tr><th class="mcc-ckcol"></th><th>Plan</th><th>Created</th><th class="mcc-num">Bins counted</th><th>Status</th><th>Assigned / counting</th><th></th></tr></thead><tbody>' +
          g.rows.map(r => { const k = r.plan.id + ':' + g.profile_id, can = g.profile_id > 0 && r.bins && r.bins.some(b => !b.done);
            return '<tr><td class="mcc-ckcol">' + (can ? '<input type="checkbox" data-act="pl-sel" data-id="' + esc(k) + '" aria-label="Select ' + esc(r.plan.plan_no) + '"' + (S.plSel.has(k) ? ' checked' : '') + '>' : '') + '</td><td class="mcc-mono">' + esc(r.plan.plan_no) + '</td><td>' + esc(dateText(r.plan.created_at)) + '</td><td class="mcc-num">' +
            (r.bins ? fmt(r.bins.filter(b => b.done).length) + ' / ' + fmt(r.bins.length) : fmt(r.plan.countedLocation) + ' / ' + fmt(r.plan.totalCcLocation)) + '</td><td>' + statusPill(r.plan.leading_status_id) + '</td>' +
            '<td>' + (r.bins ? countingHtml(r.counting) : '<span class="mcc-sub">Not read</span>') + '</td>' +
            '<td class="mcc-num">' + (Number(r.plan.leading_status_id) === 3 ? '<button class="mcc-btn sm" data-act="confirm-plan" data-id="' + r.plan.id + '">Confirm</button>' : '') + '</td></tr>'; }).join('') +
          '</tbody></table>' + (g.profile_id === 0 ? '<div class="mcc-hint" style="padding:6px 10px">These bins\' jobs match no cycle count profile, so nobody is offered them on the Count tab.</div>' : '') + '</div>';
      }
      return '<div class="mcc-acc-item"><button class="mcc-acc-head" data-act="plan-prof" data-id="' + g.profile_id + '" aria-expanded="' + open + '">' +
        '<span class="chev" aria-hidden="true">' + (open ? '▾' : '▸') + '</span><b>' + esc(groupName(g.profile_id)) + '</b>' +
        '<span class="mcc-muted">' + fmt(g.rows.length) + ' plan' + (g.rows.length === 1 ? '' : 's') + (g.profile_id === -1 ? '' : ' · ' + fmt(g.done) + ' of ' + fmt(g.total) + ' bins counted') + '</span>' +
        '<span class="mcc-spacer"></span>' + (names.length ? '<span class="mcc-counting"><span class="mcc-dot"></span><span>' + esc(names.slice(0, 3).join(', ') + (names.length > 3 ? ' +' + (names.length - 3) : '')) + '</span></span>' : '') +
        '</button>' + body + '</div>';
    }).join('') + '</div>';
  }
  /** Counts in Reconciliation Pending, one entry per bin, with the newest escalation for that bin. */
  function readyBins(counts, escs) {
    const bins = new Map();
    counts.filter(c => Number(c.status_id) === 2 && (!c.plan || /^user_initiated_/.test(c.plan.name || ''))).forEach(c => {
      const k = c.plan_id + ':' + c.location_id;
      if (!bins.has(k)) {
        const e = escs.filter(x => Number(x.plan_id) === Number(c.plan_id) && Number(x.location_id) === Number(c.location_id))
          .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0] || null;
        bins.set(k, { key: k, plan_id: c.plan_id, plan_no: (c.plan && c.plan.plan_no) || '', location_id: c.location_id,
          location_code: (c.location && c.location.location_code) || (e && e.location_code) || String(c.location_id), counts: [], esc: e });
      }
      bins.get(k).counts.push(c);
    });
    return [...bins.values()];
  }
  function readyCount() { return (S.ready || []).reduce((n, b) => n + b.counts.length, 0); }
  function itemCode(c) { return (c.item && c.item.item_code) || String(c.item_id); }
  function uomName(c) { return (c.itemUnitOfMeasure && c.itemUnitOfMeasure.unitOfMeasure && c.itemUnitOfMeasure.unitOfMeasure.name) || ''; }
  /** Whether the captain stands behind the counts in a bin. */
  function captainPill(b) {
    const e = b.esc;
    if (!e || !e.captain_user_id) return '';
    if (Number(e.resolved_by_user_id) === Number(e.captain_user_id)) return '<span class="mcc-pill ok">Confirmed by ' + esc(e.captain_name || 'the captain') + '</span>';
    return '<span class="mcc-pill">Sent to ' + esc(e.captain_name || 'the captain') + '</span>';
  }
  const SKEL2 = '<div style="padding:10px 12px"><div class="mcc-skel"></div><div class="mcc-skel"></div></div>';
  function plansView() {
    if (S.plans === null && !_plansLoading) { _plansLoading = true; loadPlans().finally(() => { _plansLoading = false; }); }
    const m = msgHtml(), ready = S.ready || [], n = readyCount(), wc = S.withCaptain || [];
    let h = '<div class="mcc-wrap wide">' + m;
    h += '<div class="mcc-panel"><div class="mcc-panel-head"><h2>Ready to reconcile</h2>' + (n ? '<span class="mcc-pill warn">' + n + ' item' + (n > 1 ? 's' : '') + '</span>' : '') +
      '<span class="mcc-spacer"></span><button class="mcc-iconbtn" data-act="plans-refresh" aria-label="Refresh">' + ICON.refresh + '</button></div>';
    if (S.ready === null) h += SKEL2;
    else if (!ready.length) h += '<div class="mcc-empty">Nothing waiting. Counts that still differ after a recount land here.</div>';
    else {
      const auto = autoBins(S.autoPct), sel = ready.filter(b => S.rcSel.has(b.key)), selItems = sel.reduce((a, b) => a + b.counts.length, 0), all = sel.length === ready.length;
      h += '<div class="mcc-autorc"><label for="mcc-autopct">Auto reconcile bins where every count is within</label><input class="mcc-inp" id="mcc-autopct" type="number" min="0" max="100" step="0.5" inputmode="decimal" data-act="auto-pct" value="' + esc(S.autoPct) + '"><span>% of the system quantity</span>' +
        '<span class="mcc-muted" id="mcc-autoprev">' + esc(autoPreviewText(auto)) + '</span><span class="mcc-spacer"></span>' +
        '<button class="mcc-btn sm" data-act="auto-run" id="mcc-autorun"' + (auto.length && !S.busy ? '' : ' disabled') + '>Auto reconcile' + (auto.length ? ' ' + auto.length : '') + '</button></div>';
      if (sel.length) h += '<div class="mcc-bulk"><b>' + sel.length + ' bin' + (sel.length > 1 ? 's' : '') + ' selected</b><span class="mcc-muted">' + selItems + ' item' + (selItems > 1 ? 's' : '') + '</span><span class="mcc-spacer"></span>' +
        '<button class="mcc-btn sm ghost" data-act="rc-clear">Clear</button><button class="mcc-btn sm primary" data-act="accept-sel"' + (S.busy ? ' disabled' : '') + '>Accept as counted</button></div>';
      h += '<div class="mcc-tablewrap"><table class="mcc-table"><thead><tr><th class="mcc-ckcol"><input type="checkbox" data-act="rc-all" aria-label="Select every bin"' + (all ? ' checked' : '') + '></th><th>Bin</th><th>Item</th><th class="mcc-num">System</th><th class="mcc-num">Counted</th></tr></thead><tbody>' +
      ready.map(b => b.counts.map((c, k) => '<tr>' + (k === 0 ? '<td class="mcc-ckcol" rowspan="' + b.counts.length + '"><input type="checkbox" data-act="rc-sel" data-id="' + esc(b.key) + '" aria-label="Select ' + esc(b.location_code) + '"' + (S.rcSel.has(b.key) ? ' checked' : '') + '></td>' +
        '<td rowspan="' + b.counts.length + '"><b class="mcc-mono">' + esc(b.location_code) + '</b><span class="mcc-sub">' + esc(b.plan_no) + '</span>' + captainPill(b) + '<div class="mcc-binacts"><button class="mcc-btn sm primary" data-act="reconcile" data-id="' + esc(b.key) + '">Reconcile</button>' +
        (captainForReady(b) ? '<button class="mcc-btn sm" data-act="send-captain" data-id="' + esc(b.key) + '">Send to ' + esc(captainForReady(b).name) + '</button>' : '') + '</div></td>' : '') +
        '<td class="mcc-mono">' + esc(itemCode(c)) + '<span class="mcc-sub">' + esc([(c.company && c.company.company_code) || '', uomName(c)].filter(Boolean).join(' · ')) + '</span></td>' +
        '<td class="mcc-num">' + fmt(inUom(c, c.on_hand_quantity_at_count)) + '</td><td class="mcc-num">' + fmt(inUom(c, c.counted_quantity)) + (c.countedUser && c.countedUser.name ? '<span class="mcc-sub">' + esc(c.countedUser.name) + '</span>' : '') + '</td></tr>').join('')).join('') +
      '</tbody></table></div>';
    }
    h += '</div><div class="mcc-panel"><div class="mcc-panel-head"><h2>With the captain</h2>' + (wc.length ? '<span class="mcc-pill">' + wc.length + '</span>' : '') + '</div>';
    if (S.ready === null) h += SKEL2;
    else if (!wc.length) h += '<div class="mcc-empty">No recounts waiting for the captain.</div>';
    else h += '<div class="mcc-tablewrap"><table class="mcc-table"><thead><tr><th>Bin</th><th>Items</th><th>Captain</th><th>Sent by</th><th>Status</th></tr></thead><tbody>' +
      wc.map(e => '<tr><td><b class="mcc-mono">' + esc(e.location_code) + '</b><span class="mcc-sub">' + esc(dateText(e.created_at)) + '</span></td><td class="mcc-mono">' + esc((e.items || []).map(i => i.item_code).join(', ')) + '</td>' +
        '<td>' + esc(e.captain_name || '') + '</td><td>' + esc(e.by_name || '') + '</td><td>' + (e.started_by_name
          ? '<span class="mcc-pill ok">Counting: ' + esc(e.started_by_name) + '</span><span class="mcc-sub">since ' + esc(timeText(e.started_at)) + '</span>'
          : '<span class="mcc-pill pick">Recount pending</span>') + '</td></tr>').join('') + '</tbody></table></div>';
    h += '</div><div class="mcc-panel"><div class="mcc-panel-head"><h2>Open plans</h2>' + (S.plans && S.plans.length ? '<span class="mcc-pill">' + S.plans.length + '</span>' : '') + '</div>';
    if (S.plSel.size) h += '<div class="mcc-bulk"><b>' + S.plSel.size + ' plan' + (S.plSel.size > 1 ? 's' : '') + ' selected</b><span class="mcc-spacer"></span>' +
      '<button class="mcc-btn sm ghost" data-act="pl-clear">Clear</button><button class="mcc-btn sm primary" data-act="pl-assign" aria-haspopup="listbox"' + (S.busy ? ' disabled' : '') + '>Assign user</button></div>';
    h += openPlansHtml();
    return h + '</div></div>';
  }
  let _plansLoading = false;
  /** Assign user on the Plans tab: the chosen plans' jobs of their job type go to one person (or nobody). */
  async function assignPlans(keys, userId) {
    S.sheet = null; S.busy = true;
    const name = userId == null ? null : userName(userId);
    say('ok', (name ? 'Assigning to ' + name : 'Clearing') + '…'); render();
    let done = 0; const held = [], bad = [];
    for (const k of keys) {
      const [planId, pid] = k.split(':');
      try { const r = await assignPlanJobs(Number(planId), userId, pid); done += r.done; held.push(...r.held); bad.push(...r.bad); }
      catch (e) { bad.push(e.message); }
    }
    audit('assign_plans', { plans: keys, user_id: userId, done, held: held.length, bad: bad.length });
    S.busy = false;
    if (bad.length) say('err', 'Not every job was assigned: ' + bad[0] + (bad.length > 1 ? ' (+' + (bad.length - 1) + ' more)' : ''));
    else say(null);
    toast((name ? fmt(done) + ' job' + (done === 1 ? '' : 's') + ' assigned to ' + name : fmt(done) + ' job' + (done === 1 ? '' : 's') + ' cleared') + (held.length ? '; ' + held.length + ' left with whoever started ' + (held.length === 1 ? 'it' : 'them') : '') + '.');
    await loadPlans();
  }

  /** Eaches -> the count's own UOM. Canary7 keeps counts in eaches but reconciles in the UOM
   *  ('units'), as its own dialog does: an Outer of 20 holding 100 eaches is 5; -100 would ask
   *  for 2,000 ("quantity not enough", A16-B23-S42, 16 Dec 2026). */
  function inUom(c, n) {
    const f = Number(c.itemUnitOfMeasure && c.itemUnitOfMeasure.factor) || 1;
    return Math.round(((Number(n) || 0) / f) * 1e6) / 1e6;
  }
  /** Canary7 keeps difference_at_count as system - counted; its own dialog offers the opposite as the change, in the UOM. */
  function suggestedAmount(c) {
    if (c.difference_at_count !== null && c.difference_at_count !== undefined && c.difference_at_count !== '' && Number.isFinite(Number(c.difference_at_count))) return -inUom(c, c.difference_at_count);
    return inUom(c, c.counted_quantity) - inUom(c, c.on_hand_quantity_at_count);
  }
  async function loadAdjLists() {
    if (R.adjTypes && R.reasons) return;
    const [types, reasons] = await Promise.all([
      apiGet('configuration/adjustment-type', { adjustment_class: 1, 'per-page': 100, fields: 'id,name,adjustment_class,status' }),
      apiGet('configuration/reason', { 'per-page': 100, fields: 'id,reason_code,reason_class_id,status' })
    ]);
    R.adjTypes = (Array.isArray(types) ? types : []).filter(x => Number(x.adjustment_class) === 1 && Number(x.status) !== 0);
    R.reasons = (Array.isArray(reasons) ? reasons : []).filter(x => Number(x.reason_class_id) === 1 && Number(x.status) !== 0).sort((a, b) => natCmp(a.reason_code, b.reason_code));
  }
  function needsReason(counts) { return (counts || []).some(c => c.company && Number(c.company.adjustment_reason_class) === 1); }
  async function readBinCounts(b) {
    const rows = await apiGet('cycle-count/cc-plan-count', { plan_id: b.plan_id, 'per-page': 200, expand: COUNT_EXPAND });
    return (Array.isArray(rows) ? rows : []).filter(c => Number(c.location_id) === Number(b.location_id) && Number(c.status_id) === 2);
  }
  async function openReconcile(key) {
    const b = (S.ready || []).find(x => x.key === key); if (!b) return;
    const sh = { kind: 'reconcile', b, counts: null, rows: {}, comment: ADJ_COMMENT, typeId: null, reasonId: null };
    S.sheet = sh; render();
    try {
      const [counts] = await Promise.all([readBinCounts(b), loadAdjLists()]);
      sh.counts = counts;
      counts.forEach(c => { const a = suggestedAmount(c); sh.rows[c.id] = { mode: a ? 'adjust' : 'none', amount: String(a) }; });
      const ty = R.adjTypes.find(x => x.name === ADJ_TYPE_NAME) || R.adjTypes[0], rs = R.reasons.find(x => x.reason_code === ADJ_REASON_NAME);
      sh.typeId = ty ? ty.id : null; sh.reasonId = rs ? rs.id : null;
    } catch (err) { sh.error = err.message; }
    if (S.sheet === sh) render();
  }
  /** Check every row before anything is sent. Returns an error sentence, or ''. */
  function reconcileProblem(sh) {
    for (const c of sh.counts) {
      const r = sh.rows[c.id];
      if (r.mode !== 'adjust') continue;
      const v = String(r.amount).trim(), n = Number(v);
      if (v === '' || !Number.isFinite(n)) return 'Enter the change for ' + itemCode(c) + ', or choose No adjustment.';
      if (!Number.isInteger(n) && !Number(c.itemUnitOfMeasure && c.itemUnitOfMeasure.allow_partial_units)) return itemCode(c) + ' is counted in whole ' + (uomName(c) || 'units') + '.';
      if (inUom(c, c.on_hand_quantity_at_count) + n < 0) return 'That would leave less than 0 of ' + itemCode(c) + '.';
    }
    const adj = sh.counts.some(c => sh.rows[c.id].mode === 'adjust' && Number(sh.rows[c.id].amount) !== 0);
    if (adj && !sh.typeId) return 'Choose an adjustment type.';
    if (adj && needsReason(sh.counts) && !sh.reasonId) return 'Choose a reason.';
    return '';
  }
  /** Send one count's decision to Canary7: adjust by n, no adjustment, or delete the count. */
  async function postCount(c, mode, n, typeId, reasonId, comment) {
    const inv = c.inventory || {};
    if (mode === 'adjust') {
      return apiPost('cycle-count/cc-plan-count/reconcile', {
        inventory_id: c.inventory_id, item_id: c.item_id, location_id: c.location_id, item_unit_of_measure_id: c.item_unit_of_measure_id,
        adjustment_type_id: Number(typeId), inventory_status: inv.inventory_status || 'available',
        batch_no: inv.batch_id !== undefined ? inv.batch_id : null, license_plate_no: inv.license_plate_no || null,
        id: c.id, new_on_hand_quantity: n, quantity_entry_mode: 'units', reason_id: reasonId ? Number(reasonId) : null, comment: comment || ADJ_COMMENT
      });
    }
    if (mode === 'none') return apiPost('cycle-count/cc-plan-count/no-adjustment', { inventory_id: c.inventory_id, new_on_hand_quantity: 0, id: c.id, quantity_entry_mode: 'units' });
    if (mode === 'delete') return api('DELETE', 'cycle-count/cc-plan-count/delete-count', { cc_plan_count_id: c.id });
  }
  /**
   * Accept bins as counted: every count waiting in each bin is reconciled with the change Canary7
   * offers (a change of 0 is No adjustment), type Adjustment, reason Cycle Count. Bin by bin, read
   * back; the first failure stops it (err.done says how many bins went through). Plans with nothing
   * left are confirmed. Returns { done, finished }.
   */
  async function acceptBins(bins, why, onProgress) {
    await loadAdjLists();
    const ty = R.adjTypes.find(x => x.name === ADJ_TYPE_NAME) || R.adjTypes[0], rs = R.reasons.find(x => x.reason_code === ADJ_REASON_NAME);
    const done = [], plans = new Set(), finished = [];
    const confirmAll = async () => { for (const p of plans) { const f = await confirmIfDone(p); if (f) finished.push(f); } };
    try {
      if (!ty) throw new Error('Canary7 offers no adjustment type.');
      for (const b of bins) {
        const counts = await readBinCounts(b);
        if (!counts.length) continue;
        const sent = [];
        for (const c of counts) {
          const n = suggestedAmount(c);
          if (n && needsReason([c]) && !rs) throw new Error(itemCode(c) + ' needs a reason and Canary7 has no "' + ADJ_REASON_NAME + '" reason.');
          await postCount(c, n ? 'adjust' : 'none', n, ty.id, rs ? rs.id : null, ADJ_COMMENT + ' - ' + why);
          sent.push([c.id, n ? 'adjust' : 'none', n]);
        }
        const ids = new Set(counts.map(c => c.id));
        if ((await readBinCounts(b)).some(c => ids.has(c.id))) throw new Error('Canary7 answered, but counts in ' + b.location_code + ' are still waiting. Check ' + (b.plan_no || 'the plan') + ' in Canary7.');
        if (b.esc && b.esc.status !== 'closed') await resolveEscalation(b.esc.id, 'reconciled');
        audit('reconcile', { plan_id: b.plan_id, location: b.location_code, counts: sent, type: ty.id, reason: rs ? rs.id : null, accepted: why });
        done.push(b); plans.add(b.plan_id);
        if (onProgress) onProgress(done.length);
      }
    } catch (e) { await confirmAll().catch(() => null); e.done = done; throw e; }
    await confirmAll();
    return { done, finished };
  }
  /** Within pct% of the system quantity, both ways. A system quantity of 0 never is. */
  function withinPct(c, pct) {
    const sys = Number(c.on_hand_quantity_at_count) || 0, cnt = Number(c.counted_quantity) || 0;
    return sys > 0 && Math.abs(cnt - sys) / sys * 100 <= Number(pct) + 1e-9;
  }
  function autoBins(pct) { return Number(pct) > 0 ? (S.ready || []).filter(b => b.counts.length && b.counts.every(c => withinPct(c, pct))) : []; }
  function autoPreviewText(list) {
    const items = list.reduce((a, b) => a + b.counts.length, 0);
    return list.length ? list.length + ' bin' + (list.length > 1 ? 's' : '') + ' · ' + items + ' item' + (items > 1 ? 's' : '') : 'No bins within that';
  }
  function openAccept(keys, why) {
    const bins = (S.ready || []).filter(b => keys.includes(b.key));
    if (!bins.length || S.busy) return;
    S.sheet = { kind: 'accept', keys: bins.map(b => b.key), why };
    render();
  }
  async function doAccept() {
    const sh = S.sheet; if (!sh || sh.busy) return;
    const bins = (S.ready || []).filter(b => sh.keys.includes(b.key));
    sh.busy = true; sh.progress = 0; sh.error = null; render();
    try {
      const res = await acceptBins(bins, sh.why, (n) => { sh.progress = n; if (S.sheet === sh) render(); });
      S.sheet = null; S.rcSel.clear();
      toast(res.done.length + ' bin' + (res.done.length === 1 ? '' : 's') + ' accepted as counted; stock is updated.' + (res.finished.length ? ' ' + res.finished.join(', ') + ' finished.' : ''));
    } catch (e) {
      sh.busy = false;
      sh.error = ((e.done || []).length ? e.done.length + ' of ' + bins.length + ' bins done. ' : '') + e.message;
      (e.done || []).forEach(b => { S.rcSel.delete(b.key); sh.keys = sh.keys.filter(k => k !== b.key); });
    }
    loadPlans();
  }
  async function doReconcile() {
    const sh = S.sheet; if (!sh || !sh.counts || !sh.counts.length || sh.busy) return;
    const bad = reconcileProblem(sh);
    if (bad) { sh.error = bad; render(); return; }
    sh.busy = true; sh.error = null; render();
    const done = [];
    try {
      for (const c of sh.counts) {
        const r = sh.rows[c.id], n = Number(r.amount);
        const mode = r.mode === 'adjust' && n === 0 ? 'none' : r.mode;
        await postCount(c, mode, n, sh.typeId, sh.reasonId, sh.comment);
        done.push([c.id, mode, mode === 'adjust' ? n : 0]);
      }
      const left = await readBinCounts(sh.b);
      const ids = new Set(sh.counts.map(c => c.id));
      if (left.some(c => ids.has(c.id))) throw new Error('Canary7 answered, but some counts are still waiting. Check ' + (sh.b.plan_no || 'the plan') + ' in Canary7.');
      if (sh.b.esc && sh.b.esc.status !== 'closed') await resolveEscalation(sh.b.esc.id, 'reconciled');
      audit('reconcile', { plan_id: sh.b.plan_id, location: sh.b.location_code, counts: done, type: sh.typeId, reason: sh.reasonId });
      const fin = await confirmIfDone(sh.b.plan_id);
      S.sheet = null;
      toast(fin ? sh.b.location_code + ' done. ' + fin + ' is finished and stock is updated.' : sh.b.location_code + ' done. The plan finishes once its other bins are done.');
      loadPlans();
    } catch (err) {
      sh.busy = false;
      sh.error = (done.length ? done.length + ' of ' + sh.counts.length + ' done. ' : '') + err.message;
      if (done.length) {
        // Show only what is still waiting, so pressing Apply again cannot send a count twice.
        try { const keep = new Set((await readBinCounts(sh.b)).map(c => c.id)); sh.counts = sh.counts.filter(c => keep.has(c.id)); } catch (_) {}
      }
      render();
    }
  }
  /** Confirm a plan once Canary7 has nothing left in it to count or reconcile. Returns its plan number, or ''. */
  async function confirmIfDone(planId) {
    if (!planId) return '';
    try {
      const p = await apiGet('cycle-count/cc-plan/view', { id: planId, fields: 'id,plan_no,leading_status_id' });
      if (!p || Number(p.leading_status_id) !== 3) return '';
      await apiGet('cycle-count/cc-plan/confirm-plan', { plan_id: planId });
      audit('confirm_plan', { plan_id: planId, auto: true });
      return p.plan_no || 'The plan';
    } catch (e) { console.warn(TAG, 'plan not confirmed by itself', planId, e.message); return ''; }
  }
  /**
   * Send a bin that is waiting to be reconciled back for a recount by the captain: Canary7's recount
   * deletes each count and makes a new count job for the bin, which goes to the captain and onto
   * their recount list.
   */
  async function sendToCaptain(key) {
    const b = (S.ready || []).find(x => x.key === key), cap = b && captainForReady(b);
    S.sheet = null;
    if (!b || !cap) { render(); return; }
    S.busy = true; say('ok', 'Sending ' + b.location_code + ' to ' + cap.name + '…'); render();
    try {
      const counts = await readBinCounts(b);
      if (!counts.length) throw new Error('Nothing is waiting in ' + b.location_code + ' any more.');
      for (const c of counts) await apiGet('cycle-count/cc-plan-count/recount', { cc_plan_count_id: c.id, plan_id: b.plan_id, location_id: b.location_id });
      const pls = await apiGet('cycle-count/cc-plan-location', { plan_id: b.plan_id, 'per-page': 200 });
      const pl = (Array.isArray(pls) ? pls : []).find(x => Number(x.location_id) === Number(b.location_id));
      if (!pl || !pl.job_instruction_id) throw new Error('The counts were cleared, but Canary7 made no recount job. Find ' + b.location_code + ' in ' + (b.plan_no || 'the plan') + ' in Canary7.');
      const ji = await apiGet('job/job-instruction/view', { id: pl.job_instruction_id, fields: 'id,job_id,status_id' });
      const job = await apiGet('job/job/view', { id: ji.job_id, fields: 'id,job_type_id' });
      await apiGet('job/job/assign-job', { job_id: job.id, user_id: cap.user_id });
      await loadProfiles().catch(() => null);
      const loc = counts[0].location || {}, prof = profileFor(Number(job.job_type_id), loc.work_zone_id, R.profiles);
      if (b.esc && b.esc.status !== 'closed') await proxyPost('/cyclecount/escalations/resolve', { id: b.esc.id, outcome: 'cancelled', note: 'Sent back to the captain: recount job ' + job.id });
      const r = await proxyPost('/cyclecount/escalations', {
        plan_id: b.plan_id, job_id: job.id, job_instruction_id: ji.id, profile_id: prof ? prof.id : null, location_id: b.location_id, location_code: b.location_code,
        items: counts.map(c => { const f = Number(c.itemUnitOfMeasure && c.itemUnitOfMeasure.factor) || 1;
          return { inventory_id: c.inventory_id, item_id: c.item_id, item_code: itemCode(c), item_unit_of_measure_id: c.item_unit_of_measure_id, uom: uomName(c), factor: f, found: false,
            stock: (Number(c.on_hand_quantity_at_count) || 0) / f, counts: [(Number(c.counted_quantity) || 0) / f] }; }),
        captain_user_id: cap.user_id, captain_name: cap.name
      });
      audit('send_to_captain', { plan_id: b.plan_id, location: b.location_code, job_id: job.id, captain: cap.user_id, counts: counts.map(c => c.id) });
      if (!r.ok) throw new Error('The recount is in Canary7 for ' + cap.name + ' (job ' + job.id + '), but the Malpa server did not record it, so it will not show on their list.');
      say(null);
      toast(b.location_code + ' sent to ' + cap.name + ' for a recount' + (prof ? ' (' + profileName(prof.id) + ').' : '.'));
    } catch (e) { say('err', 'Not sent: ' + e.message); }
    S.busy = false;
    loadPlans();
  }
  async function confirmPlan(id) {
    S.sheet = null; render();
    try {
      await apiGet('cycle-count/cc-plan/confirm-plan', { plan_id: id });
      audit('confirm_plan', { plan_id: id });
      toast('Plan confirmed. Stock is updated.');
    } catch (e) { say('err', 'Not confirmed: ' + e.message); }
    loadPlans();
  }
  async function loadUsers() {
    if (R.users) return R.users;
    const rows = await apiGet('configuration/user', { status: 1, 'per-page': 400, fields: 'id,name,username,status' });
    R.users = (Array.isArray(rows) ? rows : []).sort((a, b) => natCmp(a.name, b.name));
    return R.users;
  }
  /* The Captain tab edits a copy; Save sends the whole list, as a recipe is saved. */
  function capDraftFrom(list) {
    return list.map(c => ({ id: String(c.user_id), user_id: c.user_id, name: c.name, blocks: clone(capRules(c)).map(b => Object.assign({ open: 0, close: 0, join: 'AND' }, b, { id: b.id || uid() })) }));
  }
  function syncCapDraft() { if (!S.capDirty && S.capFrom !== R.state) { S.capDraft = capDraftFrom(captainsList()); S.capFrom = R.state; _capMemo = null; } }
  function curCaptain() { const d = S.capDraft || []; return d.find(c => c.id === S.capId) || d[0] || null; }
  function capsBalanced() { return (S.capDraft || []).every(c => bracketState(c.blocks).ok); }
  /** How the stock list splits between the captains: bins and aisles each would get (any record in the bin matching). */
  let _capMemo = null;
  function capCoverage(caps) {
    if (!R.universe) return null;
    if (_capMemo && _capMemo.u === R.universe && _capMemo.d === caps) return _capMemo.v;
    const byLoc = new Map();
    R.universe.forEach(r => { if (r.empty) return; if (!byLoc.has(r.loc)) byLoc.set(r.loc, []); byLoc.get(r.loc).push(r); });
    const tests = caps.map(c => ({ c, all: isCatchAll(c), fn: capTester(c) })), rest = tests.find(x => x.all);
    const v = { bins: {}, aisles: {}, none: 0, total: byLoc.size };
    byLoc.forEach(rows => {
      const hit = tests.find(x => !x.all && x.fn(rows)) || rest;
      if (!hit) { v.none++; return; }
      v.bins[hit.c.id] = (v.bins[hit.c.id] || 0) + 1;
      (v.aisles[hit.c.id] = v.aisles[hit.c.id] || new Set()).add(rows[0].aisle);
    });
    _capMemo = { u: R.universe, d: caps, v };
    return v;
  }
  function captainView() {
    const m = msgHtml(), st = R.state;
    let h = '<div class="mcc-wrap wide">' + m;
    if (R.stateErr) return h + '<div class="mcc-callout err">' + esc(R.stateErr) + '</div></div>';
    if (!st) return h + '<div class="mcc-skel"></div></div>';
    syncCapDraft();
    const caps = S.capDraft || [], cur = curCaptain(), cov = capCoverage(caps);
    h += '<div class="mcc-panel">';
    if (S.capDirty) h += '<div class="mcc-editbar"><span>Unsaved changes</span><span class="mcc-spacer"></span>' +
      '<button class="mcc-btn sm ghost" data-act="cap-discard">Discard</button>' +
      '<button class="mcc-btn sm primary" data-act="cap-save"' + (capsBalanced() && !S.capSaving ? '' : ' disabled') + '>Save</button></div>';
    h += '<div class="mcc-panel-head"><h2>Cycle count captains</h2>' + (caps.length ? '<span class="mcc-pill">' + caps.length + '</span>' : '') + '<span class="mcc-spacer"></span>' +
      '<button class="mcc-btn sm" data-act="captain-pick">' + ICON.plus + ' Add captain</button></div>';
    h += '<p class="mcc-hint" style="padding:10px 12px 0;margin:0">Each captain gets the recounts in the bins their conditions match, built the same way as a recipe step. Captains are checked from the top (drag to reorder); a captain with no conditions takes every bin nobody else matches. Whoever counted a bin never gets its recount.</p>';
    if (!caps.length) return h + '<div class="mcc-empty">No captains yet. Without one, counts that differ go straight to Ready to reconcile.</div></div></div>';
    if (!caps.some(isCatchAll)) h += '<div class="mcc-callout" style="margin:10px 12px 0">Nobody takes the rest: a bin no captain matches goes straight to Ready to reconcile' + (cov && cov.none ? ' (' + fmt(cov.none) + ' of ' + fmt(cov.total) + ' bins with stock)' : '') + '.</div>';
    h += '<div class="mcc-rgrid" style="padding:12px"><div>' + capListHtml(caps, cov) + '</div><div class="mcc-panel">' + (cur ? capBuilderHtml(cur, cov) : '') + '</div></div>';
    return h + '</div></div>';
  }
  function capMeta(c, caps) {
    if (!isCatchAll(c)) return c.blocks.filter(complete).map(blockSummary).join(' · ');
    const first = caps.find(isCatchAll);
    return first === c ? 'Every bin nobody else takes' : 'Nothing: ' + first.name + ' takes every other bin';
  }
  function capListHtml(caps, cov) {
    const cur = curCaptain();
    return '<ol class="mcc-stepl" data-sortable="caps">' + caps.map((c, i) => {
      const n = cov ? cov.bins[c.id] || 0 : null, ok = bracketState(c.blocks).ok;
      return '<li class="mcc-step" data-item="' + c.id + '" data-act="cap" data-id="' + c.id + '" aria-current="' + (c === cur) + '">' +
        '<span class="mcc-grip" data-grip title="Drag to move">' + ICON.grip + '</span><span class="seq">' + (i + 1) + '</span>' +
        '<span class="nm"><b>' + esc(c.name) + '</b><span>' + esc(capMeta(c, caps)) + '</span></span>' +
        (n === null ? '' : '<span class="got' + (n && ok ? '' : ' none') + '" title="Bins with stock this captain would get"><b>' + (ok ? fmt(n) : '!') + '</b></span>') + '</li>';
    }).join('') + '</ol>';
  }
  function capBuilderHtml(c, cov) {
    const bs = bracketState(c.blocks), rules = rulesHtml(c.blocks, bs);
    let pvh;
    if (!R.universe) pvh = R.universeErr ? '<div class="mcc-callout err">' + esc(R.universeErr) + '</div><div><button class="mcc-btn sm" data-act="universe">Try again</button></div>'
      : '<div class="mcc-skel"></div><div class="mcc-hint">Reading the stock list…</div>';
    else if (!bs.ok) pvh = '<span class="mcc-hint">Fix the brackets to see what ' + esc(c.name) + ' gets.</span>';
    else {
      const n = cov.bins[c.id] || 0, aisles = Array.from(cov.aisles[c.id] || []).filter(Boolean).sort(natCmp);
      pvh = '<div class="mcc-pvline"><span class="mcc-pvn">' + fmt(n) + '</span> of ' + fmt(cov.total) + ' bins with stock</div>' +
        (aisles.length ? '<div class="mcc-hint">Aisles ' + esc(aisles.slice(0, 24).join(', ')) + (aisles.length > 24 ? ' +' + (aisles.length - 24) : '') + '</div>' : '') +
        '<div class="mcc-hint">A bin counts here when any item in it matches; a recount goes by the items that differ.</div>';
    }
    return '<div class="mcc-bhead"><b style="flex:1;font-size:var(--t-lg)">' + esc(c.name) + '</b>' +
      '<button class="mcc-iconbtn" data-act="cap-menu" aria-label="Captain options" aria-haspopup="menu">' + ICON.dots + '</button></div>' +
      '<div class="mcc-builder"><div class="mcc-sect"><div class="mcc-eyebrow">Recounts in bins where</div>' +
      (bs.ok ? '' : '<div class="mcc-warnbar">' + (bs.neg ? 'A closing bracket comes before its opening bracket.' : bs.open + ' opening bracket' + (bs.open > 1 ? 's are' : ' is') + ' not closed.') + ' This captain gets nothing until they match.</div>') +
      '<div class="mcc-blocks" data-sortable="blocks">' + (rules || '<div class="mcc-hint">No conditions: every bin nobody else takes.</div>') + '</div>' +
      '<div><button class="mcc-btn sm ghost" data-act="add-block" aria-haspopup="menu">' + ICON.plus + ' Add condition</button></div></div>' +
      '<div class="mcc-sect"><div class="mcc-eyebrow">Gets</div>' + pvh + '</div></div>';
  }
  /** Save the whole list. aisles and clients go too, for handhelds still on 1.7.0 ("is" conditions only). */
  async function saveCaptainsDraft() {
    const d = S.capDraft || [];
    if (!capsBalanced() || S.capSaving) return;
    const coName = (v) => { const o = optsOf('co', 'coCode').find(x => String(x.v) === String(v)); const c = (R.companies || []).find(x => String(x.id) === String(v)); return o ? o.l : c ? c.company_code : String(v); };
    const captains = d.map(c => {
      const live = liveBlocks(c.blocks), any = (f) => Array.from(new Set([].concat(...live.filter(b => b.field === f && b.op === 'is any of').map(b => b.value.map(String)))));
      return { user_id: c.user_id, name: c.name, rules: c.blocks, aisles: any('aisle'), clients: any('client').map(v => ({ company_id: Number(v), company_code: coName(v) })) };
    });
    S.capSaving = true; render();
    const r = await proxyPost('/cyclecount/captains', { captains });
    S.capSaving = false;
    if (!r.ok) { say('err', 'Not saved: ' + proxyError(r)); render(); return false; }
    R.state = Object.assign({}, R.state, r.body); R.stateAt = Date.now();
    S.capDirty = false; S.capFrom = null; say(null);
    toast('Captains saved.'); render(); return true;
  }
  function discardCaptains() { S.capDirty = false; S.capFrom = null; say(null); render(); }
  function setCaptain(u) {
    S.sheet = null; syncCapDraft();
    if (!S.capDraft.some(c => Number(c.user_id) === Number(u.id))) { S.capDraft.push({ id: String(u.id), user_id: u.id, name: u.name, blocks: [] }); S.capDirty = true; _capMemo = null; }
    S.capId = String(u.id); render();
  }
  function removeCaptain(userId) {
    syncCapDraft();
    S.capDraft = S.capDraft.filter(c => Number(c.user_id) !== Number(userId)); S.capDirty = true; _capMemo = null;
    if (S.capId === String(userId)) S.capId = S.capDraft[0] ? S.capDraft[0].id : null;
    render();
  }
  function capMenu(anchor) {
    const c = curCaptain(); if (!c) return;
    const caps = S.capDraft, i = caps.indexOf(c);
    openMenu(anchor, [
      { label: 'Move up', disabled: i < 1, fn: () => { caps.splice(i, 1); caps.splice(i - 1, 0, c); } },
      { label: 'Move down', disabled: i >= caps.length - 1, fn: () => { caps.splice(i, 1); caps.splice(i + 1, 0, c); } },
      '-',
      { label: 'Remove as captain', danger: true, fn: () => { removeCaptain(c.user_id); } }
    ], it => edit(it.fn));
  }

  async function loadCompanies() {
    if (R.companies) return R.companies;
    const rows = await apiGet('configuration/company', { 'per-page': 400, fields: 'id,company_code,description,status' });
    R.companies = (Array.isArray(rows) ? rows : []).filter(c => Number(c.status) !== 0).sort((a, b) => natCmp(a.company_code, b.company_code));
    return R.companies;
  }
  function clientRecord(companyId) { return ((R.state && R.state.clients) || []).find(c => Number(c.company_id) === Number(companyId)) || null; }
  function clientsView() {
    const m = msgHtml();
    let h = '<div class="mcc-wrap">' + m;
    if (R.stateErr) h += '<div class="mcc-callout err">' + esc(R.stateErr) + '</div>';
    h += '<input class="mcc-inp" id="mcc-clientq" placeholder="Search clients" aria-label="Search clients" value="' + esc(S.clientQ) + '">';
    if (!R.companies) return h + '<div class="mcc-skel"></div><div class="mcc-skel"></div></div>';
    const t = (S.clientQ || '').trim().toLowerCase();
    const list = R.companies.filter(c => !t || String(c.company_code).toLowerCase().includes(t) || String(c.description || '').toLowerCase().includes(t));
    h += '<div class="mcc-panel"><div class="mcc-tablewrap"><table class="mcc-table"><thead><tr><th>Client</th><th>Status</th><th></th></tr></thead><tbody>' +
      list.map(c => {
        const rec = clientRecord(c.id), on = rec && Number(rec.counted);
        return '<tr><td><b class="mcc-mono">' + esc(c.company_code) + '</b><span class="mcc-sub">' + esc(c.description || '') + '</span></td><td>' +
          (on ? '<span class="mcc-pill ok">Fully counted ' + esc(dateText(rec.counted_at)) + '</span><span class="mcc-sub">by ' + esc(rec.by_name || '') + '</span>' : '<span class="mcc-pill">Not declared</span>') +
          '</td><td class="mcc-num">' + (on ? '<button class="mcc-iconbtn" data-act="client-menu" data-id="' + c.id + '" aria-label="Options for ' + esc(c.company_code) + '">' + ICON.dots + '</button>'
            : '<button class="mcc-btn sm" data-act="client-declare" data-id="' + c.id + '">Declare fully counted</button>') + '</td></tr>';
      }).join('') + '</tbody></table></div></div>';
    return h + '</div>';
  }
  async function setClient(c, counted) {
    S.sheet = null; render();
    const r = await proxyPost('/cyclecount/client', { company_id: c.id, company_code: c.company_code, counted });
    if (!r.ok) { say('err', proxyError(r)); render(); return; }
    R.state = Object.assign({}, R.state, r.body); R.stateAt = Date.now(); Guard.clients = null;
    toast(counted ? c.company_code + ' is fully counted.' : c.company_code + ' is no longer marked fully counted.');
    render();
  }

  // ---------------------------------------------------------------------------
  // 14. MODALS
  // ---------------------------------------------------------------------------
  /** Create counts: Bins per plan, and per job type whether to make it and who gets its jobs. */
  function runModal(sh) {
    const pv = preview(), parts = pv ? planParts(pv, S.planSize, sh.skip) : [], bins = parts.reduce((a, p) => a + p.ids.length, 0);
    const all = pv ? planParts(pv, S.planSize, null) : [], types = [];
    all.forEach(p => { let x = types.find(y => y.pid === p.profileId); if (!x) types.push(x = { pid: p.profileId, bins: 0, plans: 0 }); x.bins += p.ids.length; x.plans++; });
    const who = (pid) => (sh.assign[pid] || []).map(userName);
    const rows = types.map(x => { const on = !sh.skip.has(x.pid), w = who(x.pid);
      return '<tr><td class="mcc-ckcol"><input type="checkbox" data-act="run-skip" data-id="' + esc(x.pid) + '" aria-label="Create ' + esc(profileName(x.pid)) + ' counts"' + (on ? ' checked' : '') + '></td>' +
        '<td>' + esc(profileName(x.pid)) + '</td><td class="mcc-num">' + fmt(x.bins) + '</td><td class="mcc-num">' + fmt(x.plans) + '</td>' +
        '<td><button class="mcc-tok val' + (w.length ? '' : ' empty') + '" data-act="run-assign" data-id="' + esc(x.pid) + '" aria-haspopup="listbox"' + (on ? '' : ' disabled') + '>' +
        esc(w.length ? (w.length > 2 ? w.slice(0, 2).join(', ') + ' +' + (w.length - 2) : w.join(', ')) : 'Nobody') + '</button></td></tr>'; }).join('');
    return modal('Create ' + fmt(bins) + ' counts?',
      '<p>Canary7 gets ' + fmt(parts.length) + ' new plan' + (parts.length === 1 ? '' : 's') + ', one job type each, with one count job per bin. They show on the handhelds straight away.</p>' +
      '<div class="mcc-planrow"><label for="mcc-plansize">Bins per plan</label><input class="mcc-inp" id="mcc-plansize" type="number" min="1" max="' + PLAN_CHUNK + '" step="1" inputmode="numeric" data-act="plan-size" value="' + esc(S.planSize) + '"><span class="mcc-muted">up to ' + PLAN_CHUNK + '</span></div>' +
      '<div class="mcc-tablewrap mcc-runtypes"><table class="mcc-table"><thead><tr><th class="mcc-ckcol"></th><th>Job type</th><th class="mcc-num">Bins</th><th class="mcc-num">Plans</th><th>Assign to</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<p class="mcc-hint">With more than one person on a job type, its plans are shared out in turn. Jobs nobody is given wait for whoever starts them; you can assign them later on the Plans tab.</p>' +
      (pv && pv.unreachable ? '<div class="mcc-callout">' + fmt(pv.unreachable) + ' bins with no profile are left out.</div>' : ''),
      CANCEL + '<button class="mcc-btn primary" data-act="run-yes"' + (parts.length ? '' : ' disabled') + '>Create counts</button>');
  }
  function modal(title, body, foot) {
    return '<div class="mcc-scrim" data-act="sheet-close"></div><div class="mcc-modal" role="dialog" aria-modal="true" aria-labelledby="mcc-mt"><div class="mb"><h3 id="mcc-mt">' + title + '</h3>' + body + '</div><div class="mf">' + foot + '</div></div>';
  }
  const CANCEL = '<button class="mcc-btn" data-act="sheet-close">Cancel</button>';
  function renderLayer() {
    const el = document.getElementById('mcc-layer'); if (!el) return;
    const sh = S.sheet;
    if (!sh) { el.innerHTML = ''; return; }
    let h = '';
    if (sh.kind === 'leave') h = modal('Leave this bin?', '<p>Counts already entered stay in Canary7. The bin goes back to the list for someone else.</p>', CANCEL + '<button class="mcc-btn primary" data-act="leave-yes">Leave bin</button>');
    else if (sh.kind === 'run') h = runModal(sh); else if (sh.kind === 'rename') h = modal('Rename recipe', '<input class="mcc-inp" id="mcc-rename" value="' + esc(sh.value) + '" aria-label="Recipe name">', CANCEL + '<button class="mcc-btn primary" data-act="rename-yes">Rename</button>');
    else if (sh.kind === 'delrecipe') h = modal('Delete ' + esc(S.draft.name) + '?', '<p>The recipe goes for everyone. Counts it already created stay in Canary7.</p>', CANCEL + '<button class="mcc-btn danger solid" data-act="delrecipe-yes">Delete recipe</button>');
    else if (sh.kind === 'captain') {
      const list = userFilter(R.users, S.userQ);
      h = modal('Add a captain', '<input class="mcc-inp" id="mcc-userq" placeholder="Search people" aria-label="Search people" value="' + esc(S.userQ) + '">' +
        (R.users ? '<div class="mcc-plist" id="mcc-userlist">' + userListHtml(list) + '</div>' : '<div class="mcc-skel"></div>'), CANCEL);
    } else if (sh.kind === 'client') h = modal('Declare ' + esc(sh.c.company_code) + ' fully counted?', '<p>From now on, anyone adjusting ' + esc(sh.c.company_code) + ' stock is warned that it was fully counted on ' + esc(dateText(Date.now())) + ' before they go ahead.</p>', CANCEL + '<button class="mcc-btn primary" data-act="client-yes">Declare fully counted</button>');
    else if (sh.kind === 'client-clear') h = modal('Clear fully counted for ' + esc(sh.c.company_code) + '?', '<p>Adjustments to ' + esc(sh.c.company_code) + ' stock stop showing the warning.</p>', CANCEL + '<button class="mcc-btn danger solid" data-act="client-clear-yes">Clear</button>');
    else if (sh.kind === 'accept') {
      const bins = (S.ready || []).filter(b => sh.keys.includes(b.key)), items = bins.reduce((a, b) => a + b.counts.length, 0);
      const line = (c) => { const n = suggestedAmount(c); return esc(itemCode(c)) + ' <b>' + (n > 0 ? '+' : '') + fmt(n) + '</b>'; };
      h = modal('Accept ' + bins.length + ' bin' + (bins.length === 1 ? '' : 's') + ' as counted?',
        '<p>Stock in Canary7 becomes what was counted for ' + items + ' item' + (items === 1 ? '' : 's') + ': type ' + esc(ADJ_TYPE_NAME) + ', reason ' + esc(ADJ_REASON_NAME) + '. This cannot be undone.</p>' +
        (sh.why !== 'accepted as counted' ? '<p class="mcc-hint">' + esc(sh.why.charAt(0).toUpperCase() + sh.why.slice(1)) + '.</p>' : '') +
        '<div class="mcc-acclist">' + bins.map(b => '<div><b class="mcc-mono">' + esc(b.location_code) + '</b> <span class="mcc-muted">' + esc(b.plan_no) + '</span> · ' + b.counts.map(line).join(' · ') + '</div>').join('') + '</div>' +
        (sh.busy ? '<p class="mcc-hint">Updating ' + (sh.progress + 1 > bins.length ? bins.length : sh.progress + 1) + ' of ' + bins.length + '…</p>' : '') +
        (sh.error ? '<div class="mcc-callout err">' + esc(sh.error) + '</div>' : ''),
        (sh.busy ? '' : CANCEL) + '<button class="mcc-btn primary" data-act="accept-yes"' + (sh.busy || !bins.length ? ' disabled' : '') + '>Accept and update stock</button>');
    }
    else if (sh.kind === 'send-captain') {
      const b = (S.ready || []).find(x => x.key === sh.id), cap = b && captainForReady(b), n = b ? b.counts.length : 0;
      h = modal('Send ' + esc(b ? b.location_code : '') + ' to ' + esc(cap ? cap.name : 'the captain') + '?',
        '<p>The ' + (n === 1 ? 'count is' : n + ' counts are') + ' deleted in Canary7 and a new count job for the bin goes to ' + esc(cap ? cap.name : 'the captain') + '. Stock does not change.</p>' +
        '<p class="mcc-hint">It shows under With the captain until the recount is done.</p>',
        CANCEL + '<button class="mcc-btn primary" data-act="send-captain-yes">Send for recount</button>');
    }
    else if (sh.kind === 'assign-plans') {
      const rows = sh.keys.map(k => { const [planId, pid] = k.split(':'), p = (S.plans || []).find(x => String(x.id) === planId); return '<li><span class="mcc-mono">' + esc(p ? p.plan_no : planId) + '</span> · ' + esc(profileName(pid)) + '</li>'; }).join('');
      h = modal(sh.userId == null ? 'Clear who has ' + sh.keys.length + ' plan' + (sh.keys.length > 1 ? 's' : '') + '?' : 'Assign ' + sh.keys.length + ' plan' + (sh.keys.length > 1 ? 's' : '') + ' to ' + esc(userName(sh.userId)) + '?',
        '<ul>' + rows + '</ul><p>' + (sh.userId == null ? 'Their count jobs go back to anyone who starts them.' : 'Their count jobs go to ' + esc(userName(sh.userId)) + ' in Canary7 now.') + ' A job someone has started stays with them.</p>',
        CANCEL + '<button class="mcc-btn primary" data-act="assign-plans-yes">' + (sh.userId == null ? 'Clear' : 'Assign') + '</button>');
    }
    else if (sh.kind === 'confirm-plan') h = modal('Confirm ' + esc(sh.code) + '?', '<p>Every count in this plan is applied to stock in Canary7 at once. This cannot be undone.</p>', CANCEL + '<button class="mcc-btn primary" data-act="confirm-plan-yes">Confirm plan</button>');
    else if (sh.kind === 'reconcile') h = reconcileModal(sh);
    el.innerHTML = h;
    const f = el.querySelector('input') || el.querySelector('.mf .mcc-btn.primary, .mf .mcc-btn.solid');
    if (f && !el.contains(document.activeElement)) setTimeout(() => f.focus(), 0);
  }
  function reconcileModal(sh) {
    const bn = sh.b;
    let b = '';
    if (sh.error) b += '<div class="mcc-callout err" role="alert">' + esc(sh.error) + '</div>';
    if (!sh.counts) return modal('Reconcile ' + esc(bn.location_code), b + (sh.error ? '' : '<div class="mcc-skel"></div><div class="mcc-skel"></div>'), CANCEL);
    if (!sh.counts.length) return modal('Reconcile ' + esc(bn.location_code), b + '<div class="mcc-callout ok">Nothing is waiting here any more.</div>', CANCEL + '<button class="mcc-btn primary" data-act="reconcile-done">Close it here</button>');
    const warn = sh.counts.map(c => clientRecord(c.company_id || (c.company && c.company.id))).filter(x => x && Number(x.counted));
    if (warn.length) b += '<div class="mcc-callout">' + esc(warn[0].company_code) + ' was fully counted on ' + esc(dateText(warn[0].counted_at)) + ' by ' + esc(warn[0].by_name || 'a Receiver') + '.</div>';
    b += '<p class="mcc-hint">' + esc(bn.plan_no || '') + (captainPill(bn) ? ' ' + captainPill(bn) : '') + '</p>';
    b += '<div class="mcc-rclist">' + sh.counts.map(c => reconcileRow(c, sh.rows[c.id])).join('') + '</div>';
    const modes = sh.counts.map(c => sh.rows[c.id].mode), adj = modes.includes('adjust'), del = modes.filter(x => x === 'delete').length;
    if (adj) {
      const types = R.adjTypes || [], reasons = R.reasons || [], must = needsReason(sh.counts);
      b += '<div class="mcc-rcform"><label><span class="mcc-flabel">Adjustment type</span>' +
        (types.length > 1 ? '<select class="mcc-inp" data-act="rc-type">' + types.map(x => '<option value="' + x.id + '"' + (Number(x.id) === Number(sh.typeId) ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('') + '</select>'
          : '<span class="mcc-inp mcc-ro">' + esc(types[0] ? types[0].name : 'None set up in Canary7') + '</span>') + '</label>' +
        '<label><span class="mcc-flabel">Reason' + (must ? '' : ' (optional)') + '</span><select class="mcc-inp" data-act="rc-reason"><option value="">' + (must ? 'Choose a reason' : 'No reason') + '</option>' +
        reasons.map(x => '<option value="' + x.id + '"' + (Number(x.id) === Number(sh.reasonId) ? ' selected' : '') + '>' + esc(x.reason_code) + '</option>').join('') + '</select></label>' +
        '<label class="wide"><span class="mcc-flabel">Comment</span><input class="mcc-inp" data-act="rc-comment" maxlength="200" value="' + esc(sh.comment) + '"></label></div>';
    }
    if (del) b += '<div class="mcc-callout">Delete takes ' + (del > 1 ? 'those ' + del + ' counts' : 'that count') + ' off the plan. Stock is not changed.</div>';
    if (adj) b += '<p class="mcc-hint">Stock changes when the plan is confirmed. Once nothing in the plan is left to count or reconcile, it confirms by itself.</p>';
    const label = sh.busy ? 'Working…' : del ? 'Apply and delete' : 'Apply';
    return modal('Reconcile ' + esc(bn.location_code), b, CANCEL + '<button class="mcc-btn ' + (del ? 'danger solid' : 'primary') + '" data-act="reconcile-yes"' + (sh.busy ? ' disabled' : '') + '>' + label + '</button>');
  }
  const RC_MODES = [['adjust', 'Adjust'], ['none', 'No adjustment'], ['delete', 'Delete']];
  function newStockText(c, r) {
    const n = Number(String(r.amount).trim());
    return String(r.amount).trim() !== '' && Number.isFinite(n) ? 'Stock becomes ' + fmt(inUom(c, c.on_hand_quantity_at_count) + n) : '';
  }
  function reconcileRow(c, r) {
    const code = itemCode(c);
    return '<div class="mcc-rcitem"><div class="mcc-rchead"><span><b class="mcc-mono">' + esc(code) + '</b><span class="mcc-sub">' + esc([(c.company && c.company.company_code) || '', uomName(c)].filter(Boolean).join(' · ')) + '</span></span>' +
      '<span class="mcc-rcnums"><span>System <b>' + fmt(inUom(c, c.on_hand_quantity_at_count)) + '</b></span><span>Counted <b>' + fmt(inUom(c, c.counted_quantity)) + '</b></span></span></div>' +
      '<div class="mcc-seg" role="group" aria-label="What to do with ' + esc(code) + '">' + RC_MODES.map(([k, l]) =>
        '<button data-act="rc-mode" data-id="' + c.id + '" data-mode="' + k + '" aria-pressed="' + (r.mode === k) + '">' + l + '</button>').join('') + '</div>' +
      (r.mode === 'adjust' ? '<div class="mcc-rcamt"><label><span class="mcc-flabel">Change by</span><input class="mcc-inp" data-act="rc-amt" data-id="' + c.id + '" value="' + esc(r.amount) + '" aria-label="Change ' + esc(code) + ' by"></label>' +
        '<span class="mcc-sub" data-newstock="' + c.id + '">' + esc(newStockText(c, r)) + '</span></div>' : '') + '</div>';
  }
  function userListHtml(list) {
    return list.map(u => '<button role="option" data-act="captain-set" data-id="' + u.id + '"><span><b>' + esc(u.name) + '</b><span class="mcc-sub">' + esc(u.username) + '</span></span></button>').join('') ||
      '<div class="mcc-hint" style="padding:6px 10px">No match</div>';
  }

  // ---------------------------------------------------------------------------
  // 15. ADJUSTMENT GUARD  ("client fully counted" - every Canary7 screen, not just ours)
  // ---------------------------------------------------------------------------
  const Guard = { clients: null, at: 0, patched: false, co: new Map() };
  function withTimeout(p, ms) { return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]); }
  async function guardClients() {
    if (Guard.clients && Date.now() - Guard.at < STATE_TTL) return Guard.clients;
    if (R.state && Date.now() - R.stateAt < STATE_TTL) { Guard.clients = (R.state.clients || []).filter(c => Number(c.counted)); Guard.at = R.stateAt; return Guard.clients; }
    const r = await proxyGet('/cyclecount/state', GUARD_WAIT_MS);
    if (!r.ok) throw new Error(proxyError(r));
    Guard.clients = (r.body.clients || []).filter(c => Number(c.counted)); Guard.at = Date.now();
    return Guard.clients;
  }
  async function companyOf(t) {
    const key = t.item_id ? 'item_id=' + t.item_id : 'inventory_id=' + t.inventory_id;
    if (Guard.co.has(key)) return Guard.co.get(key);
    const r = await proxyGet('/cyclecount/inventory-company?' + key, GUARD_WAIT_MS);
    if (!r.ok) throw new Error(proxyError(r));
    Guard.co.set(key, r.body.company_id);
    return r.body.company_id;
  }
  /** -> fully counted client records this adjustment touches ([] = none). Throws when it cannot tell. */
  async function guardCheck(targets) {
    const counted = await guardClients();
    if (!counted.length) return [];
    const cos = await Promise.all(targets.ids.map(companyOf));
    const hit = new Map();
    cos.forEach(id => { const c = counted.find(x => Number(x.company_id) === Number(id)); if (c) hit.set(c.company_id, c); });
    return Array.from(hit.values());
  }
  function guardRoot() {
    let g = document.getElementById('mcc-guard');
    if (!g) { injectCSS(); g = document.createElement('div'); g.id = 'mcc-guard'; document.body.appendChild(g); applyTheme(); }
    return g;
  }
  function guardModal(recs) {
    return new Promise((resolve) => {
      const g = guardRoot(), c = recs[0];
      const names = recs.map(r => r.company_code || ('client ' + r.company_id)).join(', ');
      g.innerHTML = '<div class="mcc-scrim"></div><div class="mcc-modal" role="alertdialog" aria-modal="true" aria-labelledby="mcc-gt"><div class="mb"><h3 id="mcc-gt">' + esc(names) + ' was fully counted</h3>' +
        '<p>' + esc(c.company_code || 'This client') + ' was declared fully counted on <b>' + esc(dateText(c.counted_at)) + '</b>' + (c.by_name ? ' by ' + esc(c.by_name) : '') + '. This adjustment changes stock that was signed off.</p></div>' +
        '<div class="mf"><button class="mcc-btn" data-g="no">Cancel</button><button class="mcc-btn primary" data-g="yes">Adjust anyway</button></div></div>';
      let settled = false;
      const done = (v) => { if (settled) return; settled = true; g.innerHTML = ''; resolve(v); };
      Array.from(g.querySelectorAll('[data-g]')).forEach(btn => {
        if (!btn.dataset || !btn.dataset.g) return;
        btn.addEventListener('click', () => done(btn.dataset.g === 'yes'));
        if (btn.dataset.g === 'no') btn.focus();
      });
    });
  }
  function amber(text) {
    const g = guardRoot(), n = document.createElement('div');
    n.className = 'mcc-amber'; n.setAttribute('role', 'status'); n.textContent = text;
    g.appendChild(n); setTimeout(() => n.remove(), 6000);
  }
  /** 'go' or 'cancel' for one held request. */
  async function guardDecide(targets, url) {
    let recs;
    try { recs = await withTimeout(guardCheck(targets), GUARD_WAIT_MS); }
    catch (e) {
      amber('Could not check whether this client was fully counted, so the adjustment went ahead.');
      audit('guard_unchecked', { url: String(url).slice(0, 160), why: e.message });
      return 'go';
    }
    if (!recs.length) return 'go';
    const yes = await guardModal(recs);
    audit(yes ? 'guard_override' : 'guard_cancel', { url: String(url).slice(0, 160), clients: recs.map(r => r.company_id) });
    return yes ? 'go' : 'cancel';
  }
  function installGuard() {
    if (Guard.patched || window._mccXHRPatched) return;
    Guard.patched = window._mccXHRPatched = true;
    const P = XMLHttpRequest.prototype;
    _xhr.open = P.open; _xhr.send = P.send; _xhr.set = P.setRequestHeader;
    P.open = function (method, url) { try { this._mccM = method; this._mccU = url; } catch (_) {} return _xhr.open.apply(this, arguments); };
    P.setRequestHeader = function (name, value) {
      try { if (!_sessionId && String(name).toLowerCase() === 'x-session-id' && value) _sessionId = String(value); } catch (_) {}
      return _xhr.set.apply(this, arguments);
    };
    P.send = function (body) {
      let t = null;
      try { t = guardTargets(this._mccM, this._mccU, body); } catch (_) { t = null; }
      if (!t) return _xhr.send.apply(this, arguments);
      const xhr = this, args = arguments;
      guardDecide(t, this._mccU).then((v) => {
        if (v === 'go') { _xhr.send.apply(xhr, args); return; }
        // Cancelled: nothing is sent. The page's own error handling runs, as for a dropped connection.
        try { ['error', 'loadend'].forEach(type => xhr.dispatchEvent(new ProgressEvent(type))); } catch (_) {}
      }, () => _xhr.send.apply(xhr, args));
    };
  }

  // ---------------------------------------------------------------------------
  // 16. EVENTS  (one delegated handler per event type on our root)
  // ---------------------------------------------------------------------------
  function enterTab(tab) {
    S.tab = tab; say(null); closeMenu();
    if (R.me && R.meTok !== getToken()) loadMe().then(render, () => {});
    if (tab === 'recipes') {
      Promise.all([loadRules(), loadProfiles()]).then(render, e => { say('err', e.message); render(); });
      if (!R.universe) loadUniverse(false);
      loadState().then(() => { if (!S.draft) selectRecipe(S.recipes[0] && S.recipes[0].id); render(); });
    }
    if (tab === 'plans') { loadPlans(); loadState().then(render); }
    if (tab === 'clients') { loadState(true).then(render); loadCompanies().then(render, e => { say('err', e.message); render(); }); }
    if (tab === 'captain') {
      loadState(true).then(render);
      if (R.receiver) { if (!R.universe) loadUniverse(false); loadCompanies().then(render, e => { say('err', e.message); render(); }); }
    }
    render();
  }
  function onClick(e) {
    const t = e.target.closest && e.target.closest('[data-act]');
    if (!t || t.disabled) return;
    const act = t.dataset.act, id = t.dataset.id;
    const s = blockOwner(), b = id && s ? s.blocks.find(x => x.id === id) : null;
    switch (act) {
      case 'theme': toggleTheme(); return;
      case 'close': closeUI(); return;
      case 'tab': enterTab(t.dataset.tab); return;
      case 'profile': startProfile(Number(id)); return;
      case 'esc': startEscalation(id); return;
      case 'leave': leaveBin(false); return;
      case 'leave-yes': leaveBin(true); return;
      case 'nothing': nothingElse(); return;
      case 'key': keypadPress(t.dataset.k); return;
      case 'found-pick': if (S.found) { S.found.pick = Number(id); render(); } return;
      case 'found-add': addFound(); return;
      case 'found-back': S.found = null; S.screen = 'scan'; say(null); render(); return;
      case 'qty-back': S.queue = []; S.keypad = ''; S.adding = false; S.screen = 'scan'; say(null); render(); return;
      case 'home': resetBin(); S.screen = 'home'; say(null); loadQueue().then(render); render(); return;
      case 'step': if (!e.target.closest('[data-grip]')) { S.stepId = id; R.lastLive = null; render(); } return;
      case 'add-step': edit(() => { const n = { id: uid(), name: 'Step ' + (S.draft.steps.length + 1), active: true, expand: true, blocks: [newBlock('client')] }; S.draft.steps.push(n); S.stepId = n.id; }); return;
      case 'join': if (b) openMenu(t, JOIN_MENU.map(x => Object.assign({ current: x.v === b.join }, x)), it => edit(() => { b.join = it.v; })); return;
      case 'aisle': if (S.pvOpen.has(id)) S.pvOpen.delete(id); else S.pvOpen.add(id); render(); return;
      case 'plan-prof': { const k = Number(id); if (S.planOpen.has(k)) S.planOpen.delete(k); else S.planOpen.add(k); render(); return; }
      case 'pick-field': if (b) pickField(t, b); return;
      case 'pick-op': if (b) pickOp(t, b); return;
      case 'pick-val': if (b) pickVal(t, b); return;
      case 'block-menu': if (b) blockMenu(t, b); return;
      case 'step-menu': stepMenu(t); return;
      case 'add-block': openMenu(t, fieldKeys().map(k => ({ label: FIELDS[k].label, k })), it => edit(() => { blockOwner().blocks.push(newBlock(it.k)); })); return;
      case 'recipe-pick': recipePick(t); return;
      case 'recipe-menu': recipeMenu(t); return;
      case 'discard': selectRecipe(S.recipeId); _pvMemo = null; render(); return;
      case 'save': saveRecipe(); return;
      case 'run': S.sheet = { kind: 'run', skip: new Set(), assign: {} }; render(); loadUsers().then(render, () => null); return;
      case 'run-skip': if (S.sheet && S.sheet.kind === 'run') { if (S.sheet.skip.has(id)) S.sheet.skip.delete(id); else S.sheet.skip.add(id); render(); } return;
      case 'run-assign': {
        const sh = S.sheet; if (!sh || sh.kind !== 'run') return;
        loadUsers().then(users => {
          if (S.sheet !== sh) return;
          const cur = sh.assign[id] || [];
          openPicker(t, users.map(u => ({ v: String(u.id), l: u.name })), cur, true, (v, on) => {
            const l = (sh.assign[id] || []).filter(x => x !== String(v));
            if (on) l.push(String(v));
            sh.assign[id] = l;
          }, 'Who gets ' + profileName(id) + ' jobs');
        }, err => say('err', err.message));
        return;
      }
      case 'pv-prof': S.pvProf = String(S.pvProf) === String(id) ? null : id; render(); return;
      case 'pl-sel': if (S.plSel.has(id)) S.plSel.delete(id); else S.plSel.add(id); render(); return;
      case 'pl-clear': S.plSel.clear(); render(); return;
      case 'pl-assign': {
        const keys = [...S.plSel];
        loadUsers().then(users => openPicker(t, [{ v: '', l: 'Nobody (clear)' }].concat(users.map(u => ({ v: String(u.id), l: u.name }))), [], false, v => {
          S.sheet = { kind: 'assign-plans', keys, userId: v === '' ? null : Number(v) }; render();
        }, 'Give these plans to'), err => { say('err', err.message); render(); });
        return;
      }
      case 'assign-plans-yes': if (S.sheet && S.sheet.kind === 'assign-plans') assignPlans(S.sheet.keys, S.sheet.userId); return;
      case 'run-yes': runCounts(); return;
      case 'run-clear': S.runResult = null; render(); return;
      case 'universe': loadUniverse(true); return;
      case 'sheet-close': S.sheet = null; render(); return;
      case 'rename-yes': { const v = (document.getElementById('mcc-rename') || {}).value; if (v && v.trim()) { S.draft.name = v.trim().slice(0, 80); touch(); } S.sheet = null; render(); return; }
      case 'delrecipe-yes': deleteRecipe(); return;
      case 'plans-refresh': loadPlans(); return;
      case 'reconcile': openReconcile(id); return;
      case 'reconcile-yes': doReconcile(); return;
      case 'reconcile-done': { const e = S.sheet.b.esc; S.sheet = null; render(); if (e && e.status !== 'closed') resolveEscalation(e.id, 'reconciled').then(loadPlans); else loadPlans(); return; }
      case 'rc-mode': { const sh = S.sheet, r = sh && sh.rows && sh.rows[id]; if (r && !sh.busy) { r.mode = t.dataset.mode; sh.error = null; render(); } return; }
      case 'confirm-plan': { const p = (S.plans || []).find(x => String(x.id) === id); S.sheet = { kind: 'confirm-plan', id, code: p ? p.plan_no : id }; render(); return; }
      case 'confirm-plan-yes': confirmPlan(S.sheet.id); return;
      case 'send-captain': if (!S.busy) { S.sheet = { kind: 'send-captain', id }; render(); } return;
      case 'rc-sel': if (S.rcSel.has(id)) S.rcSel.delete(id); else S.rcSel.add(id); render(); return;
      case 'rc-all': { const all = (S.ready || []).every(b => S.rcSel.has(b.key)); S.rcSel.clear(); if (!all) (S.ready || []).forEach(b => S.rcSel.add(b.key)); render(); return; }
      case 'rc-clear': S.rcSel.clear(); render(); return;
      case 'accept-sel': openAccept([...S.rcSel], 'accepted as counted'); return;
      case 'auto-run': openAccept(autoBins(S.autoPct).map(b => b.key), 'auto reconcile, every count within ' + S.autoPct + '% of the system'); return;
      case 'accept-yes': doAccept(); return;
      case 'cap': if (!e.target.closest('[data-grip]')) { S.capId = id; render(); } return;
      case 'cap-menu': capMenu(t); return;
      case 'cap-save': saveCaptainsDraft(); return;
      case 'cap-discard': discardCaptains(); return;
      case 'send-captain-yes': sendToCaptain(S.sheet.id); return;
      case 'captain-pick': S.sheet = { kind: 'captain' }; S.userQ = ''; render(); loadUsers().then(render, err => { say('err', err.message); S.sheet = null; render(); }); return;
      case 'captain-set': { const u = (R.users || []).find(x => String(x.id) === id); if (u) setCaptain(u); return; }
      case 'client-declare': { const c = (R.companies || []).find(x => String(x.id) === id); if (c) { S.sheet = { kind: 'client', c }; render(); } return; }
      case 'client-yes': setClient(S.sheet.c, true); return;
      case 'client-menu': { const c = (R.companies || []).find(x => String(x.id) === id); if (c) openMenu(t, [{ label: 'Clear fully counted', danger: true }], () => { S.sheet = { kind: 'client-clear', c }; render(); }); return; }
      case 'client-clear-yes': setClient(S.sheet.c, false); return;
      default:
    }
  }

  const _keys = { times: [] };
  function onKey(e) {
    const t = e.target;
    if (e.key === 'Escape') { if (_menu) { closeMenu(); render(); } else if (S.sheet) { S.sheet = null; render(); } return; }
    if (t && t.id === 'mcc-scan' && e.key === 'Enter') { e.preventDefault(); const v = t.value; t.value = ''; handleScan(v); return; }
    if (t && t.id === 'mcc-qty') {
      // A scanner types a whole barcode in a few ms. That is never a count.
      const now = Date.now();
      if (/^[0-9.]$/.test(e.key)) { e.preventDefault(); _keys.times.push(now); keypadPress(e.key); return; }
      if (e.key === 'Backspace') { e.preventDefault(); keypadPress('back'); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        const ts = _keys.times; _keys.times = [];
        if (ts.length >= 5 && (ts[ts.length - 1] - ts[0]) / (ts.length - 1) < 25) { S.keypad = ''; say('warn', 'That was a scan. Key in the count.'); sound.err(); render(); return; }
        keypadPress('ok'); return;
      }
      if (e.key.length === 1) e.preventDefault();
      return;
    }
    if (t && (t.id === 'mcc-batch' || t.id === 'mcc-lp') && e.key === 'Enter') { e.preventDefault(); if (t.id === 'mcc-batch' && document.getElementById('mcc-lp')) document.getElementById('mcc-lp').focus(); else addFound(); return; }
    if (t && t.id === 'mcc-rename' && e.key === 'Enter') { e.preventDefault(); onClick({ target: document.querySelector('[data-act="rename-yes"]') }); }
  }
  /** Re-render while keeping the caret in the field being typed in. */
  function keepFocus(fn) {
    const a = document.activeElement, act = a && a.dataset && a.dataset.act, aid = a && a.dataset && a.dataset.id, pos = a && a.selectionStart;
    fn(); render();
    if (!act) return;
    const el = document.querySelector('#mcc-root [data-act="' + act + '"]' + (aid ? '[data-id="' + aid + '"]' : ''));
    if (el) { el.focus(); try { el.setSelectionRange(pos, pos); } catch (_) {} }
  }
  function onInput(e) {
    const t = e.target, act = t.dataset && t.dataset.act, s = blockOwner(), b = t.dataset && t.dataset.id && s ? s.blocks.find(x => x.id === t.dataset.id) : null;
    if (t.id === 'mcc-batch' && S.found) { S.found.batch = t.value; return; }
    if (t.id === 'mcc-lp' && S.found) { S.found.lp = t.value; return; }
    if (act === 'plan-size') {
      const v = Math.floor(Number(t.value));
      if (!(v >= 1 && v <= PLAN_CHUNK)) return;
      S.planSize = v; try { localStorage.setItem('mcc_plansize', String(v)); } catch (_) {}
      keepFocus(() => {});
      return;
    }
    if (act === 'auto-pct') {
      const v = Math.min(100, Math.max(0, Number(t.value) || 0));
      S.autoPct = v; try { localStorage.setItem('mcc_autopct', String(v)); } catch (_) {}
      const list = autoBins(v), prev = document.getElementById('mcc-autoprev'), btn = document.getElementById('mcc-autorun');
      if (prev) prev.textContent = autoPreviewText(list);
      if (btn) { btn.disabled = !list.length || S.busy; btn.textContent = 'Auto reconcile' + (list.length ? ' ' + list.length : ''); }
      return;
    }
    if (S.sheet && S.sheet.kind === 'reconcile') {
      const sh = S.sheet;
      if (act === 'rc-amt' && sh.rows[t.dataset.id]) {
        sh.rows[t.dataset.id].amount = t.value;
        const c = (sh.counts || []).find(x => String(x.id) === t.dataset.id), out = document.querySelector('[data-newstock="' + t.dataset.id + '"]');
        if (c && out) out.textContent = newStockText(c, sh.rows[t.dataset.id]);
        return;
      }
      if (act === 'rc-comment') { sh.comment = t.value.slice(0, 200); return; }
    }
    if (t.id === 'mcc-userq') { S.userQ = t.value; const l = document.getElementById('mcc-userlist'); if (l) l.innerHTML = userListHtml(userFilter(R.users, S.userQ)); return; }
    if (t.id === 'mcc-clientq') { S.clientQ = t.value; keepFocus(() => {}); const el = document.getElementById('mcc-clientq'); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } return; }
    if (act === 's-name' && s) { s.name = t.value.slice(0, 60); keepFocus(touch); return; }
    if (!b) return;
    if (act === 'b-num') keepFocus(() => { b.value = t.value === '' ? '' : Number(t.value); touch(); });
    else if (act === 'b-lo') keepFocus(() => { b.value = [t.value.trim(), (b.value || [])[1] || '']; touch(); });
    else if (act === 'b-hi') keepFocus(() => { b.value = [(b.value || [])[0] || '', t.value.trim()]; touch(); });
    else if (act === 'b-pre') keepFocus(() => { b.value = [t.value]; touch(); });
  }
  function onChange(e) {
    const t = e.target, act = t.dataset && t.dataset.act, s = curStep();
    if (act === 'rc-type' && S.sheet) { S.sheet.typeId = t.value ? Number(t.value) : null; return; }
    if (act === 'rc-reason' && S.sheet) { S.sheet.reasonId = t.value ? Number(t.value) : null; return; }
    if (act === 's-active' && s) edit(() => { s.active = t.checked; });
    if (act === 's-expand' && s) edit(() => { s.expand = t.checked; });
  }

  // ---------------------------------------------------------------------------
  // 17. FOCUS  (keep the scanner landing in the right field; never steal from someone typing)
  // ---------------------------------------------------------------------------
  function focusTarget() {
    if (S.sheet || _menu || S.tab !== 'count' || !S.job) return null;
    if (S.screen === 'qty') return document.getElementById('mcc-qty');
    if (S.screen === 'found') return document.getElementById('mcc-batch') || document.getElementById('mcc-lp');
    if (['locate', 'scan'].includes(S.screen)) return document.getElementById('mcc-scan');
    return null;
  }
  function hasSelection() {
    try { const sel = window.getSelection && window.getSelection(); return !!(sel && !sel.isCollapsed && String(sel).trim()); } catch (_) { return false; }
  }
  function softRender(fn) {
    if (hasSelection()) { R.pendingRender = fn || render; return; }
    if (R.open) (fn || render)();
  }
  document.addEventListener('selectionchange', () => {
    if (!R.pendingRender || hasSelection()) return;
    const fn = R.pendingRender; R.pendingRender = null;
    if (R.open) fn();
  });
  function focusLater() {
    setTimeout(() => {
      if (hasSelection() || !ourTabActive()) return;
      const el = focusTarget();
      if (!el || document.activeElement === el) return;
      const a = document.activeElement;
      if (a && a !== document.body && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable) && a.id !== 'mcc-scan' && a.id !== 'mcc-qty') return;
      if (el.id === 'mcc-scan') el.setAttribute('inputmode', 'none');   // a tap on the field brings the keyboard back
      el.focus({ preventScroll: true });
    }, 0);
  }
  // A tap on the scan field means "I want to type" (a check digit with no barcode): give it the keyboard.
  document.addEventListener('pointerdown', (e) => { if (e.target && e.target.id === 'mcc-scan') e.target.setAttribute('inputmode', 'text'); }, true);

  // ---------------------------------------------------------------------------
  // 18. OPEN / CRASH
  // ---------------------------------------------------------------------------
  function open() {
    try {
      injectCSS();
      installGuard();
      buildShell();
      R.open = true;
      showOurs();
      applyTheme();
      render();
      loadMe().then(() => { render(); }, e => { say('err', e.message); render(); });
      loadProfiles().then(render, e => { say('err', 'Could not read the cycle count profiles: ' + e.message); render(); });
      loadState().then(render);
      loadQueue().then(render);
      if (!S.job) resumeJob();
    } catch (err) { crash(err); }
  }
  /** A bin left half-counted (tab closed, page reloaded) comes back: the job is still assigned to us. */
  async function resumeJob() {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('mcc_job') || 'null'); } catch (_) {}
    if (!saved || !saved.jobId) return;
    try {
      const rows = await apiGet('cycle-count/cc-plan/get-next-job-instruction', { job_id: saved.jobId, profile_id: saved.profileId, expand: NEXT_EXPAND });
      const ji = Array.isArray(rows) ? rows[0] : null;
      if (ji && Number(ji.job_id) === Number(saved.jobId) && !S.job) {
        await loadQueue();
        await openJob(ji, saved.profileId, (R.queue || []).find(x => Number(x.id) === Number(saved.escalation)) || null);
        say('ok', 'Back where you left off.'); render();
      }
    } catch (_) { try { localStorage.removeItem('mcc_job'); } catch (__) {} }
  }
  function crash(err) {
    console.error(TAG, err);
    const b = document.getElementById('mcc-body');
    if (b) b.innerHTML = '<div class="mcc-wrap"><div class="mcc-crash">Malpa Cycle Count ' + VERSION + ' hit an error. Screenshot this for support.\n\n' + esc(err && err.message) + '\n' + esc(err && err.stack) + '</div>' +
      '<button class="mcc-btn" data-act="home">Back to profiles</button></div>';
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && R.open) { setTimeout(focusLater, 300); if (S.tab === 'count' && S.screen === 'home') loadQueue().then(render); } });
  setInterval(() => { if (R.open) focusLater(); }, 2500);

  // ---------------------------------------------------------------------------
  // 19. DEBUG HANDLE + BOOT
  // ---------------------------------------------------------------------------
  window.__malpaCycleCount = {
    VERSION, S, R, T7, Guard, open, closeUI, render, enterTab,
    natCmp, rowsFrom, FIELDS, newBlock, complete, evalBlock, bracketState, compile, sqlCmp, c7Rule, jobTypeFor, profileFor, runPreview, chunk,
    countDecision, stockUnits, validCount, uomText, matchScan, locMatches, isLocLabel, foundOptions, optionText, isReceiver, userFilter, guardTargets, guardCheck, guardDecide, installGuard, setOptionRows, friendly,
    handleScan, lookupFound, addFound, keypadPress, confirmCount, nothingElse, finishBin, startProfile, startEscalation, openJob, loadBin, leaveBin, nextBin, selectRecipe, runCounts, saveRecipe, preview, reorder,
    loadMe, loadPlans, readyCount, openReconcile, doReconcile, confirmIfDone, suggestedAmount, aisleGroups, aisleAccordion, itemOptsFor, JOIN_MENU, liveBlocks, sendToCaptain, counterOf, binOf, loadPlanBins, countersFor, profileGroups, ourPlans,
    captainsList, captainForRows, binRows, capRules, capCoverage, curCaptain, saveCaptainsDraft, discardCaptains, blockOwner, fieldKeys, touch, captainForReady, captainVerdict, captainDone, acceptBins, withinPct, autoBins, openAccept, doAccept, setCaptain, removeCaptain,
    planParts, assignPlanJobs, assignPlans, profFilter, profilePills, runModal, addMore
  };

  let _tries = 0;
  function tryInject() {
    if (document.querySelector('div.sidebar nav li.nav-item')) { injectCSS(); injectNav(); return; }
    if (++_tries < 80) setTimeout(tryInject, 500);
  }
  new MutationObserver(() => {
    if (!document.getElementById('mcc-nav') && document.querySelector('div.sidebar nav li.nav-item')) injectNav();
  }).observe(document.body, { childList: true, subtree: true });
  installGuard();
  tryInject();
  console.log(TAG, 'loaded v' + VERSION);
})();
