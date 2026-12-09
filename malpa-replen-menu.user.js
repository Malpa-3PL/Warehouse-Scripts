// ==UserScript==
// @name         Malpa Replen
// @namespace    https://malpa.canary7.com
// @version      1.7.4
// @description  Fast replenishment job execution for Canary7 WMS - pick a profile, scan item, confirm units, scan check digit, next job. TC51 optimised
// @author       Malpa 3PL
// @homepageURL  https://github.com/Malpa-3PL/Warehouse-Scripts
// @supportURL   https://github.com/Malpa-3PL/Warehouse-Scripts/issues
// @updateURL    https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-replen-menu.user.js
// @downloadURL  https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-replen-menu.user.js
// @match        https://*.canary7.com/*
// @grant        GM_xmlhttpRequest
// @connect      192.168.1.27
// @connect      raw.githubusercontent.com
// @run-at       document-idle
// ==/UserScript==

/* =============================================================================
 * MALPA REPLEN - a replacement for Canary7's "Replenishment Job Execution" screen.
 *
 * Canary7's own screen: pick profile -> enter location -> start job -> scan item
 * -> type units -> Next -> scan check digit -> Execute, with a fixed 500 ms delay
 * before every step and a toast after every assign. This screen: pick profile,
 * then scan item -> confirm pre-filled units -> scan check digit, and the next
 * job is already on screen while the save finishes in the background.
 *
 * This script does NOT touch Canary7's own replen screen. The older
 * malpa-replen.user.js (which annotates that screen) can stay installed.
 *
 * -----------------------------------------------------------------------------
 * CONFIRMED 2026-11-30 - from Canary7's own Angular bundle (main-E74SX2Z4.js,
 * ReplenishmentJobExecutionComponent + ReplenishmentDetailService) and read-only
 * probes through the malpa-canary7 MCP. Do not change without re-probing.
 *
 *  JOB LIST   GET inventory/replenishment-detail/get-replenishment-jobs
 *               &profile_id=&location_id=&expand=...&per-page=400&page=1
 *             location_id only seeds the start_position ordering; C7 itself
 *             sends "null" for profiles not ordered by position. The list is
 *             USER-SCOPED. An empty list is HTTP 500 code 1150 "No Jobs
 *             Available For Selected Profile", not [].
 *  ASSIGN     GET inventory/replenishment-detail/assign-replenishment-job&job_id=
 *             C7 only calls it when row.job.user_id is empty.
 *  UNASSIGN   GET job/job/unassign-job&job_id=           (C7's Exit button)
 *  ASSIGN TO  GET job/job/assign-job&job_id=&user_id=    (C7's job enquiry)
 *  EXECUTE    GET inventory/replenishment-detail/execute-replenishment-job
 *               &job_instruction_id=&container_no=&location_id=&quantity=&profile_id=
 *             A GET MUTATION. location_id = the TO location (a changed
 *             location is just a different id). quantity is BASE units:
 *             C7 sends entered units x itemUnitOfMeasure.factor. container_no
 *             is the literal string "undefined" when there is none (that is
 *             what C7 sends). job_number is only for job-number profiles.
 *  SHORT      after a short execute on a shortpick profile C7 calls
 *               GET cycle-count/cc-plan/create-plan-after-picking-last&location_id=<from>
 *  CHECK DIGIT  compared ON THE DEVICE against toLocation.check_digit. No call.
 *  ITEM       accepted if == item.item_code or any itemUnitOfMeasureReference.
 *  UNITS      exact -> ok; fewer -> only if profile.shortpick; more -> only if
 *             profile.overpick. Entered in the job's UOM (rd.quantity / factor).
 *  VERIFICATIONS  replenishmentProfileVerifications.verification_id:
 *             1 = to check digit, 2 = units, 3 = item, 4 = from check digit.
 *             Profile 7 also carries an id 7 that C7's own screen ignores.
 *  PROFILES   GET configuration/replenishment-profile
 *               &expand=replenishmentProfileJobTypes,replenishmentProfileVerifications
 *  USERS      GET configuration/user&status=1&per-page=400&expand=roles
 *             per-page is capped at 400 silently. Receiver = role id 11.
 *  BIN STOCK  GET inventory/inventory&location_code=<code>&per-page=100&expand=item
 *             location_id is NOT a filter (ignored), location_code is a prefix
 *             match - so rows are filtered on location_id client-side.
 *             on_hand_quantity is BASE units.
 * ========================================================================== */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 0. CONSTANTS
  // ---------------------------------------------------------------------------
  const VERSION = '1.7.4';
  const TAG = '[Malpa Replen]';
  const API = 'https://stgauth.canary7.com/index.php?r=';
  const PROXY = 'http://192.168.1.27:8790';      // canary7-proxy on the VM (optional)
  const RECEIVER_ROLE_ID = 11;
  const JOBS_TTL = 60000;                        // a prefetched job list is reused for this long
  const STOCK_TTL = 30000;                       // bin contents cache
  const HISTORY_MAX = 300;
  const JOB_EXPAND = [
    'job', 'job.jobType', 'item', 'item.itemUnitOfMeasures', 'item.itemUnitOfMeasures.itemUnitOfMeasureReference',
    'toLocation', 'fromLocation', 'job.replenishmentDetail.inventory', 'job.replenishmentDetail.inventory.item',
    'job.replenishmentDetail.inventory.itemUnitOfMeasure', 'job.replenishmentDetail.inventory.itemUnitOfMeasure.unitOfMeasure'
  ].join(',');
  const V = { TO_CD: 1, UNITS: 2, ITEM: 3, FROM_CD: 4 };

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

  let _sessionId = null;
  function captureSessionId() {
    if (_sessionId) return;
    if (window._mrpXHRPatched) return;
    window._mrpXHRPatched = true;
    const origSet = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
      try {
        if (!_sessionId && String(name).toLowerCase() === 'x-session-id' && value) _sessionId = String(value);
      } catch (_) {}
      return origSet.call(this, name, value);
    };
  }

  function headers() {
    const h = { Accept: 'application/json', Authorization: 'Bearer ' + getToken(), 'x-warehouse-id': warehouseId() };
    if (_sessionId) h['x-session-id'] = _sessionId;
    return h;
  }

  function qs(params) {
    return Object.keys(params || {}).filter(k => params[k] !== undefined)
      .map(k => '&' + encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('');
  }

  /** GET a legacy route. Throws an Error carrying status, code and body; 401 -> code SESSION_EXPIRED. */
  async function apiGet(route, params) {
    const url = API + route + qs(params);
    let res;
    try { res = await fetch(url, { method: 'GET', headers: headers() }); }
    catch (e) { const err = new Error('Network error - check the handheld is on Wi-Fi.'); err.network = true; throw err; }
    let body = null;
    const text = await res.text();
    try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
    if (res.ok) return body;
    const err = new Error((body && body.message) || ('HTTP ' + res.status));
    err.status = res.status; err.body = body; err.c7code = body && body.code;
    if (res.status === 401 || (res.status === 500 && /jwt expired/i.test(err.message))) { err.code = 'SESSION_EXPIRED'; showSessionExpired(); }
    console.warn(TAG, 'API', route, res.status, err.message);
    throw err;
  }

  /** canary7-proxy on the LAN. Optional: resolves null on any failure. Needs GM_xhr (mixed content). */
  function proxyGet(path) {
    return new Promise((resolve) => {
      try {
        if (typeof GM_xmlhttpRequest !== 'function') { resolve(null); return; }
        GM_xmlhttpRequest({
          method: 'GET', url: PROXY + path, timeout: 6000,
          onload: (r) => { try { const j = JSON.parse(r.responseText); resolve(j && j.ok ? j : null); } catch (_) { resolve(null); } },
          onerror: () => resolve(null), ontimeout: () => resolve(null)
        });
      } catch (_) { resolve(null); }
    });
  }

  /** Fire-and-forget POST to canary7-proxy. Resolves true when the proxy accepted it. */
  function proxyPost(path, body) {
    return new Promise((resolve) => {
      try {
        if (typeof GM_xmlhttpRequest !== 'function') { resolve(false); return; }
        GM_xmlhttpRequest({
          method: 'POST', url: PROXY + path, timeout: 8000,
          headers: { 'Content-Type': 'application/json' }, data: JSON.stringify(body),
          onload: (r) => resolve(r.status >= 200 && r.status < 300),
          onerror: () => resolve(false), ontimeout: () => resolve(false)
        });
      } catch (_) { resolve(false); }
    });
  }

  // ---------------------------------------------------------------------------
  // 2. PURE LOGIC  (no DOM, no network)
  // ---------------------------------------------------------------------------
  function verifFlags(profile) {
    const ids = ((profile && profile.replenishmentProfileVerifications) || []).map(v => Number(v.verification_id));
    return { toCd: ids.includes(V.TO_CD), units: ids.includes(V.UNITS), item: ids.includes(V.ITEM), fromCd: ids.includes(V.FROM_CD) };
  }

  /**
   * Canary7's locating rule answers "NEW" (fallback bin, location 78170) when an item
   * has no home. That is not a real destination: treat new / n/a / none / blank as
   * "no to-location yet" and make the operator scan a bin.
   */
  function isNoLocation(code) { return /^(new|n\/a|none)?$/i.test(String(code == null ? '' : code).trim()); }

  /** Flatten a get-replenishment-jobs row into what the screen needs. */
  function normJob(row) {
    const job = (row && row.job) || {};
    const rd = (Array.isArray(job.replenishmentDetail) ? job.replenishmentDetail[0] : job.replenishmentDetail) || {};
    const inv = rd.inventory || {};
    const iuom = inv.itemUnitOfMeasure || {};
    const factorRaw = Number(iuom.factor);
    const factor = isFinite(factorRaw) && factorRaw > 0 ? factorRaw : 1;
    const baseQty = Number(rd.quantity != null ? rd.quantity : row.quantity) || 0;
    const item = row.item || inv.item || {};
    const refs = [];
    (item.itemUnitOfMeasures || []).forEach(u => (u.itemUnitOfMeasureReference || []).forEach(r => { if (r && r.reference) refs.push(String(r.reference)); }));
    const from = row.fromLocation || {}, to = row.toLocation || {};
    return {
      jiId: row.id, jobId: row.job_id != null ? row.job_id : job.id, statusId: Number(row.status_id),
      assignedTo: job.user_id || null,
      itemCode: item.item_code || '', desc: item.description || '', refs,
      factor, baseQty, qty: baseQty / factor, uom: (iuom.unitOfMeasure && iuom.unitOfMeasure.name) || 'units',
      invId: inv.id != null ? inv.id : rd.inventory_id, listOnHand: inv.on_hand_quantity != null ? Number(inv.on_hand_quantity) : null,
      from: { id: from.id, code: from.location_code || '', cd: from.check_digit },
      to: { id: to.id, code: to.location_code || '', cd: to.check_digit, lp: !!Number(to.enable_license_plate), isNew: isNoLocation(to.location_code) }
    };
  }

  function itemMatches(j, scan) {
    const v = String(scan || '').trim();
    if (!v) return false;
    if (v.toUpperCase() === String(j.itemCode).toUpperCase()) return true;
    return j.refs.indexOf(v) !== -1;
  }

  /** A check digit, or the full location code when the bin has no check digit configured. */
  function cdMatches(to, scan) {
    const v = String(scan || '').trim();
    if (!v) return false;
    if (to.cd != null && String(to.cd).trim() !== '' && v === String(to.cd).trim()) return true;
    return v.toUpperCase() === String(to.code || '').toUpperCase();
  }

  /**
   * Can these units be moved? Mirrors C7's checkQuantity, plus the over-move
   * guard from malpa-replen (entered x factor must not exceed live on-hand).
   * Returns { ok, kind: 'exact'|'short'|'over', error }. Fails OPEN on an
   * unknown on-hand figure - a wrong block stops the floor.
   */
  function unitsDecision(j, n, profile, onHand) {
    const num = Number(n);
    if (!isFinite(num) || num <= 0 || Math.floor(num) !== num) return { ok: false, error: 'Enter a whole number above 0. If the bin is empty, skip the job.' };
    if (onHand != null && isFinite(Number(onHand)) && num * j.factor > Number(onHand)) {
      const have = Math.floor(Number(onHand) / j.factor);
      return { ok: false, error: 'Only ' + have + ' ' + j.uom + ' on hand at ' + j.from.code + ' (' + onHand + ' EA). You entered ' + num + '.' };
    }
    if (num === j.qty) return { ok: true, kind: 'exact' };
    if (num < j.qty) {
      if (!Number(profile && profile.shortpick)) return { ok: false, error: 'This profile does not allow short moves. Move ' + j.qty + ' ' + j.uom + ', or skip the job.' };
      return { ok: true, kind: 'short' };
    }
    if (!Number(profile && profile.overpick)) return { ok: false, error: 'This profile does not allow moving extra. Move ' + j.qty + ' ' + j.uom + '.' };
    return { ok: true, kind: 'over' };
  }

  function executeParams(j, to, units, profileId, containerNo) {
    return {
      job_instruction_id: j.jiId,
      container_no: containerNo ? String(containerNo) : 'undefined',
      location_id: to.id,
      quantity: Number(units) * j.factor,
      profile_id: profileId
    };
  }

  /** Bin contents: rows for exactly this location, on-hand > 0, summed per item (base units). */
  function binContents(rows, locationId) {
    const by = {};
    (Array.isArray(rows) ? rows : []).forEach(r => {
      if (!r || String(r.location_id) !== String(locationId)) return;
      const q = Number(r.on_hand_quantity) || 0;
      if (q <= 0) return;
      const code = (r.item && r.item.item_code) || ('item ' + r.item_id);
      if (!by[code]) by[code] = { itemCode: code, desc: (r.item && r.item.description) || '', qty: 0 };
      by[code].qty += q;
    });
    return Object.values(by).sort((a, b) => b.qty - a.qty);
  }

  function receiversFrom(users, me) {
    return (Array.isArray(users) ? users : [])
      .filter(u => u && Number(u.status) !== 0 && (u.roles || []).some(r => Number(r.id) === RECEIVER_ROLE_ID))
      .filter(u => !me || String(u.username || '').toLowerCase() !== String(me).toLowerCase())
      .map(u => ({ id: u.id, name: u.name || u.username, username: u.username || '' }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  /**
   * Jobs this handheld has already dealt with today, which a job list read while
   * a save is landing (or before Canary7 catches up) can still show as open.
   * Failed saves count too: the operator already moved the stock, so the job must
   * not be offered again - History's Check and retry finishes it.
   * A skipped job comes back only if someone assigns it back to me.
   */
  function handledIds(history) {
    const done = {}, skipped = {};
    (Array.isArray(history) ? history : []).forEach(h => {
      if (!h || h.jiId == null) return;
      if (h.status === 'skipped' || h.skip) skipped[String(h.jiId)] = true;
      else if (h.status === 'saved' || h.status === 'saving' || h.status === 'unknown' || h.status === 'failed') done[String(h.jiId)] = true;
    });
    return { done, skipped };
  }

  /**
   * A job-list read -> my queue: open, not handled here, not someone else's.
   * Canary7 allocates, not us: get-replenishment-jobs is already scoped to the
   * logged-in user (free jobs + jobs assigned to them), exactly what C7's own screen
   * works from. So an assigned job in the list is mine. The only one dropped is a job
   * we can positively see is held by another user id (a safety net, never a gate).
   */
  function queueFrom(rows, history, myUserId) {
    const h = handledIds(history);
    return (Array.isArray(rows) ? rows : []).map(normJob).filter(j => {
      const id = String(j.jiId);
      if (j.statusId === 3 || h.done[id]) return false;
      if (heldByOther(j, myUserId)) return false;
      if (h.skipped[id] && !ownedBy(j, myUserId)) return false;   // a skipped job comes back only if positively assigned back to me
      return true;
    });
  }

  /** Assigned to a user id that is known not to be me. Unknown me -> never "other". */
  function heldByOther(j, myUserId) {
    return !!j && j.assignedTo != null && myUserId != null && String(j.assignedTo) !== String(myUserId);
  }

  /** Canary7 has allocated this job (it is in my list with an owner) and it is not visibly someone else's. */
  function allocatedToMe(j, myUserId) {
    return !!j && j.assignedTo != null && !heldByOther(j, myUserId);
  }

  /** Jobs in the list positively held by someone else (shown on the card, never offered). */
  function heldCount(rows, myUserId) {
    return (Array.isArray(rows) ? rows : []).map(normJob).filter(j => j.statusId !== 3 && heldByOther(j, myUserId)).length;
  }

  /** Is the job on screen still mine to do? 'ok' | 'done' | 'gone' (not in my list) | 'taken'. */
  function jobVerdict(j, rows, myUserId) {
    const row = (Array.isArray(rows) ? rows : []).find(r => r && String(r.id) === String(j.jiId));
    if (!row) return 'gone';
    const n = normJob(row);
    if (n.statusId === 3) return 'done';
    if (heldByOther(n, myUserId)) return 'taken';
    return 'ok';
  }

  /**
   * One job, one operator - the way Canary7's own screen works. A free job (no
   * job.user_id) is claimed with assign-replenishment-job and read back; a job the
   * list already shows with an owner was allocated by Canary7 and is worked as is.
   * ownedBy is the strict check (my id known and equal) - used only for skipped jobs.
   */
  function ownedBy(j, myUserId) {
    return myUserId != null && j && j.assignedTo != null && String(j.assignedTo) === String(myUserId);
  }

  /** Partial, case-insensitive match on any word of name or username. */
  function filterUsers(list, q) {
    const s = String(q || '').trim().toLowerCase();
    if (!s) return list;
    return list.filter(u => String(u.name).toLowerCase().indexOf(s) !== -1 || String(u.username).toLowerCase().indexOf(s) !== -1);
  }

  function pct(done, open) { const t = (Number(done) || 0) + (Number(open) || 0); return t ? Math.round(Number(done) / t * 100) : 100; }

  /** A business rejection (HTTP 500 with a numeric C7 code) - never retried blindly. */
  /**
   * Canary7's database gave up on the save because another write held the same rows
   * (MySQL deadlock 1213 / lock wait 1205, SQLSTATE 40001). MySQL rolls the whole
   * transaction back, so nothing moved and re-sending is safe - confirmed 1 Dec 2026:
   * five such failures, every job still open and the stock untouched.
   */
  function isDeadlock(err) {
    return !!err && err.code !== 'SESSION_EXPIRED' && /SQLSTATE\[40001\]|Deadlock found|Lock wait timeout exceeded/i.test(String(err.message || ''));
  }
  const DEADLOCK_TEXT = 'Canary7 was busy and did not save this (database deadlock). Nothing moved in Canary7. Tap Check and retry.';
  function pause(ms) { return ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve(); }

  function isBusinessError(err) { return !!(err && err.status >= 400 && err.status < 600 && err.c7code != null && err.code !== 'SESSION_EXPIRED'); }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function todayKey() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function hhmm(t) { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }

  // ---------------------------------------------------------------------------
  // 3. STATE
  // ---------------------------------------------------------------------------
  const S = {
    screen: 'profiles',        // profiles | loading | job | done
    profiles: null, profilesError: null,
    profile: null, flags: null,
    jobs: [], idx: 0, cur: null,
    stage: 'item',             // item | units | lp | cd
    units: '', shortOk: false, container: '',
    to: null, toChanged: false,
    msg: null,                 // { kind: err|warn|ok|info, text }
    sheet: null,               // null | skip | changeLoc
    histOpen: false, queueOpen: false,
    doneThisRun: 0,
    teamProgress: null,        // { [profileId]: { done, open } } from canary7-proxy
    loadingText: ''
  };
  const R = {
    jobCache: {},              // profileId -> { at, rows }
    stock: {},                 // location code -> { at, rows, promise }
    live: {},                  // jiId -> live from-bin on-hand (base)
    users: null, usersPromise: null, usersError: null,
    userQuery: '', locQuery: '', locResults: null, locBusy: false,
    chain: Promise.resolve(),
    syncChain: Promise.resolve(),   // job-list re-reads, one at a time
    deadlockWaits: [1500, 3000, 6000], // re-send a deadlocked save after these pauses
    myUserId: null, userNames: {},  // from configuration/user: who 'me' is, and names for 'now assigned to X'
    history: [],
    open: false, hidden: false
  };

  // ---------------------------------------------------------------------------
  // 4. HISTORY  (this device, per operator, per day; survives a reload)
  // ---------------------------------------------------------------------------
  function histKey() { return 'mrp_hist_' + (myUsername() || 'anon') + '_' + todayKey(); }
  function loadHistory() {
    try { R.history = JSON.parse(localStorage.getItem(histKey()) || '[]') || []; } catch (_) { R.history = []; }
    // A save that was in flight when the page went away is unknown, not lost.
    R.history.forEach(h => { if (h.status === 'saving') h.status = 'unknown'; });
  }
  function saveHistory() {
    try { localStorage.setItem(histKey(), JSON.stringify(R.history.slice(0, HISTORY_MAX))); } catch (_) {}
  }
  function addHistory(e) { R.history.unshift(e); saveHistory(); }

  /**
   * Shared history: every finished move (saved / failed / check / skipped) goes to
   * Supabase through canary7-proxy POST /replen-history. event_id is the handheld's
   * own entry id, so a retry that turns Failed into Saved updates the same row.
   * Fire-and-forget: the floor never waits on this, and the local copy stays.
   */
  function historyPayload(e) {
    return {
      event_id: e.id, at: e.at, warehouse_id: Number(warehouseId()), username: myUsername(),
      profile_id: e.profileId, profile_name: e.profileName, job_instruction_id: e.jiId, job_id: e.jobId,
      item_code: e.item, from_location: e.from, to_location: e.to, units: e.units, uom: e.uom,
      base_qty: e.base, job_qty: e.jobQty, status: e.status, short: !!e.short, changed_location: !!e.changed,
      note: e.note || null, error: e.error || null, script_version: VERSION
    };
  }
  function shareHistory(e) {
    if (!e || e.status === 'saving') return;
    proxyPost('/replen-history', historyPayload(e)).then(ok => { if (ok) { e.shared = true; saveHistory(); } });
  }

  /** Today's moves for this warehouse, everyone's, from Supabase via the proxy. */
  async function loadTeamHistory() {
    const j = await proxyGet('/replen-history?warehouse_id=' + warehouseId() + '&limit=300');
    R.teamHistory = j && Array.isArray(j.rows) ? j.rows : null;
    R.teamHistoryAt = Date.now();
    if (S.histOpen) softRender(renderHistory);
  }

  /**
   * Rows for the History panel. Mine = this device's entries (instant, includes
   * moves still saving) plus anything of mine Supabase has that this device does
   * not (another handheld, a cleared browser). Everyone = Supabase, with this
   * device's unsent entries on top.
   */
  function historyRows(view) {
    const me = (myUsername() || '').toLowerCase();
    const local = R.history.map(x => Object.assign({ who: myUsername() || 'You', mine: true }, x));
    const seen = new Set(local.map(x => String(x.id)));
    const remote = (R.teamHistory || []).filter(r => !seen.has(String(r.event_id))).map(r => ({
      id: r.event_id, at: r.at, status: r.status, profileName: r.profile_name, item: r.item_code, from: r.from_location, to: r.to_location,
      units: r.units, uom: r.uom, base: r.base_qty, short: r.short, changed: r.changed_location, note: r.note, error: r.error,
      who: r.username || 'Unknown', mine: String(r.username || '').toLowerCase() === me, remote: true
    }));
    const all = local.concat(remote).filter(x => view === 'everyone' || x.mine);
    return all.sort((a, b) => Number(b.at) - Number(a.at));
  }

  // ---------------------------------------------------------------------------
  // 5. AUDIO + HAPTICS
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
  const sound = {
    scan: () => { tone([1320], 'sine', 0.09); vibrate([30]); },
    ok: () => { tone([660, 990], 'sine', 0.12); vibrate([30]); },
    warn: () => { tone([520, 520], 'triangle', 0.14); vibrate([60, 30, 60]); },
    err: () => { tone([300, 180], 'sawtooth', 0.22); vibrate([120, 60, 120]); }
  };
  function vibrate(p) { try { navigator.vibrate && navigator.vibrate(p); } catch (_) {} }

  // ---------------------------------------------------------------------------
  // 6. CSS  (Malpa Portal tokens; every id/class prefixed mrp-)
  // ---------------------------------------------------------------------------
  function injectCSS() {
    if (document.getElementById('mrp-styles')) return;
    const st = document.createElement('style');
    st.id = 'mrp-styles';
    st.textContent = `
#mrp-root{--bg:#f3f4f7;--surface:#fff;--subtle:#f8f9fb;--hover:#eef0f4;--sunken:#e8eaef;--border:#e2e4ea;--border-strong:#c9cdd6;
 --text:#14153f;--muted:#5f6372;--brand:#f26247;--brand-hover:#e0543b;--brand-subtle:#fdece7;--brand-on-subtle:#a52f19;--on-brand:#14153f;
 --focus:#4f7cff;--ok-bg:#def4e6;--ok-fg:#186a3c;--warn-bg:#fbeecf;--warn-fg:#855400;--crit-bg:#fde2de;--crit-fg:#a3261a;--info-bg:#e0eafc;--info-fg:#2a4f9e;
 --mono:'JetBrains Mono',ui-monospace,Menlo,Consolas,monospace;--font:'Inter',system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;
 position:relative;flex:1;min-height:0;background:var(--bg);color:var(--text);font:14px/1.45 var(--font);display:flex;flex-direction:column;}
#mrp-tab-view{display:flex;flex-direction:column;height:calc(100vh - 55px);overflow:hidden;padding:0;position:relative;}
#mrp-tab-view.mrp-overlay{position:fixed;inset:0;height:auto;z-index:2000;}
#mrp-root[data-theme="dark"]{--bg:#0f1114;--surface:#15181c;--subtle:#1a1e23;--hover:#1e2329;--sunken:#0b0d10;--border:rgb(255 255 255/.08);--border-strong:rgb(255 255 255/.16);
 --text:#edeff2;--muted:#9ea4ad;--brand:#f5836a;--brand-hover:#ff9a84;--brand-subtle:rgb(245 131 106/.14);--brand-on-subtle:#ffb4a3;--on-brand:#0f1114;
 --focus:#6ea8ff;--ok-bg:rgb(60 190 120/.16);--ok-fg:#86e0ab;--warn-bg:rgb(240 190 80/.16);--warn-fg:#f2cf72;--crit-bg:rgb(255 110 100/.16);--crit-fg:#ff9f9b;--info-bg:rgb(110 160 255/.16);--info-fg:#a8cbff;
 color-scheme:dark;}
#mrp-root{color-scheme:light;}
#mrp-root,#mrp-root *{-webkit-user-select:text;user-select:text;-webkit-touch-callout:default;}
#mrp-root button,#mrp-root [data-act]{-webkit-user-select:none;user-select:none;}
#mrp-root *{box-sizing:border-box;}
.mrp-theme{width:36px;height:36px;border:1px solid var(--border);border-radius:6px;background:var(--subtle);display:grid;place-items:center;}
#mrp-root button{font:inherit;color:inherit;cursor:pointer;}
#mrp-root button:focus-visible,#mrp-root input:focus-visible{outline:2px solid var(--focus);outline-offset:2px;}
#mrp-root .mrp-mono{font-family:var(--mono);font-variant-numeric:tabular-nums;}
.mrp-bar{display:flex;align-items:center;gap:8px;padding:6px 8px;background:var(--surface);border-bottom:1px solid var(--border);flex-shrink:0;}
.mrp-head{flex:1;min-width:0;}
.mrp-close{width:36px;height:36px;border:1px solid var(--border);border-radius:6px;background:var(--subtle);font-size:20px;line-height:1;}
.mrp-title{min-width:0;font-weight:600;font-size:15px;}
.mrp-title small{display:block;font-weight:400;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mrp-hist-btn{flex-shrink:0;border:1px solid var(--border);background:var(--subtle);border-radius:999px;padding:4px 8px;font-size:12px;font-weight:500;display:flex;gap:6px;align-items:center;}
.mrp-hist-btn b{background:var(--brand-subtle);color:var(--brand-on-subtle);border-radius:999px;padding:0 6px;font-size:11px;}
.mrp-body{flex:1;overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:8px;min-height:0;overscroll-behavior:contain;}
/* A fixed-height flex column shrinks its children to fit - the job card (overflow:hidden) was squashed
   until the to-location vanished. Children keep their size; the body scrolls instead. */
.mrp-body>*{flex-shrink:0;}
.mrp-label{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);margin:2px 2px 0;}
.mrp-profile{width:100%;text-align:left;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:14px;display:grid;gap:8px;}
.mrp-profile:active{background:var(--hover);}
.mrp-row1{display:flex;justify-content:space-between;align-items:baseline;gap:8px;}
.mrp-pname{font-weight:600;font-size:16px;}
.mrp-pjt{font-size:12px;color:var(--muted);}
.mrp-ppct{font-family:var(--mono);font-weight:500;font-size:16px;}
.mrp-barline{height:8px;border-radius:999px;background:var(--sunken);overflow:hidden;}
.mrp-barline i{display:block;height:100%;background:var(--brand);border-radius:inherit;transition:width .4s;}
.mrp-meta{display:flex;justify-content:space-between;font-size:12px;color:var(--muted);}
.mrp-meta b{color:var(--text);}
.mrp-strip{width:100%;min-width:0;text-align:left;border:0;background:none;padding:2px 0;display:grid;grid-template-columns:minmax(0,1fr);gap:4px;}
.mrp-strip .mrp-lbl{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:var(--muted);gap:6px;min-width:0;}
.mrp-lbl-t{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mrp-lbl-r{flex-shrink:0;white-space:nowrap;}
.mrp-strip .mrp-barline{height:6px;}
.mrp-strip .mrp-lbl b{color:var(--text);}
.mrp-chev{display:inline-block;width:8px;height:8px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg) translateY(-2px);margin-left:6px;}
.mrp-strip[aria-expanded="true"] .mrp-chev{transform:rotate(-135deg) translateY(-2px);}
.mrp-hint{font-size:11px;color:var(--muted);}
.mrp-queue{border:1px solid var(--border);border-radius:6px;background:var(--surface);max-height:260px;overflow-y:auto;overscroll-behavior:contain;}
.mrp-qrow{display:grid;grid-template-columns:22px minmax(0,1fr) auto;gap:8px;align-items:center;padding:0 10px;height:52px;}
.mrp-qrow+.mrp-qrow{border-top:1px solid var(--border);}
.mrp-qn{width:22px;height:22px;border-radius:50%;background:var(--sunken);color:var(--muted);font-size:11px;font-weight:600;display:grid;place-items:center;}
.mrp-qmain{min-width:0;}
.mrp-qmain div{font-family:var(--mono);font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mrp-qmain small{display:block;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mrp-qqty{font-family:var(--mono);font-size:13px;font-weight:500;white-space:nowrap;}
.mrp-job{background:var(--surface);border:1px solid var(--border);border-radius:8px;overflow:hidden;box-shadow:0 1px 2px rgb(20 21 63/.06),0 8px 24px -12px rgb(20 21 63/.18);}
.mrp-leg{padding:4px 8px;display:grid;grid-template-columns:32px minmax(0,1fr) auto;gap:2px 10px;align-items:center;}
.mrp-k{font-size:9px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted);grid-row:span 2;}
.mrp-loc{font-family:var(--mono);font-size:15px;font-weight:500;overflow-wrap:anywhere;}
.mrp-oh{font-family:var(--mono);font-size:10px;color:var(--muted);text-align:right;grid-row:span 2;}
.mrp-sub{font-size:10px;color:var(--muted);}
.mrp-checking{color:var(--warn,#d97706);font-weight:600;}
.mrp-update{display:block;text-decoration:underline;}
.mrp-changed{font:600 11px var(--font);color:var(--warn-fg);background:var(--warn-bg);border-radius:999px;padding:1px 6px;margin-left:6px;vertical-align:middle;}
.mrp-item{padding:6px 8px;background:var(--subtle);border-top:1px solid var(--border);border-bottom:1px solid var(--border);display:grid;gap:3px;}
.mrp-item.mrp-active{background:var(--brand-subtle);border-color:var(--brand);}
.mrp-code{font-family:var(--mono);font-size:12px;font-weight:500;}
.mrp-code.mrp-done::after{content:" \\2713";color:var(--ok-fg);}
.mrp-desc{font-size:11px;color:var(--muted);}
.mrp-qty{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;}
.mrp-qty .mrp-big{font-size:18px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums;}
.mrp-qty .mrp-uom{font-weight:600;}
.mrp-moving{background:var(--brand);color:var(--on-brand);font-weight:700;font-size:15px;border-radius:999px;padding:1px 9px;line-height:1.3;font-variant-numeric:tabular-nums;}
.mrp-moving[hidden]{display:none;}
.mrp-jobqty{display:inline-flex;align-items:baseline;gap:4px;}
/* Thin solid line through the job quantity when the operator moves a different amount (the orange chip). */
.mrp-jobqty.mrp-struck{text-decoration:line-through;text-decoration-thickness:2px;text-decoration-color:currentColor;color:var(--muted);}
.mrp-qchip{display:inline-block;background:var(--brand);color:var(--on-brand);font-weight:700;border-radius:999px;padding:0 7px;line-height:1.5;font-variant-numeric:tabular-nums;}
.mrp-qty .mrp-base{font-family:var(--mono);font-size:10px;color:var(--muted);}
.mrp-to.mrp-active{background:var(--brand-subtle);}
.mrp-icon{grid-row:span 2;width:30px;height:30px;border-radius:6px;border:1px solid var(--border-strong);background:var(--surface);display:grid;place-items:center;}
.mrp-stock{margin:0 8px 6px;border:1px solid var(--border);border-radius:6px;background:var(--surface);max-height:118px;overflow-y:auto;overscroll-behavior:contain;}
.mrp-srow{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:3px 8px;}
.mrp-srow+.mrp-srow{border-top:1px solid var(--border);}
.mrp-srow.mrp-this{background:var(--ok-bg);}
.mrp-sitem{min-width:0;display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 8px;}
.mrp-sitem span{font-family:var(--mono);font-size:11px;font-weight:500;}
.mrp-sitem em{font-style:normal;font-size:10px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--ok-fg);}
.mrp-sitem small{flex-basis:100%;font-size:9px;color:var(--muted);overflow-wrap:anywhere;}
.mrp-sqty{font-family:var(--mono);font-size:11px;font-weight:500;white-space:nowrap;}
.mrp-sqty small{font-size:11px;color:var(--muted);}
.mrp-sempty{padding:8px 10px;font-size:12px;color:var(--muted);}
.mrp-banner{border-radius:6px;padding:8px 10px;font-size:13px;}
.mrp-dock{flex-shrink:0;display:grid;gap:6px;padding:6px 8px;background:var(--surface);border-top:1px solid var(--border);}
.mrp-dlabel{font-size:12px;font-weight:600;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
#mrp-root.mrp-short .mrp-foot{display:none;}
#mrp-root.mrp-short .mrp-body{min-height:76px;}
#mrp-root.mrp-short .mrp-locres{max-height:58px;}
#mrp-root.mrp-short .mrp-dlabel{display:none;}
.mrp-locres{max-height:120px;overflow-y:auto;display:grid;gap:4px;overscroll-behavior:contain;}
.mrp-locres:empty{display:none;}
.mrp-locopt{text-align:left;border:1px solid var(--border);background:var(--subtle);border-radius:6px;padding:5px 8px;display:flex;justify-content:space-between;align-items:baseline;gap:8px;font-size:12px;}
.mrp-locopt span{color:var(--muted);font-size:11px;}
.mrp-noloc{color:var(--brand-on-subtle);font-family:var(--font);font-weight:600;}
.mrp-slim .mrp-input{height:36px;font-size:14px;padding:0 10px;}
.mrp-slim .mrp-btn{height:36px;padding:0 12px;font-size:13px;}
.mrp-slim .mrp-input::placeholder{font-family:var(--font);color:var(--muted);}
.mrp-banner.err{background:var(--crit-bg);color:var(--crit-fg);}
.mrp-banner.warn{background:var(--warn-bg);color:var(--warn-fg);}
.mrp-banner.ok{background:var(--ok-bg);color:var(--ok-fg);}
.mrp-banner.info{background:var(--info-bg);color:var(--info-fg);}
.mrp-scanrow{display:flex;gap:8px;}
.mrp-input{flex:1;min-width:0;height:44px;border:1px solid var(--border-strong);border-radius:6px;background:var(--subtle);color:var(--text);font:500 16px var(--mono);padding:0 12px;}
.mrp-input:focus{border-color:var(--focus);outline:none;box-shadow:0 0 0 3px rgb(79 124 255/.2);}
.mrp-btn{height:44px;padding:0 16px;border-radius:6px;border:1px solid var(--border-strong);background:var(--surface);font-weight:600;}
.mrp-btn.mrp-primary{background:var(--brand);border-color:var(--brand);color:var(--on-brand);}
.mrp-btn.mrp-ghost{border-color:transparent;background:none;color:var(--muted);font-weight:500;}
.mrp-stepper{display:grid;grid-template-columns:44px minmax(0,1fr) 44px auto;gap:6px;}
.mrp-stepper button{height:44px;font-size:22px;font-weight:600;border-radius:6px;border:1px solid var(--border-strong);background:var(--subtle);}
.mrp-stepper input{height:44px;text-align:center;font:700 22px var(--mono);border:1px solid var(--border-strong);border-radius:6px;background:var(--surface);color:var(--text);min-width:0;}
.mrp-stepper .mrp-btn{font-size:15px;padding:0 12px;border-color:var(--brand);}
.mrp-foot{display:flex;justify-content:space-between;gap:8px;padding:4px 8px 6px;background:var(--surface);flex-shrink:0;}
.mrp-foot .mrp-btn{min-width:80px;height:32px;padding:0 10px;font-size:13px;}
.mrp-foot .mrp-btn:disabled{opacity:.4;}
.mrp-scrim{position:absolute;inset:0;background:rgb(20 21 63/.35);z-index:5;}
.mrp-sheet{position:absolute;left:0;right:0;bottom:0;background:var(--surface);border-radius:14px 14px 0 0;padding:14px;display:flex;flex-direction:column;gap:8px;z-index:6;max-height:75%;box-shadow:0 -8px 30px rgb(20 21 63/.25);}
.mrp-sheet h2{font-size:15px;margin:0;}
.mrp-list{overflow-y:auto;display:grid;gap:6px;min-height:0;}
.mrp-opt{text-align:left;border:1px solid var(--border);background:var(--subtle);border-radius:6px;padding:10px 12px;display:grid;gap:2px;}
.mrp-opt b{font-size:14px;}
.mrp-opt span{font-size:12px;color:var(--muted);}
.mrp-hist{position:absolute;top:48px;left:8px;right:8px;background:var(--surface);border:1px solid var(--border);border-radius:8px;box-shadow:0 16px 40px -16px rgb(20 21 63/.35);z-index:4;max-height:70%;display:flex;flex-direction:column;}
.mrp-hist header{display:flex;justify-content:space-between;align-items:center;padding:8px 12px;border-bottom:1px solid var(--border);font-size:13px;}
.mrp-hist .mrp-hlist{overflow-y:auto;}
.mrp-htabs{display:flex;gap:2px;background:var(--sunken);border-radius:6px;padding:2px;}
.mrp-htabs button{border:0;background:none;border-radius:4px;padding:3px 10px;font-size:12px;font-weight:600;color:var(--muted);}
.mrp-htabs button[aria-selected="true"]{background:var(--surface);color:var(--text);}
.mrp-hsum{font-size:11px;color:var(--muted);flex:1;text-align:right;margin-right:6px;}
.mrp-hrow{display:grid;grid-template-columns:44px minmax(0,1fr) auto;gap:2px 10px;padding:8px 12px;border-bottom:1px solid var(--border);font-size:12px;align-items:center;}
.mrp-hrow .mrp-t{font-family:var(--mono);color:var(--muted);grid-row:span 2;}
.mrp-hrow .mrp-hm{font-family:var(--mono);font-weight:500;overflow-wrap:anywhere;}
.mrp-pill{font-size:11px;font-weight:600;border-radius:999px;padding:2px 8px;grid-row:span 2;white-space:nowrap;}
.mrp-pill.saving{background:var(--info-bg);color:var(--info-fg);}
.mrp-pill.saved{background:var(--ok-bg);color:var(--ok-fg);}
.mrp-pill.failed,.mrp-pill.unknown{background:var(--crit-bg);color:var(--crit-fg);}
.mrp-pill.skipped{background:var(--warn-bg);color:var(--warn-fg);}
.mrp-retry{grid-column:2/-1;justify-self:start;font-size:12px;padding:4px 10px;border-radius:6px;border:1px solid var(--crit-fg);background:none;color:var(--crit-fg);font-weight:600;}
.mrp-empty{padding:18px 12px;text-align:center;color:var(--muted);font-size:13px;}
.mrp-center{text-align:center;padding:36px 16px;display:grid;gap:12px;justify-items:center;}
.mrp-center .mrp-bignum{font-size:40px;font-weight:700;}
.mrp-toast{position:absolute;left:12px;right:12px;bottom:70px;background:var(--text);color:var(--surface);border-radius:6px;padding:10px 12px;font-size:13px;z-index:8;transition:opacity .18s;}
.mrp-toast[data-show="0"]{opacity:0;pointer-events:none;}
.mrp-crash{background:var(--crit-bg);color:var(--crit-fg);padding:12px;border-radius:6px;font:12px var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;}
/* Sidebar nav item: same pattern as Malpa Pick (coral on C7's dark sidebar) */
#mrp-nav-li{order:-1;}
#mrp-nav{display:flex !important;align-items:center;gap:10px;padding:10px 12px;color:#f5836a !important;font-weight:600;cursor:pointer;transition:background .1s;text-decoration:none !important;position:relative;}
#mrp-nav:hover{background:rgb(245 131 106/.12);}
#mrp-nav .mrp-nav-icon{width:20px;height:20px;flex-shrink:0;display:flex;align-items:center;justify-content:center;}
#mrp-nav .mrp-nav-label{font-size:17px;font-weight:600;}
@media (min-width:768px){#mrp-root .mrp-body,#mrp-root .mrp-foot{width:100%;max-width:520px;margin:0 auto;}}
`;
    document.head.appendChild(st);
  }

  // ---------------------------------------------------------------------------
  // 7. SIDEBAR NAV  (document-level capture click - Angular eats direct ones)
  // ---------------------------------------------------------------------------
  let _navClick = false;
  function attachNavClick() {
    if (_navClick) return;
    _navClick = true;
    document.addEventListener('click', (e) => {
      const nav = document.getElementById('mrp-nav');
      if (!nav) return;
      if (nav === e.target || nav.contains(e.target)) { e.preventDefault(); e.stopPropagation(); open(); }
    }, true);
  }
  // Order-picker forklift, coral on C7's dark sidebar (40px PNG shown at 20px for sharp edges).
  const NAV_ICON = '<img alt="" width="20" height="20" style="width:20px;height:20px;object-fit:contain" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAACyUlEQVR42u3YwYscRRQG8F/3jKgECbK7EEEMBIwIggmCeFwQhRUUPIUksGAgBjwInnI15JJcAptLUATvgiAoCPGksCCI6D+gCZsEDcQNJLsZmd2ZySGvoWh6ZmfG7uwK86CYma6pqq+/evXeVy/bPP+RCmsbbhly9HEG72AJ1/ESuvGfgRqsXVp4gHlcxb74nZXGDAJghg4u4c2YqxZQOzH1BI5OMMcLTQCrAlgscgevo1WxtRk+xVv4GWfxTzzrNQ2wsC38MmLM+/gOiziHL4a4QmMAVbCX+t4m3k1ALkZfIyDzIc97Fa2P7RizESB/LB2wweMCOMr6Me4+3sNP8XwDr+LzOtnMpxzXD/e4F7GwcIFn8MpuM5iCTANyFi7wYK8AVLGVWQ1z1gpQk0Fa3W87AzgDWGOqMyIFDhLh0B+hGXcFYG/MU11bJmmX2OlhGZ/E9zwJysfwIu7iANbwWwnIIPTk0/i3bh/sB8gf8AEuhqo+hQ9xEy/jWRzGXGk7W5H63sDlANuqe4t7+CvaLazi96T/a9zGr1ivuHsUDC7U7YPFQm/HVh7Ck9G/WhIIW8HmN/hqyEHZqhNg4XtncWGCscdxBFeaPMV5wsBysNgtidQq8dqNvpMVvthYHOzEIu0xAnihWjpNAas6xflezESzXDwD+H9TM+NalsTYbIorRL/IUE0A7EX42Y62pxhsRVvyqCyXFp3SvJ1+pglgO4pR3+IasnbpzbeTysE41YVUHz6FP/FlyLLXgslO3JU7Udd5UGqdUlvDjeKFUoBzUzC6UJJbGyHPaj0kBd0reD6pGOzkyHlIr25JT04qHAYVanxQ5YPzeC6pYO00aXE/SSVbq6Ik8p+uEu1kshOhAyexv/FZwmCnyTi4joNjHpL0UnQ6Pvfj42BjHAYLN/kD3w8b064IEZMUgA6E0BV3lZUpSLoaAPOqrX4IfEnCR4QBfykAAAAASUVORK5CYII=">';

  function injectNav() {
    attachNavClick();
    injectCSS(); // idempotent; the MutationObserver path can add the nav after tryInject has given up
    if (document.getElementById('mrp-nav')) return;
    const ul = document.querySelector('div.sidebar nav ul.nav');
    if (!ul) return;
    const li = document.createElement('li');
    li.id = 'mrp-nav-li'; li.className = 'nav-item ng-star-inserted';
    const a = document.createElement('a');
    a.id = 'mrp-nav'; a.className = 'nav-link ng-star-inserted'; a.setAttribute('href', 'javascript:void(0)');
    a.innerHTML = '<span class="mrp-nav-icon">' + NAV_ICON + '</span><span class="mrp-nav-label">Malpa Replen</span>';
    li.appendChild(a);
    ul.insertBefore(li, ul.firstChild);
  }

  // ---------------------------------------------------------------------------
  // 8. SHELL  (a real C7 tab, same framework as malpa-transfer / malpa-pick;
  //            falls back to a full-screen panel if the screen has no tab bar)
  //
  // Angular switches tabs by toggling the .active CLASS. An inline display:none
  // beats a class, so a C7 pane we hide that way is dead until reload unless we
  // put it back. Bookkeeping is on each pane's dataset (mrpPrevDisplay), which
  // makes hiding idempotent: a second hide can never record our own 'none' as
  // the "previous" value (the malpa-receiving bug).
  // ---------------------------------------------------------------------------
  const PENCIL = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
  const T7 = { mode: null, bar: null, content: null, prevLi: null, prevPanel: null, obs: null, net: null, activatedAt: 0, syncing: false, sbMin: false, brMin: false };

  function measureHeight() {
    const panel = document.getElementById('mrp-tab-view');
    if (!panel || T7.mode !== 'tab') return;
    const vv = window.visualViewport;
    const h = Math.floor((vv ? vv.height : window.innerHeight) - panel.getBoundingClientRect().top);
    if (h > 100) { panel.style.height = h + 'px'; panel.style.maxHeight = h + 'px'; }
    // Keyboard up (or a very short screen): drop Exit / Skip and squeeze the dock so the
    // top of the job card stays in view while the operator types.
    const root = document.getElementById('mrp-root');
    if (root) root.classList.toggle('mrp-short', h > 0 && h < 380);
  }

  function otherPanels() {
    if (!T7.content) return [];
    return Array.from(T7.content.querySelectorAll(':scope > tab, :scope > .tab-pane')).filter(p => p.id !== 'mrp-tab-view');
  }
  function otherLis() {
    if (!T7.bar) return [];
    return Array.from(T7.bar.querySelectorAll('li.nav-item')).filter(li => li.id !== 'mrp-tab-li');
  }
  function setLiActive(li, on) {
    if (!li) return;
    li.classList.toggle('active', on);
    const a = li.querySelector('a.nav-link');
    if (a) { a.classList.toggle('active', on); a.setAttribute('aria-selected', on ? 'true' : 'false'); }
  }
  function hideOthers() {
    otherPanels().forEach(p => {
      if (p.dataset.mrpPrevDisplay === undefined) p.dataset.mrpPrevDisplay = p.style.display || '';
      p.style.display = 'none';
    });
  }
  function restoreOthers() {
    otherPanels().forEach(p => {
      if (p.dataset.mrpPrevDisplay !== undefined) { p.style.display = p.dataset.mrpPrevDisplay; delete p.dataset.mrpPrevDisplay; }
    });
  }
  function ourTabActive() {
    if (T7.mode === 'overlay') return true;
    const p = document.getElementById('mrp-tab-view');
    return !!(p && p.classList.contains('active'));
  }
  function showOurs() {
    const li = document.getElementById('mrp-tab-li'), panel = document.getElementById('mrp-tab-view');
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
    focusLater();
  }
  function hideOurs() {
    const li = document.getElementById('mrp-tab-li'), panel = document.getElementById('mrp-tab-view');
    if (!li || !panel || T7.mode !== 'tab') return;
    T7.syncing = true;
    setLiActive(li, false);
    panel.classList.remove('active');
    panel.style.display = 'none';
    restoreOthers();
    T7.syncing = false;
  }
  /** Whoever C7 activates wins - except Angular's own re-render just after we took the screen. */
  function syncTabs() {
    if (T7.syncing || T7.mode !== 'tab') return;
    const li = document.getElementById('mrp-tab-li');
    if (!li) return;
    const others = otherLis().filter(o => o.classList.contains('active'));
    if (others.length && li.classList.contains('active') && Date.now() - T7.activatedAt < 1200) { showOurs(); return; }
    if (others.length) hideOurs();
  }
  // Capture phase: give C7's panes back BEFORE Angular's own click handler runs.
  function onTabBarClick(e) {
    const li = e.target.closest ? e.target.closest('li.nav-item') : null;
    if (!li || li.id === 'mrp-tab-li') return;
    hideOurs();
    // With only one other tab, Angular sees no state change and will not
    // re-activate it - so we do.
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
    let root = document.getElementById('mrp-root');
    if (root) return root;
    const panel = document.createElement('div');
    panel.id = 'mrp-tab-view';
    root = document.createElement('div');
    root.id = 'mrp-root';
    root.innerHTML =
      '<div class="mrp-bar">' +
      '<div class="mrp-head" id="mrp-title">Malpa Replen</div>' +
      '<button class="mrp-hist-btn" data-act="hist" id="mrp-hist-btn" aria-expanded="false">History <b id="mrp-hist-count">0</b></button>' +
      '<button class="mrp-theme" data-act="theme" id="mrp-theme-btn"></button></div>' +
      '<div class="mrp-body" id="mrp-body"></div>' +
      '<div class="mrp-dock" id="mrp-dock" hidden></div>' +
      '<div class="mrp-foot" id="mrp-foot" hidden></div>' +
      '<div class="mrp-hist" id="mrp-hist" hidden></div>' +
      '<div id="mrp-overlay"></div>' +
      '<div class="mrp-toast" id="mrp-toast" data-show="0" role="status" aria-live="polite"></div>';
    panel.appendChild(root);
    root.addEventListener('click', onClick);
    root.addEventListener('keydown', onKey);
    root.addEventListener('input', onInput);
    root.addEventListener('pointerdown', onFieldTap);

    const bar =document.querySelector('ul.nav.nav-tabs[role="tablist"]');
    const content = document.querySelector('div.tab-content');
    if (bar && content) {
      T7.mode = 'tab'; T7.bar = bar; T7.content = content;
      T7.prevLi = bar.querySelector('li.nav-item.active');
      T7.prevPanel = content.querySelector(':scope > .tab-pane.active, :scope > tab.active');
      const li = document.createElement('li');
      li.id = 'mrp-tab-li';
      li.className = 'nav-item';
      li.innerHTML = '<a class="nav-link" aria-selected="false" href="javascript:void(0)" style="display:inline-flex;align-items:center;gap:6px;padding-right:8px;">' +
        'Malpa Replen<span id="mrp-tab-close" title="Close (Esc)" style="display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;' +
        'font-size:14px;line-height:1;color:#384042;cursor:pointer;opacity:.6;margin-left:2px;-webkit-tap-highlight-color:transparent;">x</span></a>';
      bar.appendChild(li);
      li.querySelector('#mrp-tab-close').addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); closeUI(); });
      li.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#mrp-tab-close')) return; e.preventDefault(); showOurs(); });
      panel.className = 'tab-pane';
      content.appendChild(panel);
      watchTabs();
      window.addEventListener('resize', measureHeight);
      if (window.visualViewport) window.visualViewport.addEventListener('resize', measureHeight);
    } else {
      // No tab bar on this screen: still usable, as a full-screen panel with its own close.
      T7.mode = 'overlay';
      panel.className = 'mrp-overlay';
      const x = document.createElement('button');
      x.className = 'mrp-close'; x.setAttribute('data-act', 'close'); x.setAttribute('aria-label', 'Close Malpa Replen'); x.innerHTML = '&times;';
      const barEl = root.querySelector('.mrp-bar');
      barEl.insertBefore(x, barEl.firstChild);
      document.body.appendChild(panel);
    }
    // Minimise C7's sidebar for screen space, as the other Malpa screens do; restored on close.
    T7.sbMin = document.body.classList.contains('sidebar-minimized');
    T7.brMin = document.body.classList.contains('brand-minimized');
    document.body.classList.add('sidebar-minimized', 'brand-minimized');
    return root;
  }

  /**
   * Close the tab. Canary7's tabs are left exactly as they were. Malpa Replen's
   * own state (profile, current job, history) stays in memory, so reopening
   * from the sidebar resumes the same job - nothing is unassigned here.
   */
  function closeUI() {
    if (T7.obs) { T7.obs.disconnect(); T7.obs = null; }
    if (T7.net) { clearInterval(T7.net); T7.net = null; }
    if (T7.bar) T7.bar.removeEventListener('click', onTabBarClick, true);
    window.removeEventListener('resize', measureHeight);
    if (window.visualViewport) window.visualViewport.removeEventListener('resize', measureHeight);
    T7.syncing = true;
    if (!T7.sbMin) document.body.classList.remove('sidebar-minimized');
    if (!T7.brMin) document.body.classList.remove('brand-minimized');
    const li = document.getElementById('mrp-tab-li');
    const wasActive = !!(li && li.classList.contains('active'));
    if (T7.mode === 'tab') restoreOthers();
    if (li) li.remove();
    const panel = document.getElementById('mrp-tab-view');
    if (panel) panel.remove();
    // Only hand the screen to another tab if ours was the one showing.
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
    S.sheet = null; S.histOpen = false;
    R.open = false;
  }

  // Light / dark. The operator's choice is remembered on this handheld; until
  // they choose, the device's own setting decides.
  const SUN = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  const MOON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>';
  function currentTheme() {
    try { const t = localStorage.getItem('mrp_theme'); if (t === 'light' || t === 'dark') return t; } catch (_) {}
    try { if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'; } catch (_) {}
    return 'light';
  }
  function applyTheme() {
    const root = document.getElementById('mrp-root');
    if (!root) return;
    const t = currentTheme();
    root.dataset.theme = t;
    const b = document.getElementById('mrp-theme-btn');
    if (b) {
      // Show what tapping will switch TO.
      b.innerHTML = t === 'dark' ? SUN : MOON;
      b.setAttribute('aria-label', t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
      b.setAttribute('title', t === 'dark' ? 'Light mode' : 'Dark mode');
    }
  }
  function toggleTheme() {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('mrp_theme', next); } catch (_) {}
    applyTheme();
  }

  let _toastT = null;
  function toast(text) {
    const t = document.getElementById('mrp-toast');
    if (!t) return;
    t.textContent = text; t.dataset.show = '1';
    clearTimeout(_toastT); _toastT = setTimeout(() => { t.dataset.show = '0'; }, 2600);
  }

  let _expiredShown = false;
  function showSessionExpired() {
    const root = document.getElementById('mrp-root');
    if (!root || _expiredShown) return;
    S.msg = { kind: 'err', text: 'Your Canary7 session has expired. Close Malpa Replen, sign in to Canary7 again, then reopen it.' };
    _expiredShown = true;
    render();
  }

  // ---------------------------------------------------------------------------
  // 9. DATA
  // ---------------------------------------------------------------------------
  async function loadProfiles() {
    if (S.profiles) return S.profiles;
    try {
      const rows = await apiGet('configuration/replenishment-profile', { expand: 'replenishmentProfileJobTypes,replenishmentProfileVerifications', 'per-page': 50 });
      S.profiles = (Array.isArray(rows) ? rows : []).sort((a, b) => String(a.name).localeCompare(String(b.name)));
      S.profilesError = null;
    } catch (e) { S.profilesError = e.message; S.profiles = null; }
    return S.profiles;
  }

  function lastLocKey() { return 'mrp_lastloc_' + warehouseId(); }
  function startLocationId() { try { const v = localStorage.getItem(lastLocKey()); if (v && /^\d+$/.test(v)) return v; } catch (_) {} return 'null'; }

  /** The operator's job list for a profile. Cached so tapping a profile is instant. */
  /** One list read, straight to Canary7 (no cache, no waiting on saves). */
  function readJobsNow(profileId) {
    return apiGet('inventory/replenishment-detail/get-replenishment-jobs', {
      profile_id: profileId, location_id: startLocationId(), expand: JOB_EXPAND, 'per-page': 400, page: 1
    }).then(rows => (Array.isArray(rows) ? rows : []))
      .catch(err => { if (Number(err.c7code) === 1150) return []; throw err; });
  }

  async function fetchJobs(profileId, force) {
    const c = R.jobCache[profileId];
    if (!force && c && c.rows && Date.now() - c.at < JOBS_TTL) return c.rows;
    if (!force && c && c.promise) return c.promise;
    // Wait for saves and skips still on their way to Canary7: a list read before they
    // land still shows those jobs open (1 Dec 2026: a just-saved job came back with 0 on hand).
    const p = Promise.resolve(R.chain).catch(() => {}).then(() => readJobsNow(profileId))
      .then(rows => { R.jobCache[profileId] = { at: Date.now(), rows }; return rows; })
      .finally(() => { if (R.jobCache[profileId]) delete R.jobCache[profileId].promise; });
    R.jobCache[profileId] = Object.assign({}, c || {}, { promise: p });
    return p;
  }

  function prefetchAllJobs() {
    (S.profiles || []).forEach(p => { fetchJobs(p.id).then(() => { if (S.screen === 'profiles') softRender(); }).catch(() => {}); });
  }

  // Team progress moves as anyone on the floor saves: re-read it every 30s while open
  // and shortly after each of our own saves (the proxy caches 30s, Metabase is the source).
  let _progTimer = null, _progSoon = null;
  /**
   * Tampermonkey checks for updates about once a day, so a release can take a day to
   * reach the floor (1 Dec 2026: 132 of 136 events still from 1.6.1). Compare with
   * the published copy and offer a one-tap update.
   */
  const RAW_URL = 'https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-replen-menu.user.js';
  function newerVersion(a, b) {
    const x = String(a || '').split('.').map(Number), y = String(b || '').split('.').map(Number);
    for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
    return false;
  }
  function checkForUpdate() {
    try {
      if (typeof GM_xmlhttpRequest !== 'function') return;
      GM_xmlhttpRequest({
        method: 'GET', url: RAW_URL + '?t=' + Date.now(), timeout: 8000,
        onload: (r) => {
          const m = /@version\s+([0-9.]+)/.exec(String(r.responseText || ''));
          if (m && newerVersion(m[1], VERSION)) { R.newVersion = m[1]; softRender(); }
        }
      });
    } catch (_) {}
  }

  function startProgressPolling() {
    if (_progTimer) return;
    checkForUpdate(); setInterval(checkForUpdate, 30 * 60 * 1000);
    _progTimer = setInterval(() => { if (R.open) { loadTeamProgress(); if (S.histOpen) loadTeamHistory(); if (ourTabActive()) { syncQueue(); refreshStock(); } } }, 30000);
  }
  function scheduleProgressRefresh() {
    clearTimeout(_progSoon);
    _progSoon = setTimeout(() => { loadTeamProgress(); if (S.histOpen) loadTeamHistory(); }, 3000);
  }

  async function loadTeamProgress() {
    const j = await proxyGet('/replen-progress?warehouse_id=' + warehouseId());
    if (j && j.profiles) { S.teamProgress = j.profiles; softRender(); }
  }

  /** Bin contents (base units), cached briefly; staleness-checked by the caller. */
  function fetchStock(loc, force) {
    if (!loc || !loc.code) return Promise.resolve([]);
    const c = R.stock[loc.code];
    if (!force && c && c.rows && Date.now() - c.at < STOCK_TTL) return Promise.resolve(c.rows);
    if (c && c.promise) return c.promise;
    const p = apiGet('inventory/inventory', { location_code: loc.code, 'per-page': 100, expand: 'item' })
      .then(rows => { R.stock[loc.code] = { at: Date.now(), rows: rows || [] }; return rows || []; })
      .catch(() => { delete R.stock[loc.code]; return null; });
    R.stock[loc.code] = { promise: p };
    return p;
  }

  function loadUsers() {
    if (R.users) return Promise.resolve(R.users);
    if (R.usersPromise) return R.usersPromise;
    R.usersPromise = apiGet('configuration/user', { status: 1, 'per-page': 400, expand: 'roles', fields: 'id,name,username,status,roles' })
      .then(rows => {
        const me = String(myUsername() || '').toLowerCase();
        (Array.isArray(rows) ? rows : []).forEach(u => {
          if (!u || u.id == null) return;
          R.userNames[String(u.id)] = u.name || u.username || ('user ' + u.id);
          if (me && String(u.username || '').toLowerCase() === me) R.myUserId = u.id;
        });
        R.users = receiversFrom(rows, myUsername()); R.usersError = null; return R.users;
      })
      .catch(e => { R.usersError = e.message; return null; })
      .finally(() => { R.usersPromise = null; });
    return R.usersPromise;
  }

  // ---------------------------------------------------------------------------
  // 10. FLOW
  // ---------------------------------------------------------------------------
  async function selectProfile(p) {
    S.profile = p; S.flags = verifFlags(p); S.doneThisRun = 0; S.queueOpen = false; S.msg = null;
    S.screen = 'loading'; S.loadingText = 'Loading your ' + p.name + ' jobs...'; render();
    try {
      const rows = await fetchJobs(p.id);
      S.jobs = queueFrom(rows, R.history, R.myUserId);
      S.idx = 0;
      startJob();   // not workable until the fresh read in startJob confirms it is mine   // starts a fresh list read too, so a prefetched list is checked straight away
    } catch (e) {
      if (e.code === 'SESSION_EXPIRED') return;
      S.screen = 'profiles'; S.msg = { kind: 'err', text: 'Could not load jobs: ' + e.message }; sound.err(); render();
    }
  }

  function startJob() {
    const j = S.jobs[S.idx];
    S.sheet = null;
    if (!j) { S.screen = 'done'; S.cur = null; render(); return; }
    S.cur = j; S.screen = 'job';
    j.owned = false;   // workable only once the fresh read below shows it is mine
    // A NEW to-location starts empty: no bin, no contents, and the operator scans one.
    S.to = j.to.isNew ? { id: null, code: '', cd: null, lp: false, isNew: true, stock: [] } : Object.assign({}, j.to);
    S.toChanged = false; S.locEdit = false; R.locQuery = ''; R.locResults = null; R.locSubmitted = false;
    S.units = String(j.qty); S.shortOk = false; S.container = ''; S.msg = null;
    S.stage = S.flags.item ? 'item' : 'units';
    render();
    syncQueue();   // re-read the list (after any save in flight), then claim this job if it is still free
    refreshLive(j);
    if (S.to.id) loadToStock();
    const nxt = S.jobs[S.idx + 1];
    if (nxt && !nxt.to.isNew) fetchStock(nxt.to);
  }

  /**
   * Keep the queue live. The list taken when the profile opened goes stale: jobs get
   * done, reassigned by a supervisor, or newly assigned to me. Each re-read (when
   * every job starts, and every 30s) merges into the queue, moves on if the job on
   * screen is no longer mine, and only then claims it. Serialised: one read at a time.
   */
  function syncQueue() {
    R.syncChain = R.syncChain.then(doSync).catch(err => console.warn(TAG, 'queue sync', err && err.message));
    return R.syncChain;
  }

  async function doSync() {
    const p = S.profile;
    if (!p || (S.screen !== 'job' && S.screen !== 'done')) return;
    if (R.myUserId == null) loadUsers();   // names + a safety net only; never wait on it
    let rows;
    try { rows = await fetchJobs(p.id, true); } catch (_) { return; }   // offline: keep the queue we have
    if (S.profile !== p) return;
    if (S.screen === 'job' && S.cur && jobVerdict(S.cur, rows, R.myUserId) === 'gone') {
      // Not in my list at all: read once more before taking a job off the operator.
      try { rows = await fetchJobs(p.id, true); } catch (_) { return; }
      if (S.profile !== p) return;
    }
    applyFresh(rows);
  }

  function queueSig(list) { return list.map(j => j.jiId).join(','); }

  function applyFresh(rows) {
    const fresh = queueFrom(rows, R.history, R.myUserId);
    if (S.screen === 'done') {
      if (fresh.length) { S.jobs = fresh; S.idx = 0; startJob(); toast(fresh.length + ' new job' + (fresh.length === 1 ? '' : 's') + ' for you.'); }
      return;
    }
    const j = S.cur;
    if (S.screen !== 'job' || !j) return;
    const verdict = jobVerdict(j, rows, R.myUserId);
    if (verdict !== 'ok') {
      let who = null;
      if (verdict === 'taken') { const r = rows.find(x => String(x.id) === String(j.jiId)); who = R.userNames[String(normJob(r).assignedTo)]; }
      const what = j.itemCode + ' from ' + j.from.code;
      const text = verdict === 'done' ? what + ' has already been done. Next job.'
        : verdict === 'taken' ? what + ' is now assigned to ' + (who || 'someone else') + '. Next job.'
        : what + ' is no longer yours (done, or given to someone else). Next job.';
      S.jobs = fresh.filter(x => String(x.jiId) !== String(j.jiId)); S.idx = 0;
      startJob();
      S.msg = { kind: 'warn', text }; sound.warn(); render();
      return;
    }
    const live = rows.find(x => x && String(x.id) === String(j.jiId));
    const n = live ? normJob(live) : null;
    // I claimed it and Canary7 now shows an owner: that is me (how my id is learnt if the user list failed).
    if (n && R.myUserId == null && j.claimed && n.assignedTo != null) R.myUserId = n.assignedTo;
    if (n) j.assignedTo = n.assignedTo;
    const wasOwned = !!j.owned;
    j.owned = !!n && allocatedToMe(n, R.myUserId);
    const next = [j].concat(fresh.filter(x => String(x.jiId) !== String(j.jiId)));
    const changed = queueSig(next) !== queueSig(S.jobs.slice(S.idx)) || wasOwned !== j.owned;
    S.jobs = next; S.idx = 0;
    if (j.owned && S.msg && S.msg.checking) S.msg = null;
    if (changed) softRender();
    if (!j.owned) claimCurrent();
  }

  /**
   * Claim the job on screen if nobody holds it, then read it back: it is only
   * workable once Canary7 shows it as mine. Two tries, then the operator is told.
   */
  function claimCurrent() {
    const j = S.cur;
    if (S.screen !== 'job' || !j || j.assignedTo != null || j.claiming) return;
    if ((j.claimTries || 0) >= 2) {
      S.msg = { kind: 'warn', text: 'Canary7 would not give you this job. Skip it, or ask your supervisor to assign it to you.' };
      softRender(); return;
    }
    j.claiming = true; j.claimTries = (j.claimTries || 0) + 1;
    apiGet('inventory/replenishment-detail/assign-replenishment-job', { job_id: j.jobId })
      .then(() => { j.claimed = true; })
      .catch(err => { if (err.code === 'SESSION_EXPIRED') return; console.warn(TAG, 'claim', j.jobId, err.message); })
      .finally(() => { j.claiming = false; if (S.cur === j) syncQueue(); });   // read it back either way
  }

  function refreshLive(j) {
    apiGet('inventory/inventory', { item_code: j.itemCode, location_code: j.from.code, 'per-page': 50 })
      .then(rows => {
        const list = Array.isArray(rows) ? rows : [];
        const rec = list.find(r => String(r.id) === String(j.invId));
        const here = list.filter(r => String(r.location_id) === String(j.from.id));
        // No matching record is "unknown", not 0: fail open rather than block a move on a lookup miss.
        const total = rec ? Number(rec.on_hand_quantity) : here.length ? here.reduce((a, r) => a + (Number(r.on_hand_quantity) || 0), 0) : null;
        const v = total != null && isFinite(total) ? total : null;
        const changed = R.live[j.jiId] !== v;
        R.live[j.jiId] = v;
        if (S.cur === j && changed) softRender();
      }).catch(() => {});
  }

  function loadToStock(force) {
    const to = S.to, j = S.cur;
    fetchStock(to, force).then(rows => {
      if (S.cur !== j || S.to.code !== to.code) return;   // stale
      const next = rows ? binContents(rows, to.id) : (force && to.stock ? to.stock : null);   // a failed re-read keeps what we had
      const changed = JSON.stringify(next) !== JSON.stringify(to.stock);
      to.stock = next;
      to.stockFailed = !rows && !next;
      if (changed) softRender();
    });
  }

  /**
   * The from and to quantities were read once, when the job opened, and went stale
   * while the job sat on screen (1 Dec 2026: the to-bin showed 11 EA for 18+ minutes
   * while pickers took it down to 7). Re-read both on the 30s refresh and whenever
   * the operator comes back to this tab or the browser.
   */
  function refreshStock() {
    if (!R.open || S.screen !== 'job' || !S.cur) return;
    refreshLive(S.cur);
    if (S.to && S.to.id) loadToStock(true);
  }

  function onHandFor(j) { return R.live[j.jiId] != null ? R.live[j.jiId] : j.listOnHand; }

  function handleScan(raw) {
    const v = String(raw || '').trim();
    if (!v || S.screen !== 'job' || !S.cur) return;
    const j = S.cur;
    if (!j.owned) { notYours(); return; }
    if (S.stage === 'item') {
      if (itemMatches(j, v)) { S.stage = 'units'; S.msg = null; sound.scan(); }
      else { S.msg = { kind: 'err', text: 'Wrong item. You scanned ' + v + '. This job needs ' + j.itemCode + '.' }; sound.err(); }
      render(); return;
    }
    if (S.stage === 'bin' || S.locEdit) {
      // A scan while choosing a to-location is the bin's own label.
      R.locQuery = v; R.locSubmitted = true; searchLocations(v);
      return;
    }
    if (S.stage === 'lp') {
      S.container = v; S.msg = null; sound.scan();
      if (S.flags.toCd) { S.stage = 'cd'; render(); } else execute();
      return;
    }
    if (S.stage === 'cd') {
      if (cdMatches(S.to, v)) execute();
      else { S.msg = { kind: 'err', text: 'Wrong check digit for ' + S.to.code + '. Scan the label on that bin, or tap the pencil to change location.' }; sound.err(); render(); }
    }
  }

  function confirmUnits() {
    const j = S.cur;
    const d = unitsDecision(j, S.units, S.profile, onHandFor(j));
    if (!d.ok) { S.msg = { kind: 'err', text: d.error }; sound.err(); render(); return; }
    const n = Number(S.units);
    if (d.kind === 'short' && !S.shortOk) {
      S.shortOk = true;
      S.msg = { kind: 'warn', text: 'Short by ' + (j.qty - n) + ' ' + j.uom + '. A cycle count will be raised on ' + j.from.code + '. Press Confirm again to accept.' };
      sound.warn(); render(); return;
    }
    S.msg = d.kind === 'over' ? { kind: 'info', text: 'Moving ' + (n - j.qty) + ' ' + j.uom + ' extra. Canary7 checks the extra is free stock when it saves.' } : null;
    sound.scan();
    if (!S.to.id) { S.stage = 'bin'; render(); return; }
    if (S.to.lp) { S.stage = 'lp'; render(); return; }
    if (S.flags.toCd) { S.stage = 'cd'; render(); return; }
    execute();
  }

  /** The step before the current one on this job, or null on the first step. */
  function prevStage() {
    if (S.screen !== 'job' || !S.cur) return null;
    if (S.locEdit) return S.stage;                       // Back just closes the change-location field
    const stages = jobStages(), i = stages.indexOf(S.stage);
    return i > 0 ? stages[i - 1] : null;
  }

  /**
   * Back one step. Going back to the bin step on a NEW job empties the to-location
   * again so a different location can be scanned; going back to units keeps the
   * number entered but asks for a fresh confirm (and a fresh short-move warning).
   */
  function goBack() {
    if (S.locEdit) { S.locEdit = false; R.locQuery = ''; R.locResults = null; render(); return; }
    const to = prevStage();
    if (!to) return;
    if (to === 'bin' && S.cur.to.isNew) { S.to = { id: null, code: '', cd: null, lp: false, isNew: true, stock: [] }; R.locQuery = ''; R.locResults = null; }
    if (to === 'lp') S.container = '';
    if (to === 'units') S.shortOk = false;
    S.stage = to; S.msg = null;
    render();
  }

  function notYours() {
    S.msg = { kind: 'info', checking: true, text: 'Checking with Canary7 that this job is yours. Wait a moment, then scan again.' };
    sound.err(); render(); syncQueue();
  }

  /** Commit in the background (serialised), move to the next job now. */
  function execute() {
    const j = S.cur, n = Number(S.units);
    if (!j.owned) { notYours(); return; }
    if (!S.to.id) { S.stage = 'bin'; S.msg = { kind: 'err', text: 'Scan a bin to move this stock to first.' }; sound.err(); render(); return; }
    const params = executeParams(j, S.to, n, S.profile.id, S.container);
    const entry = {
      id: Date.now() + '-' + j.jiId, at: Date.now(), status: 'saving', profileId: S.profile.id, profileName: S.profile.name,
      jiId: j.jiId, jobId: j.jobId, item: j.itemCode, from: j.from.code, fromId: j.from.id, to: S.to.code, changed: S.toChanged,
      units: n, uom: j.uom, base: params.quantity, jobQty: j.qty, short: n < j.qty && !!Number(S.profile.shortpick), params
    };
    addHistory(entry);
    try { localStorage.setItem(lastLocKey(), String(S.to.id)); } catch (_) {}
    sound.ok();
    toast('Saving ' + entry.base + ' EA to ' + entry.to + '. Next job ready.');
    S.doneThisRun += 1;
    S.idx += 1;
    startJob();
    R.chain = R.chain.then(() => commit(entry));
  }

  async function commit(entry) {
    entry.status = 'saving'; saveHistory(); renderHistoryIfOpen();
    try {
      // Last check, straight from Canary7: never save a job that is now closed or someone else's.
      let live = null;
      try { live = await readJobsNow(entry.profileId); } catch (e) { if (e.code === 'SESSION_EXPIRED') throw e; }
      const lr = live && live.find(r => r && String(r.id) === String(entry.jiId));
      if (lr) {
        const n = normJob(lr);
        const other = heldByOther(n, R.myUserId);
        if (n.statusId === 3 || other) {
          const who = other ? (R.userNames[String(n.assignedTo)] || 'someone else') : null;
          entry.status = 'failed'; entry.blocked = true;
          entry.error = other ? 'Not saved: Canary7 gave this job to ' + who + ' before your save. The stock you moved is not booked - tell your supervisor.'
            : 'Not saved: this job was already done in Canary7. The stock you moved is not booked - tell your supervisor.';
          sound.err(); toast(entry.item + ': not saved, the job is no longer yours.');
          saveHistory(); render(); shareHistory(entry); return;
        }
      }
      console.log(TAG, 'execute', JSON.stringify(entry.params));
      for (let attempt = 0; ; attempt++) {
        try { await apiGet('inventory/replenishment-detail/execute-replenishment-job', entry.params); break; }
        catch (err) {
          const waits = R.deadlockWaits || [];
          if (!isDeadlock(err) || attempt >= waits.length) throw err;
          console.warn(TAG, 'deadlock on save, re-sending', entry.jiId, 'attempt', attempt + 2);
          await pause(waits[attempt]);
        }
      }
      entry.status = 'saved'; entry.error = null; entry.tries = undefined;
      if (S.teamProgress && S.teamProgress[entry.profileId]) { const t = S.teamProgress[entry.profileId]; t.done += 1; t.open = Math.max(0, t.open - 1); }
      if (entry.short) apiGet('cycle-count/cc-plan/create-plan-after-picking-last', { location_id: entry.fromId }).catch(() => {});
    } catch (err) {
      if (err.code === 'SESSION_EXPIRED') { entry.status = 'unknown'; entry.error = 'Session expired before the save was confirmed.'; }
      else if (isDeadlock(err)) { entry.status = 'failed'; entry.error = DEADLOCK_TEXT; sound.err(); toast('Canary7 was busy and did not save ' + entry.item + '. Open History and tap Check and retry.'); }
      else if (isBusinessError(err)) { entry.status = 'failed'; entry.error = err.message; sound.err(); toast('Canary7 refused ' + entry.item + ': ' + err.message); }
      else { entry.status = 'unknown'; entry.error = err.message; sound.err(); toast('Save not confirmed for ' + entry.item + '. Open History to check it.'); }
    }
    saveHistory(); render();
    shareHistory(entry);
    if (entry.status === 'saved') scheduleProgressRefresh();
  }

  /**
   * Retry: first ask Canary7 whether the move already happened (the instruction
   * is gone from my list or closed), and only re-send if it did not. Execute is
   * not idempotent - never re-send blind.
   */
  async function retry(id) {
    const e = R.history.find(h => h.id === id);
    if (!e || e.status === 'saving') return;
    e.status = 'saving'; saveHistory(); render();
    try {
      const rows = await fetchJobs(e.profileId, true);
      const still = rows.find(r => String(r.id) === String(e.jiId));
      if (!still || Number(still.status_id) === 3) { e.status = 'saved'; e.error = null; toast('Checked Canary7: ' + e.item + ' was already saved.'); saveHistory(); render(); shareHistory(e); return; }
    } catch (err) { if (err.code === 'SESSION_EXPIRED') { e.status = 'unknown'; saveHistory(); render(); return; } }
    R.chain = R.chain.then(() => commit(e));
  }

  /** Skip: unassign from me, optionally assign to someone, then the next job. */
  function skipTo(user) {
    const j = S.cur;
    S.sheet = null; R.userQuery = '';
    const entry = { id: Date.now() + '-s' + j.jiId, at: Date.now(), status: 'skipped', profileId: S.profile.id, profileName: S.profile.name,
      jiId: j.jiId, jobId: j.jobId, item: j.itemCode, from: j.from.code, to: S.to.code || 'NEW', uom: j.uom, jobQty: j.qty,
      note: user ? 'Skipped, given to ' + user.name : 'Skipped, left unassigned' };
    addHistory(entry);
    shareHistory(entry);
    toast(user ? 'Skipped. ' + user.name + ' now has this job.' : 'Skipped. The job is unassigned.');
    S.idx += 1; startJob();
    R.chain = R.chain.then(async () => {
      try {
        await apiGet('job/job/unassign-job', { job_id: j.jobId });
        if (user) await apiGet('job/job/assign-job', { job_id: j.jobId, user_id: user.id });
      } catch (err) {
        entry.status = 'failed'; entry.error = (user ? 'Could not give it to ' + user.name + ': ' : 'Could not unassign: ') + err.message;
        entry.skip = true; saveHistory(); render(); shareHistory(entry);
      }
    });
  }

  async function exitProfile() {
    const j = S.cur;
    if (j && S.screen === 'job') apiGet('job/job/unassign-job', { job_id: j.jobId }).catch(() => {});
    S.screen = 'profiles'; S.profile = null; S.cur = null; S.sheet = null; S.msg = null;
    R.jobCache = {};
    render(); prefetchAllJobs(); loadTeamProgress();
  }

  /**
   * Look up a bin. Only the small results list re-renders while searching, so a
   * field being typed into keeps its text and the keyboard stays up. A submitted
   * exact match (a scan, or Enter) is chosen straight away. configuration/location
   * is a PREFIX match, so "exact" is checked here.
   */
  async function searchLocations(q) {
    const v = String(q || '').trim();
    const submitted = !!R.locSubmitted;
    if (!v) { R.locResults = null; renderLocResults(); return; }
    R.locBusy = true; renderLocResults();
    try {
      const rows = await apiGet('configuration/location', { location_code: v, 'per-page': 20 });
      if (R.locQuery.trim() !== v) { R.locBusy = false; return; }   // typed on; the newer search renders
      const list = (Array.isArray(rows) ? rows : []).filter(l => Number(l.warehouse_id) === Number(warehouseId()) || l.warehouse_id == null);
      const exact = list.find(l => String(l.location_code).toUpperCase() === v.toUpperCase());
      R.locResults = list; R.locBusy = false;
      if (exact && submitted) { chooseLocation(exact, true); return; }
      if (submitted && !exact) { S.msg = { kind: 'err', text: 'No bin called ' + v + '. Scan the bin label, or pick one from the list.' }; sound.err(); render(); return; }
    } catch (e) { if (e.code === 'SESSION_EXPIRED') return; R.locResults = []; }
    R.locBusy = false; renderLocResults();
  }

  /**
   * Set the to-location (`scanned` = picked by scanning the bin's label rather than
   * from the typed list; kept for the log). The check digit is ALWAYS still scanned
   * afterwards when the profile asks for it - ruled 30 Nov 2026: choosing a bin does
   * not replace the check digit, even on a NEW job.
   */
  function chooseLocation(l, scanned) {
    const choosing = S.stage === 'bin';
    S.to = { id: l.id, code: l.location_code, cd: l.check_digit, lp: !!Number(l.enable_license_plate) };
    S.toChanged = !(S.cur && S.cur.to.isNew);
    S.locEdit = false; R.locQuery = ''; R.locResults = null; R.locSubmitted = false;
    loadToStock();
    if (choosing) {
      if (S.to.lp) { S.stage = 'lp'; S.msg = null; render(); return; }
      sound.scan();
      if (!S.flags.toCd) { execute(); return; }
      S.stage = 'cd'; S.msg = { kind: 'info', text: (scanned ? 'Bin ' : 'Picked ') + S.to.code + '. Now scan its check digit.' }; render(); return;
    }
    S.msg = { kind: 'warn', text: 'To-location changed to ' + S.to.code + '.' + (S.stage === 'cd' ? ' Scan its check digit.' : '') };
    if (S.stage === 'lp' && !S.to.lp) S.stage = S.flags.toCd ? 'cd' : 'units';
    render();
  }

  // ---------------------------------------------------------------------------
  // 11. RENDER
  // ---------------------------------------------------------------------------
  function profileCounts(p) {
    const t = S.teamProgress && S.teamProgress[String(p.id)];
    const c = R.jobCache[p.id];
    // Same filter as the queue, so the card never promises jobs the profile won't show.
    const mine = c && c.rows ? queueFrom(c.rows, R.history, R.myUserId).length : null;
    const held = c && c.rows ? heldCount(c.rows, R.myUserId) : 0;
    return { team: t || null, mine, held };
  }

  function render() {
    const root = document.getElementById('mrp-root');
    if (!root || root.hidden) return;
    const title = document.getElementById('mrp-title');
    title.innerHTML = headHtml();
    document.getElementById('mrp-hist-count').textContent = historyRows('mine').filter(h => h.status === 'saved').length;
    document.getElementById('mrp-hist-btn').setAttribute('aria-expanded', String(S.histOpen));
    renderBody(); renderDock(); renderFoot(); renderHistory(); renderOverlay();
    focusLater();
  }

  function banner() {
    const upd = R.newVersion ? '<a class="mrp-banner info mrp-update" href="' + RAW_URL + '" target="_blank" rel="noopener">Malpa Replen ' + esc(R.newVersion) + ' is out (you have ' + VERSION + '). Tap here to update, then reload.</a>' : '';
    return upd + (S.msg ? '<div class="mrp-banner ' + S.msg.kind + '" role="alert">' + esc(S.msg.text) + '</div>' : '');
  }

  function renderBody() {
    const b = document.getElementById('mrp-body');
    if (S.screen === 'profiles') {
      if (!S.profiles) {
        b.innerHTML = banner() + (S.profilesError ? '<div class="mrp-banner err">Could not load profiles: ' + esc(S.profilesError) + '</div><button class="mrp-btn" data-act="reload">Try again</button>' : '<div class="mrp-empty">Loading profiles...</div>');
        return;
      }
      b.innerHTML = banner() + '<div class="mrp-label">Profiles</div>' + S.profiles.map(p => {
        const c = profileCounts(p);
        const v = c.team ? pct(c.team.done, c.team.open) : null;
        return '<button class="mrp-profile" data-act="profile" data-id="' + esc(p.id) + '">' +
          '<div class="mrp-row1"><div><div class="mrp-pname">' + esc(p.name) + '</div><div class="mrp-pjt">' +
          (c.mine == null ? 'Checking your jobs...' : c.mine ? c.mine + ' ' + (c.mine === 1 ? 'job' : 'jobs') + ' for you' : 'No jobs for you') +
          (c.held ? ' &middot; ' + c.held + ' held by others' : '') + '</div></div>' +
          (v != null ? '<div class="mrp-ppct">' + v + '%</div>' : '') + '</div>' +
          (v != null ? '<div class="mrp-barline" role="progressbar" aria-valuenow="' + v + '" aria-valuemin="0" aria-valuemax="100"><i style="width:' + v + '%"></i></div>' +
            '<div class="mrp-meta"><span><b>' + c.team.done + '</b> done today</span><span><b>' + c.team.open + '</b> open</span></div>' : '') +
          '</button>';
      }).join('') + '<div class="mrp-hint">Tap a profile to start its first job straight away.</div>';
      return;
    }
    if (S.screen === 'loading') { b.innerHTML = '<div class="mrp-empty">' + esc(S.loadingText) + '</div>'; return; }
    if (S.screen === 'done') {
      b.innerHTML = '<div class="mrp-center"><div class="mrp-bignum">' + S.doneThisRun + '</div><div><b>No more jobs for you in ' + esc(S.profile.name) + '.</b></div>' +
        '<div class="mrp-hint">' + (S.doneThisRun ? S.doneThisRun + ' moved this run.' : 'Nothing is assigned to you or open on this profile.') + '</div>' +
        '<button class="mrp-btn mrp-primary" data-act="reloadJobs">Check again</button><button class="mrp-btn" data-act="exit">Back to profiles</button></div>';
      return;
    }
    renderJob(b);
  }

  function jobStages() {
    // A NEW job adds a bin step; the check digit is still scanned after it.
    const isNew = !!(S.cur && S.cur.to.isNew);
    return ['item', 'units', 'bin', 'lp', 'cd'].filter(s => (s === 'item' && S.flags.item) || s === 'units' || (s === 'bin' && isNew) ||
      (s === 'lp' && S.to.lp) || (s === 'cd' && S.flags.toCd));
  }

  /** Progress lives in the top bar on the job screen (no separate strip: the TC51 has ~480px for us). */
  function headHtml() {
    if (S.screen !== 'job' || !S.cur) {
      return '<div class="mrp-title">Malpa Replen<small>' + esc(S.profile ? S.profile.name : 'Pick a profile') + '</small></div>';
    }
    const p = S.profile, left = S.jobs.length - S.idx - 1;
    const t = S.teamProgress && S.teamProgress[String(p.id)];
    const v = t ? pct(t.done, t.open) : pct(S.doneThisRun, S.jobs.length - S.idx);
    // Always this profile only: the team figure is per profile (canary7-proxy /replen-progress,
    // keyed by profile id); the fallback is this operator's list on this profile.
    // Count first, so on a narrow screen it is the profile name that gets an ellipsis, never the numbers.
    const label = t ? '<b>' + t.done + '</b>/<b>' + (t.done + t.open) + '</b> today &middot; ' + esc(p.name)
                    : '<b>' + S.doneThisRun + '</b> done, <b>' + (S.jobs.length - S.idx) + '</b> left &middot; ' + esc(p.name);
    return '<button class="mrp-strip" data-act="queue" aria-expanded="' + S.queueOpen + '" aria-label="' + (S.queueOpen ? 'Hide' : 'Show') + ' your next ' + left + ' jobs">' +
      '<div class="mrp-lbl"><span class="mrp-lbl-t">' + label + '</span><span class="mrp-lbl-r"><b>' + v + '%</b><span class="mrp-chev"></span></span></div>' +
      '<div class="mrp-barline"><i style="width:' + v + '%"></i></div></button>';
  }

  /** The scan / units field, docked above Exit and Skip so it is always on screen. */
  function renderDock() {
    const d = document.getElementById('mrp-dock');
    if (!d) return;
    if (S.screen !== 'job' || !S.cur) { d.hidden = true; d.innerHTML = ''; return; }
    d.hidden = false;
    const j = S.cur, stages = jobStages(), si = stages.indexOf(S.stage);
    const step = stages.length > 1 ? 'Step ' + (si + 1) + ' of ' + stages.length + ' &middot; ' : '';
    // inputmode="none": a scan or programmatic focus never opens the keyboard.
    // Tapping the field switches it to data-kb (onFieldTap) so typing still works.
    // A scan is one slim row: the field only has to catch the scanner, so there is no label line.
    const scanField = (ph, aria) => '<div class="mrp-scanrow mrp-slim"><input id="mrp-scan" class="mrp-input" inputmode="none" data-kb="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="' + ph + '" aria-label="' + aria + '">' +
      '<button class="mrp-btn" data-act="enter">Enter</button></div>';
    let html;
    if (S.locEdit || S.stage === 'bin') {
      // Choosing a to-location happens here in the dock, not in a sheet over the screen,
      // so the job stays visible above it even with the keyboard up.
      const editing = S.locEdit;
      html = '<div class="mrp-dlabel">' + (editing ? 'Change to-location' : step + 'NEW location: scan the location you put it in') + '</div>' +
        '<div class="mrp-locres" id="mrp-locres">' + locResultsHtml() + '</div>' +
        '<div class="mrp-scanrow mrp-slim"><input id="mrp-lsearch" class="mrp-input" inputmode="none" data-kb="text" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" placeholder="Scan location" aria-label="To-location" value="' + esc(R.locQuery || '') + '">' +
        (editing ? '<button class="mrp-btn" data-act="locCancel">Cancel</button>' : '<button class="mrp-btn" data-act="locGo">Find</button>') + '</div>';
    }
    else if (S.stage === 'item') html = scanField(step + 'Scan item', 'Scan the item');
    else if (S.stage === 'units') {
      html = '<div class="mrp-dlabel">' + step + 'Units to move (' + esc(j.uom) + ')</div>' +
        '<div class="mrp-stepper"><button data-act="minus" aria-label="One less">&minus;</button>' +
        '<input id="mrp-units" inputmode="none" data-kb="numeric" autocomplete="off" value="' + esc(S.units) + '" aria-label="Units">' +
        '<button data-act="plus" aria-label="One more">+</button>' +
        '<button class="mrp-btn mrp-primary" data-act="confirm" id="mrp-confirm">Confirm ' + esc(S.units) + '</button></div>';
    }
    else if (S.stage === 'lp') html = scanField(step + 'Scan container', 'Scan the container for ' + esc(S.to.code));
    else html = scanField(step + 'Scan check digit', 'Scan the check digit at ' + esc(S.to.code));

    // A background save re-renders the dock. If the operator is typing, keep their
    // text, caret and keyboard rather than wiping the field under their thumb.
    const a = document.activeElement;
    const keep = a && a.tagName === 'INPUT' && a.id && d.contains(a)
      ? { id: a.id, mode: a.getAttribute('inputmode'), val: a.value, pos: a.selectionStart } : null;
    d.innerHTML = banner() + html;
    if (keep) {
      const n = document.getElementById(keep.id);
      if (n) {
        if (keep.id !== 'mrp-units') n.value = keep.val;
        if (keep.mode) n.setAttribute('inputmode', keep.mode);
        n.focus({ preventScroll: true });
        try { if (keep.pos != null) n.setSelectionRange(keep.pos, keep.pos); } catch (_) {}
      }
    }
  }

  function locResultsHtml() {
    if (R.locBusy) return '<div class="mrp-sempty">Searching...</div>';
    const res = R.locResults;
    if (res == null) return '';
    if (!res.length) return '<div class="mrp-sempty">No bin matches that.</div>';
    return res.map((l, i) => '<button class="mrp-locopt" data-act="pickLoc" data-i="' + i + '"><b class="mrp-mono">' + esc(l.location_code) + '</b><span>' +
      (l.check_digit ? 'then scan its check digit' : 'no check digit: scan its label') + '</span></button>').join('');
  }
  function renderLocResults() { const el = document.getElementById('mrp-locres'); if (el) el.innerHTML = locResultsHtml(); }

  // A tap on a docked field is the operator asking to type: allow the keyboard.
  function onFieldTap(e) {
    const el = e.target;
    if (!el || el.tagName !== 'INPUT' || !el.dataset || !el.dataset.kb) return;
    if (el.getAttribute('inputmode') === el.dataset.kb) return;
    el.setAttribute('inputmode', el.dataset.kb);
    // Already focused (we focus it for the scanner): re-focus so Android shows the keyboard now.
    if (document.activeElement === el) { el.blur(); setTimeout(() => el.focus(), 0); }
  }

  /**
   * When the units entered differ from the job, show them in orange beside the job
   * quantity so the operator sees what they are actually moving (e.g. 11 EA [12 EA]).
   */
  function movingShown(j) {
    const n = Number(S.units);
    return S.stage !== 'item' && S.units !== '' && isFinite(n) && n !== j.qty;
  }
  function movingChip(j) {
    const n = Number(S.units);
    const show = movingShown(j);
    return '<span class="mrp-moving" id="mrp-moving"' + (show ? '' : ' hidden') + ' title="Units you are moving">' + (show ? esc(n) + ' ' + esc(j.uom) : '') + '</span>';
  }
  function updateMovingChip() {
    const el = document.getElementById('mrp-moving'), j = S.cur;
    if (!el || !j) return;
    const n = Number(S.units), show = S.units !== '' && isFinite(n) && n !== j.qty;
    el.hidden = !show; el.textContent = show ? n + ' ' + j.uom : '';
    // The job's own quantity is struck through while a different amount is being moved.
    const q = document.getElementById('mrp-jobqty');
    if (q) q.classList.toggle('mrp-struck', show);
  }

  function renderJob(b) {
    const j = S.cur;
    const stages = jobStages();
    const si = stages.indexOf(S.stage);
    const oh = onHandFor(j);
    const stock = S.to.stock;
    const noBin = !S.to.id;
    const stockHtml = noBin ? '<div class="mrp-stock"><div class="mrp-sempty">No home for this item yet. After units, scan the location you put it in, then its check digit.</div></div>'
      : stock === undefined ? '<div class="mrp-stock"><div class="mrp-sempty">Loading bin contents...</div></div>'
      : stock === null ? '<div class="mrp-stock"><div class="mrp-sempty">Could not load bin contents.</div></div>'
      : !stock.length ? '<div class="mrp-stock"><div class="mrp-sempty">Empty bin</div></div>'
      : '<div class="mrp-stock">' + stock.map(s => '<div class="mrp-srow' + (s.itemCode === j.itemCode ? ' mrp-this' : '') + '"><div class="mrp-sitem"><span>' + esc(s.itemCode) + '</span>' +
          (s.itemCode === j.itemCode ? '<em>This item</em>' : '') + '<small>' + esc(s.desc) + '</small></div><div class="mrp-sqty">' + (s.itemCode === j.itemCode ? '<span class="mrp-qchip" title="Already in this bin">' + s.qty + ' EA</span>' : s.qty + ' <small>EA</small>') + '</div></div>').join('') + '</div>';
    const stockSum = Array.isArray(stock) ? (stock.length ? stock.length + (stock.length === 1 ? ' SKU, ' : ' SKUs, ') + stock.reduce((a, s) => a + s.qty, 0) + ' EA' : 'empty') : '...';

    const oldQ = document.getElementById('mrp-queue');
    const sameJob = b.dataset.ji === String(j.jiId);
    const qScroll = oldQ && sameJob ? oldQ.scrollTop : 0;
    const bScroll = sameJob ? b.scrollTop : 0;   // a background save must not jump the card back to the top
    b.dataset.ji = String(j.jiId);

    b.innerHTML =
      (S.queueOpen ? queueHtml() : '') +
      '<div class="mrp-job">' +
        '<div class="mrp-leg"><div class="mrp-k">From</div><div class="mrp-loc">' + esc(j.from.code) + '</div><div class="mrp-oh">' + (oh != null ? '<span class="mrp-qchip" title="On hand at the from-location">' + oh + ' EA</span>' : '') + '</div>' +
          '<div class="mrp-sub">' + (j.owned ? 'Job ' + (S.idx + 1) + ' of ' + S.jobs.length + ' for you' : '<span class="mrp-checking">Checking this job is yours...</span>') + '</div></div>' +
        '<div class="mrp-item' + (S.stage === 'item' || S.stage === 'units' ? ' mrp-active' : '') + '"><div class="mrp-code' + (si > stages.indexOf('item') && S.flags.item ? ' mrp-done' : '') + '">' + esc(j.itemCode) + '</div>' +
          '<div class="mrp-desc">' + esc(j.desc) + '</div><div class="mrp-qty"><span class="mrp-jobqty' + (movingShown(j) ? ' mrp-struck' : '') + '" id="mrp-jobqty"><span class="mrp-big">' + esc(j.qty) + '</span> <span class="mrp-uom">' + esc(j.uom) + '</span></span>' + movingChip(j) +
          (j.factor > 1 ? '<span class="mrp-base">= ' + j.baseQty + ' EA (' + j.factor + ' per ' + esc(j.uom) + ')</span>' : '') + '</div></div>' +
        '<div class="mrp-to' + (S.stage === 'cd' || S.stage === 'lp' || S.stage === 'bin' || S.locEdit ? ' mrp-active' : '') + '"><div class="mrp-leg"><div class="mrp-k">To</div><div class="mrp-loc">' +
          (noBin ? '<span class="mrp-noloc">NEW</span>' : esc(S.to.code)) +
          (S.toChanged ? '<span class="mrp-changed">Changed</span>' : '') + '</div><button class="mrp-icon" data-act="changeLoc" aria-label="Change to-location">' + PENCIL + '</button>' +
          '<div class="mrp-sub">' + (noBin ? 'No home yet' : 'In this bin now: ' + esc(stockSum)) + '</div></div>' + stockHtml + '</div>' +
      '</div>';
    const q = document.getElementById('mrp-queue');
    if (q && qScroll) q.scrollTop = qScroll;
    if (bScroll) b.scrollTop = bScroll;
  }

  function queueHtml() {
    const next = S.jobs.slice(S.idx + 1);
    if (!next.length) return '<div class="mrp-queue" id="mrp-queue"><div class="mrp-sempty">This is your last job on ' + esc(S.profile.name) + '.</div></div>';
    return '<div class="mrp-queue" id="mrp-queue">' + next.map((q, i) => '<div class="mrp-qrow"><span class="mrp-qn">' + (i + 1) + '</span>' +
      '<div class="mrp-qmain"><div>' + esc(q.from.code) + ' &rarr; ' + esc(q.to.code) + '</div><small>' + esc(q.itemCode) + ' &middot; ' + esc(q.desc) + '</small></div>' +
      '<div class="mrp-qqty">' + esc(q.qty) + ' ' + esc(q.uom) + '</div></div>').join('') + '</div>';
  }

  function renderFoot() {
    const f = document.getElementById('mrp-foot');
    if (S.screen !== 'job') { f.hidden = true; f.innerHTML = ''; return; }
    f.hidden = false;
    // Back steps to the previous step of this job (change the units, rescan the item or the location).
    const canBack = !!prevStage();
    f.innerHTML = '<button class="mrp-btn mrp-ghost" data-act="exit">Exit</button>' +
      '<button class="mrp-btn" data-act="back"' + (canBack ? '' : ' disabled') + '>&lsaquo; Back</button>' +
      '<button class="mrp-btn" data-act="skip">Skip job &rsaquo;</button>';
  }

  function renderHistoryIfOpen() { if (S.histOpen) renderHistory(); }
  function renderHistory() {
    const h = document.getElementById('mrp-hist');
    h.hidden = !S.histOpen;
    if (!S.histOpen) { h.innerHTML = ''; return; }
    const view = R.histView === 'everyone' ? 'everyone' : 'mine';
    const label = { saving: 'Saving', saved: 'Saved', failed: 'Failed', unknown: 'Check', skipped: 'Skipped' };
    const list = historyRows(view);
    const rows = list.map(x => '<div class="mrp-hrow"><div class="mrp-t">' + hhmm(x.at) + '</div><div class="mrp-hm">' + esc(x.item) + ' ' + esc(x.from) + ' &rarr; ' + esc(x.to) + '</div>' +
      '<span class="mrp-pill ' + esc(x.status) + '">' + (label[x.status] || esc(x.status)) + '</span><div class="mrp-sub">' +
      (view === 'everyone' ? '<b>' + esc(x.who) + '</b> &middot; ' : '') + esc(x.profileName) + ' &middot; ' +
      esc(x.note || (x.units + ' ' + x.uom + ' (' + x.base + ' EA)' + (x.short ? ', short' : '') + (x.changed ? ', to changed' : ''))) +
      (x.error ? '<br>' + esc(x.error) : '') + '</div>' +
      (!x.remote && (x.status === 'failed' || x.status === 'unknown') && !x.skip ? '<button class="mrp-retry" data-act="retry" data-id="' + esc(x.id) + '">Check and retry</button>' : '') + '</div>').join('');
    const saved = list.filter(x => x.status === 'saved').length;
    const shared = R.teamHistory != null;
    const note = view === 'everyone' && !shared
      ? '<div class="mrp-empty">Shared history is not available right now. Your own moves on this handheld are under Mine.</div>' : '';
    h.innerHTML = '<header><div class="mrp-htabs" role="tablist">' +
        '<button role="tab" data-act="histView" data-v="mine" aria-selected="' + (view === 'mine') + '">Mine</button>' +
        '<button role="tab" data-act="histView" data-v="everyone" aria-selected="' + (view === 'everyone') + '">Everyone</button></div>' +
        '<span class="mrp-hsum">' + saved + ' saved today</span><button class="mrp-btn mrp-ghost" data-act="hist" style="height:28px;padding:0 8px">Close</button></header>' +
      '<div class="mrp-hlist">' + note + (rows || (note ? '' : '<div class="mrp-empty">Nothing yet today. Each job finished shows here straight away.</div>')) + '</div>';
  }

  function renderOverlay() {
    const o = document.getElementById('mrp-overlay');
    if (!S.sheet) { o.innerHTML = ''; return; }
    if (S.sheet === 'skip') {
      const keepFocus = document.activeElement && document.activeElement.id === 'mrp-usearch';
      const list = R.users ? filterUsers(R.users, R.userQuery) : null;
      const body = !R.users ? (R.usersError ? '<div class="mrp-banner err">Could not load people: ' + esc(R.usersError) + '</div>' : '<div class="mrp-empty">Loading people...</div>')
        : list.length ? list.map(u => '<button class="mrp-opt" data-act="skipTo" data-uid="' + esc(u.id) + '"><b>' + esc(u.name) + '</b><span>' + esc(u.username) + '</span></button>').join('')
        : '<div class="mrp-empty">Nobody matches "' + esc(R.userQuery) + '".</div>';
      o.innerHTML = '<div class="mrp-scrim" data-act="closeSheet"></div><div class="mrp-sheet" role="dialog" aria-label="Skip job"><h2>Skip job: who should get it?</h2>' +
        '<input id="mrp-usearch" class="mrp-input" autocomplete="off" spellcheck="false" placeholder="Type a name" value="' + esc(R.userQuery) + '" style="font-family:inherit">' +
        '<div class="mrp-list" id="mrp-ulist">' + body + '</div>' +
        '<div style="display:flex;justify-content:space-between;gap:8px"><button class="mrp-btn mrp-ghost" data-act="closeSheet">Cancel</button><button class="mrp-btn mrp-ghost" data-act="skipNobody">Leave unassigned</button></div></div>';
      if (keepFocus) { const s = document.getElementById('mrp-usearch'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
      return;
    }
  }

  // ---------------------------------------------------------------------------
  // 12. EVENTS  (one delegated handler per event type on our root)
  // ---------------------------------------------------------------------------
  function onClick(e) {
    const el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    const act = el.dataset.act;
    try {
      if (act === 'close') return closeUI();
      if (act === 'theme') return toggleTheme();
      if (act === 'hist') { S.histOpen = !S.histOpen; if (S.histOpen) loadTeamHistory(); return render(); }
      if (act === 'histView') { R.histView = el.dataset.v; return renderHistory(); }
      if (act === 'reload') { S.profilesError = null; render(); return loadProfiles().then(() => { render(); prefetchAllJobs(); }); }
      if (act === 'profile') { const p = (S.profiles || []).find(x => String(x.id) === el.dataset.id); if (p) selectProfile(p); return; }
      if (act === 'queue') { S.queueOpen = !S.queueOpen; return render(); }
      if (act === 'enter') { const i = document.getElementById('mrp-scan'); const v = i ? i.value : ''; if (i) i.value = ''; return handleScan(v); }
      if (act === 'minus' || act === 'plus') { const n = Math.max(0, (parseInt(S.units, 10) || 0) + (act === 'plus' ? 1 : -1)); S.units = String(n); S.shortOk = false; return render(); }
      if (act === 'confirm') return confirmUnits();
      if (act === 'changeLoc') { S.locEdit = true; R.locQuery = ''; R.locResults = null; R.locSubmitted = false; return render(); }
      if (act === 'locCancel') { S.locEdit = false; R.locQuery = ''; R.locResults = null; return render(); }
      if (act === 'locGo') { const i = document.getElementById('mrp-lsearch'); if (i) R.locQuery = i.value; R.locSubmitted = true; return searchLocations(R.locQuery); }
      if (act === 'pickLoc') { const l = R.locResults && R.locResults[Number(el.dataset.i)]; if (l) chooseLocation(l, false); return; }
      if (act === 'back') return goBack();
      if (act === 'skip') { S.sheet = 'skip'; R.userQuery = ''; render(); loadUsers().then(() => { if (S.sheet === 'skip') render(); }); return; }
      if (act === 'skipTo') { const u = (R.users || []).find(x => String(x.id) === el.dataset.uid); if (u) skipTo(u); return; }
      if (act === 'skipNobody') return skipTo(null);
      if (act === 'closeSheet') { S.sheet = null; return render(); }
      if (act === 'exit') return exitProfile();
      if (act === 'reloadJobs') { R.jobCache = {}; return selectProfile(S.profile); }
      if (act === 'retry') return retry(el.dataset.id);
    } catch (err) { crash(err); }
  }

  function onKey(e) {
    if (e.key === 'Escape') {
      if (S.sheet) { S.sheet = null; render(); } else if (S.histOpen) { S.histOpen = false; render(); } else closeUI();
      return;
    }
    if (e.key !== 'Enter') return;
    const id = e.target && e.target.id;
    if (id === 'mrp-scan') { e.preventDefault(); const v = e.target.value; e.target.value = ''; handleScan(v); }
    else if (id === 'mrp-units') {
      e.preventDefault();
      // The item barcode scanned into the units field is not a quantity.
      const raw = String(R.unitsRaw || '');
      if (S.cur && raw && (itemMatches(S.cur, raw) || S.cur.refs.some(r => r.length >= 6 && raw.endsWith(r)))) {
        S.units = String(S.cur.qty); R.unitsRaw = '';
        S.msg = { kind: 'info', text: 'That was the item barcode, so units were left at ' + S.cur.qty + '. Press Confirm to carry on.' };
        sound.warn(); render(); return;
      }
      confirmUnits();
    }
    else if (id === 'mrp-lsearch') { e.preventDefault(); R.locQuery = e.target.value; R.locSubmitted = true; searchLocations(R.locQuery); }
    else if (id === 'mrp-usearch') {
      e.preventDefault();
      const list = R.users ? filterUsers(R.users, R.userQuery) : [];
      if (list.length === 1) skipTo(list[0]);
    }
  }

  let _locTimer = null;
  function onInput(e) {
    const id = e.target && e.target.id;
    if (id === 'mrp-units') {
      R.unitsRaw = e.target.value;
      S.units = e.target.value.replace(/[^0-9]/g, ''); S.shortOk = false;
      const c = document.getElementById('mrp-confirm'); if (c && S.cur) c.textContent = 'Confirm ' + S.units;
      updateMovingChip();
    } else if (id === 'mrp-usearch') {
      // Partial match as you type - re-render only the list so the field keeps focus and caret.
      R.userQuery = e.target.value;
      const ul = document.getElementById('mrp-ulist');
      if (ul && R.users) {
        const list = filterUsers(R.users, R.userQuery);
        ul.innerHTML = list.length ? list.map(u => '<button class="mrp-opt" data-act="skipTo" data-uid="' + esc(u.id) + '"><b>' + esc(u.name) + '</b><span>' + esc(u.username) + '</span></button>').join('')
          : '<div class="mrp-empty">Nobody matches "' + esc(R.userQuery) + '".</div>';
      }
    } else if (id === 'mrp-lsearch') {
      R.locQuery = e.target.value; R.locSubmitted = false;
      clearTimeout(_locTimer);
      if (R.locQuery.trim().length >= 3) _locTimer = setTimeout(() => searchLocations(R.locQuery), 350);
    }
  }

  // ---------------------------------------------------------------------------
  // 13. FOCUS  (keep the scanner landing in the right field)
  // ---------------------------------------------------------------------------
  function focusTarget() {
    if (S.sheet === 'skip') return document.getElementById('mrp-usearch');
    if (S.histOpen || S.screen !== 'job') return null;
    if (S.locEdit || S.stage === 'bin') return document.getElementById('mrp-lsearch');
    return document.getElementById(S.stage === 'units' ? 'mrp-units' : 'mrp-scan');
  }
  /**
   * True while the operator has text highlighted (long-press / drag to copy a code).
   * Focusing a field or redrawing the screen would wipe that selection, so both wait.
   */
  function hasSelection() {
    try {
      const sel = window.getSelection && window.getSelection();
      return !!(sel && !sel.isCollapsed && String(sel).trim());
    } catch (_) { return false; }
  }
  /** Background redraws (polling, lookups) hold off while text is selected; selectionchange replays them. */
  function softRender(fn) {
    if (hasSelection()) { R.pendingRender = R.pendingRender === render || !fn ? render : fn; return; }
    (fn || render)();
  }
  document.addEventListener('selectionchange', () => {
    if (!R.pendingRender || hasSelection()) return;
    const fn = R.pendingRender; R.pendingRender = null;
    if (R.open) fn();
  });
  function focusLater() {
    setTimeout(() => {
      if (hasSelection()) return;   // operator is copying something: leave the selection alone
      const root = document.getElementById('mrp-root');
      if (!root || !ourTabActive()) return;   // another C7 tab is in front: leave focus alone
      const el = focusTarget();
      if (!el || document.activeElement === el) return;
      const a = document.activeElement;
      const typing = a && a !== document.body && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable);
      // Someone is typing somewhere - ours or Canary7's own (e.g. "Search in Menu"): leave it alone.
      if (typing) return;
      el.focus({ preventScroll: true });
      if (el.id === 'mrp-units' && el.select) el.select();
    }, 0);
  }

  // ---------------------------------------------------------------------------
  // 14. OPEN / HIDE / CRASH
  // ---------------------------------------------------------------------------
  function open() {
    try {
      injectCSS();
      captureSessionId();
      buildShell();
      R.open = true;
      showOurs();   // no-op in overlay mode
      applyTheme();
      if (!R.history.length) loadHistory();
      render();
      if (!S.profiles) loadProfiles().then(() => { render(); prefetchAllJobs(); });
      else if (S.screen === 'profiles') prefetchAllJobs();
      loadTeamProgress();
      loadTeamHistory();
      loadUsers();   // who 'me' is, so a job reassigned to someone else is spotted
      startProgressPolling();
      if (S.screen === 'job' || S.screen === 'done') syncQueue();
      refreshStock();
      // Moves saved while the proxy was unreachable: send them now (upsert, so re-sending is harmless).
      R.history.filter(x => !x.shared && x.status !== 'saving').forEach(shareHistory);
    } catch (err) { crash(err); }
  }

  function crash(err) {
    console.error(TAG, err);
    const b = document.getElementById('mrp-body');
    if (b) b.innerHTML = '<div class="mrp-crash">Malpa Replen ' + VERSION + ' hit an error. Screenshot this for support.\n\n' + esc(err && err.message) + '\n' + esc(err && err.stack) + '</div>' +
      '<button class="mrp-btn" data-act="exit">Back to profiles</button>';
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { setTimeout(focusLater, 300); if (ourTabActive()) { refreshStock(); syncQueue(); } } });
  window.addEventListener('focus', () => { setTimeout(focusLater, 200); if (R.open && ourTabActive()) refreshStock(); });
  setInterval(() => { if (R.open) focusLater(); }, 2500);

  // ---------------------------------------------------------------------------
  // 15. DEBUG HANDLE + BOOT
  // ---------------------------------------------------------------------------
  window.__malpaReplenMenu = {
    VERSION, S, R, T7, open, closeUI, showOurs, hideOurs, syncTabs, toggleTheme, currentTheme,
    verifFlags, normJob, itemMatches, cdMatches, unitsDecision, executeParams, binContents, receiversFrom, filterUsers, pct, isBusinessError,
    handleScan, confirmUnits, selectProfile, skipTo, retry, isNoLocation, chooseLocation, hasSelection, softRender, isDeadlock, refreshStock, ownedBy, newerVersion, checkForUpdate, readJobsNow, claimCurrent, queueFrom, heldByOther, allocatedToMe, heldCount, profileCounts, jobVerdict, handledIds, syncQueue, fetchJobs, loadUsers, execute, searchLocations,
    historyRows, historyPayload, loadTeamHistory, movingChip, goBack, prevStage
  };

  let _tries = 0;
  function tryInject() {
    if (document.querySelector('div.sidebar nav li.nav-item')) { injectCSS(); injectNav(); return; }
    if (++_tries < 80) setTimeout(tryInject, 500);
  }
  new MutationObserver(() => {
    if (!document.getElementById('mrp-nav') && document.querySelector('div.sidebar nav li.nav-item')) injectNav();
  }).observe(document.body, { childList: true, subtree: true });
  captureSessionId();
  tryInject();
  console.log(TAG, 'loaded v' + VERSION);
})();
