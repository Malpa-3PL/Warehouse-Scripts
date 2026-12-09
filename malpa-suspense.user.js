// ==UserScript==
// @name         Malpa Suspense
// @namespace    https://malpa.canary7.com
// @version      0.4.2
// @description  Suspended stock on the TC51 - who short-picked it, how long ago, the orders it blocks, and the fix (pool, book out, ticket, clear, movements, training) from one menu
// @author       Malpa 3PL
// @homepageURL  https://github.com/Malpa-3PL/Warehouse-Scripts
// @supportURL   https://github.com/Malpa-3PL/Warehouse-Scripts/issues
// @updateURL    https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-suspense.user.js
// @downloadURL  https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-suspense.user.js
// @match        https://*.canary7.com/*
// @grant        GM_xmlhttpRequest
// @connect      192.168.1.27
// @run-at       document-idle
// ==/UserScript==

/* =============================================================================
 * MALPA SUSPENSE - a TC51 screen for stock Canary7 has put into suspense after a
 * short pick. Same shell, tokens, sizes and fonts as Malpa Replen
 * (malpa-replen-menu.user.js); every id and class here is prefixed msp-.
 *
 * Decisions, card specs and the backend checklist: README/malpa-suspense.md.
 * Proxy side: proxy/suspense_route.py (copy to /opt/canary7-proxy on the VM).
 *
 * -----------------------------------------------------------------------------
 * WHERE EACH THING COMES FROM
 *
 *  LIST        canary7-proxy GET /suspense/list?warehouse_id=
 *              -> Metabase "Suspense - suspended inventory" card (SQL in
 *              proxy/sql/suspense-cards.sql). Canary7's API has no confirmed
 *              filter for suspended_quantity > 0, and scanning all inventory on
 *              a handheld is not an option. The key stays on the VM (public repo).
 *  SUSPENDED BY / TIME
 *              Card columns suspended_by / suspended_at (card 1161 joins the job
 *              instruction closed against this record at the suspension time -
 *              the short pick). Fallback when the card has none: the inventory
 *              log, findSuspender(). CONFIRMED 1 Dec 2026: a short pick logs
 *              transaction_type "short pick", direction "from" at the bin.
 *  ORDERS      canary7-proxy GET /suspense/orders?item_id=&inventory_id=&company_id=&warehouse_id=
 *              -> Metabase card 1172. kind short_picked | picking | soft | unallocated against
 *              THIS record; covered_elsewhere = other available stock covers the order (oldest
 *              first), so it can still ship - hidden from the orders view and the ticket (Zaynne,
 *              4 Dec 2026).
 *  LOCATIONS   canary7-proxy GET /suspense/locations?item_id=&inventory_id=&warehouse_id=
 *              -> Metabase card 1174: the row accordion (other available stock; totes only when
 *              nothing in them is allocated; never packing desks or user locations).
 *  MOVEMENTS   GET https://malpa.canary7.com/logging/inventory_log/list
 *                ?item_code=&start_date=&end_date=&sort=-transaction_time&per-page=1000
 *              (logging microservice; auths on x-access-token). 3 calendar months: past that,
 *              Canary7's own Inventory Logs screen turns the search into a CSV download (its
 *              bundle, bindWideRangeCsvOnSearch, 4 Dec 2026). Every page is read (0.3 read one
 *              page of 300 - FITTED-K-WHITE has 908 rows in 3 months). Filtered here to
 *              transfer / adjustment / check in / replenishment, without the "to DES-*" rows.
 *
 *  WRITES (all on the operator's own Canary7 token, each behind an explicit tap)
 *  CLEAR       GET legacy inventory/inventory/clear-suspense  (a GET MUTATION)
 *              &id=<inventory record id> - CONFIRMED 1 Dec 2026 from Canary7's own
 *              bundle (Inventory Enquiry "Clear Suspense" calls clearSuspense(row.id)).
 *              The read-back still decides success, never the 200.
 *  BOOK OUT    POST legacy inventory/inventory/multi-adjust
 *                [{ id: <inventory id>, adjustment_type_id: "8", quantity: -<n>, reason_code: <chosen>, comment }]
 *              reason_code is chosen on screen (required): Cycle Count | Damaged by Malpa |
 *              Unsaleable Item - the live Adjustment-class reasons (configuration/reason, 4 Dec 2026).
 *              Body shape proven by the clear-vagrants skill (Jul 2026); reason is
 *              sent as its text, as C7's own multi-adjust screen does. quantity is
 *              in the RECORD's UOM. Then suspense is cleared AFTER the book-out
 *              (Zaynne, 1 Dec 2026). A failed clear is reported, never retried
 *              as a second book-out.
 *  POOL        LINE level only (Zaynne, 1 Dec 2026). Offered for every order with an OPEN pick
 *              instruction on this record, whatever the header status (card kind "picking"); the
 *              LINE's status is what is checked, not the header's. GET outbound
 *              shipment/shipment-detail/send-to-pool?id=<line id> for this item's line(s)
 *              (card 1162 shipment_detail_ids) - Canary7's own line-level "Send to Pool".
 *              The rest of the order stays put. Read back with GET shipment/shipment-detail
 *              ?shipment_header_id=&expand=leadingStatus: each line must be at status 1.
 *              Only orders allocated to THIS inventory record are offered, none pre-ticked.
 *  HOLD        POST outbound shipment/shipment-header/hold    body = header record + hold_comment
 *  RELEASE     POST outbound shipment/shipment-header/un-hold body = header record
 *              (both measured by the portal, wms.malpasoft.com shipment-hold-client.ts)
 *  TICKET      canary7-proxy POST /suspense/ticket   (Zendesk, macro "insufficient
 *              stock moved to back order"; credentials + macro id on the VM)
 *  TRAINING    canary7-proxy POST /suspense/training (Slack #further-training-required
 *              via the Canary7 Alerts bot), THEN clear suspense (a false short pick means the
 *              stock is there - Zaynne, 4 Dec 2026). A failed clear never re-sends the message.
 *  TICKET      An order with a suspense ticket already gets a reply on it (a follow-up when it
 *              is closed) - the proxy decides; only fully allocated orders that can no longer
 *              ship are offered.
 * ========================================================================== */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 0. CONSTANTS
  // ---------------------------------------------------------------------------
  const VERSION = '0.4.2';
  const TAG = '[Malpa Suspense]';
  const API = 'https://stgauth.canary7.com/index.php?r=';
  const APP = 'https://malpa.canary7.com';
  const OUTBOUND = APP + '/outbound/api/wms/v1/';
  const LOGGING = APP + '/logging/';
  const PROXY = 'http://192.168.1.27:8790';      // canary7-proxy on the VM
  const BADGE_POLL_MS = 60000;
  const LIST_TTL = 20000;
  const LOG_TTL = 60000;
  /** Canary7's Inventory Logs screen exports a CSV for any range reaching past 3 months (confirmed in its bundle). */
  const MOVES_MONTHS = 3;
  const LOG_PAGE = 1000, LOG_MAX_PAGES = 5;
  const BOOKOUT_ADJUSTMENT_TYPE_ID = '8';        // signed adjust - proven by clear-vagrants
  /** Required choice on the book-out screen (Zaynne, 4 Dec 2026). C7's multi-adjust screen sends the reason's
   *  TEXT (option value = reason.reason_code). Live Adjustment-class reasons, 4 Dec 2026 (ids 26, 22, 28);
   *  STOCK MOVE / Adjust UOM / Moving Vagrant are not book-out reasons. */
  const BOOKOUT_REASONS = [
    { code: 'Cycle Count', hint: 'Not there - counted short' },
    { code: 'Damaged by Malpa', hint: 'Damaged in the warehouse' },
    { code: 'Unsaleable Item', hint: 'Damaged or faulty, cannot be sold' }
  ];
  /** Order kinds from card 1172. Ticketable = fully allocated orders this record now stops from shipping. */
  const KIND_LABELS = { short_picked: 'Short-picked from this inventory record', picking: 'Open pick from this inventory record',
    soft: 'Fully allocated - no location assigned yet', unallocated: 'Unable to allocate' };
  /** Zaynne, 1 Dec 2026: book out first, THEN clear suspense. */
  const BOOKOUT_CLEARS_SUSPENSE_FIRST = false;
  /** CONFIRMED from the C7 app bundle: inventory/inventory/clear-suspense&id=<inventory id>. */
  const CLEAR_SUSPENSE_PARAMS = (row) => ({ id: row.invId });
  /** CONFIRMED 1 Dec 2026: a short pick logs transaction_type "short pick". Falls back to picking at the same bin. */
  const SUSPENSE_TX = /^short ?pick$|suspen/i;
  const MOVE_TYPES = [
    { key: 'transfer', label: 'Transfer', re: /transfer/i },
    { key: 'adjust', label: 'Adjustment', re: /adjust/i },
    { key: 'checkin', label: 'Check in', re: /check.?in|receiv|put.?away|locat/i },
    { key: 'replen', label: 'Replen', re: /replen/i }
  ];
  const STATUS_NAMES = { 1: 'In Pool', 2: 'In Wave', 3: 'Pick Pending', 4: 'Consolidation Pending', 5: 'Pack Pending',
    6: 'Staging Pending', 7: 'Consigning Pending', 8: 'Loading Pending', 9: 'Awaiting Dispatch', 10: 'Closed' };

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
  function myUsername() {
    try { return (localStorage.getItem('username') || '').replace(/"/g, '').trim() || null; } catch (_) { return null; }
  }

  /**
   * x-access-token goes ONLY to the logging service (same origin, it auths on that header).
   * stgauth's CORS preflight does not allow x-access-token (measured 1 Dec 2026), so adding it
   * to a legacy call makes the browser block the request: it surfaced as "Network error" on
   * clear suspense, and would have on book-out and every record read-back too.
   */
  function headers(json, url) {
    const t = getToken();
    const h = { Accept: 'application/json', Authorization: 'Bearer ' + t, 'x-warehouse-id': warehouseId() };
    if (url && String(url).indexOf(LOGGING) === 0) h['x-access-token'] = 'Bearer ' + t;
    if (json) h['Content-Type'] = 'application/json';
    return h;
  }

  function qs(params, first) {
    const parts = Object.keys(params || {}).filter(k => params[k] !== undefined && params[k] !== null)
      .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]));
    if (!parts.length) return '';
    return (first ? '?' : '&') + parts.join('&');
  }

  /** One fetch path for every Canary7 base. Throws an Error carrying status, c7code, body; 401 -> SESSION_EXPIRED. */
  async function c7(method, url, data) {
    let res;
    try {
      res = await fetch(url, { method, headers: headers(data !== undefined, url), body: data !== undefined ? JSON.stringify(data) : undefined });
    } catch (e) { const err = new Error('Network error - check the handheld is on Wi-Fi.'); err.network = true; throw err; }
    let body = null;
    const text = await res.text();
    try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
    if (res.ok) return body;
    const err = new Error((body && body.message) || ('HTTP ' + res.status));
    err.status = res.status; err.body = body; err.c7code = body && body.code;
    if (res.status === 401 || (res.status === 500 && /jwt expired/i.test(err.message))) { err.code = 'SESSION_EXPIRED'; showSessionExpired(); }
    console.warn(TAG, method, url, res.status, err.message);
    throw err;
  }
  const legacyGet = (route, p) => c7('GET', API + route + qs(p));
  const legacyPost = (route, data) => c7('POST', API + route, data);
  const outboundGet = (path, p) => c7('GET', OUTBOUND + path + qs(p, true));
  const outboundPost = (path, data) => c7('POST', OUTBOUND + path, data);
  const loggingGet = (path, p) => c7('GET', LOGGING + path + qs(p, true));

  /**
   * canary7-proxy on the LAN. Resolves { ok, status, body } and never throws.
   * Write routes get the operator's Canary7 token so the proxy can check it is a
   * live session before it posts to Zendesk or Slack.
   */
  function proxy(method, path, body) {
    return new Promise((resolve) => {
      try {
        if (typeof GM_xmlhttpRequest !== 'function') { resolve({ ok: false, status: 0, body: { error: 'Tampermonkey GM_xmlhttpRequest unavailable' } }); return; }
        const h = { Accept: 'application/json', 'x-warehouse-id': warehouseId(), 'x-malpa-user': myUsername() || '' };
        if (method !== 'GET') { h['Content-Type'] = 'application/json'; h.Authorization = 'Bearer ' + getToken(); }
        GM_xmlhttpRequest({
          method, url: PROXY + path, timeout: method === 'GET' ? 15000 : 30000, headers: h,
          data: body !== undefined ? JSON.stringify(body) : undefined,
          onload: (r) => {
            let j = null;
            try { j = JSON.parse(r.responseText); } catch (_) {}
            resolve({ ok: r.status >= 200 && r.status < 300 && !!(j && j.ok !== false), status: r.status, body: j });
          },
          onerror: () => resolve({ ok: false, status: 0, body: { error: 'Malpa proxy unreachable' } }),
          ontimeout: () => resolve({ ok: false, status: 0, body: { error: 'Malpa proxy timed out' } })
        });
      } catch (e) { resolve({ ok: false, status: 0, body: { error: String(e && e.message) } }); }
    });
  }
  function proxyError(r, what) {
    const b = r && r.body;
    if (r && r.status === 503 && b && b.not_configured) return what + ' is not set up on the Malpa proxy yet (' + b.not_configured + ').';
    if (r && r.status === 404) return what + ' is not installed on the Malpa proxy yet.';
    return what + ' failed: ' + ((b && (b.error || b.detail)) || ('HTTP ' + (r ? r.status : '?')));
  }

  // ---------------------------------------------------------------------------
  // 2. PURE LOGIC  (no DOM, no network)
  // ---------------------------------------------------------------------------
  function num(v) { const n = Number(v); return isFinite(n) ? n : null; }

  /** Epoch seconds, epoch ms or a date string -> ms; null when absent. C7 stores unix seconds. */
  function toMs(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) { const n = Number(v); return n < 1e12 ? n * 1000 : n; }
    const t = Date.parse(String(v).replace(' ', 'T'));
    return isFinite(t) ? t : null;
  }

  /** Minutes up to an hour, then hours and minutes, then days and hours. */
  function fmtAge(ms, now) {
    if (ms == null) return '-';
    const m = Math.max(0, Math.floor(((now || Date.now()) - ms) / 60000));
    if (m < 1) return 'now';
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    if (h < 24) return h + 'h ' + (m % 60) + 'm';
    return Math.floor(h / 24) + 'd ' + (h % 24) + 'h';
  }
  function ageClass(ms, now) {
    if (ms == null) return '';
    const h = ((now || Date.now()) - ms) / 3600000;
    return h >= 24 ? 'crit' : h >= 4 ? 'warn' : '';
  }

  /** A card row (object keyed by column name) -> what the screen needs. Quantities in BASE units. */
  function normRow(r) {
    r = r || {};
    const factor = num(r.factor) && num(r.factor) > 0 ? num(r.factor) : 1;
    return {
      invId: r.inventory_id != null ? r.inventory_id : r.id,
      locId: r.location_id, locCode: r.location_code || '',
      itemId: r.item_id, itemCode: r.item_code || '', desc: r.description || r.item_description || '',
      companyId: r.company_id, companyCode: r.company_code || '',
      iuomId: r.item_unit_of_measure_id, factor, uom: r.uom || r.unit_of_measure || (factor > 1 ? 'x' + factor : 'EA'),
      suspBase: num(r.suspended_quantity) || 0, onHand: num(r.on_hand_quantity), allocated: num(r.allocated_quantity) || 0,
      status: r.inventory_status || 'available', batchNo: r.batch_no || null,
      suspendedBy: r.suspended_by || null, suspendedAt: toMs(r.suspended_at), shortPickOrder: r.short_pick_order || null,
      orders: num(r.orders_unable_to_allocate) || 0,
      // Card 1173: fully allocated orders this record now stops from shipping (short-picked or open pick
      // on it), less those other available stock covers; and that other available stock in base units.
      blocked: num(r.orders_blocked) || 0, elsewhere: num(r.available_elsewhere) || 0
    };
  }

  /** Sortable columns (Zaynne, 4 Dec 2026). Tap a heading to sort; tap again to reverse. */
  const SORT_COLS = {
    loc: { label: 'Location', get: r => String(r.locCode || '') },
    item: { label: 'Item', get: r => String(r.itemCode || '') },
    qty: { label: 'Qty', get: r => r.suspBase / (r.factor || 1) },
    blocked: { label: 'Orders Blocked', get: r => r.blocked || 0, desc: true },
    unable: { label: 'Unable To Allocate', get: r => r.orders || 0, desc: true },
    by: { label: 'Suspended By', get: r => String(r.suspendedBy || '') },
    age: { label: 'Suspended', get: r => r.suspendedAt == null ? Infinity : r.suspendedAt }
  };
  /** Longest-suspended first; unknown times last; then by location. */
  function byAge(a, b) {
    const x = a.suspendedAt == null ? Infinity : a.suspendedAt, y = b.suspendedAt == null ? Infinity : b.suspendedAt;
    if (x !== y) return x - y;
    return String(a.locCode).localeCompare(String(b.locCode));
  }
  /**
   * Default (no sort chosen): most Orders Blocked, then most Unable To Allocate, then longest suspended.
   * With sort = { col, dir: 1|-1 }: that column, ties by the default order.
   */
  function sortRows(rows, sort) {
    const dflt = (a, b) => (b.blocked || 0) - (a.blocked || 0) || (b.orders || 0) - (a.orders || 0) || byAge(a, b);
    const c = sort && SORT_COLS[sort.col];
    if (!c) return rows.slice().sort(dflt);
    const dir = sort.dir === -1 ? -1 : 1;
    return rows.slice().sort((a, b) => {
      const x = c.get(a), y = c.get(b);
      const d = typeof x === 'string' || typeof y === 'string' ? String(x).localeCompare(String(y), undefined, { numeric: true }) : (x === y ? 0 : x < y ? -1 : 1);
      return d * dir || dflt(a, b);
    });
  }
  /**
   * A record this handheld just cleared stays off the list until a list read shows it suspended AGAIN
   * (a newer short pick: suspended_at after the clear) or CLEARED_HOLD_MS passes. A list read can predate
   * the clear - the proxy's short cache, a minute-poll already in flight, a lagging card - and used to put
   * the row straight back (reported 7 Dec 2026).
   */
  const CLEARED_HOLD_MS = 10 * 60000;
  function hiddenAsCleared(row, cleared, now) {
    const at = cleared && cleared[row.invId];
    if (!at || (now || Date.now()) - at > CLEARED_HOLD_MS) return false;
    return row.suspendedAt == null || row.suspendedAt <= at;
  }

  /** Next sort after a heading tap: a new column starts in its natural direction; the same column reverses. */
  function nextSort(cur, col) {
    if (!SORT_COLS[col]) return cur || null;
    if (cur && cur.col === col) return { col, dir: -cur.dir };
    return { col, dir: SORT_COLS[col].desc ? -1 : 1 };
  }

  /**
   * Who put this record into suspense, from the item's inventory log (newest first).
   * 1. a short-pick / suspense row at this location;  2. else the latest pick FROM this location
   * at or before the time the card gave. Returns { username, at } or null.
   */
  function findSuspender(logRows, row) {
    const rows = (Array.isArray(logRows) ? logRows : []).filter(l => l && String(l.location_code || '').toUpperCase() === String(row.locCode).toUpperCase());
    const byTime = (a, b) => (toMs(b.transaction_time) || 0) - (toMs(a.transaction_time) || 0);
    rows.sort(byTime);
    let hit = rows.find(l => SUSPENSE_TX.test(String(l.transaction_type || '')));
    if (!hit) {
      const limit = row.suspendedAt != null ? row.suspendedAt + 5 * 60000 : Infinity;
      hit = rows.find(l => /pick/i.test(String(l.transaction_type || '')) && String(l.direction || 'from') === 'from' && (toMs(l.transaction_time) || 0) <= limit);
    }
    return hit ? { username: hit.username || hit.user || null, at: toMs(hit.transaction_time) } : null;
  }

  function classifyMove(tx) {
    const t = String(tx || '');
    const m = MOVE_TYPES.find(x => x.re.test(t));
    return m ? m.key : null;
  }
  /** A pick's "to" row at the despatch dock (DES-01): one per unit shipped, it buries the real movements. */
  function isToDes(l) { return String(l && l.direction || '').toLowerCase() === 'to' && /^DES/i.test(String(l && l.location_code || '')); }
  /** Movement rows of the four requested types, newest first, optionally one type. Never the "to DES" rows. */
  function movementRows(logRows, filter) {
    return (Array.isArray(logRows) ? logRows : [])
      .filter(l => l && !isToDes(l))
      .map(l => Object.assign({ kind: classifyMove(l.transaction_type), at: toMs(l.transaction_time) }, l))
      .filter(l => l.kind && (!filter || filter === 'all' || l.kind === filter))
      .sort((a, b) => (b.at || 0) - (a.at || 0));
  }

  function ymd(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  /** Back `months` calendar months from today (the day clamps to the shorter month: 31 May -> 28/29 Feb). */
  function logWindow(now, months) {
    const end = new Date(now || Date.now());
    const y = end.getFullYear(), m = end.getMonth() - months;
    const last = new Date(y, m + 1, 0).getDate();
    const start = new Date(y, m, Math.min(end.getDate(), last));
    return { start_date: ymd(start), end_date: ymd(end) };
  }

  /** Book-out units are in the RECORD's UOM; base = units x factor, capped at on-hand. */
  function bookoutDecision(row, units) {
    const n = Number(units);
    if (!isFinite(n) || n <= 0 || Math.floor(n) !== n) return { ok: false, error: 'Enter a whole number above 0.' };
    const base = n * row.factor;
    if (row.onHand != null && base > row.onHand) {
      return { ok: false, error: 'Only ' + Math.floor(row.onHand / row.factor) + ' ' + row.uom + ' on hand at ' + row.locCode + ' (' + row.onHand + ' EA).' };
    }
    return { ok: true, base };
  }
  function defaultBookoutUnits(row) { return Math.max(1, Math.floor(row.suspBase / row.factor) || 1); }

  /** Book-out comment: required (Zaynne, 1 Dec 2026). Trimmed; at least BOOKOUT_COMMENT_MIN characters. */
  const BOOKOUT_COMMENT_MIN = 3;
  function bookoutComment(c) { return String(c == null ? '' : c).replace(/\s+/g, ' ').trim(); }
  function bookoutCommentOk(c) { return bookoutComment(c).length >= BOOKOUT_COMMENT_MIN; }

  function bookoutReasonOk(code) { return BOOKOUT_REASONS.some(r => r.code === code); }
  /** multi-adjust row. `comment` is sent the way Canary7's own Multi Inventory Adjustment screen sends it. */
  function bookoutBody(row, units, comment, reason) {
    if (!bookoutReasonOk(reason)) throw new Error('Choose a book-out reason.');
    return [{ id: row.invId, adjustment_type_id: BOOKOUT_ADJUSTMENT_TYPE_ID, quantity: -Math.abs(Number(units)), reason_code: reason, comment: bookoutComment(comment) }];
  }

  function normOrder(r) {
    r = r || {};
    const status = num(r.leading_status_id != null ? r.leading_status_id : r.status_id);
    return {
      id: r.shipment_header_id != null ? r.shipment_header_id : r.id, number: String(r.shipment_number || ''),
      companyId: r.company_id, status, statusName: r.status_name || STATUS_NAMES[status] || ('Status ' + status),
      qty: num(r.quantity), unalloc: num(r.unallocated_qty), onHold: !!Number(r.on_hold),
      // Card 1172 kinds; card 1162's 'allocated' (an open pick) reads as 'picking'.
      kind: r.kind === 'allocated' ? 'picking' : (r.kind || (status === 1 ? 'unallocated' : 'picking')), created: toMs(r.created_at),
      covered: !!Number(r.covered_elsewhere),
      // This item's line(s) on the order (card 1172 shipment_detail_ids), for the line-level send-to-pool.
      detailIds: String(r.shipment_detail_ids == null ? '' : r.shipment_detail_ids).split(',').map(s => s.trim()).filter(s => /^\d+$/.test(s))
    };
  }

  /** Fully allocated orders this record now stops from shipping: what the ticket and the orders view lead with. */
  function isBlocking(o) { return (o.kind === 'short_picked' || o.kind === 'picking') && !o.covered; }
  /** Orders the ticket picker offers (Zaynne, 4 Dec 2026): never soft, unallocated, partial or covered elsewhere. */
  function ticketOrders(rows) { return (rows || []).filter(isBlocking); }
  /** Orders the pool screen offers: every open pick on this record, covered or not - sending the line back is what
   *  lets a covered order allocate from the other stock. */
  function poolOrders(rows) { return (rows || []).filter(o => o.kind === 'picking'); }
  /** Orders view: visible rows grouped by kind, plus how many were hidden because other stock covers them. */
  function orderGroups(rows) {
    const vis = (rows || []).filter(o => !o.covered);
    return {
      groups: Object.keys(KIND_LABELS).map(k => ({ kind: k, label: KIND_LABELS[k], rows: vis.filter(o => o.kind === k) })).filter(g => g.rows.length),
      hidden: (rows || []).length - vis.length
    };
  }
  /** Other-location rows from card 1174, quantities in that record's unit. */
  function normLoc(r) {
    r = r || {};
    const factor = num(r.factor) && num(r.factor) > 0 ? num(r.factor) : 1;
    const avail = num(r.available_quantity) || 0;
    const uom = r.uom || (factor > 1 ? 'x' + factor : 'EA');
    return {
      invId: r.inventory_id, locCode: r.location_code || '', type: r.location_type || r.location_class || '',
      tote: r.license_plate_no && Number(r.is_tote) ? String(r.license_plate_no) : null,
      factor, uom, availBase: avail,
      availText: factor > 1 ? (Math.floor(avail / factor) + ' ' + uom + (avail % factor ? ' + ' + (avail % factor) + ' EA' : '')) : avail + ' EA'
    };
  }
  /** Ticket result line from the proxy's per-order action (created | replied | followup | recent). */
  function ticketResultText(items) {
    const by = {};
    (items || []).forEach(t => { const a = t.action || (t.existing ? 'recent' : 'created'); (by[a] = by[a] || []); if (by[a].indexOf(String(t.id)) < 0) by[a].push(String(t.id)); });
    const ids = a => by[a].map(id => '#' + id).join(', ');
    const out = [];
    if (by.created) out.push((by.created.length === 1 ? 'Ticket created ' : by.created.length + ' tickets created ') + ids('created'));
    if (by.replied) out.push('Replied on ' + ids('replied'));
    if (by.followup) out.push('Follow-up ' + ids('followup') + ' created (the earlier ticket was closed)');
    if (by.recent) out.push('Already sent in the last 10 minutes: ' + ids('recent'));
    return out.length ? out.join('. ') + '.' : 'No ticket was needed.';
  }

  function trainingPayload(row, comment) {
    return {
      inventory_id: row.invId, warehouse_id: Number(warehouseId()), location_code: row.locCode, item_code: row.itemCode,
      description: row.desc, company_code: row.companyCode, company_id: row.companyId,
      suspended_qty: row.suspBase, uom: row.uom, factor: row.factor,
      short_picked_by: row.suspendedBy || null, short_pick_order: row.shortPickOrder || null, suspended_at: row.suspendedAt ? new Date(row.suspendedAt).toISOString() : null,
      reported_by: myUsername(), comment: String(comment || '').trim() || null, script_version: VERSION
    };
  }
  function ticketPayload(row, orders, bookedOut) {
    return {
      warehouse_id: Number(warehouseId()), company_id: row.companyId, company_code: row.companyCode,
      item_code: row.itemCode, description: row.desc, location_code: row.locCode, inventory_id: row.invId,
      orders: orders.map(o => ({ shipment_header_id: o.id, shipment_number: o.number })),
      booked_out_base: bookedOut || 0, requested_by: myUsername(), script_version: VERSION
    };
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function dmyhm(ms) {
    if (ms == null) return '-';
    const d = new Date(ms);
    return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + ' ' +
      String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function units(row, base) { return row.factor > 1 ? (base / row.factor) + ' ' + row.uom : base + ' EA'; }

  // ---------------------------------------------------------------------------
  // 3. STATE
  // ---------------------------------------------------------------------------
  const S = {
    screen: 'list',            // list | orders | bookout | ticket | moves | training
    rows: null, listError: null, listAt: 0,
    row: null,                 // the record a sub-screen is about
    menu: null,                // inventory id whose action sheet is open
    sheet: null,               // null | { kind: 'confirmClear'|'confirmPool'|'orderMenu'|'hold', ... }
    msg: null,                 // { kind: err|warn|ok|info, text }
    busy: false
  };
  const R = {
    logs: {},                  // item code -> { at, rows, promise }
    orders: {},                // inventory id -> { at, rows, error }
    sel: {},                   // shipment header id -> true (ticket selection)
    poolSel: {},               // shipment header id -> true (send-to-pool selection; starts EMPTY - the operator ticks)
    bookUnits: '', bookComment: '', bookReason: '', alsoTicket: false, alsoBookout: false,
    sort: null,                // null = default (most Orders Blocked first) | { col, dir }
    expanded: null,            // inventory id whose other-locations accordion is open (one at a time)
    locs: {},                  // inventory id -> { at, rows, error, promise } (card 1174)
    cleared: {},               // inventory id -> ms this handheld cleared it (see hiddenAsCleared)
    moveFilter: 'all', trainComment: '', holdComment: '',
    enrichQueue: [], enriching: false,
    open: false, badge: null
  };

  // ---------------------------------------------------------------------------
  // 4. AUDIO + HAPTICS  (Malpa Replen's set)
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
    ok: () => { tone([660, 990], 'sine', 0.12); vibrate([30]); },
    warn: () => { tone([520, 520], 'triangle', 0.14); vibrate([60, 30, 60]); },
    err: () => { tone([300, 180], 'sawtooth', 0.22); vibrate([120, 60, 120]); }
  };

  // ---------------------------------------------------------------------------
  // 5. CSS  (Malpa Replen's tokens and sizes, prefixed msp-)
  // ---------------------------------------------------------------------------
  function injectCSS() {
    if (document.getElementById('msp-styles')) return;
    const st = document.createElement('style');
    st.id = 'msp-styles';
    st.textContent = `
#msp-root{--bg:#f3f4f7;--surface:#fff;--subtle:#f8f9fb;--hover:#eef0f4;--sunken:#e8eaef;--border:#e2e4ea;--border-strong:#c9cdd6;
 --text:#14153f;--muted:#5f6372;--brand:#f26247;--brand-hover:#e0543b;--brand-subtle:#fdece7;--brand-on-subtle:#a52f19;--on-brand:#14153f;
 --focus:#4f7cff;--ok-bg:#def4e6;--ok-fg:#186a3c;--warn-bg:#fbeecf;--warn-fg:#855400;--crit-bg:#fde2de;--crit-fg:#a3261a;--info-bg:#e0eafc;--info-fg:#2a4f9e;
 --mono:'JetBrains Mono',ui-monospace,Menlo,Consolas,monospace;--font:'Inter',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
 position:relative;flex:1;min-height:0;background:var(--bg);color:var(--text);font:14px/1.45 var(--font);display:flex;flex-direction:column;}
#msp-tab-view{display:flex;flex-direction:column;height:calc(100vh - 55px);overflow:hidden;padding:0;position:relative;}
#msp-tab-view.msp-overlay{position:fixed;inset:0;height:auto;z-index:2000;}
#msp-root[data-theme="dark"]{--bg:#0f1114;--surface:#15181c;--subtle:#1a1e23;--hover:#1e2329;--sunken:#0b0d10;--border:rgb(255 255 255/.08);--border-strong:rgb(255 255 255/.16);
 --text:#edeff2;--muted:#9ea4ad;--brand:#f5836a;--brand-hover:#ff9a84;--brand-subtle:rgb(245 131 106/.14);--brand-on-subtle:#ffb4a3;--on-brand:#0f1114;
 --focus:#6ea8ff;--ok-bg:rgb(60 190 120/.16);--ok-fg:#86e0ab;--warn-bg:rgb(240 190 80/.16);--warn-fg:#f2cf72;--crit-bg:rgb(255 110 100/.16);--crit-fg:#ff9f9b;--info-bg:rgb(110 160 255/.16);--info-fg:#a8cbff;
 color-scheme:dark;}
#msp-root{color-scheme:light;}
#msp-root *{box-sizing:border-box;}
#msp-root button{font:inherit;color:inherit;cursor:pointer;}
#msp-root button:disabled{opacity:.45;cursor:default;}
#msp-root button:focus-visible,#msp-root input:focus-visible,#msp-root textarea:focus-visible{outline:2px solid var(--focus);outline-offset:2px;}
#msp-root .msp-mono{font-family:var(--mono);font-variant-numeric:tabular-nums;}
.msp-bar{display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--surface);border-bottom:1px solid var(--border);flex-shrink:0;}
.msp-head{flex:1;min-width:0;}
.msp-close,.msp-theme,.msp-icon-btn{width:36px;height:36px;border:1px solid var(--border);border-radius:6px;background:var(--subtle);display:grid;place-items:center;flex-shrink:0;}
.msp-close{font-size:20px;line-height:1;}
.msp-title{min-width:0;font-weight:600;font-size:15px;}
.msp-title small{display:block;font-weight:400;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.msp-count{flex-shrink:0;border:1px solid var(--border);background:var(--subtle);border-radius:999px;padding:4px 8px;font-size:12px;font-weight:500;display:flex;gap:6px;align-items:center;}
.msp-count b{background:var(--brand-subtle);color:var(--brand-on-subtle);border-radius:999px;padding:0 6px;font-size:11px;}
.msp-body{flex:1;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:8px;min-height:0;overscroll-behavior:contain;}
.msp-body>*{flex-shrink:0;}
.msp-label{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:2px 2px 0;}
.msp-hint{font-size:11px;color:var(--muted);}
.msp-banner{border-radius:6px;padding:8px 10px;font-size:13px;}
.msp-banner.err{background:var(--crit-bg);color:var(--crit-fg);}
.msp-banner.warn{background:var(--warn-bg);color:var(--warn-fg);}
.msp-banner.ok{background:var(--ok-bg);color:var(--ok-fg);}
.msp-banner.info{background:var(--info-bg);color:var(--info-fg);}
/* The suspense table. Like Canary7's own grids it keeps real column widths and scrolls sideways
   when the screen is narrower (TC51 ~360px css), instead of squashing the columns together.
   Actions (the dots) come first so they are always on screen. */
.msp-tscroll{overflow-x:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;border:1px solid var(--border);border-radius:8px;background:var(--surface);}
.msp-table{width:max-content;min-width:100%;}
/* Columns are wide enough for the FULL heading names (Zaynne, 1 Dec 2026), which are never cut:
   Location | Item | Qty | Orders Blocked | Orders Unable To Allocate | Suspended By | Time Suspended.
   Every heading and its data start at the left of the column, like Canary7's grids.
   Headings are sort buttons (0.4.0); the row itself opens the other-locations accordion. */
.msp-tr{display:grid;grid-template-columns:36px 118px 176px 64px 120px 186px 124px 116px;gap:12px;align-items:center;padding:4px 12px 4px 0;min-height:44px;}
.msp-tr[data-act="expand"]{cursor:pointer;}
.msp-sort{border:0;background:none;padding:0;font:inherit;letter-spacing:inherit;text-transform:inherit;color:inherit;white-space:nowrap;text-align:left;min-height:28px;}
.msp-sort[aria-sort="ascending"],.msp-sort[aria-sort="descending"]{color:var(--text);}
.msp-sort i{font-style:normal;margin-left:3px;}
/* Other-locations accordion: pinned to the visible width while the table scrolls sideways; 5 rows, then it scrolls. */
.msp-acc{position:sticky;left:0;width:calc(100vw - 34px);max-width:504px;border-top:1px solid var(--border);background:var(--subtle);padding:6px 10px 8px;display:grid;gap:4px;}
.msp-acc-h{font-size:11px;color:var(--muted);display:flex;justify-content:space-between;gap:8px;}
.msp-acc-list{max-height:200px;overflow-y:auto;overscroll-behavior:contain;background:var(--surface);border:1px solid var(--border);border-radius:6px;}
.msp-acc-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:0 8px;align-items:center;min-height:40px;padding:3px 10px;}
.msp-acc-row+.msp-acc-row{border-top:1px solid var(--border);}
.msp-acc-row b{font-family:var(--mono);font-size:12px;font-weight:500;overflow-wrap:anywhere;}
.msp-acc-row small{display:block;font-size:10px;color:var(--muted);}
.msp-acc-row span{font-family:var(--mono);font-size:12px;font-weight:600;text-align:right;}
.msp-ord.blk{background:var(--crit-bg);color:var(--crit-fg);}
.msp-select{appearance:auto;font:500 15px var(--font);}
.msp-tr+.msp-tr{border-top:1px solid var(--border);}
.msp-th{min-height:28px;padding-top:0;padding-bottom:0;background:var(--subtle);font-size:9px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);}
.msp-th span{white-space:nowrap;}
.msp-td{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:11px;text-align:left;}
/* Codes wrap rather than truncate: a cut-off location is a wrong location. */
.msp-td.msp-loc{font-family:var(--mono);font-size:12px;font-weight:500;white-space:normal;overflow-wrap:anywhere;line-height:1.25;}
.msp-td.msp-item{font-family:var(--mono);font-size:11px;white-space:normal;overflow-wrap:anywhere;line-height:1.25;}
.msp-td.msp-num{font-family:var(--mono);font-weight:600;}
.msp-td.msp-age{font-family:var(--mono);font-size:11px;}
.msp-td.msp-age.warn{color:var(--warn-fg);font-weight:600;}
.msp-td.msp-age.crit{color:var(--crit-fg);font-weight:600;}
.msp-td.msp-by{color:var(--muted);}
.msp-ord{justify-self:start;min-width:22px;height:20px;border-radius:999px;background:var(--sunken);color:var(--muted);font:600 11px var(--mono);display:grid;place-items:center;padding:0 5px;}
.msp-ord.has{background:var(--brand-subtle);color:var(--brand-on-subtle);}
.msp-dots{width:30px;height:40px;border:0;background:none;display:grid;place-items:center;color:var(--muted);}
.msp-tr>.msp-dots{width:36px;justify-self:center;}
.msp-tr.msp-open{background:var(--brand-subtle);}
.msp-empty{padding:18px 12px;text-align:center;color:var(--muted);font-size:13px;}
.msp-center{text-align:center;padding:36px 16px;display:grid;gap:12px;justify-items:center;}
.msp-center .msp-bignum{font-size:40px;font-weight:700;}
/* Record card on every sub-screen (Malpa Replen's job card). */
.msp-card{background:var(--surface);border:1px solid var(--border);border-radius:8px;overflow:hidden;box-shadow:0 1px 2px rgb(20 21 63/.06),0 8px 24px -12px rgb(20 21 63/.18);}
.msp-leg{padding:6px 8px;display:grid;grid-template-columns:32px minmax(0,1fr) auto;gap:2px 10px;align-items:center;}
.msp-k{font-size:9px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);}
.msp-v{font-family:var(--mono);font-size:15px;font-weight:500;overflow-wrap:anywhere;}
.msp-r{font-family:var(--mono);font-size:10px;color:var(--muted);text-align:right;}
.msp-sub{padding:6px 8px;background:var(--subtle);border-top:1px solid var(--border);display:grid;gap:3px;}
.msp-code{font-family:var(--mono);font-size:12px;font-weight:500;}
.msp-desc{font-size:11px;color:var(--muted);}
.msp-chip{display:inline-block;background:var(--brand);color:var(--on-brand);font-weight:700;border-radius:999px;padding:0 7px;line-height:1.5;font-variant-numeric:tabular-nums;font-size:12px;}
.msp-meta{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:var(--muted);}
.msp-meta b{color:var(--text);}
/* Lists: orders, movements */
.msp-list{background:var(--surface);border:1px solid var(--border);border-radius:6px;overflow:hidden;}
.msp-lrow{display:grid;grid-template-columns:28px minmax(0,1fr) auto 32px;gap:8px;align-items:center;padding:0 0 0 10px;min-height:52px;}
.msp-lrow.msp-nosel{grid-template-columns:minmax(0,1fr) auto 32px;}
.msp-lrow+.msp-lrow{border-top:1px solid var(--border);}
.msp-lmain{min-width:0;}
.msp-lmain div{font-family:var(--mono);font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.msp-lmain small{display:block;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.msp-check{width:22px;height:22px;accent-color:var(--brand);margin:0;}
.msp-pill{font-size:11px;font-weight:600;border-radius:999px;padding:2px 8px;white-space:nowrap;background:var(--sunken);color:var(--muted);}
.msp-pill.pool{background:var(--info-bg);color:var(--info-fg);}
.msp-pill.alloc{background:var(--warn-bg);color:var(--warn-fg);}
.msp-pill.hold{background:var(--crit-bg);color:var(--crit-fg);}
.msp-pill.ok{background:var(--ok-bg);color:var(--ok-fg);}
.msp-pill.transfer{background:var(--info-bg);color:var(--info-fg);}
.msp-pill.adjust{background:var(--crit-bg);color:var(--crit-fg);}
.msp-pill.checkin{background:var(--ok-bg);color:var(--ok-fg);}
.msp-pill.replen{background:var(--warn-bg);color:var(--warn-fg);}
.msp-mrow{display:grid;grid-template-columns:62px minmax(0,1fr) auto;gap:2px 8px;padding:6px 10px;font-size:12px;align-items:center;}
.msp-mrow+.msp-mrow{border-top:1px solid var(--border);}
.msp-mrow .msp-t{font-family:var(--mono);font-size:11px;color:var(--muted);grid-row:span 2;}
.msp-mrow .msp-ml{font-family:var(--mono);font-weight:500;overflow-wrap:anywhere;}
.msp-mrow .msp-ml.here{color:var(--brand-on-subtle);}
.msp-mrow .msp-mq{font-family:var(--mono);font-weight:600;text-align:right;}
.msp-mrow small{font-size:10px;color:var(--muted);}
.msp-chips{display:flex;gap:2px;background:var(--sunken);border-radius:6px;padding:2px;overflow-x:auto;}
.msp-chips button{border:0;background:none;border-radius:4px;padding:4px 8px;font-size:12px;font-weight:600;color:var(--muted);white-space:nowrap;}
.msp-chips button[aria-selected="true"]{background:var(--surface);color:var(--text);}
/* Inputs (Malpa Replen sizes) */
.msp-input,.msp-textarea{width:100%;min-width:0;border:1px solid var(--border-strong);border-radius:6px;background:var(--subtle);color:var(--text);}
.msp-input{height:44px;font:500 16px var(--mono);padding:0 12px;}
.msp-textarea{min-height:72px;font:14px/1.4 var(--font);padding:8px 10px;resize:vertical;}
.msp-input:focus,.msp-textarea:focus{border-color:var(--focus);outline:none;box-shadow:0 0 0 3px rgb(79 124 255/.2);}
.msp-btn{height:44px;padding:0 16px;border-radius:6px;border:1px solid var(--border-strong);background:var(--surface);font-weight:600;}
.msp-btn.msp-primary{background:var(--brand);border-color:var(--brand);color:var(--on-brand);}
.msp-btn.msp-danger{background:var(--crit-fg);border-color:var(--crit-fg);color:#fff;}
.msp-btn.msp-ghost{border-color:transparent;background:none;color:var(--muted);font-weight:500;}
.msp-sheet .msp-btn.msp-ghost{height:36px;}
.msp-stepper{display:grid;grid-template-columns:44px minmax(0,1fr) 44px;gap:6px;}
.msp-stepper button{height:44px;font-size:22px;font-weight:600;border-radius:6px;border:1px solid var(--border-strong);background:var(--subtle);}
.msp-stepper input{height:44px;text-align:center;font:700 22px var(--mono);border:1px solid var(--border-strong);border-radius:6px;background:var(--surface);color:var(--text);min-width:0;}
.msp-toggle{display:flex;align-items:center;gap:10px;background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:10px 12px;font-size:13px;font-weight:600;}
.msp-toggle small{display:block;font-weight:400;font-size:11px;color:var(--muted);}
.msp-dock{flex-shrink:0;display:grid;gap:6px;padding:6px 8px;background:var(--surface);border-top:1px solid var(--border);}
.msp-dock .msp-btn{width:100%;}
.msp-foot{display:flex;justify-content:space-between;gap:8px;padding:4px 8px 6px;background:var(--surface);flex-shrink:0;}
.msp-foot .msp-btn{min-width:80px;height:32px;padding:0 10px;font-size:13px;}
#msp-root.msp-short .msp-foot{display:none;}
/* Action sheet (Malpa Replen's skip sheet) */
.msp-scrim{position:absolute;inset:0;background:rgb(20 21 63/.35);z-index:5;}
.msp-sheet{position:absolute;left:0;right:0;bottom:0;background:var(--surface);border-radius:14px 14px 0 0;padding:12px 12px 8px;display:flex;flex-direction:column;gap:8px;z-index:6;max-height:92%;box-shadow:0 -8px 30px rgb(20 21 63/.25);}
.msp-sheet h2{font-size:15px;margin:0;}
.msp-sheet h2 small{display:block;font-weight:400;font-size:11px;color:var(--muted);font-family:var(--mono);}
.msp-opts{overflow-y:auto;display:grid;gap:4px;min-height:0;overscroll-behavior:contain;}
.msp-opt{text-align:left;border:1px solid var(--border);background:var(--subtle);border-radius:6px;padding:7px 12px;min-height:48px;display:grid;grid-template-columns:22px minmax(0,1fr);gap:2px 10px;align-items:center;}
.msp-opt svg{grid-row:span 2;color:var(--brand);}
.msp-opt b{font-size:14px;}
.msp-opt span{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;}
.msp-opt.danger svg,.msp-opt.danger b{color:var(--crit-fg);}
.msp-toast{position:absolute;left:12px;right:12px;bottom:70px;background:var(--text);color:var(--surface);border-radius:6px;padding:10px 12px;font-size:13px;z-index:8;transition:opacity .18s;}
.msp-toast[data-show="0"]{opacity:0;pointer-events:none;}
.msp-crash{background:var(--crit-bg);color:var(--crit-fg);padding:12px;border-radius:6px;font:12px var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;}
/* Sidebar nav item: same pattern as Malpa Replen, plus the count badge */
#msp-nav-li{order:-1;}
#msp-nav{display:flex !important;align-items:center;gap:10px;padding:10px 12px;color:#f5836a !important;font-weight:600;cursor:pointer;transition:background .1s;text-decoration:none !important;position:relative;}
#msp-nav:hover{background:rgb(245 131 106/.12);}
#msp-nav .msp-nav-icon{width:20px;height:20px;flex-shrink:0;display:flex;align-items:center;justify-content:center;}
#msp-nav .msp-nav-label{font-size:17px;font-weight:600;}
#msp-nav-badge{margin-left:auto;min-width:22px;height:20px;padding:0 6px;border-radius:999px;background:#f26247;color:#14153f;font:700 12px/20px 'JetBrains Mono',ui-monospace,monospace;text-align:center;}
#msp-nav-badge[hidden]{display:none;}
/* Sidebar collapsed: the label is hidden by C7, so pin the badge to the icon's corner. */
body.sidebar-minimized #msp-nav-badge{position:absolute;top:2px;left:22px;min-width:16px;height:16px;padding:0 4px;font-size:10px;line-height:16px;}
#msp-tab-badge{margin-left:4px;min-width:18px;height:16px;padding:0 5px;border-radius:999px;background:#f26247;color:#14153f;font:700 10px/16px 'JetBrains Mono',ui-monospace,monospace;text-align:center;}
#msp-tab-badge[hidden]{display:none;}
@media (min-width:768px){#msp-root .msp-body,#msp-root .msp-foot,#msp-root .msp-dock{width:100%;max-width:520px;margin:0 auto;}}
`;
    document.head.appendChild(st);
  }

  // ---------------------------------------------------------------------------
  // 6. ICONS
  // ---------------------------------------------------------------------------
  const svg = (d, w) => '<svg viewBox="0 0 24 24" width="' + (w || 20) + '" height="' + (w || 20) + '" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + d + '</svg>';
  const I = {
    nav: svg('<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>'),
    dots: svg('<circle cx="12" cy="5" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="12" cy="19" r="1.4"/>'),
    orders: svg('<path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><rect x="9" y="3" width="6" height="4" rx="1"/><path d="M9 12h6M9 16h4"/>'),
    pool: svg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>'),
    bookout: svg('<path d="M21 8 12 3 3 8v8l9 5 9-5Z"/><path d="M8 12h8"/>'),
    ticket: svg('<path d="M4 4h16v12H5.2L4 17.2Z"/><path d="M8 9h8M8 12h5"/>'),
    clear: svg('<path d="M20 6 9 17l-5-5"/>'),
    moves: svg('<path d="M7 7h10l-3-3M17 17H7l3 3"/>'),
    training: svg('<path d="M22 10 12 5 2 10l10 5 10-5Z"/><path d="M6 12v5c3 2 9 2 12 0v-5"/>'),
    back: svg('<path d="M15 18l-6-6 6-6"/>', 18),
    refresh: svg('<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>', 18),
    sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>', 18),
    moon: svg('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>', 18)
  };

  // ---------------------------------------------------------------------------
  // 7. SIDEBAR NAV + BADGE
  // ---------------------------------------------------------------------------
  let _navClick = false;
  function attachNavClick() {
    if (_navClick) return;
    _navClick = true;
    document.addEventListener('click', (e) => {
      const nav = document.getElementById('msp-nav');
      if (!nav) return;
      if (nav === e.target || nav.contains(e.target)) { e.preventDefault(); e.stopPropagation(); open(); }
    }, true);
  }
  function injectNav() {
    attachNavClick();
    injectCSS(); // idempotent; the MutationObserver path can add the nav after tryInject has given up
    if (document.getElementById('msp-nav')) return;
    const ul = document.querySelector('div.sidebar nav ul.nav');
    if (!ul) return;
    const li = document.createElement('li');
    li.id = 'msp-nav-li'; li.className = 'nav-item ng-star-inserted';
    const a = document.createElement('a');
    a.id = 'msp-nav'; a.className = 'nav-link ng-star-inserted'; a.setAttribute('href', 'javascript:void(0)');
    a.innerHTML = '<span class="msp-nav-icon">' + I.nav + '</span><span class="msp-nav-label">Suspense</span><span id="msp-nav-badge" hidden></span>';
    li.appendChild(a);
    ul.insertBefore(li, ul.firstChild);
    paintBadge();
  }
  /** Number of suspended records, beside the sidebar item and on our tab. Hidden at 0 or unknown. */
  function paintBadge() {
    const n = R.badge;
    ['msp-nav-badge', 'msp-tab-badge'].forEach(id => {
      const b = document.getElementById(id);
      if (!b) return;
      if (n == null || n <= 0) { b.hidden = true; b.textContent = ''; }
      else { b.hidden = false; b.textContent = n > 99 ? '99+' : String(n); }
    });
    const nav = document.getElementById('msp-nav');
    if (nav) nav.setAttribute('title', n == null ? 'Suspense' : n + ' suspended ' + (n === 1 ? 'location' : 'locations'));
  }
  let _badgeTimer = null;
  function startBadgePolling() {
    if (_badgeTimer) return;
    refreshBadge();
    _badgeTimer = setInterval(() => { if (document.visibilityState === 'visible') refreshBadge(); }, BADGE_POLL_MS);
  }
  async function refreshBadge() {
    // While the screen is open the list itself keeps the badge current.
    if (R.open && S.rows) { R.badge = S.rows.length; paintBadge(); return; }
    const r = await proxy('GET', '/suspense/count?warehouse_id=' + warehouseId());
    if (r.ok && r.body && num(r.body.count) != null) R.badge = num(r.body.count);
    paintBadge();
  }

  // ---------------------------------------------------------------------------
  // 8. SHELL  (Malpa Replen's real-tab framework, unchanged apart from the prefix)
  // ---------------------------------------------------------------------------
  const T7 = { mode: null, bar: null, content: null, prevLi: null, prevPanel: null, obs: null, net: null, activatedAt: 0, syncing: false, sbMin: false, brMin: false };

  function measureHeight() {
    const panel = document.getElementById('msp-tab-view');
    if (!panel || T7.mode !== 'tab') return;
    const vv = window.visualViewport;
    const h = Math.floor((vv ? vv.height : window.innerHeight) - panel.getBoundingClientRect().top);
    if (h > 100) { panel.style.height = h + 'px'; panel.style.maxHeight = h + 'px'; }
    const root = document.getElementById('msp-root');
    if (root) root.classList.toggle('msp-short', h > 0 && h < 380);
  }
  function otherPanels() {
    if (!T7.content) return [];
    return Array.from(T7.content.querySelectorAll(':scope > tab, :scope > .tab-pane')).filter(p => p.id !== 'msp-tab-view');
  }
  function otherLis() {
    if (!T7.bar) return [];
    return Array.from(T7.bar.querySelectorAll('li.nav-item')).filter(li => li.id !== 'msp-tab-li');
  }
  function setLiActive(li, on) {
    if (!li) return;
    li.classList.toggle('active', on);
    const a = li.querySelector('a.nav-link');
    if (a) { a.classList.toggle('active', on); a.setAttribute('aria-selected', on ? 'true' : 'false'); }
  }
  function hideOthers() {
    otherPanels().forEach(p => {
      if (p.dataset.mspPrevDisplay === undefined) p.dataset.mspPrevDisplay = p.style.display || '';
      p.style.display = 'none';
    });
  }
  function restoreOthers() {
    otherPanels().forEach(p => {
      if (p.dataset.mspPrevDisplay !== undefined) { p.style.display = p.dataset.mspPrevDisplay; delete p.dataset.mspPrevDisplay; }
    });
  }
  function ourTabActive() {
    if (T7.mode === 'overlay') return true;
    const p = document.getElementById('msp-tab-view');
    return !!(p && p.classList.contains('active'));
  }
  function showOurs() {
    const li = document.getElementById('msp-tab-li'), panel = document.getElementById('msp-tab-view');
    if (!li || !panel || T7.mode !== 'tab') return;
    T7.syncing = true;
    otherLis().forEach(o => setLiActive(o, false));
    hideOthers();
    setLiActive(li, true);
    panel.classList.add('active');
    panel.style.display = '';
    T7.activatedAt = Date.now();
    T7.syncing = false;
    setTimeout(measureHeight, 30);
  }
  function hideOurs() {
    const li = document.getElementById('msp-tab-li'), panel = document.getElementById('msp-tab-view');
    if (!li || !panel || T7.mode !== 'tab') return;
    T7.syncing = true;
    setLiActive(li, false);
    panel.classList.remove('active');
    panel.style.display = 'none';
    restoreOthers();
    T7.syncing = false;
  }
  function syncTabs() {
    if (T7.syncing || T7.mode !== 'tab') return;
    const li = document.getElementById('msp-tab-li');
    if (!li) return;
    const others = otherLis().filter(o => o.classList.contains('active'));
    if (others.length && li.classList.contains('active') && Date.now() - T7.activatedAt < 1200) { showOurs(); return; }
    if (others.length) hideOurs();
  }
  function onTabBarClick(e) {
    const li = e.target.closest ? e.target.closest('li.nav-item') : null;
    if (!li || li.id === 'msp-tab-li') return;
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
    let root = document.getElementById('msp-root');
    if (root) return root;
    const panel = document.createElement('div');
    panel.id = 'msp-tab-view';
    root = document.createElement('div');
    root.id = 'msp-root';
    root.innerHTML =
      '<div class="msp-bar" id="msp-bar"></div>' +
      '<div class="msp-body" id="msp-body"></div>' +
      '<div class="msp-dock" id="msp-dock" hidden></div>' +
      '<div class="msp-foot" id="msp-foot" hidden></div>' +
      '<div id="msp-overlay"></div>' +
      '<div class="msp-toast" id="msp-toast" data-show="0" role="status" aria-live="polite"></div>';
    panel.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', onKey);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);

    const bar = document.querySelector('ul.nav.nav-tabs[role="tablist"]');
    const content = document.querySelector('div.tab-content');
    if (bar && content) {
      T7.mode = 'tab'; T7.bar = bar; T7.content = content;
      T7.prevLi = bar.querySelector('li.nav-item.active');
      T7.prevPanel = content.querySelector(':scope > .tab-pane.active, :scope > tab.active');
      const li = document.createElement('li');
      li.id = 'msp-tab-li';
      li.className = 'nav-item';
      li.innerHTML = '<a class="nav-link" aria-selected="false" href="javascript:void(0)" style="display:inline-flex;align-items:center;gap:6px;padding-right:8px;">' +
        'Suspense<span id="msp-tab-badge" hidden></span><span id="msp-tab-close" title="Close (Esc)" style="display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;' +
        'font-size:14px;line-height:1;color:#384042;cursor:pointer;opacity:.6;margin-left:2px;-webkit-tap-highlight-color:transparent;">x</span></a>';
      bar.appendChild(li);
      li.querySelector('#msp-tab-close').addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); closeUI(); });
      li.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#msp-tab-close')) return; e.preventDefault(); showOurs(); });
      panel.className = 'tab-pane';
      content.appendChild(panel);
      watchTabs();
      window.addEventListener('resize', measureHeight);
      if (window.visualViewport) window.visualViewport.addEventListener('resize', measureHeight);
    } else {
      T7.mode = 'overlay';
      panel.className = 'msp-overlay';
      document.body.appendChild(panel);
    }
    T7.sbMin = document.body.classList.contains('sidebar-minimized');
    T7.brMin = document.body.classList.contains('brand-minimized');
    document.body.classList.add('sidebar-minimized', 'brand-minimized');
    return root;
  }

  function closeUI() {
    if (T7.obs) { T7.obs.disconnect(); T7.obs = null; }
    if (T7.net) { clearInterval(T7.net); T7.net = null; }
    if (T7.bar) T7.bar.removeEventListener('click', onTabBarClick, true);
    window.removeEventListener('resize', measureHeight);
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', measureHeight);
    T7.syncing = true;
    if (!T7.sbMin) document.body.classList.remove('sidebar-minimized');
    if (!T7.brMin) document.body.classList.remove('brand-minimized');
    const li = document.getElementById('msp-tab-li');
    const wasActive = !!(li && li.classList.contains('active'));
    if (T7.mode === 'tab') restoreOthers();
    if (li) li.remove();
    const panel = document.getElementById('msp-tab-view');
    if (panel) panel.remove();
    if (T7.mode === 'tab' && wasActive) {
      const lis = T7.bar ? Array.from(T7.bar.querySelectorAll('li.nav-item')) : [];
      const panes = T7.content ? Array.from(T7.content.querySelectorAll(':scope > tab, :scope > .tab-pane')) : [];
      const pli = T7.prevLi && document.contains(T7.prevLi) ? T7.prevLi : lis[lis.length - 1];
      const ppn = T7.prevPanel && document.contains(T7.prevPanel) ? T7.prevPanel : panes[panes.length - 1];
      setLiActive(pli, true);
      if (ppn) { ppn.classList.add('active'); ppn.style.display = ''; }
    }
    T7.syncing = false;
    T7.mode = null; T7.bar = null; T7.content = null;
    S.sheet = null; S.menu = null;
    R.open = false;
  }

  function currentTheme() {
    try { const t = localStorage.getItem('msp_theme') || localStorage.getItem('mrp_theme'); if (t === 'light' || t === 'dark') return t; } catch (_) {}
    try { if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'; } catch (_) {}
    return 'light';
  }
  function applyTheme() {
    const root = document.getElementById('msp-root');
    if (!root) return;
    const t = currentTheme();
    root.dataset.theme = t;
    const b = document.getElementById('msp-theme-btn');
    if (b) { b.innerHTML = t === 'dark' ? I.sun : I.moon; b.setAttribute('aria-label', t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'); }
  }
  function toggleTheme() {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('msp_theme', next); } catch (_) {}
    applyTheme();
  }

  let _toastT = null;
  function toast(text) {
    const t = document.getElementById('msp-toast');
    if (!t) return;
    t.textContent = text; t.dataset.show = '1';
    clearTimeout(_toastT); _toastT = setTimeout(() => { t.dataset.show = '0'; }, 2600);
  }

  let _expiredShown = false;
  function showSessionExpired() {
    const root = document.getElementById('msp-root');
    if (!root || _expiredShown) return;
    S.msg = { kind: 'err', text: 'Your Canary7 session has expired. Close Suspense, sign in to Canary7 again, then reopen it.' };
    _expiredShown = true;
    render();
  }

  // ---------------------------------------------------------------------------
  // 9. DATA
  // ---------------------------------------------------------------------------
  async function loadList(force) {
    if (!force && S.rows && Date.now() - S.listAt < LIST_TTL) return S.rows;
    const r = await proxy('GET', '/suspense/list?warehouse_id=' + warehouseId() + (force ? '&fresh=1' : ''));
    if (r.ok && r.body && Array.isArray(r.body.rows)) {
      const prev = {};
      (S.rows || []).forEach(x => { prev[x.invId] = x; });
      const now = Date.now();
      Object.keys(R.cleared).forEach(k => { if (now - R.cleared[k] > CLEARED_HOLD_MS) delete R.cleared[k]; });
      S.rows = sortRows(r.body.rows.map(normRow).filter(x => x.suspBase > 0 && !hiddenAsCleared(x, R.cleared, now)).map(x => {
        // Keep what the log already told us about this record.
        const p = prev[x.invId];
        if (p && !x.suspendedBy && p.suspendedBy) { x.suspendedBy = p.suspendedBy; if (x.suspendedAt == null) x.suspendedAt = p.suspendedAt; }
        return x;
      }), R.sort);
      S.listError = null; S.listAt = Date.now();
      R.badge = S.rows.length; paintBadge();
      queueEnrich(S.rows.filter(x => !x.suspendedBy));
    } else {
      S.listError = proxyError(r, 'The suspense list');
    }
    return S.rows;
  }

  /**
   * Every page of the item's inventory log for the last MOVES_MONTHS months (pages of LOG_PAGE, at most
   * LOG_MAX_PAGES, one after another - C7 dislikes parallel calls). `truncated` when the cap was hit.
   */
  async function readAllLogs(params, get) {
    const all = [];
    for (let page = 1; page <= LOG_MAX_PAGES; page++) {
      const body = await (get || loggingGet)('inventory_log/list', Object.assign({}, params, { 'per-page': LOG_PAGE, page }));
      const rows = Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : []);
      all.push(...rows);
      if (rows.length < LOG_PAGE) return { rows: all, truncated: false };
    }
    return { rows: all, truncated: true };
  }
  /** The item's inventory log, cached briefly. */
  function fetchLogs(row, force) {
    const key = row.itemCode + '|' + row.companyId;
    const c = R.logs[key];
    if (!force && c && c.rows && Date.now() - c.at < LOG_TTL) return Promise.resolve(c.rows);
    if (!force && c && c.promise) return c.promise;
    const p = readAllLogs(Object.assign({ item_code: row.itemCode, company_id: row.companyId, sort: '-transaction_time' }, logWindow(Date.now(), MOVES_MONTHS)))
      .then(res => { R.logs[key] = { at: Date.now(), rows: res.rows, truncated: res.truncated }; return res.rows; })
      .catch(e => { delete R.logs[key]; throw e; });
    R.logs[key] = Object.assign({}, c || {}, { promise: p });
    return p;
  }

  /** Fill "Suspended by" (and the time, if the card had none) one item at a time - C7 dislikes parallel calls. */
  function queueEnrich(rows) {
    rows.forEach(r => { if (R.enrichQueue.indexOf(r) === -1) R.enrichQueue.push(r); });
    if (R.enriching) return;
    R.enriching = true;
    (async () => {
      while (R.enrichQueue.length) {
        const row = R.enrichQueue.shift();
        try {
          const who = findSuspender(await fetchLogs(row), row);
          if (who) { row.suspendedBy = who.username || row.suspendedBy; if (row.suspendedAt == null) row.suspendedAt = who.at; }
          else if (!row.suspendedBy) row.suspendedBy = '?';
          if (S.screen === 'list') renderBody();
        } catch (e) { if (e && e.code === 'SESSION_EXPIRED') { R.enrichQueue = []; break; } }
      }
      R.enriching = false;
    })();
  }

  /** Affected orders for one record. One request in flight per record; resolves the rows or null. */
  function loadOrders(row, force) {
    if (!row) return Promise.resolve(null);
    const c = R.orders[row.invId];
    if (!force && c && c.rows) return Promise.resolve(c.rows);
    if (!force && c && c.promise) return c.promise;
    const p = proxy('GET', '/suspense/orders' + qs({ item_id: row.itemId, location_id: row.locId, inventory_id: row.invId, company_id: row.companyId, warehouse_id: warehouseId() }, true))
      .then(r => {
        if (r.ok && r.body && Array.isArray(r.body.rows)) R.orders[row.invId] = { at: Date.now(), rows: r.body.rows.map(normOrder) };
        else R.orders[row.invId] = { at: Date.now(), rows: null, error: proxyError(r, 'The affected-orders card') };
        return R.orders[row.invId].rows;
      });
    R.orders[row.invId] = { loading: true, promise: p };
    return p;
  }

  /** Other available stock of the item (card 1174) for the row accordion. One request in flight per record. */
  function loadLocs(row, force) {
    if (!row) return Promise.resolve(null);
    const c = R.locs[row.invId];
    if (!force && c && c.rows && Date.now() - c.at < LIST_TTL) return Promise.resolve(c.rows);
    if (!force && c && c.promise) return c.promise;
    const p = proxy('GET', '/suspense/locations' + qs({ item_id: row.itemId, inventory_id: row.invId, warehouse_id: warehouseId() }, true))
      .then(r => {
        if (r.ok && r.body && Array.isArray(r.body.rows)) R.locs[row.invId] = { at: Date.now(), rows: r.body.rows.map(normLoc) };
        else R.locs[row.invId] = { at: Date.now(), rows: null, error: proxyError(r, 'Other locations') };
        return R.locs[row.invId].rows;
      });
    R.locs[row.invId] = { loading: true, promise: p };
    return p;
  }

  /** Live inventory record by id. location_code is a prefix match, so filter on id. Null = gone (booked out to 0). */
  async function readRecord(row) {
    const rows = await legacyGet('inventory/inventory', { location_code: row.locCode, 'per-page': 100 });
    return (Array.isArray(rows) ? rows : []).find(x => String(x.id) === String(row.invId)) || null;
  }

  async function findHeader(o) {
    const rows = await outboundGet('shipment/shipment-header', { company_id: o.companyId, shipment_number: o.number });
    const list = Array.isArray(rows) ? rows : (rows && Array.isArray(rows.data) ? rows.data : []);
    return list.find(h => String(h.shipment_number) === o.number) || null;
  }

  function audit(action, row, extra) {
    // Fire-and-forget: the floor never waits on the audit trail.
    proxy('POST', '/suspense/audit', Object.assign({
      action, at: Date.now(), username: myUsername(), warehouse_id: Number(warehouseId()),
      inventory_id: row && row.invId, location_code: row && row.locCode, item_code: row && row.itemCode, script_version: VERSION
    }, extra || {}));
  }

  // ---------------------------------------------------------------------------
  // 10. ACTIONS
  // ---------------------------------------------------------------------------
  function setMsg(kind, text) { S.msg = { kind, text }; if (kind === 'err') sound.err(); else if (kind === 'ok') sound.ok(); else if (kind === 'warn') sound.warn(); }
  function go(screen, row) {
    S.screen = screen; S.row = row || S.row; S.menu = null; S.sheet = null; S.msg = null;
    render();
  }
  function backToList() { S.screen = 'list'; S.row = null; S.sheet = null; S.msg = null; render(); loadList(false).then(render); }
  function dropRow(row) {
    if (!S.rows) return;
    S.rows = S.rows.filter(x => x.invId !== row.invId);
    R.badge = S.rows.length; paintBadge();
  }

  /** Clear suspense, then read the record back: success is suspended_quantity 0, not the 200. */
  async function clearSuspense(row) {
    await legacyGet('inventory/inventory/clear-suspense', CLEAR_SUSPENSE_PARAMS(row));
    const rec = await readRecord(row);
    const left = rec ? Number(rec.suspended_quantity) || 0 : 0;
    if (left > 0) {
      const e = new Error('Canary7 answered, but ' + left + ' EA is still suspended at ' + row.locCode + '. Nothing was cleared.');
      e.stillSuspended = left; throw e;
    }
    row.suspBase = 0;
    R.cleared[row.invId] = Date.now();
    if (rec) row.onHand = Number(rec.on_hand_quantity);
    return rec;
  }

  async function doClear(row) {
    S.busy = true; S.sheet = null; render();
    try {
      await clearSuspense(row);
      audit('clear_suspense', row);
      dropRow(row);
      setMsg('ok', 'Suspense cleared at ' + row.locCode + ' for ' + row.itemCode + '.');
      S.screen = 'list'; S.row = null;
    } catch (e) { if (e.code !== 'SESSION_EXPIRED') setMsg('err', 'Clear suspense failed: ' + e.message); }
    S.busy = false; render();
  }

  /** A line's status: the outbound read gives leadingStatus (number, or an object with id) or leading_status_id. */
  function lineStatus(l) {
    const v = l ? (l.leadingStatus != null ? l.leadingStatus : l.leading_status_id) : null;
    return Number(v && typeof v === 'object' ? (v.id != null ? v.id : v.status_id) : v);
  }
  /** The order's lines, refusing an answer that ignored the shipment_header_id filter. */
  async function readLines(headerId) {
    const rows = await outboundGet('shipment/shipment-detail', { shipment_header_id: headerId, expand: 'leadingStatus', 'per-page': 200, page: 1 });
    const list = Array.isArray(rows) ? rows : (rows && Array.isArray(rows.data) ? rows.data : []);
    if (list.some(l => String(l.shipment_header_id) !== String(headerId))) throw new Error('Canary7 returned another order\'s lines - nothing was checked. Look at the order in Canary7.');
    return list;
  }

  /**
   * Send ONLY this item's line(s) on one order back to the pool (Zaynne, 1 Dec 2026: "we only
   * want to send the details back to pool"); the rest of the order stays where it is.
   * GET outbound shipment/shipment-detail/send-to-pool?id=<line id> - the call behind Canary7's
   * own "Send to Pool" on an order's line list (main bundle, shipment_detail service). Success is
   * each line reading back at status 1, never the 200. Sequential callers only.
   * 0.4.0: judged on the LINE, not the header - the header's status is its furthest line, so an order
   * whose other lines are at Pack Pending still has this item's line waiting on a pick here (103489).
   * Refused only when the header is shipped/closed (9/10) or this item's line is past picking (>= 4).
   * VERIFY on the first live send: Canary7 accepts a line send-to-pool while the header is Pack Pending.
   */
  function poolRefusal(headerStatus, lines, number) {
    if (headerStatus >= 9) return number + ' is ' + (STATUS_NAMES[headerStatus] || 'shipped') + ' - it cannot go back to the pool.';
    const past = lines.find(l => lineStatus(l) >= 4);
    if (past) return 'the ' + number + ' line for this item is ' + (STATUS_NAMES[lineStatus(past)] || 'past picking') + ' - it cannot go back to the pool from here.';
    return null;
  }
  async function sendToPool(o) {
    if (!o.detailIds || !o.detailIds.length) throw new Error('no line for this item on ' + o.number + ' - refresh and try again.');
    const h = await findHeader(o);
    if (!h) throw new Error(o.number + ' was not found in Canary7.');
    const st = Number(h.leading_status_id != null ? h.leading_status_id : h.status_id);
    if (st >= 9) throw new Error(poolRefusal(st, [], o.number));
    const before = await readLines(h.id);
    const mine = o.detailIds.map(id => before.find(l => String(l.id) === String(id)));
    if (mine.some(l => !l)) throw new Error('the ' + o.number + ' line for this item is no longer on the order - refresh.');
    const refuse = poolRefusal(st, mine, o.number);
    if (refuse) throw new Error(refuse);
    const todo = mine.filter(l => lineStatus(l) !== 1);
    if (!todo.length) return 'already';
    for (const l of todo) await outboundGet('shipment/shipment-detail/send-to-pool', { id: l.id });
    const after = await readLines(h.id);
    const stuck = todo.map(l => after.find(x => String(x.id) === String(l.id))).filter(l => !l || lineStatus(l) !== 1);
    if (stuck.length) {
      const s = stuck[0] ? lineStatus(stuck[0]) : null;
      throw new Error('the ' + o.number + ' line is still ' + (STATUS_NAMES[s] || ('status ' + s)) + ' after sending it to the pool.');
    }
    return 'moved';
  }

  async function doPool(row, orders) {
    S.busy = true; S.sheet = null; render();
    const done = [], already = [], failed = [];
    for (const o of orders) {
      try { const r = await sendToPool(o); (r === 'already' ? already : done).push(o.number); }
      catch (e) { if (e.code === 'SESSION_EXPIRED') break; failed.push(o.number + ': ' + e.message); }
    }
    audit('send_line_to_pool', row, { orders: done, already, failed, lines: orders.map(o => ({ order: o.number, lines: o.detailIds })) });
    R.poolSel = {};
    delete R.orders[row.invId];   // allocations changed: re-read the card
    const parts = [];
    if (done.length) parts.push(row.itemCode + ' line sent to the pool on ' + done.length + ' order' + (done.length > 1 ? 's' : '') + ' (' + done.join(', ') + ')');
    if (already.length) parts.push(already.length + ' line' + (already.length > 1 ? 's were' : ' was') + ' already in the pool');
    if (failed.length) setMsg('err', (parts.length ? parts.join('; ') + '. ' : '') + 'Failed - ' + failed.join(' | '));
    else setMsg('ok', parts.join('; ') + '.');
    S.busy = false; render();
  }

  async function doHold(o, hold, comment) {
    S.busy = true; S.sheet = null; render();
    try {
      const h = await findHeader(o);
      if (!h) throw new Error(o.number + ' was not found in Canary7.');
      await outboundPost('shipment/shipment-header/' + (hold ? 'hold' : 'un-hold'), hold ? Object.assign({}, h, { hold_comment: comment || '' }) : h);
      const after = await findHeader(o);
      const nowHeld = !!(after && Number(after.on_hold));
      if (nowHeld !== hold) throw new Error('Canary7 answered, but ' + o.number + ' is ' + (nowHeld ? 'still on hold' : 'not on hold') + '.');
      o.onHold = hold;
      audit(hold ? 'hold' : 'unhold', S.row, { order: o.number, comment: comment || null });
      setMsg('ok', o.number + (hold ? ' is on hold.' : ' is released.'));
    } catch (e) { if (e.code !== 'SESSION_EXPIRED') setMsg('err', (hold ? 'Hold' : 'Release') + ' failed: ' + e.message); }
    S.busy = false; render();
  }

  /**
   * Book out N (record UOM). Suspended units cannot be adjusted, so suspense is cleared
   * first; if the adjust then fails the stock is AVAILABLE but not there - said loudly.
   */
  async function bookOut(row, n, comment, reason) {
    const d = bookoutDecision(row, n);
    if (!d.ok) throw new Error(d.error);
    if (!bookoutReasonOk(reason)) throw new Error('Choose a reason for the book-out.');
    if (!bookoutCommentOk(comment)) throw new Error('Enter a comment for the book-out (why the stock is being booked out).');
    const before = row.onHand;
    let cleared = false;
    if (BOOKOUT_CLEARS_SUSPENSE_FIRST && row.suspBase > 0) { await clearSuspense(row); cleared = true; }
    try {
      await legacyPost('inventory/inventory/multi-adjust', bookoutBody(row, n, comment, reason));
    } catch (e) {
      if (cleared) e.message = 'Suspense was cleared but the book-out failed, so the stock now shows AVAILABLE. Book it out in Canary7 now. (' + e.message + ')';
      throw e;
    }
    const rec = await readRecord(row);
    const after = rec ? Number(rec.on_hand_quantity) || 0 : 0;
    if (before != null && after !== before - d.base) {
      throw new Error('Canary7 answered, but on-hand at ' + row.locCode + ' is ' + after + ' EA (expected ' + (before - d.base) + '). Check the location in Canary7.');
    }
    row.onHand = after;
    // Clear AFTER the book-out (Zaynne). The book-out is final either way; only the clear is retried.
    // A failed clear never throws: that would hide a book-out that went through and invite a second one.
    row.clearWarn = null;
    const stillSusp = rec ? Number(rec.suspended_quantity) || 0 : 0;
    if (!cleared && stillSusp > 0) {
      try { await clearSuspense(row); }
      catch (e) {
        row.clearWarn = 'Clearing suspense failed, so it is still suspended - use Clear suspense from the menu. (' + e.message + ')';
      }
    } else if (!cleared) row.suspBase = 0;
    return d.base;
  }

  async function sendTicket(row, orders, bookedOutBase) {
    const r = await proxy('POST', '/suspense/ticket', ticketPayload(row, orders, bookedOutBase));
    if (!r.ok) throw new Error(proxyError(r, 'Send ticket'));
    return (r.body && r.body.tickets) || [];
  }

  /** Book-out screen and ticket screen share this: book out first, then ticket. */
  async function doResolve(row, opts) {
    S.busy = true; render();
    const notes = [];
    let base = 0, failed = false;
    try {
      if (opts.bookout) {
        base = await bookOut(row, opts.units, opts.comment, opts.reason);
        notes.push('Booked out ' + units(row, base) + ' at ' + row.locCode + ' (' + opts.reason + ').');
        audit('book_out', row, { base_qty: base, units: Number(opts.units), uom: row.uom, reason_code: opts.reason, comment: bookoutComment(opts.comment), clear_failed: row.clearWarn || null });
        if (!row.clearWarn) audit('clear_suspense', row, { after: 'book_out' });
      }
      if (opts.ticket) {
        if (!opts.orders.length) throw new Error('Pick at least one order for the ticket.');
        const t = await sendTicket(row, opts.orders, base);
        // Per order the proxy says what it did: a new ticket, a reply on the order's open ticket,
        // a follow-up to a closed one, or nothing (sent in the last 10 minutes).
        notes.push((row.companyCode ? row.companyCode + ': ' : '') + ticketResultText(t));
        audit('ticket', row, { orders: opts.orders.map(o => o.number), tickets: t });
      }
    } catch (e) {
      failed = true;
      if (e.code !== 'SESSION_EXPIRED') setMsg('err', (notes.length ? notes.join(' ') + ' ' : '') + (base > 0 && row.clearWarn ? row.clearWarn + ' ' : '') + e.message);
    }
    S.busy = false;
    // A book-out that went through is final even if the ticket after it failed.
    // If the clear after it failed, keep the row so Clear suspense is one tap away.
    if (base > 0 && !row.clearWarn) dropRow(row);
    if (!failed) {
      R.sel = {}; R.alsoTicket = false; R.alsoBookout = false; if (base > 0) { R.bookComment = ''; R.bookReason = ''; }
      if (row.clearWarn) setMsg('err', notes.join(' ') + ' ' + row.clearWarn);
      else setMsg('ok', notes.join(' '));
      if (opts.bookout) { S.screen = 'list'; S.row = null; }
    } else if (base > 0) {
      // Stay on screen so the ticket can be retried, but never book out twice.
      R.alsoBookout = false;
      if (S.screen === 'bookout') { S.screen = 'ticket'; }
    }
    render();
  }

  /**
   * Training, then clear suspense (Zaynne, 4 Dec 2026): a false short pick means the stock is there.
   * Slack goes first and is never re-sent; a failed clear keeps the row so Clear suspense is one tap away.
   */
  async function doTraining(row, comment) {
    S.busy = true; render();
    const r = await proxy('POST', '/suspense/training', trainingPayload(row, comment));
    if (!r.ok) { S.busy = false; setMsg('err', proxyError(r, 'Request training') + ' Nothing was sent and suspense was not cleared.'); return render(); }
    audit('training', row, { short_picked_by: row.suspendedBy, comment: String(comment || '').trim() || null });
    R.trainComment = '';
    const sent = 'Training request sent to #further-training-required' + (row.suspendedBy && row.suspendedBy !== '?' ? ' for ' + row.suspendedBy : '') + '.';
    try {
      await clearSuspense(row);
      audit('clear_suspense', row, { after: 'training' });
      dropRow(row);
      setMsg('ok', sent + ' Suspense cleared at ' + row.locCode + '.');
    } catch (e) {
      if (e.code !== 'SESSION_EXPIRED') setMsg('err', sent + ' But ' + row.locCode + ' is still suspended - use Clear suspense from the menu (do not send the training again). (' + e.message + ')');
    }
    S.busy = false; S.screen = 'list'; S.row = null;
    render();
  }

  // ---------------------------------------------------------------------------
  // 11. RENDER
  // ---------------------------------------------------------------------------
  function banner() { return S.msg ? '<div class="msp-banner ' + S.msg.kind + '" role="alert">' + esc(S.msg.text) + '</div>' : ''; }

  const TITLES = { list: 'Suspense', orders: 'Affected orders', pool: 'Send to pool', bookout: 'Book out', ticket: 'Ticket to client', moves: 'Last movements', training: 'Request training' };

  function render() {
    const root = document.getElementById('msp-root');
    if (!root || root.hidden) return;
    renderBar(); renderBody(); renderDock(); renderFoot(); renderOverlay(); applyTheme(); paintBadge();
  }

  function renderBar() {
    const b = document.getElementById('msp-bar');
    const sub = S.screen === 'list'
      ? (S.rows ? (S.rows.length ? 'Longest suspended first' : 'Nothing suspended') : 'Loading...')
      : (S.row ? S.row.locCode + ' · ' + S.row.itemCode : '');
    b.innerHTML =
      (T7.mode === 'overlay' ? '<button class="msp-close" data-act="close" aria-label="Close Suspense">&times;</button>' : '') +
      (S.screen !== 'list' ? '<button class="msp-icon-btn" data-act="back" aria-label="Back to the list">' + I.back + '</button>' : '') +
      '<div class="msp-head"><div class="msp-title">' + esc(TITLES[S.screen]) + '<small>' + esc(sub) + '</small></div></div>' +
      (S.screen === 'list' ? '<span class="msp-count">Locations <b>' + (S.rows ? S.rows.length : '-') + '</b></span>' : '') +
      '<button class="msp-icon-btn" data-act="refresh" aria-label="Refresh"' + (S.busy ? ' disabled' : '') + '>' + I.refresh + '</button>' +
      '<button class="msp-theme" data-act="theme" id="msp-theme-btn"></button>';
  }

  function renderBody() {
    const b = document.getElementById('msp-body');
    if (!b) return;
    if (S.screen === 'list') return renderList(b);
    if (!S.row) { S.screen = 'list'; return renderList(b); }
    if (S.screen === 'orders') return renderOrders(b);
    if (S.screen === 'pool') return renderPool(b);
    if (S.screen === 'bookout') return renderBookout(b);
    if (S.screen === 'ticket') return renderTicket(b);
    if (S.screen === 'moves') return renderMoves(b);
    if (S.screen === 'training') return renderTraining(b);
  }

  function renderList(b) {
    if (!S.rows) {
      b.innerHTML = banner() + (S.listError ? '<div class="msp-banner err">' + esc(S.listError) + '</div><button class="msp-btn" data-act="refresh">Try again</button>' : '<div class="msp-empty">Loading suspended stock...</div>');
      return;
    }
    if (!S.rows.length) {
      b.innerHTML = banner() + '<div class="msp-center"><div class="msp-bignum">0</div><div><b>Nothing is in suspense.</b></div><div class="msp-hint">Every short pick has been dealt with.</div></div>';
      return;
    }
    const now = Date.now();
    const keep = b.querySelector('.msp-tscroll'), sx = keep ? keep.scrollLeft : 0;
    const accList = b.querySelector('.msp-acc-list'), sy = accList ? accList.scrollTop : 0;
    b.innerHTML = banner() + (S.listError ? '<div class="msp-banner warn">' + esc(S.listError) + ' Showing the last list.</div>' : '') +
      '<div class="msp-tscroll"><div class="msp-table" role="table" aria-label="Suspended stock">' +
      '<div class="msp-tr msp-th" role="row"><span></span>' + ['loc', 'item', 'qty', 'blocked', 'unable', 'by', 'age'].map(sortHead).join('') + '</div>' +
      sortRows(S.rows, R.sort).map(r => {
        const open = String(R.expanded) === String(r.invId);
        return '<div class="msp-tr' + (S.menu === r.invId || open ? ' msp-open' : '') + '" role="row" data-act="expand" data-id="' + esc(r.invId) + '" aria-expanded="' + open + '">' +
        '<button class="msp-dots" data-act="menu" data-id="' + esc(r.invId) + '" aria-label="Actions for ' + esc(r.locCode) + ' ' + esc(r.itemCode) + '">' + I.dots + '</button>' +
        '<span class="msp-td msp-loc">' + esc(r.locCode) + '</span>' +
        '<span class="msp-td msp-item" title="' + esc(r.desc) + '">' + esc(r.itemCode) + '</span>' +
        '<span class="msp-td msp-num">' + esc(r.factor > 1 ? r.suspBase / r.factor : r.suspBase) + '</span>' +
        '<span class="msp-ord' + (r.blocked ? ' blk' : '') + '">' + esc(r.blocked) + '</span>' +
        '<span class="msp-ord' + (r.orders ? ' has' : '') + '">' + esc(r.orders) + '</span>' +
        '<span class="msp-td msp-by">' + esc(r.suspendedBy || '…') + '</span>' +
        '<span class="msp-td msp-age ' + ageClass(r.suspendedAt, now) + '">' + esc(fmtAge(r.suspendedAt, now)) + '</span>' +
        '</div>' + (open ? accordion(r) : '');
      }).join('') +
      '</div></div><div class="msp-hint">Tap a row to see where else the item is available; the dots give its actions. Tap a heading to sort. Swipe sideways for more columns. Qty is in each record\'s unit. Time turns amber after 4 hours, red after a day.</div>';
    const t = b.querySelector('.msp-tscroll'); if (t && sx) t.scrollLeft = sx;
    const a = b.querySelector('.msp-acc-list'); if (a && sy) a.scrollTop = sy;
  }
  function sortHead(col) {
    const c = SORT_COLS[col], on = R.sort && R.sort.col === col;
    const label = col === 'qty' ? 'Quantity' : col === 'unable' ? 'Orders Unable To Allocate' : col === 'age' ? 'Time Suspended' : c.label;
    return '<span><button class="msp-sort" data-act="sort" data-col="' + col + '" aria-sort="' + (on ? (R.sort.dir === 1 ? 'ascending' : 'descending') : 'none') + '">' +
      esc(label) + (on ? '<i>' + (R.sort.dir === 1 ? '▲' : '▼') + '</i>' : '') + '</button></span>';
  }
  /** Other available stock of the item, under its row (Zaynne, 4 Dec 2026). */
  function accordion(r) {
    const c = R.locs[r.invId];
    let inner;
    if (!c || c.loading) inner = '<div class="msp-empty">Looking for other stock...</div>';
    else if (!c.rows) inner = '<div class="msp-banner err">' + esc(c.error) + '</div><button class="msp-btn" data-act="reloadLocs" data-id="' + esc(r.invId) + '">Try again</button>';
    else if (!c.rows.length) inner = '<div class="msp-empty">No other available stock of ' + esc(r.itemCode) + ' in this warehouse.</div>';
    else inner = '<div class="msp-acc-list">' + c.rows.map(l =>
      '<div class="msp-acc-row"><div><b>' + esc(l.tote ? 'Tote ' + l.tote : l.locCode) + '</b><small>' + esc(l.tote ? 'in ' + l.locCode + ' · nothing allocated' : l.type) + '</small></div>' +
      '<span>' + esc(l.availText) + '</span></div>').join('') + '</div>';
    const n = c && c.rows ? c.rows.length : 0;
    return '<div class="msp-acc" role="row"><div class="msp-acc-h"><span>Other locations with ' + esc(r.itemCode) + ' available' + (n ? ' (' + n + ')' : '') + '</span>' +
      (n > 5 ? '<span>Scroll for more</span>' : '') + '</div>' + inner + '</div>';
  }

  function recordCard(r) {
    const now = Date.now();
    return '<div class="msp-card">' +
      '<div class="msp-leg"><span class="msp-k">Loc</span><span class="msp-v">' + esc(r.locCode) + '</span>' +
      '<span class="msp-r"><span class="msp-chip" title="Suspended">' + esc(units(r, r.suspBase)) + '</span></span></div>' +
      '<div class="msp-sub"><div class="msp-code">' + esc(r.itemCode) + (r.companyCode ? ' <span class="msp-desc">· ' + esc(r.companyCode) + '</span>' : '') + '</div>' +
      (r.desc ? '<div class="msp-desc">' + esc(r.desc) + '</div>' : '') +
      '<div class="msp-meta"><span>Short-picked by <b>' + esc(r.suspendedBy && r.suspendedBy !== '?' ? r.suspendedBy : 'unknown') + '</b></span>' +
      '<span><b>' + esc(fmtAge(r.suspendedAt, now)) + '</b> ago</span></div>' +
      '<div class="msp-meta"><span>On hand <b>' + esc(r.onHand == null ? '-' : r.onHand + ' EA') + '</b></span><span><b>' + esc(r.blocked) + '</b> blocked · <b>' + esc(r.orders) + '</b> cannot allocate</span></div>' +
      '</div></div>';
  }

  function ordersState(row) {
    if (!R.orders[row.invId]) loadOrders(row).then(render);
    return R.orders[row.invId];
  }
  function orderPill(o) {
    if (o.onHold) return '<span class="msp-pill hold">On hold</span>';
    return '<span class="msp-pill ' + (o.status === 1 ? 'pool' : 'alloc') + '">' + esc(o.statusName) + '</span>';
  }
  /** selectable: false | 'ticket' (R.sel, data-sel) | 'pool' (R.poolSel, data-psel). */
  function orderList(orders, selectable, withMenu) {
    const sel = selectable === 'pool' ? R.poolSel : R.sel, attr = selectable === 'pool' ? 'data-psel' : 'data-sel';
    return '<div class="msp-list">' + orders.map(o =>
      '<div class="msp-lrow' + (selectable ? '' : ' msp-nosel') + '">' +
      (selectable ? '<input type="checkbox" class="msp-check" ' + attr + '="' + esc(o.id) + '"' + (sel[o.id] ? ' checked' : '') + ' aria-label="Select ' + esc(o.number) + '">' : '') +
      '<div class="msp-lmain"><div>' + esc(o.number) + '</div><small>' + (o.qty != null ? esc(o.qty) + ' ordered' : '') + (o.unalloc ? ' · ' + esc(o.unalloc) + ' unallocated' : '') + (o.created ? ' · ' + esc(dmyhm(o.created)) : '') + (o.covered ? ' · other stock covers it' : '') + '</small></div>' +
      orderPill(o) +
      (withMenu ? '<button class="msp-dots" data-act="orderMenu" data-oid="' + esc(o.id) + '" aria-label="Actions for ' + esc(o.number) + '">' + I.dots + '</button>' : '<span></span>') +
      '</div>').join('') + '</div>';
  }
  function selectedOrders(rows, sel) { const m = sel || R.sel; return (rows || []).filter(o => m[o.id]); }

  function renderOrders(b) {
    const row = S.row, c = ordersState(row);
    let h = banner() + recordCard(row);
    if (c.loading) h += '<div class="msp-empty">Loading affected orders...</div>';
    else if (!c.rows) h += '<div class="msp-banner err">' + esc(c.error) + '</div><button class="msp-btn" data-act="reloadOrders">Try again</button>';
    else {
      const g = orderGroups(c.rows);
      if (!g.groups.length) h += '<div class="msp-empty">No orders are waiting on this stock.</div>';
      g.groups.forEach(x => { h += '<div class="msp-label">' + esc(x.label) + ' (' + x.rows.length + ')</div>' + orderList(x.rows, false, true); });
      if (g.hidden) h += '<div class="msp-banner info">' + g.hidden + ' order' + (g.hidden > 1 ? 's are' : ' is') + ' not shown: other available stock of ' + esc(row.itemCode) + ' covers ' + (g.hidden > 1 ? 'them' : 'it') + ', so ' + (g.hidden > 1 ? 'they' : 'it') + ' can still ship once this record is dealt with.</div>';
      if (g.groups.length) h += '<div class="msp-hint">The dots give the Shipping Enquiry actions. To send lines back to the pool, use Send orders back to pool.</div>';
    }
    b.innerHTML = h;
  }

  /** Send orders back to pool: every order with an open pick on this inventory record, ticked by the operator. */
  function renderPool(b) {
    const row = S.row, c = ordersState(row);
    let h = banner() + recordCard(row);
    if (c.loading) h += '<div class="msp-empty">Loading orders with an open pick...</div>';
    else if (!c.rows) h += '<div class="msp-banner err">' + esc(c.error) + '</div><button class="msp-btn" data-act="reloadOrders">Try again</button>';
    else {
      const alloc = poolOrders(c.rows);
      if (!alloc.length) h += '<div class="msp-empty">No orders have an open pick on this inventory record.</div>';
      else h += '<div class="msp-label" id="msp-pool-label">Tick the orders to send back to the pool (' + selectedOrders(alloc, R.poolSel).length + ' of ' + alloc.length + ')</div>' +
        orderList(alloc, 'pool', false) +
        '<div class="msp-hint">Only the ' + esc(row.itemCode) + ' line on each ticked order goes back to the pool. The rest of the order stays where it is.</div>';
    }
    b.innerHTML = h;
  }

  function stepper(id, value) {
    return '<div class="msp-stepper"><button data-act="minus" aria-label="Less">−</button>' +
      '<input id="' + id + '" inputmode="numeric" pattern="[0-9]*" autocomplete="off" value="' + esc(value) + '" aria-label="Units">' +
      '<button data-act="plus" aria-label="More">+</button></div>';
  }
  function ticketPicker(row) {
    const c = ordersState(row);
    if (c.loading) return '<div class="msp-empty">Loading affected orders...</div>';
    if (!c.rows) return '<div class="msp-banner err">' + esc(c.error) + '</div><button class="msp-btn" data-act="reloadOrders">Try again</button>';
    const rows = ticketOrders(c.rows);
    if (!rows.length) return '<div class="msp-empty">No fully allocated orders are stopped by this stock, so there is nothing to ticket. Unallocated and part-allocated orders are never ticketed, nor orders other stock covers.</div>';
    return '<div class="msp-label">Orders on the ticket (' + selectedOrders(rows).length + ' of ' + rows.length + ')</div>' + orderList(rows, true, false) +
      '<div class="msp-hint">Fully allocated orders that can no longer ship. Macro: insufficient stock moved to back order. An order that already has a ticket gets a reply on it (a follow-up if it is closed).</div>';
  }

  /** Required book-out reason (Zaynne, 4 Dec 2026). Nothing preselected. */
  function bookoutReasonField() {
    return '<div class="msp-label">Reason <small>(required)</small></div>' +
      '<select class="msp-input msp-select" id="msp-bo-reason" aria-required="true">' +
      '<option value=""' + (R.bookReason ? '' : ' selected') + '>Choose a reason...</option>' +
      BOOKOUT_REASONS.map(x => '<option value="' + esc(x.code) + '"' + (R.bookReason === x.code ? ' selected' : '') + '>' + esc(x.code + ' - ' + x.hint) + '</option>').join('') +
      '</select>';
  }
  /** Required book-out comment. Typing re-renders only the dock, so the field keeps focus. */
  function bookoutCommentField() {
    const ok = bookoutCommentOk(R.bookComment);
    return '<div class="msp-label">Comment <small>(required)</small></div>' +
      '<textarea class="msp-textarea" id="msp-bo-comment" maxlength="250" placeholder="Why is this stock being booked out?" aria-required="true">' + esc(R.bookComment) + '</textarea>' +
      '<div class="msp-hint" id="msp-bo-comment-hint"' + (ok ? ' hidden' : '') + '>A comment is needed before you can book out.</div>';
  }

  function renderBookout(b) {
    const row = S.row;
    if (R.bookUnits === '') R.bookUnits = String(defaultBookoutUnits(row));
    const d = bookoutDecision(row, R.bookUnits);
    b.innerHTML = banner() + recordCard(row) +
      '<div class="msp-label">Units to book out (' + esc(row.factor > 1 ? row.uom + ' of ' + row.factor : 'EA') + ')</div>' + stepper('msp-units', R.bookUnits) +
      '<div class="msp-hint" id="msp-bo-hint">' + esc(d.ok ? (row.factor > 1 ? d.base + ' EA. ' : '') + 'The stock is adjusted out of ' + row.locCode + ' with the reason below, then suspense is cleared.' : d.error) + '</div>' +
      bookoutReasonField() + bookoutCommentField() +
      '<label class="msp-toggle"><input type="checkbox" class="msp-check" id="msp-also-ticket"' + (R.alsoTicket ? ' checked' : '') + '><span>Also send a ticket to the client<small>Insufficient stock moved to back order</small></span></label>' +
      (R.alsoTicket ? ticketPicker(row) : '');
  }

  function renderTicket(b) {
    const row = S.row;
    if (R.bookUnits === '') R.bookUnits = String(defaultBookoutUnits(row));
    b.innerHTML = banner() + recordCard(row) + ticketPicker(row) +
      '<label class="msp-toggle"><input type="checkbox" class="msp-check" id="msp-also-bookout"' + (R.alsoBookout ? ' checked' : '') + '><span>Also book out the stock<small>Adjusts it out of ' + esc(row.locCode) + ', then clears suspense</small></span></label>' +
      (R.alsoBookout ? '<div class="msp-label">Units to book out (' + esc(row.factor > 1 ? row.uom + ' of ' + row.factor : 'EA') + ')</div>' + stepper('msp-units', R.bookUnits) +
        '<div class="msp-hint" id="msp-bo-hint">' + esc((d => d.ok ? (row.factor > 1 ? d.base + ' EA.' : '') : d.error)(bookoutDecision(row, R.bookUnits))) + '</div>' +
        bookoutReasonField() + bookoutCommentField() : '');
  }

  function renderMoves(b) {
    const row = S.row, key = row.itemCode + '|' + row.companyId, c = R.logs[key];
    let h = banner() + recordCard(row) +
      '<div class="msp-chips" role="tablist">' + [{ key: 'all', label: 'All' }].concat(MOVE_TYPES).map(t =>
        '<button role="tab" data-act="moveFilter" data-v="' + t.key + '" aria-selected="' + (R.moveFilter === t.key) + '">' + esc(t.label) + '</button>').join('') + '</div>';
    if (!c || (!c.rows && c.promise)) {
      if (!c) fetchLogs(row).then(render).catch(e => { R.logs[key] = { error: e.message }; render(); });
      h += '<div class="msp-empty">Loading the last ' + MOVES_MONTHS + ' months...</div>';
    } else if (c.error) h += '<div class="msp-banner err">Could not read the inventory log: ' + esc(c.error) + '</div><button class="msp-btn" data-act="reloadMoves">Try again</button>';
    else {
      const rows = movementRows(c.rows, R.moveFilter);
      h += rows.length ? '<div class="msp-list">' + rows.map(l => {
        const here = String(l.location_code || '').toUpperCase() === row.locCode.toUpperCase();
        const q = num(l.quantity);
        return '<div class="msp-mrow"><span class="msp-t">' + esc(dmyhm(l.at)) + '</span>' +
          '<span class="msp-ml' + (here ? ' here' : '') + '">' + esc(l.location_code || '-') + (l.direction ? ' <small>' + esc(l.direction) + '</small>' : '') + '</span>' +
          '<span class="msp-mq">' + esc(q == null ? '' : (q > 0 && l.direction === 'to' ? '+' : '') + q) + '</span>' +
          '<small><span class="msp-pill ' + l.kind + '">' + esc(MOVE_TYPES.find(t => t.key === l.kind).label) + '</span> ' + esc(l.username || '') + (l.reference ? ' · ' + esc(l.reference) : '') + '</small><span></span></div>';
      }).join('') + '</div>' : '<div class="msp-empty">No ' + (R.moveFilter === 'all' ? 'transfers, adjustments, check-ins or replens' : MOVE_TYPES.find(t => t.key === R.moveFilter).label.toLowerCase() + ' movements') + ' for ' + esc(row.itemCode) + ' in the last ' + MOVES_MONTHS + ' months.</div>';
      if (c.truncated) h += '<div class="msp-banner warn">Only the newest ' + (LOG_PAGE * LOG_MAX_PAGES) + ' log rows were read. Older movements are in Canary7\'s Inventory Logs.</div>';
      h += '<div class="msp-hint">Last ' + MOVES_MONTHS + ' months (past that, Canary7 only gives a spreadsheet). Every location for this item; despatch rows (to DES) are left out. Rows at ' + esc(row.locCode) + ' are highlighted.</div>';
    }
    b.innerHTML = h;
  }

  function renderTraining(b) {
    const row = S.row;
    const who = row.suspendedBy && row.suspendedBy !== '?' ? row.suspendedBy : null;
    b.innerHTML = banner() + recordCard(row) +
      (who ? '<div class="msp-banner info">Reports a false short pick by <b>' + esc(who) + '</b> to #further-training-required.</div>'
           : '<div class="msp-banner warn">The short-picker could not be found in the inventory log. The request still goes to #further-training-required with the record details.</div>') +
      '<div class="msp-hint">Sending it also clears suspense: ' + esc(units(row, row.suspBase)) + ' goes back to available at ' + esc(row.locCode) + '. Only do this if the stock is physically there.</div>' +
      '<div class="msp-label">Comment (optional)</div>' +
      '<textarea class="msp-textarea" id="msp-train-comment" placeholder="What happened? e.g. stock was on the shelf behind another item">' + esc(R.trainComment) + '</textarea>';
  }

  function renderDock() {
    const d = document.getElementById('msp-dock');
    if (!d) return;
    const row = S.row;
    let h = '';
    if (S.screen === 'pool' && row) {
      const c = R.orders[row.invId], n = c && c.rows ? selectedOrders(poolOrders(c.rows), R.poolSel).length : 0;
      if (c && c.rows && poolOrders(c.rows).length) h = '<button class="msp-btn msp-primary" data-act="poolSelected"' + (n && !S.busy ? '' : ' disabled') + '>' +
        (S.busy ? 'Working...' : n ? 'Send ' + n + ' line' + (n > 1 ? 's' : '') + ' to pool' : 'Tick the orders to send') + '</button>';
    } else if (S.screen === 'bookout' && row) {
      const ok = bookoutDecision(row, R.bookUnits).ok, cmt = bookoutCommentOk(R.bookComment), rsn = bookoutReasonOk(R.bookReason);
      const c = R.orders[row.invId], n = R.alsoTicket && c && c.rows ? selectedOrders(ticketOrders(c.rows)).length : 0;
      h = '<button class="msp-btn msp-primary" data-act="doBookout"' + (ok && rsn && cmt && !S.busy && (!R.alsoTicket || n) ? '' : ' disabled') + '>' +
        (S.busy ? 'Working...' : !rsn ? 'Choose a reason to book out' : !cmt ? 'Enter a comment to book out' : 'Book out ' + esc(R.bookUnits || 0) + ' ' + esc(row.factor > 1 ? row.uom : 'EA') + (R.alsoTicket ? ' + ticket (' + n + ')' : '')) + '</button>';
    } else if (S.screen === 'ticket' && row) {
      const c = R.orders[row.invId], n = c && c.rows ? selectedOrders(ticketOrders(c.rows)).length : 0;
      const ok = !R.alsoBookout || (bookoutDecision(row, R.bookUnits).ok && bookoutReasonOk(R.bookReason) && bookoutCommentOk(R.bookComment));
      h = '<button class="msp-btn msp-primary" data-act="doTicket"' + (n && ok && !S.busy ? '' : ' disabled') + '>' +
        (S.busy ? 'Working...' : R.alsoBookout && !bookoutReasonOk(R.bookReason) ? 'Choose a book-out reason' : R.alsoBookout && !bookoutCommentOk(R.bookComment) ? 'Enter a book-out comment' : 'Send ticket to client (' + n + ')' + (R.alsoBookout ? ' + book out' : '')) + '</button>';
    } else if (S.screen === 'training' && row) {
      h = '<button class="msp-btn msp-primary" data-act="doTraining"' + (S.busy ? ' disabled' : '') + '>' + (S.busy ? 'Sending...' : 'Send training request + clear suspense') + '</button>';
    }
    d.hidden = !h; d.innerHTML = h;
  }

  function renderFoot() {
    const f = document.getElementById('msp-foot');
    if (!f) return;
    if (S.screen === 'list') { f.hidden = true; f.innerHTML = ''; return; }
    f.hidden = false;
    f.innerHTML = '<button class="msp-btn" data-act="back">Back</button>' +
      (S.row ? '<button class="msp-btn" data-act="menu" data-id="' + esc(S.row.invId) + '">More actions</button>' : '');
  }

  const ACTIONS = [
    { act: 'openOrders', icon: 'orders', label: 'See allocated orders', sub: 'Orders this stock holds up, with Shipping Enquiry actions' },
    { act: 'openPool', icon: 'pool', label: 'Send orders back to pool', sub: 'Open picks on this record - only this item\'s line goes back' },
    { act: 'openBookout', icon: 'bookout', label: 'Book out inventory', sub: 'Enter a quantity, the rest is filled in' },
    { act: 'openTicket', icon: 'ticket', label: 'Send ticket to client', sub: 'Insufficient stock moved to back order' },
    { act: 'askClear', icon: 'clear', label: 'Clear suspense', sub: 'The stock is there - make it available' },
    { act: 'openMoves', icon: 'moves', label: 'Last movements', sub: 'Transfer, adjustment, check in, replen - ' + MOVES_MONTHS + ' months' },
    { act: 'openTraining', icon: 'training', label: 'Request user training', sub: 'False short pick, to Slack - then clears suspense' }
  ];

  function renderOverlay() {
    const o = document.getElementById('msp-overlay');
    if (!o) return;
    const row = S.menu != null ? (S.rows || []).find(r => String(r.invId) === String(S.menu)) || S.row : null;
    if (S.menu != null && row) {
      o.innerHTML = '<div class="msp-scrim" data-act="closeSheet"></div><div class="msp-sheet" role="dialog" aria-label="Actions">' +
        '<h2>' + esc(row.locCode) + '<small>' + esc(row.itemCode) + ' · ' + esc(units(row, row.suspBase)) + ' suspended</small></h2>' +
        '<div class="msp-opts">' + ACTIONS.map(a => '<button class="msp-opt" data-act="' + a.act + '" data-id="' + esc(row.invId) + '">' + I[a.icon] + '<b>' + esc(a.label) + '</b><span>' + esc(a.sub) + '</span></button>').join('') + '</div>' +
        '<button class="msp-btn msp-ghost" data-act="closeSheet">Cancel</button></div>';
      return;
    }
    const sh = S.sheet;
    if (!sh) { o.innerHTML = ''; return; }
    const r = S.row;
    if (sh.kind === 'confirmClear') {
      o.innerHTML = sheetHtml('Clear suspense?', esc(r.locCode) + ' · ' + esc(r.itemCode),
        '<div class="msp-hint">' + esc(units(r, r.suspBase)) + ' goes back to available and can be allocated straight away. Only do this if the stock is physically in ' + esc(r.locCode) + '.</div>',
        '<button class="msp-btn msp-primary" data-act="doClear">Clear suspense</button>');
    } else if (sh.kind === 'confirmPool') {
      const n = sh.orders.length;
      o.innerHTML = sheetHtml('Send ' + n + ' line' + (n > 1 ? 's' : '') + ' to pool?', esc(r.itemCode) + ' on ' + esc(sh.orders.map(x => x.number).join(', ')),
        '<div class="msp-hint">Only the ' + esc(r.itemCode) + ' line on ' + (n > 1 ? 'each order' : 'this order') + ' goes back to the pool and re-allocates on the next wave. The other lines stay where they are. If this line was already picked, put it back.</div>',
        '<button class="msp-btn msp-primary" data-act="doPool">Send ' + (n > 1 ? n + ' lines' : 'line') + ' to pool</button>');
    } else if (sh.kind === 'orderMenu') {
      const ord = sh.order;
      o.innerHTML = sheetHtml(ord.number, ord.statusName + (ord.onHold ? ' · on hold' : ''), '<div class="msp-opts">' +
        (ord.kind === 'picking' ? '<button class="msp-opt" data-act="orderPool">' + I.pool + '<b>Send ' + esc(r.itemCode) + ' line to pool</b><span>Only this line - the rest of the order stays</span></button>' : '') +
        (ord.onHold ? '<button class="msp-opt" data-act="orderRelease">' + I.clear + '<b>Release hold</b><span>Back into normal processing</span></button>'
                    : '<button class="msp-opt" data-act="orderHold">' + I.ticket + '<b>Place on hold</b><span>With a comment, as in Shipping Enquiry</span></button>') +
        '</div>', '');
    } else if (sh.kind === 'hold') {
      o.innerHTML = sheetHtml('Hold ' + sh.order.number, 'Comment for the hold',
        '<textarea class="msp-textarea" id="msp-hold-comment" placeholder="Why is it on hold?">' + esc(R.holdComment) + '</textarea>',
        '<button class="msp-btn msp-primary" data-act="doHold">Place on hold</button>');
    }
  }
  function sheetHtml(title, sub, body, primary) {
    return '<div class="msp-scrim" data-act="closeSheet"></div><div class="msp-sheet" role="dialog" aria-label="' + esc(title) + '">' +
      '<h2>' + esc(title) + '<small>' + sub + '</small></h2>' + body + primary +
      '<button class="msp-btn msp-ghost" data-act="closeSheet">Cancel</button></div>';
  }

  // ---------------------------------------------------------------------------
  // 12. EVENTS
  // ---------------------------------------------------------------------------
  function rowById(id) { return (S.rows || []).find(r => String(r.invId) === String(id)) || (S.row && String(S.row.invId) === String(id) ? S.row : null); }
  function orderById(id) { const c = S.row && R.orders[S.row.invId]; return c && c.rows ? c.rows.find(o => String(o.id) === String(id)) : null; }

  function openSub(screen, id) {
    const row = rowById(id);
    if (!row) return;
    if (!S.row || S.row.invId !== row.invId) { R.sel = {}; R.bookUnits = ''; R.bookComment = ''; R.bookReason = ''; R.alsoTicket = false; R.alsoBookout = false; R.trainComment = ''; }
    go(screen, row);
  }

  function onClick(e) {
    if (e.target && e.target.classList && e.target.classList.contains('msp-check')) return;   // handled by onChange
    const el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    const act = el.dataset.act;
    try {
      if (act === 'close') return closeUI();
      if (act === 'theme') return toggleTheme();
      if (act === 'refresh') {
        S.msg = null;
        if (S.screen === 'list') { S.listAt = 0; R.locs = {}; render(); if (R.expanded != null) { const er = rowById(R.expanded); if (er) loadLocs(er, true).then(renderBody); } return loadList(true).then(render); }
        if (S.row) { delete R.orders[S.row.invId]; delete R.logs[S.row.itemCode + '|' + S.row.companyId]; }
        return render();
      }
      if (act === 'back') return backToList();
      if (act === 'menu') { S.menu = el.dataset.id; S.sheet = null; return render(); }
      if (act === 'sort') { R.sort = nextSort(R.sort, el.dataset.col); return renderBody(); }
      if (act === 'expand') {
        // One accordion open at a time; tapping the open row closes it.
        if (String(R.expanded) === String(el.dataset.id)) { R.expanded = null; return renderBody(); }
        const row = rowById(el.dataset.id); if (!row) return;
        R.expanded = row.invId;
        loadLocs(row).then(() => { if (S.screen === 'list') renderBody(); });
        return renderBody();
      }
      if (act === 'reloadLocs') { const row = rowById(el.dataset.id); if (row) { loadLocs(row, true).then(() => { if (S.screen === 'list') renderBody(); }); renderBody(); } return; }
      if (act === 'closeSheet') { S.menu = null; S.sheet = null; return render(); }
      if (act === 'openOrders') return openSub('orders', el.dataset.id);
      if (act === 'openPool') {
        // Nothing pre-ticked: the operator chooses which orders' lines go back (Zaynne, 1 Dec 2026).
        R.poolSel = {};
        return openSub('pool', el.dataset.id);
      }
      if (act === 'openBookout') return openSub('bookout', el.dataset.id);
      if (act === 'openTicket') {
        openSub('ticket', el.dataset.id);
        const row = S.row;
        if (!row) return;
        loadOrders(row).then(rows => { if (!Object.keys(R.sel).length) ticketOrders(rows).forEach(o => { R.sel[o.id] = true; }); render(); });
        return;
      }
      if (act === 'openMoves') { R.moveFilter = 'all'; return openSub('moves', el.dataset.id); }
      if (act === 'openTraining') return openSub('training', el.dataset.id);
      if (act === 'askClear') { const row = rowById(el.dataset.id); if (!row) return; S.row = row; S.menu = null; S.sheet = { kind: 'confirmClear' }; return render(); }
      if (act === 'doClear') return doClear(S.row);
      if (act === 'reloadOrders') { delete R.orders[S.row.invId]; return render(); }
      if (act === 'reloadMoves') { delete R.logs[S.row.itemCode + '|' + S.row.companyId]; return render(); }
      if (act === 'moveFilter') { R.moveFilter = el.dataset.v; return renderBody(); }
      if (act === 'poolSelected') {
        const c = R.orders[S.row.invId];
        const orders = selectedOrders(c && c.rows ? poolOrders(c.rows) : [], R.poolSel);
        if (!orders.length) return;
        S.sheet = { kind: 'confirmPool', orders }; return render();
      }
      if (act === 'doPool') { const orders = S.sheet && S.sheet.orders; if (orders) return doPool(S.row, orders); return; }
      if (act === 'orderMenu') { const o = orderById(el.dataset.oid); if (o) { S.sheet = { kind: 'orderMenu', order: o }; render(); } return; }
      if (act === 'orderPool') { const o = S.sheet.order; S.sheet = { kind: 'confirmPool', orders: [o] }; return render(); }
      if (act === 'orderHold') { R.holdComment = ''; S.sheet = { kind: 'hold', order: S.sheet.order }; return render(); }
      if (act === 'orderRelease') return doHold(S.sheet.order, false);
      if (act === 'doHold') { const i = document.getElementById('msp-hold-comment'); return doHold(S.sheet.order, true, i ? i.value : R.holdComment); }
      if (act === 'minus' || act === 'plus') {
        const n = Math.max(1, (parseInt(R.bookUnits, 10) || 0) + (act === 'plus' ? 1 : -1));
        R.bookUnits = String(n); return render();
      }
      if (act === 'doBookout') {
        const c = R.orders[S.row.invId];
        if (!bookoutReasonOk(R.bookReason)) { setMsg('err', 'Choose a reason for the book-out.'); return render(); }
        if (!bookoutCommentOk(R.bookComment)) { setMsg('err', 'Enter a comment for the book-out.'); return render(); }
        return doResolve(S.row, { bookout: true, units: R.bookUnits, comment: R.bookComment, reason: R.bookReason, ticket: R.alsoTicket, orders: R.alsoTicket ? selectedOrders(ticketOrders(c && c.rows)) : [] });
      }
      if (act === 'doTicket') {
        const c = R.orders[S.row.invId];
        if (R.alsoBookout && !bookoutReasonOk(R.bookReason)) { setMsg('err', 'Choose a reason for the book-out.'); return render(); }
        if (R.alsoBookout && !bookoutCommentOk(R.bookComment)) { setMsg('err', 'Enter a comment for the book-out.'); return render(); }
        return doResolve(S.row, { bookout: R.alsoBookout, units: R.bookUnits, comment: R.bookComment, reason: R.bookReason, ticket: true, orders: selectedOrders(ticketOrders(c && c.rows)) });
      }
      if (act === 'doTraining') { const i = document.getElementById('msp-train-comment'); return doTraining(S.row, i ? i.value : R.trainComment); }
    } catch (err) { crash(err); }
  }

  function onChange(e) {
    const t = e.target;
    if (!t) return;
    if (t.dataset && t.dataset.sel) { if (t.checked) R.sel[t.dataset.sel] = true; else delete R.sel[t.dataset.sel]; renderDock(); refreshPickerLabel(); return; }
    if (t.dataset && t.dataset.psel) { if (t.checked) R.poolSel[t.dataset.psel] = true; else delete R.poolSel[t.dataset.psel]; renderDock(); refreshPickerLabel(); return; }
    if (t.id === 'msp-bo-reason') { R.bookReason = t.value; return renderDock(); }
    if (t.id === 'msp-also-ticket') { R.alsoTicket = !!t.checked; if (R.alsoTicket && S.row) loadOrders(S.row).then(rows => { if (!Object.keys(R.sel).length) ticketOrders(rows).forEach(o => { R.sel[o.id] = true; }); render(); }); return render(); }
    if (t.id === 'msp-also-bookout') { R.alsoBookout = !!t.checked; return render(); }
  }
  function refreshPickerLabel() {
    // Ticking a box re-renders only the dock, so the list keeps its scroll position.
    const c = S.row && R.orders[S.row.invId];
    const lbl = document.querySelector('#msp-body .msp-label');
    const tl = Array.from(document.querySelectorAll('#msp-body .msp-label')).find(x => /Orders on the ticket/.test(x.textContent));
    if (tl && c && c.rows) { const tr = ticketOrders(c.rows); tl.textContent = 'Orders on the ticket (' + selectedOrders(tr).length + ' of ' + tr.length + ')'; }
    const pl = document.getElementById('msp-pool-label');
    if (pl && c && c.rows) { const alloc = poolOrders(c.rows); pl.textContent = 'Tick the orders to send back to the pool (' + selectedOrders(alloc, R.poolSel).length + ' of ' + alloc.length + ')'; }
  }

  function onInput(e) {
    const t = e.target;
    if (!t) return;
    if (t.id === 'msp-units') {
      R.bookUnits = t.value.replace(/[^0-9]/g, '');
      const h = document.getElementById('msp-bo-hint');
      const d = S.row ? bookoutDecision(S.row, R.bookUnits) : null;
      if (h && d) h.textContent = d.ok ? (S.row.factor > 1 ? d.base + ' EA.' : 'OK.') : d.error;
      renderDock();
    } else if (t.id === 'msp-bo-comment') {
      R.bookComment = t.value;
      const h = document.getElementById('msp-bo-comment-hint');
      if (h) h.hidden = bookoutCommentOk(R.bookComment);
      renderDock();
    } else if (t.id === 'msp-train-comment') R.trainComment = t.value;
    else if (t.id === 'msp-hold-comment') R.holdComment = t.value;
  }

  function onKey(e) {
    if (e.key !== 'Escape') return;
    if (S.menu != null || S.sheet) { S.menu = null; S.sheet = null; render(); }
    else if (S.screen !== 'list') backToList();
    else closeUI();
  }

  // ---------------------------------------------------------------------------
  // 13. OPEN / CRASH
  // ---------------------------------------------------------------------------
  function open() {
    try {
      injectCSS();
      buildShell();
      R.open = true;
      showOurs();
      applyTheme();
      render();
      loadList(false).then(render);
      startListPolling();
    } catch (err) { crash(err); }
  }

  let _listTimer = null;
  function startListPolling() {
    if (_listTimer) return;
    // Ages tick and other operators clear suspense: refresh the list every minute while on screen.
    _listTimer = setInterval(() => { if (R.open && ourTabActive() && S.screen === 'list' && !S.busy) loadList(true).then(render); }, 60000);
  }

  function crash(err) {
    console.error(TAG, err);
    const b = document.getElementById('msp-body');
    if (b) b.innerHTML = '<div class="msp-crash">Malpa Suspense ' + VERSION + ' hit an error. Screenshot this for support.\n\n' + esc(err && err.message) + '\n' + esc(err && err.stack) + '</div>' +
      '<button class="msp-btn" data-act="back">Back to the list</button>';
  }

  // ---------------------------------------------------------------------------
  // 14. DEBUG HANDLE + BOOT
  // ---------------------------------------------------------------------------
  window.__malpaSuspense = {
    VERSION, S, R, T7, open, closeUI, showOurs, hideOurs, toggleTheme, render, renderBody, renderDock, paintBadge, refreshBadge,
    toMs, fmtAge, ageClass, normRow, sortRows, nextSort, hiddenAsCleared, CLEARED_HOLD_MS, SORT_COLS, findSuspender, classifyMove, isToDes, movementRows, logWindow, readAllLogs,
    bookoutDecision, defaultBookoutUnits, bookoutBody, bookoutReasonOk, normOrder, isBlocking, ticketOrders, poolOrders, orderGroups, normLoc, ticketResultText,
    poolRefusal, trainingPayload, ticketPayload,
    loadList, loadOrders, loadLocs, fetchLogs, readRecord, clearSuspense, sendToPool, bookOut, doResolve, doClear, doPool, doHold, doTraining,
    CONFIG: { BOOKOUT_ADJUSTMENT_TYPE_ID, BOOKOUT_REASONS, BOOKOUT_CLEARS_SUSPENSE_FIRST, CLEAR_SUSPENSE_PARAMS, SUSPENSE_TX: String(SUSPENSE_TX), MOVES_MONTHS, LOG_PAGE, LOG_MAX_PAGES, PROXY }
  };

  let _tries = 0;
  function tryInject() {
    if (document.querySelector('div.sidebar nav li.nav-item')) { injectCSS(); injectNav(); startBadgePolling(); return; }
    if (++_tries < 80) setTimeout(tryInject, 500);
  }
  new MutationObserver(() => {
    if (!document.getElementById('msp-nav') && document.querySelector('div.sidebar nav li.nav-item')) injectNav();
  }).observe(document.body, { childList: true, subtree: true });
  tryInject();
  console.log(TAG, 'loaded v' + VERSION);
})();
