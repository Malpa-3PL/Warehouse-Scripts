// ==UserScript==
// @name         Malpa Pack v5
// @namespace    https://malpa.canary7.com
// @version      5.3.2
// @updateURL    https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-pack.user.js
// @downloadURL  https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-pack.user.js
// @description  5.3.2 = the between-orders extra-item question only after an order loads by itself (retained tote), for 3 s (was 8 s, and on every load). 5.3.1 = Mispick, its supervisor lock and the footer colour legend switched off (flags, code kept); fixes the 5.3.0 open crash. 5.3 = tote-load failures always shown (wrong profile + another packer's job releases it) / between-orders extra-scan guard / Tools → Mispick with supervisor lock / footer Last shipment + last-digit colours. 5.2 = tote-scan triage (not ready → bookshelf popup / take a job from another packer once / wrong-profile popup). 5.1 = v5 + update consignment / Metabase via the VM / unassign guard / no empty-box close / distinct box-scan step / carton popup / packed-orders list / pack-time strip / Malpa web theme. Packing station for Canary7 WMS. v4 = 3.9.2 + NetLog recorder + SIBP print-first (print-OFF SIBP profile only) + early packing / units counter / focus keeper / long-order list + unfinished-tote guard / SIBP orders left / abort + are-you-sure on de-scan and manual close / wrong-item alarm / finishing-order card / split label queue + full reset when the profile changes + v5: self-heal an unassigned job, no stranded boxes, open-box rescue.
// @author       Malpa 3PL
// @match        https://*.canary7.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      api.retool.com
// @connect      192.168.1.27
// @run-at       document-idle
// ==/UserScript==

/*
 * ═══════════════════════════════════════════════════════════════════════════════
 *  ARCHITECTURE
 * ═══════════════════════════════════════════════════════════════════════════════
 *
 *   UI Layer  ──→  State Store  ──→  Workflow Engine  ──→  Async API Queue
 *
 *  Key design principles:
 *  1. get-pack-container is called ONCE per source container.  Never again
 *     unless an explicit refresh is requested.
 *  2. Barcode matching happens 100 % client-side.  Scan feedback is instant.
 *  3. item-verification & move-into-container are fired asynchronously after
 *     the operator has already received visual success feedback.
 *  4. Failed async calls roll back local state and alert the operator.
 *  5. A single APIQueue with configurable concurrency and retry prevents
 *     duplicate in-flight requests for the same child ID.
 *  6. All packing profiles and pack-to locations are fetched dynamically;
 *     nothing is hard-coded except API_BASE and WAREHOUSE_ID.
 *  7. Multi-container shipments share a single ShipmentCache.  Closing one
 *     container does NOT clear remaining items; they roll automatically into
 *     the next container created for the same shipment.
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 */

// ═════════════════════════════════════════════════════════════════════════════
//  NETLOG — TEMPORARY TEST BUILD (SIBP lag study, Tech project SIBP-NETLOG.md)
//  Wraps this script's own fetch, GM_xmlhttpRequest and console so every C7 /
//  Metabase / Retool / proxy call it makes is recorded: request, response,
//  timings, plus scans, F9 marks and browser health. Nothing about a call is
//  changed. Works inside Tampermonkey's sandbox (Firefox) because the wrapping
//  happens in this script, not on the page.
//  Everything below the "END NETLOG" line is malpa-pack 3.9.2 unchanged,
//  apart from three `const` lines at the top of its IIFE and one attach() call.
// ═════════════════════════════════════════════════════════════════════════════
const __NL = (function () {
  'use strict';
  const VERSION = '5.3.2';
  const ORIG = {
    fetch: (typeof fetch === 'function') ? fetch : null,
    gm: (typeof GM_xmlhttpRequest === 'function') ? GM_xmlhttpRequest : undefined,
    console: (typeof console !== 'undefined') ? console : null,
    menu: (typeof GM_registerMenuCommand === 'function') ? GM_registerMenuCommand : null,
  };
  const UW = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : null;
  // Called as a bare function (this === undefined), exactly like malpa-pack's own
  // `fetch(...)` calls. Calling it as ORIG.fetch(...) would make `this` = ORIG,
  // which browsers reject with "Illegal invocation".
  const origFetch = ORIG.fetch;

  const CFG = {
    MAX_BODY: 1024 * 1024,
    MAX_CONSOLE: 4000,
    RETENTION_DAYS: 5,
    FLUSH_MS: 2000,
    FLUSH_BATCH: 100,
    MEM_FALLBACK_MAX: 5000,
    MARK_KEY: 'F9',
    REQ_HEADER_ALLOW: ['content-type', 'accept', 'x-warehouse-id'],
    SECRET_KEY: /pass(word)?|secret|token|jwt|authori[sz]ation|api[_-]?key|x-api-key|session[_-]?id|cookie/i,
    CONSOLE_MATCH: /^\s*\[(MalpaPack|Malpa|MP)/,
  };

  const TAB = Math.random().toString(36).slice(2, 8);
  let seq = 0;
  let paused = false;
  try { paused = localStorage.getItem('mnl_paused') === '1'; } catch (_) {}
  const perf = (typeof performance !== 'undefined') ? performance : null;
  const now = () => (perf && perf.now ? perf.now() : Date.now());
  const r1 = x => Math.round(x * 10) / 10;
  const dayOf = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const stats = { recs: 0, calls: 0, errors: 0, dropped: 0, lastErr: null, store: 'starting', twoPackScripts: false };
  function internalError(where, e) { stats.errors++; stats.lastErr = `${where}: ${e && e.message ? e.message : e}`; }

  // nl.4: callbacks run after every recorded call (used by the print-first test checks).
  const observers = [];

  // ── malpa-pack internals (attached from inside its IIFE) ──
  let MP = null;
  function attach(refs) {
    MP = refs;
    // Two pack scripts on one page = two sidebars and double scans. Check now and again later.
    const check = () => {
      try {
        // 5.2.0 — compare the handle by identity, not by version string. This used
        // to flag any handle whose VERSION lacked '-nl'; from 5.0 the version has
        // no '-nl', so every desk was told its OWN script was a second one. Our
        // handle carries the same Session object attach() was given; another pack
        // script's handle (which overwrites ours on window) carries its own.
        const h = UW && UW.__malpaPack;
        if (h && MP && MP.Session && h.Session !== MP.Session) { stats.twoPackScripts = true; updateBadge(); }
      } catch (_) {}
    };
    check();
    setTimeout(check, 8000);
    setTimeout(check, 30000);
  }

  function desk() {
    try { if (MP && MP.Session && MP.Session.packLocationCode) return MP.Session.packLocationCode; } catch (_) {}
    try { return localStorage.getItem('mp_pack_location') || null; } catch (_) { return null; }
  }

  function packCtx() {
    try {
      if (!MP) return null;
      const out = {};
      const s = MP.Session;
      if (s) {
        for (const k of ['phase', 'profileId', 'packLocationCode', 'sibpSourceContainerNo', 'sibpProcessing', '_piecesThisShipment']) {
          const v = s[k];
          if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
        }
        if (s.profile && typeof s.profile === 'object') out.profileName = s.profile.name || s.profile.code || null;
        if (s.outboundContainer && typeof s.outboundContainer === 'object') {
          out.outContainerId = s.outboundContainer.id || null;
          out.outContainerNo = s.outboundContainer.container_no || null;
        }
      }
      const sc = MP.ShipmentCache;
      if (sc && sc.shipmentHeader && typeof sc.shipmentHeader === 'object') {
        out.shipmentHeaderId = sc.shipmentHeader.id || null;
        out.shipmentNo = sc.shipmentHeader.shipment_no || sc.shipmentHeader.company_shipment_number || null;
        out.shipmentTypeId = sc.shipmentHeader.shipment_type_id || null;
      }
      return out;
    } catch (_) { return null; }
  }

  // ── redaction ──
  function redactObj(o, depth) {
    if (depth > 12 || o === null || typeof o !== 'object') return o;
    if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) o[i] = redactObj(o[i], depth + 1); return o; }
    for (const k of Object.keys(o)) {
      if (CFG.SECRET_KEY.test(k) && o[k] !== null && typeof o[k] !== 'object') o[k] = '[redacted]';
      else o[k] = redactObj(o[k], depth + 1);
    }
    return o;
  }
  function redactText(s) {
    return s
      .replace(/("?(?:password|passwd|secret|token|access_token|api[_-]?key|jwt|authorization)"?\s*[:=]\s*"?)([^"&,\s}]+)/gi, '$1[redacted]')
      .replace(/Bearer\s+[A-Za-z0-9._\-]+/g, 'Bearer [redacted]');
  }
  function cleanBody(text) {
    if (text === null || text === undefined) return { text: null, truncated: false, len: 0 };
    let s = typeof text === 'string' ? text : String(text);
    const len = s.length;
    const t = s.trimStart();
    if (len <= 5 * CFG.MAX_BODY && (t[0] === '{' || t[0] === '[')) {
      try { s = JSON.stringify(redactObj(JSON.parse(s), 0)); } catch (_) { s = redactText(s); }
    } else {
      s = redactText(s);
    }
    const truncated = s.length > CFG.MAX_BODY;
    return { text: truncated ? s.slice(0, CFG.MAX_BODY) : s, truncated, len };
  }
  function cleanUrl(raw) {
    try {
      const u = new URL(raw, location.href);
      for (const k of Array.from(u.searchParams.keys())) if (CFG.SECRET_KEY.test(k)) u.searchParams.set(k, '[redacted]');
      const params = {};
      u.searchParams.forEach((v, k) => { params[k] = v; });
      return { url: u.href, host: u.host, path: u.pathname, route: params.r || null, params };
    } catch (_) {
      return { url: String(raw).slice(0, 2000), host: null, path: null, route: null, params: null };
    }
  }
  function pickReqHeaders(h) {
    const out = {};
    try {
      if (!h) return out;
      const each = (v, k) => { if (CFG.REQ_HEADER_ALLOW.includes(String(k).toLowerCase())) out[String(k).toLowerCase()] = String(v); };
      if (typeof Headers !== 'undefined' && h instanceof Headers) h.forEach(each);
      else if (Array.isArray(h)) h.forEach(([k, v]) => each(v, k));
      else Object.keys(h).forEach(k => each(h[k], k));
    } catch (_) {}
    return out;
  }
  function headersFromRaw(raw) {
    const out = {};
    try {
      String(raw || '').trim().split(/[\r\n]+/).forEach(line => {
        const i = line.indexOf(':');
        if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!/set-cookie/i.test(k)) out[k] = line.slice(i + 1).trim(); }
      });
    } catch (_) {}
    return out;
  }
  function keysFrom(params, reqBody) {
    const k = {};
    try {
      const src = Object.assign({}, params || {});
      if (reqBody && reqBody[0] === '{') { try { Object.assign(src, JSON.parse(reqBody)); } catch (_) {} }
      for (const f of ['container_no', 'container_id', 'item_code', 'shipment_header_id', 'shipment_detail_child_id',
                       'child_id', 'consignment_id', 'license_plate_no', 'profile_id', 'close_to_location_id', 'job_id']) {
        if (src[f] !== undefined && src[f] !== null && typeof src[f] !== 'object') k[f] = src[f];
      }
    } catch (_) {}
    return k;
  }

  // ── storage: IndexedDB (sandbox first, then the page's), records kept as JSON strings ──
  const queue = [];
  let mem = null;
  let dbP = null;
  function idbOpen(factory, label) {
    return new Promise((resolve, reject) => {
      try {
        const req = factory.open('malpa-netlog-pack', 1);
        req.onupgradeneeded = () => {
          const st = req.result.createObjectStore('rec', { keyPath: 'id', autoIncrement: true });
          st.createIndex('day_id', ['day', 'id']);
          st.createIndex('ts', 'ts');
        };
        req.onsuccess = () => {
          const db = req.result;
          // prove a write works before trusting it
          try {
            const tx = db.transaction('rec', 'readwrite');
            const st = tx.objectStore('rec');
            const r = st.add({ day: '0000-00-00', ts: 0, j: '{}' });
            r.onsuccess = () => { try { st.delete(r.result); } catch (_) {} };
            tx.oncomplete = () => { stats.store = label; resolve(db); };
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('probe aborted'));
          } catch (e) { reject(e); }
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('blocked'));
      } catch (e) { reject(e); }
    });
  }
  function openDb() {
    if (dbP) return dbP;
    dbP = (async () => {
      const tries = [];
      try { if (typeof indexedDB !== 'undefined' && indexedDB) tries.push([indexedDB, 'idb']); } catch (_) {}
      try { if (UW && UW.indexedDB) tries.push([UW.indexedDB, 'idb-page']); } catch (_) {}
      let lastErr = null;
      for (const [f, label] of tries) {
        try { return await idbOpen(f, label); } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error('no indexedDB');
    })();
    dbP.catch(e => { internalError('idb-open', e); stats.store = 'memory'; mem = mem || []; updateBadge(); });
    return dbP;
  }

  function push(rec) {
    if (paused) return;
    try {
      rec.ts = rec.ts || Date.now();
      rec.day = dayOf(rec.ts);
      rec.tab = TAB;
      rec.seq = ++seq;
      if (rec.desk === undefined) rec.desk = desk();
      rec.build = VERSION;
      queue.push(rec);
      stats.recs++;
      if (queue.length >= CFG.FLUSH_BATCH) scheduleFlush(0);
    } catch (e) { internalError('push', e); }
  }
  let flushTimer = null, flushing = false;
  function scheduleFlush(ms) { if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flush(); }, ms); }
  async function flush() {
    if (flushing || !queue.length) return;
    flushing = true;
    const batch = queue.splice(0, queue.length);
    try {
      if (mem) throw new Error('memory mode');
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('rec', 'readwrite');
        const st = tx.objectStore('rec');
        for (const r of batch) st.add({ day: r.day, ts: r.ts, j: JSON.stringify(r) });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('tx abort'));
      });
    } catch (e) {
      if (!mem) internalError('flush', e);
      mem = mem || [];
      for (const r of batch) mem.push(JSON.stringify(r));
      if (mem.length > CFG.MEM_FALLBACK_MAX) { stats.dropped += mem.length - CFG.MEM_FALLBACK_MAX; mem.splice(0, mem.length - CFG.MEM_FALLBACK_MAX); }
    } finally {
      flushing = false;
      updateBadge();
    }
  }
  setInterval(() => { try { flush(); } catch (_) {} }, CFG.FLUSH_MS);
  try { window.addEventListener('pagehide', () => { try { flush(); } catch (_) {} }); } catch (_) {}

  async function purgeOld() {
    try {
      const db = await openDb();
      const cutoff = Date.now() - CFG.RETENTION_DAYS * 86400000;
      await new Promise(resolve => {
        const tx = db.transaction('rec', 'readwrite');
        tx.objectStore('rec').index('ts').openCursor(IDBKeyRange.upperBound(cutoff)).onsuccess = ev => {
          const c = ev.target.result; if (c) { c.delete(); c.continue(); }
        };
        tx.oncomplete = resolve; tx.onerror = resolve; tx.onabort = resolve;
      });
    } catch (_) {}
  }
  async function countDay(day) {
    try {
      if (mem) return mem.length;
      const db = await openDb();
      return await new Promise(res => {
        const r = db.transaction('rec', 'readonly').objectStore('rec').index('day_id').count(IDBKeyRange.bound([day, 0], [day, Infinity]));
        r.onsuccess = () => res(r.result); r.onerror = () => res(null);
      });
    } catch (_) { return null; }
  }

  // ── export: gzipped NDJSON, streamed in batches ──
  async function exportDay(day) {
    await flush();
    const enc = new TextEncoder();
    const gz = typeof CompressionStream !== 'undefined';
    const cs = gz ? new CompressionStream('gzip') : null;
    const parts = [];
    const writer = gz ? cs.writable.getWriter() : null;
    const blobP = gz ? new Response(cs.readable).blob() : null;
    const write = async (s) => { if (gz) await writer.write(enc.encode(s)); else parts.push(s); };
    let n = 0;
    await write(JSON.stringify({ kind: 'export', ts: Date.now(), day, desk: desk(), build: VERSION, store: stats.store,
      ua: navigator.userAgent, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }) + '\n');
    if (!mem) {
      const db = await openDb();
      let lastId = 0;
      for (;;) {
        const batch = await new Promise((res, rej) => {
          const st = db.transaction('rec', 'readonly').objectStore('rec');
          const r = day === 'all'
            ? st.getAll(IDBKeyRange.lowerBound(lastId, true), 500)
            : st.index('day_id').getAll(IDBKeyRange.bound([day, lastId], [day, Infinity], true, false), 500);
          r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
        });
        if (!batch.length) break;
        let chunk = '';
        for (const row of batch) { if (row.day === '0000-00-00') continue; chunk += row.j + '\n'; n++; }
        await write(chunk);
        lastId = batch[batch.length - 1].id;
      }
    } else {
      for (const j of mem) { await write(j + '\n'); n++; }
    }
    let blob;
    if (gz) { await writer.close(); blob = await blobP; } else { blob = new Blob(parts, { type: 'application/x-ndjson' }); }
    const name = `netlog_${(desk() || 'nodesk').replace(/[^A-Za-z0-9_-]/g, '')}_${day}_${new Date().toTimeString().slice(0, 5).replace(':', '')}.ndjson${gz ? '.gz' : ''}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); a.remove(); } catch (_) {} }, 60000);
    return { name, records: n, bytes: blob.size };
  }

  // ── fetch wrapper (used by malpa-pack via `const fetch = __NL.fetch`) ──
  function startRec(kind, method, rawUrl, reqHeaders, reqBody) {
    const u = cleanUrl(rawUrl);
    const body = (typeof reqBody === 'string') ? cleanBody(reqBody)
      : { text: reqBody == null ? null : `[${Object.prototype.toString.call(reqBody).slice(8, -1)}]`, truncated: false, len: 0 };
    stats.calls++;
    return {
      kind, ts: Date.now(), t0: r1(now()),
      method: String(method || 'GET').toUpperCase(),
      url: u.url, host: u.host, path: u.path, route: u.route, params: u.params,
      req_headers: pickReqHeaders(reqHeaders),
      req_body: body.text, req_body_len: body.len, req_body_trunc: body.truncated,
      keys: keysFrom(u.params, body.text),
      ctx_start: packCtx(),
    };
  }
  function finishRec(rec, f) {
    try {
      rec.t_end = r1(now());
      rec.dur_ms = r1(rec.t_end - rec.t0);
      rec.te = Date.now();
      Object.assign(rec, f);
      rec.ctx_end = packCtx();
      push(rec);
      for (const fn of observers) { try { fn(rec); } catch (e) { internalError('observer', e); } }
    } catch (e) { internalError('finish', e); }
  }

  function nlFetch(input, init) {
    if (!ORIG.fetch) throw new TypeError('fetch unavailable');
    let rec = null;
    try {
      if (!paused) {
        const isReq = typeof Request !== 'undefined' && input instanceof Request;
        const url = isReq ? input.url : (input && input.href) || String(input);
        const method = (init && init.method) || (isReq ? input.method : 'GET');
        const headers = (init && init.headers) || (isReq ? input.headers : null);
        const body = init && init.body !== undefined ? init.body : null;
        rec = startRec('fetch', method, url, headers, body);
      }
    } catch (e) { internalError('fetch-start', e); rec = null; }

    const p = origFetch(input, init);
    if (!rec) return p;
    // nl.3: hand malpa-pack the response only AFTER we've cloned it. In Firefox's
    // Tampermonkey sandbox, malpa-pack's own `await fetch()` resumed before a side
    // .then() did, read the body first, and every clone failed ("Body has already
    // been consumed"; first live run 10 Nov). Chaining guarantees the order.
    // The caller gets the same Response object (or the same rejection).
    let q;
    try {
      q = p.then(res => {
        try {
          const base = { status: res.status, ok: res.ok, type: res.type, t_headers_ms: r1(now() - rec.t0), res_headers: {} };
          try { res.headers.forEach((v, k) => { if (!/set-cookie/i.test(k)) base.res_headers[k] = v; }); } catch (_) {}
          let copy = null;
          if (res.type !== 'opaque') { try { copy = res.clone(); } catch (e) { base.body_error = 'clone: ' + (e && e.message || e); } }
          if (!copy) finishRec(rec, Object.assign(base, { res_body: res.type === 'opaque' ? '[opaque]' : null }));
          else copy.text().then(t => {
            const b = cleanBody(t);
            finishRec(rec, Object.assign(base, { res_body: b.text, res_body_len: b.len, res_body_trunc: b.truncated }));
          }, err => finishRec(rec, Object.assign(base, { res_body: null, body_error: String(err && err.message || err) })));
        } catch (e) { internalError('fetch-res', e); }
        return res;
      }, err => {
        try { finishRec(rec, { status: 0, ok: false, error: String(err && err.message || err) }); } catch (_) {}
        throw err;
      });
    } catch (e) { internalError('fetch-then', e); return p; }
    return q;
  }

  // ── GM_xmlhttpRequest wrapper (card 581, error log, carton overrides, Retool) ──
  function nlGm(details) {
    let rec = null, d = details, fired = false;
    try {
      if (!paused && details && typeof details === 'object') {
        rec = startRec('gm', details.method || 'GET', details.url, details.headers, typeof details.data === 'string' ? details.data : null);
        const done = (status, ev) => (res) => {
          try {
            if (!rec || fired) return;
            fired = true;
            const text = res && typeof res.responseText === 'string' ? res.responseText : null;
            const b = cleanBody(text);
            const f = { status: res && res.status != null ? res.status : status, ok: !!(res && res.status >= 200 && res.status < 300),
                        res_headers: headersFromRaw(res && res.responseHeaders), res_body: b.text, res_body_len: b.len, res_body_trunc: b.truncated };
            if (ev !== 'load') f.error = ev;
            finishRec(rec, f);
          } catch (e) { internalError('gm-end', e); }
        };
        d = Object.assign({}, details);
        for (const [key, ev, st] of [['onload', 'load', null], ['onerror', 'error', 0], ['ontimeout', 'timeout', 0], ['onabort', 'abort', 0]]) {
          const orig = details[key];
          const rec_ = done(st, ev);
          d[key] = function (res) {
            try { rec_(res); } catch (_) {}
            if (typeof orig === 'function') return orig.apply(this, arguments);
          };
        }
      }
    } catch (e) { internalError('gm-start', e); d = details; }
    return ORIG.gm(d);
  }

  // ── console wrapper (malpa-pack perf / net / warning lines) ──
  const nlConsole = Object.create(ORIG.console || {});
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const o = ORIG.console && ORIG.console[level];
    if (typeof o !== 'function') continue;
    nlConsole[level] = function () {
      try {
        const a0 = arguments[0];
        if (!paused && typeof a0 === 'string' && CFG.CONSOLE_MATCH.test(a0)) {
          let text = a0;
          for (let i = 1; i < arguments.length; i++) {
            const v = arguments[i];
            try { text += ' ' + (typeof v === 'string' ? v : (v instanceof Error ? v.message : JSON.stringify(v))); } catch (_) { text += ' [unserialisable]'; }
            if (text.length > CFG.MAX_CONSOLE) break;
          }
          text = redactText(text).slice(0, CFG.MAX_CONSOLE);
          const m = /\[perf\]\s*(.+?):\s*(\d+)ms/.exec(text);
          push({ kind: 'console', level, t0: r1(now()), text, perf_label: m ? m[1] : null, perf_ms: m ? Number(m[2]) : null, ctx: packCtx() });
        }
      } catch (_) {}
      return o.apply(ORIG.console, arguments);
    };
  }

  // ── scans, marks ──
  const keyBuf = { el: null, first: null, last: null, n: 0 };
  function mark(source) { push({ kind: 'mark', t0: r1(now()), note: 'slow', source, ctx: packCtx() }); flashBadge(); }
  try {
    window.addEventListener('keydown', ev => {
      try {
        if (paused) return;
        if (ev.key === CFG.MARK_KEY) { mark('F9'); return; }
        const el = ev.target;
        if (!el || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA')) return;
        const t = now();
        if (ev.key === 'Enter') {
          const same = keyBuf.el === el;
          const first = same ? keyBuf.first : null, n = same ? keyBuf.n : 0;
          keyBuf.el = null; keyBuf.n = 0; keyBuf.first = null;
          if ((el.type || '').toLowerCase() === 'password') return;
          push({ kind: 'scan', t0: r1(t), value: String(el.value || '').slice(0, 80),
                 field: el.id || el.name || el.placeholder || el.tagName,
                 first_key_ms_before: first !== null ? r1(t - first) : null, keys: n,
                 scanner: n > 2 && first !== null ? (t - first) / n < 35 : null, ctx: packCtx() });
          return;
        }
        if (ev.key && ev.key.length === 1) {
          if (keyBuf.el !== el || (keyBuf.last !== null && t - keyBuf.last > 1500)) { keyBuf.el = el; keyBuf.first = t; keyBuf.n = 0; }
          keyBuf.n++; keyBuf.last = t;
        }
      } catch (_) {}
    }, true);
  } catch (e) { internalError('key-hook', e); }

  // ── browser health, once a minute ──
  const health = { lagMax: 0, lagOver200: 0, lagSum: 0, lagN: 0 };
  try {
    let expected = now() + 1000;
    setInterval(() => {
      const t = now(); const lag = Math.max(0, t - expected); expected = t + 1000;
      if (document.visibilityState === 'hidden') return;
      health.lagMax = Math.max(health.lagMax, lag); health.lagSum += lag; health.lagN++;
      if (lag > 200) health.lagOver200++;
    }, 1000);
  } catch (_) {}
  setInterval(() => {
    try {
      const m = perf && perf.memory;
      let dom = null; try { dom = document.getElementsByTagName('*').length; } catch (_) {}
      push({ kind: 'health', t0: r1(now()), visible: document.visibilityState,
             lag_max_ms: Math.round(health.lagMax), lag_avg_ms: health.lagN ? Math.round(health.lagSum / health.lagN) : null, lag_over_200: health.lagOver200,
             heap_mb: m ? Math.round(m.usedJSHeapSize / 1048576) : null, dom_nodes: dom, uptime_min: Math.round(now() / 60000),
             netlog: { recs: stats.recs, calls: stats.calls, errors: stats.errors, lastErr: stats.lastErr, queue: queue.length, store: stats.store, mem: mem ? mem.length : null },
             badge: badgeDiag() });
      Object.assign(health, { lagMax: 0, lagOver200: 0, lagSum: 0, lagN: 0 });
    } catch (e) { internalError('health', e); }
  }, 60000);
  setInterval(purgeOld, 3600000);
  try { document.addEventListener('visibilitychange', () => { try { push({ kind: 'visibility', t0: r1(now()), state: document.visibilityState }); } catch (_) {} }); } catch (_) {}

  // ── badge ──
  let badge = null, menu = null;
  // Styles are set inline with !important (not only via a <style> tag) so page CSS or
  // a CSP that blocks injected <style> can't hide the pill (nl.2: pill missing on Firefox).
  const PILL = { position: 'fixed', left: '6px', bottom: '6px', 'z-index': '2147483646', display: 'block', visibility: 'visible',
    opacity: '1', font: '12px/1.2 system-ui,sans-serif', background: '#7a1f1f', color: '#fff', padding: '4px 9px',
    'border-radius': '10px', cursor: 'pointer', 'user-select': 'none', 'box-shadow': '0 1px 4px rgba(0,0,0,.4)',
    width: 'auto', height: 'auto', margin: '0', 'pointer-events': 'auto', transform: 'none' };
  function styleIt(el, props) { for (const k of Object.keys(props)) { try { el.style.setProperty(k, props[k], 'important'); } catch (_) {} } }
  const host = () => document.body || document.documentElement;
  function buildBadge() {
    try {
      if (badge || !host()) return;
      badge = document.createElement('div');
      badge.id = 'mnl-badge';
      badge.title = 'Malpa Pack NETLOG TEST BUILD: recording calls on this bench (click for export)';
      styleIt(badge, PILL);
      badge.addEventListener('mousedown', e => e.preventDefault());
      badge.addEventListener('click', toggleMenu);
      host().appendChild(badge);
      updateBadge();
    } catch (e) { internalError('badge', e); }
  }
  function updateBadge() {
    try {
      if (!badge) { buildBadge(); return; }
      if (!badge.isConnected) { stats.reattach = (stats.reattach || 0) + 1; host().appendChild(badge); }
      const bg = stats.twoPackScripts ? '#e00' : (paused ? '#555' : (badge.__flash ? '#d60' : '#7a1f1f'));
      badge.style.setProperty('background', bg, 'important');
      if (stats.twoPackScripts) { badge.textContent = '⚠ TWO PACK SCRIPTS ON: turn off the normal Malpa Pack'; return; }
      const err = stats.errors ? ` · ⚠${stats.errors}` : '';
      const store = stats.store === 'memory' ? ' · MEMORY ONLY: export often' : '';
      const note = stats.note ? ` · ${stats.note}` : '';
      badge.textContent = `● NetLog ${paused ? 'paused' : stats.calls.toLocaleString() + ' calls'}${note}${store}${err}`;
    } catch (_) {}
  }
  function badgeDiag() {
    try {
      if (!badge) return { exists: false };
      const r = badge.getBoundingClientRect();
      const cs = getComputedStyle(badge);
      return { exists: true, connected: badge.isConnected, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
               display: cs.display, visibility: cs.visibility, opacity: cs.opacity, z: cs.zIndex, vw: innerWidth, vh: innerHeight, reattach: stats.reattach || 0 };
    } catch (e) { return { error: String(e && e.message || e) }; }
  }
  // Short on-screen message (used by the Tampermonkey menu commands).
  function toast(text, ms) {
    try {
      const t = document.createElement('div');
      styleIt(t, { position: 'fixed', left: '50%', top: '12px', transform: 'translateX(-50%)', 'z-index': '2147483647', display: 'block',
        visibility: 'visible', opacity: '1', background: '#222', color: '#fff', font: '13px/1.4 system-ui,sans-serif', padding: '10px 14px',
        'border-radius': '6px', 'white-space': 'pre-line', 'box-shadow': '0 2px 10px rgba(0,0,0,.4)', 'max-width': '80vw' });
      t.textContent = text;
      host().appendChild(t);
      setTimeout(() => { try { t.remove(); } catch (_) {} }, ms || 8000);
    } catch (_) {}
  }
  async function statusText() {
    const cnt = await countDay(dayOf(Date.now()));
    const d = badgeDiag();
    return `Malpa Pack NETLOG ${VERSION} · desk ${desk() || '?'}\nStorage: ${stats.store} · today ${cnt == null ? '?' : cnt.toLocaleString()} records\n` +
      `This tab: ${stats.calls.toLocaleString()} calls, ${stats.errors} logger errors${stats.lastErr ? '\nLast error: ' + stats.lastErr : ''}\n` +
      `Pill: ${d.exists ? (d.connected ? `at ${d.x},${d.y} ${d.w}×${d.h} ${d.display}/${d.visibility}` : 'detached') : 'not built'}`;
  }
  async function exportWithToast(day) {
    toast('NetLog: exporting…', 3000);
    try { const r = await exportDay(day); toast(`NetLog: saved ${r.name}\n${r.records.toLocaleString()} records, ${(r.bytes / 1048576).toFixed(1)} MB`, 8000); }
    catch (e) { internalError('export', e); toast('NetLog export FAILED: ' + (e && e.message || e), 12000); }
  }
  function flashBadge() { try { if (!badge) return; badge.__flash = true; updateBadge(); setTimeout(() => { badge.__flash = false; updateBadge(); }, 600); } catch (_) {} }
  async function toggleMenu() {
    try {
      if (menu) { menu.remove(); menu = null; return; }
      menu = document.createElement('div');
      menu.id = 'mnl-menu';
      styleIt(menu, { position: 'fixed', left: '6px', bottom: '32px', 'z-index': '2147483647', display: 'block', visibility: 'visible', opacity: '1',
        font: '12px/1.3 system-ui,sans-serif', background: '#222', color: '#eee', 'border-radius': '6px', padding: '6px', 'min-width': '210px',
        'box-shadow': '0 2px 10px rgba(0,0,0,.4)' });
      menu.addEventListener('mousedown', e => e.preventDefault());
      const today = dayOf(Date.now());
      const cnt = await countDay(today);
      const info = document.createElement('div');
      info.className = 'info';
      styleIt(info, { padding: '3px 4px', color: '#bbb', 'font-size': '11px', 'white-space': 'pre-line', display: 'block' });
      info.textContent = `Pack NETLOG build ${VERSION} · desk ${desk() || '?'}\nStorage: ${stats.store}\nToday: ${cnt == null ? '?' : cnt.toLocaleString()} records · this tab ${stats.calls.toLocaleString()} calls` +
        (stats.lastErr ? `\nLast logger error: ${stats.lastErr}` : '');
      menu.appendChild(info);
      const btn = (label, fn) => {
        const b = document.createElement('button');
        b.textContent = label;
        styleIt(b, { display: 'block', width: '100%', 'text-align': 'left', margin: '2px 0', padding: '6px 8px', background: '#333', color: '#eee',
          border: '0', 'border-radius': '4px', cursor: 'pointer', font: 'inherit' });
        b.addEventListener('click', async () => {
          try { b.disabled = true; const old = b.textContent; b.textContent = 'Working…'; await fn(); b.textContent = old; b.disabled = false; }
          catch (e) { b.textContent = 'Failed: ' + (e && e.message || e); internalError('menu', e); }
        });
        menu.appendChild(b);
      };
      btn(`Export today (${today})`, async () => { const r = await exportDay(today); info.textContent += `\nSaved ${r.name} (${r.records.toLocaleString()} rec, ${(r.bytes / 1048576).toFixed(1)} MB)`; });
      btn('Export all days', async () => { const r = await exportDay('all'); info.textContent += `\nSaved ${r.name} (${r.records.toLocaleString()} rec)`; });
      btn(`Mark "slow" now (${CFG.MARK_KEY})`, async () => mark('menu'));
      btn(paused ? 'Resume recording' : 'Pause recording', async () => {
        if (!paused) push({ kind: 'note', t0: now(), text: 'paused' });
        paused = !paused;
        try { localStorage.setItem('mnl_paused', paused ? '1' : '0'); } catch (_) {}
        if (!paused) push({ kind: 'note', t0: now(), text: 'resumed' });
        updateBadge(); toggleMenu();
      });
      btn('Close', async () => toggleMenu());
      host().appendChild(menu);
    } catch (e) { internalError('menu', e); }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildBadge); else buildBadge();
  // Ways to export that don't depend on the pill: Ctrl+Alt+E, and the Tampermonkey toolbar menu.
  try {
    window.addEventListener('keydown', ev => {
      try { if (ev.ctrlKey && ev.altKey && (ev.key === 'e' || ev.key === 'E')) { ev.preventDefault(); exportWithToast(dayOf(Date.now())); } } catch (_) {}
    }, true);
  } catch (_) {}
  try {
    if (ORIG.menu) {
      ORIG.menu('NetLog: Export today', () => exportWithToast(dayOf(Date.now())));
      ORIG.menu('NetLog: Export all days', () => exportWithToast('all'));
      ORIG.menu('NetLog: Show status', async () => { try { toast(await statusText(), 12000); } catch (_) {} });
      ORIG.menu('NetLog: Mark "slow"', () => mark('tm-menu'));
    }
  } catch (e) { internalError('tm-menu', e); }
  setInterval(updateBadge, 5000);

  openDb();
  setTimeout(purgeOld, 5000);
  push({ kind: 'session', t0: r1(now()), href: location.href, ua: navigator.userAgent,
         tz: (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone, build: VERSION,
         perf_origin_ms: perf && perf.timeOrigin ? Math.round(perf.timeOrigin) : null,
         has: { fetch: !!ORIG.fetch, gm: !!ORIG.gm, menu: !!ORIG.menu, unsafeWindow: !!UW, compression: typeof CompressionStream !== 'undefined' } });

  // nl.4: structured events from inside malpa-pack (kind 'pf'), and a short note on the pill.
  function event(name, data) {
    try { push(Object.assign({ kind: 'pf', event: String(name), t0: r1(now()), ctx: packCtx() }, data || {})); } catch (e) { internalError('event', e); }
  }
  function setNote(text) { stats.note = text || ''; updateBadge(); }
  function onCall(fn) { if (typeof fn === 'function') observers.push(fn); }

  const api = { VERSION, stats, flush, exportDay, mark, countDay, attach, event, setNote, onCall,
                fetch: ORIG.fetch ? nlFetch : undefined, gm: ORIG.gm ? nlGm : undefined, console: nlConsole };
  try { if (UW) UW.__malpaNetLogPack = { VERSION, stats }; } catch (_) {}
  try { window.__malpaNetLogPack = api; } catch (_) {}
  return api;
})();
// ═══════════════════════════════ END NETLOG ══════════════════════════════════

(function () {
  'use strict';
  // 5.3.0: the main IIFE's own version. `VERSION` inside the NetLog IIFE above is not
  // in scope here; referencing it from buildUI threw ReferenceError on open.
  const VERSION = (typeof GM_info !== 'undefined' && GM_info?.script?.version) || '5.3.2';
  // 5.3.1 — feature flags. The code stays in the script; false only turns it off.
  const SHOW_DIGIT_LEGEND = false;  // footer "Colours ▸" legend (the digit colouring itself stays on)
  const MISPICK_ENABLED   = false;  // Tools → ⚠ Mispick…
  const SUPERVISOR_CONFIRM_ENABLED = false;  // Mispick "Call a supervisor": desk lock + supervisor barcode (Abort order has none)
  // NETLOG: route this script's network + console through the recorder above.
  const fetch = __NL.fetch;
  const GM_xmlhttpRequest = __NL.gm;
  const console = __NL.console;

  // ─────────────────────────────────────────────────────────────────────────────
  // 0.  CONSTANTS
  // ─────────────────────────────────────────────────────────────────────────────

  const API_BASE     = 'https://stgauth.canary7.com/index.php?r=';
  const WAREHOUSE_ID = 10;

  // Trimmed to only fields actually used in the UI — removes 5 unused expands
  // reducing GPC payload size and server-side processing time.
  const GPC_EXPAND = [
    'shipmentHeader', 'jobInstruction', 'company',
    'shipmentDetailChildren.shipmentDetail.item.itemUnitOfMeasures.unitOfMeasure',
    'shipmentDetailChildren.shipmentDetail.item.itemUnitOfMeasures.itemUnitOfMeasureReference',
    'shipmentDetailChildren.shipmentDetail.item.itemWeights',
    'shipmentHeader.address',
    'shipmentHeader.carrier', 'shipmentHeader.carrierService',
  ].join(',');

  const RETAIN_TOTE_ENABLED_KEY = 'mp_retain_tote';
  const RETAIN_TOTE_NO_KEY      = 'mp_retained_tote_no';

  // v3.4.0 — errored-shipment handoff.
  // Jamieson Jensen, users.id 196 (username 'jamieson', warehouse 10) — confirmed
  // against the live users table, not guessed.
  const HANDOFF_USER_ID    = 196;
  const HANDOFF_USER_NAME  = 'Jamieson Jensen';
  // ── Error-sheet printing ──────────────────────────────────────────────────
  // Deliberately routed through a Retool workflow rather than calling
  // APITemplate and PrintNode from here.
  //
  // Those two need an APITemplate account key and a PrintNode account key. A
  // userscript has nowhere to hide either: every TC51 and packing browser gets
  // a readable copy, and a leaked PrintNode key can print anything to any
  // Malpa printer and is billable. A Retool workflow key can only trigger this
  // one workflow, so that is the only credential that ships to the floor.
  // The workflow also resolves pack desk -> printer from print_routing, which
  // keeps the printer map out of the script entirely.
  //
  // Same proxy pattern already used above for tote inventory details.
  const ERROR_SHEET_WORKFLOW_URL =
    'https://api.retool.com/v1/workflows/2b4b5db5-c23f-4a87-a7e4-42d14349619e/startTrigger';
  const ERROR_SHEET_WORKFLOW_KEY = 'retool_wk_900f70073cea4a8f809bc2ec4bb79cbd';
  const ERROR_SHEET_TEMPLATE_ID  = '4e377b2970784710';

  // Print procedures that mean "a 4x6 thermal label printer at this desk", in
  // preference order. Consignment Paperwork is deliberately absent — that route
  // is the A4 Brother and would print a 4x6 sheet badly.
  const SHEET_PRINT_PROCEDURES = ['Carrier Label', 'Custom Carrier'];

  // Container numbers beginning AC come from Canary7's auto-generate route
  // (container type 38, "Pick Container - Auto") — those are the OUTBOUND
  // containers this station creates. A source tote is anything else: the
  // physical R/G/O/P/B/W tote series the stock arrived in.
  //
  // Deliberately an exclusion, not a whitelist of those letters. A new tote
  // series would silently blank the field on every sheet, and the field's job
  // is to tell someone where to go looking.
  const AUTOGEN_CONTAINER_RE = /^AC/i;

  const ERRORED_KEY        = 'mp_pack_errored_shipments';
  const ERRORED_MAX        = 20;
  const ERRORED_SKIP_HOURS = 12;

  // Same expected-carton source as the standalone Pack Prompt script.
  // Card 581 maps shipment number → expected carton label, then we map that
  // label to a Canary7 container type for dimensions/scan confirmation.
  //
  // 5.1.0 — asked of the VM (canary7-proxy GET /expected-cartons), which holds
  // the Metabase key, exactly as malpa-pick asks it for /pick-queues. The key
  // that used to sit here could no longer run card 581 once the card moved into
  // the "Tamper Monkey" collection (4 Nov), which is why the suggested-carton
  // card read LOOKUP UNAVAILABLE. Same row shape back: [shipment, label, code].
  const PACK_PROMPT_LABELS_URL = 'http://192.168.1.27:8790/expected-cartons';

  const PERF = { enabled: true };

  function perfNow() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  function perfMark(label, start, extra = '') {
    if (!PERF.enabled || !start) return;
    const ms = Math.round(perfNow() - start);
    console.log(`[MalpaPack][perf] ${label}: ${ms}ms${extra ? ` — ${extra}` : ''}`);
  }

  function normPackPromptValue(v) {
    return String(v || '').toLowerCase().replace(/\s+/g, '').trim();
  }

  // v3.3.85: OpenReplay only captures the page's fetch/XHR. The two GM_xmlhttpRequest
  // calls in this script (Metabase card 581, Retool tote-detail proxy) run in the
  // Tampermonkey sandbox and bypass it entirely, so they never appear in a session.
  // Emit a breadcrumb for each: a structured console line (captured by OpenReplay's
  // console plugin) plus a best-effort custom event if C7's tracker is exposed. Never
  // logs headers or API keys, and is fully wrapped — a logging failure cannot break a call.
  function orBreadcrumb(name, info) {
    try {
      const payload = Object.assign({ src: 'MalpaPack', gm_xhr: true }, info || {});
      console.log(`[MalpaPack][net] ${name}`, payload);
      const g = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
      const tracker = g && (g.OpenReplay || g.__OPENREPLAY__);
      if (tracker && typeof tracker.event === 'function') tracker.event(`malpa_${name}`, payload);
    } catch (_) {}
  }

  const ExpectedCartonCache = {
    loaded: false,
    promise: null,
    byShipment: new Map(),

    // v3.3.83: the lookup used to be a one-shot snapshot taken at tab-open — any
    // shipment that entered C7 afterwards was permanently UNKNOWN until logout.
    // These fields drive a guarded background refresh (see refresh() below).
    available: false,          // did the last successful fetch return ≥ 1 row?
    lastFetchOk: false,        // did the last fetch complete without error?
    lastFetchAt: 0,            // Date.now() of the last fetch ATTEMPT (debounce)
    _refreshPromise: null,     // single in-flight refresh guard
    _notifiedUnavailable: false, // EventLog.err fired once per failure, not per render
    REFRESH_MIN_MS: 60000,     // debounce — at most one refetch per 60s

    // v3.3.83: one network call for card 581, shared by load() and refresh() so
    // the fetch/payload-shape handling lives in a single place. Resolves with the
    // raw rows array on success; rejects on network/timeout/parse failure. It is
    // deliberately non-destructive — callers decide whether to rebuild the map.
    _query() {
      this.lastFetchAt = Date.now();
      const parseRows = payload =>
        payload?.data?.rows || payload?.result?.data?.rows || payload?.rows || [];

      return new Promise((resolve, reject) => {
        const t0 = perfNow(); // v3.3.85: for the OpenReplay breadcrumb below
        if (typeof GM_xmlhttpRequest === 'function') {
          GM_xmlhttpRequest({
            method: 'GET',
            url: PACK_PROMPT_LABELS_URL,
            headers: { Accept: 'application/json' },
            timeout: 20000,
            onload: res => {
              orBreadcrumb('metabase_card581', { status: res.status, ms: Math.round(perfNow() - t0) });
              if (res.status >= 400) { reject(new Error(`VM answered ${res.status}`)); return; }
              try { resolve(parseRows(res.responseText ? JSON.parse(res.responseText) : null)); }
              catch (e) { reject(e); }
            },
            onerror: () => { orBreadcrumb('metabase_card581', { status: 0, error: 'network', ms: Math.round(perfNow() - t0) }); reject(new Error('network error')); },
            ontimeout: () => { orBreadcrumb('metabase_card581', { status: 0, error: 'timeout', ms: Math.round(perfNow() - t0) }); reject(new Error('timeout')); },
          });
          return;
        }

        // The VM is plain http on the LAN: a page fetch from https Canary7 would be
        // blocked as mixed content, so without GM_xmlhttpRequest there is no lookup.
        reject(new Error('GM_xmlhttpRequest unavailable'));
      });
    },

    // v3.3.83: build a fresh Map from raw rows (never mutates byShipment).
    _buildMap(rows) {
      const list = rows || [];
      const map = new Map();
      for (const r of list) {
        const shipment = normPackPromptValue(r?.[0]);
        const label = r?.[1];
        if (shipment && label) map.set(shipment, String(label));
      }
      // v3.3.83: Metabase /api/card/:id/query caps at ~2000 rows by default; an
      // exact 2000 almost certainly means card 581 is being truncated at the tail.
      if (list.length === 2000) {
        console.warn('[MalpaPack] expected carton fetch returned exactly 2000 rows — Metabase row limit may be truncating card 581.');
      }
      return map;
    },

    // v3.3.83: surface a lookup failure to the operator ONCE (not per render).
    _notifyUnavailable() {
      if (this._notifiedUnavailable) return;
      this._notifiedUnavailable = true;
      try { EventLog.err('Expected carton lookup unavailable — scan the carton E-code from the label to close.'); }
      catch (_) {}
    },

    // Initial bulk load — memoised exactly as before (short-circuits on promise).
    load() {
      if (this.promise) return this.promise;
      this.promise = this._query()
        .then(rows => {
          this.byShipment = this._buildMap(rows);
          this.lastFetchOk = true;
          this.available = this.byShipment.size > 0;
          console.log(`[MalpaPack] Cached ${this.byShipment.size} expected carton labels`);
          if (this.available) this._notifiedUnavailable = false;
          else this._notifyUnavailable(); // 0 rows = unusable lookup
        })
        .catch(e => {
          // Non-destructive: byShipment stays the empty Map it started as.
          this.lastFetchOk = false;
          this.available = false;
          console.warn('[MalpaPack] expected carton label load error:', e && e.message);
          this._notifyUnavailable();
        })
        .then(() => {
          this.loaded = true;
          return this.byShipment;
        });
      return this.promise;
    },

    // v3.3.83: re-query card 581 and REBUILD the map so shipments waved after
    // tab-open resolve without a page reload. Guarded three ways:
    //   • single in-flight — concurrent callers share one promise;
    //   • debounced — at most one refetch per REFRESH_MIN_MS;
    //   • never destructive — only swaps in the new map if it has ≥ 1 row; a
    //     failed/empty refetch leaves existing entries intact and marks the
    //     lookup unavailable. Does NOT touch load()'s `promise` semantics.
    refresh() {
      if (this._refreshPromise) return this._refreshPromise;
      if (Date.now() - this.lastFetchAt < this.REFRESH_MIN_MS) return Promise.resolve(this.byShipment);
      this._refreshPromise = this._query()
        .then(rows => {
          const next = this._buildMap(rows);
          this.lastFetchOk = true;
          if (next.size > 0) {
            this.byShipment = next;
            this.available = true;
            this._notifiedUnavailable = false;
            console.log(`[MalpaPack] Refreshed ${next.size} expected carton labels`);
          } else {
            // Empty result — keep the existing entries, mark unavailable.
            this.available = false;
            console.warn('[MalpaPack] expected carton refresh returned 0 rows — keeping existing lookup.');
            this._notifyUnavailable();
          }
        })
        .catch(e => {
          this.lastFetchOk = false;
          this.available = false;
          console.warn('[MalpaPack] expected carton refresh error:', e && e.message);
          this._notifyUnavailable();
        })
        .then(() => {
          this._refreshPromise = null;
          return this.byShipment;
        });
      return this._refreshPromise;
    },

    get(shipmentNumber) {
      return this.byShipment.get(normPackPromptValue(shipmentNumber)) || null;
    },
  };

  function loadToteInventoryDetailsInBackground(containerNo, { label = 'tote detail', fallbackContainers = null } = {}) {
    const sourceNo = String(containerNo || '').trim();
    if (!sourceNo) return Promise.resolve([]);

    // v3.4.0 — MIBP now takes the same tote-wide path as SIBP.
    //
    // Both flows keep ONE physical source tote across several shipments, and in
    // both, GPC only ever returns the children of the shipment currently loaded.
    // Feeding those shipment-scoped rows into SourceToteCache made the tote look
    // empty the moment the loaded shipment was packed, so resetForNextTote()
    // computed detailsRemaining = 0, dropped the retained tote number and made
    // the operator rescan the tote for every single shipment in it.
    // inventory/inventory?license_plate_no= is the only tote-wide truth.
    // If operators lack permission it fails silently and we keep the GPC rows.
    if (Workflow.usesItemInitiatedFlow() || Workflow.usesRetainedSourceFlow()) {
      const flow = Workflow.usesItemInitiatedFlow() ? 'SIBP' : 'MIBP';
      return apiGet(`inventory/inventory&license_plate_no=${encodeURIComponent(sourceNo)}&expand=item&per-page=200&page=1`)
        .then(data => {
          const rows = Array.isArray(data) ? data : (data?.items || []);
          if (rows.length) {
            SourceToteCache.ingestFromInventory(sourceNo, rows);
            updateDetailCounter();
          }
          return rows;
        })
        .catch(err => {
          console.warn(`[MalpaPack] ${flow} inventory detail lookup failed:`, err.message);
          return [];
        });
    }

    // Standard profiles: use GPC data already loaded into ShipmentCache.
    // Zero extra API calls — data is already in memory.
    const containers = fallbackContainers || (
      ShipmentCache.sourceContainerNo === sourceNo
        ? [{ shipmentDetailChildren: Object.values(ShipmentCache.items).map(t => t.child) }]
        : null
    );
    if (containers) {
      SourceToteCache.ingestFromGPC(sourceNo, containers);
      updateDetailCounter();
    }
    return Promise.resolve([]);
  }

  function getDetailsRemaining() {
    const tracks = (Workflow.usesRetainedSourceFlow() || Workflow.usesItemInitiatedFlow()) && SourceToteCache.allItems.length
      ? SourceToteCache.allItems
      : ShipmentCache.allItems;
    return tracks.reduce((sum, t) => sum + Math.max(0, (t.required || 0) - (t.scanned || 0)), 0);
  }

  function rememberRetainedTote(containerNo) {
    const no = String(containerNo || '').trim();
    if (!no) return;
    try { localStorage.setItem(RETAIN_TOTE_NO_KEY, no); } catch (_) {}
  }

  function clearRetainedToteNumber() {
    try { localStorage.removeItem(RETAIN_TOTE_NO_KEY); } catch (_) {}
    if (R?.toteIn) R.toteIn.value = '';
  }

  /**
   * Clear the scan box unless the operator asked to keep the number.
   *
   * v3.6.0 — "Retain container number after packing" is the operator's stated
   * intent, so it is the only thing that decides this. Note the difference
   * from refuseHandedOffShipment, which clears AND unticks the box on purpose:
   * that tote must be set aside, so its number must not be handed back.
   */
  function clearToteInputUnlessRetained() {
    if (R?.retainChk?.checked) return;
    clearRetainedToteNumber();
  }

  function resetRetainedToteState() {
    try { localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, '0'); } catch (_) {}
    clearRetainedToteNumber();
    if (R?.retainChk) R.retainChk.checked = false;
    if (R?.toteIn) R.toteIn.value = '';
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 1.  AUTH
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Who is signed in at this station, from Canary7's own localStorage.
   *
   * v3.6.0 — costs nothing and is available before the first render, which is
   * the point. The error sheet's packer name was previously resolved ONLY by
   * querying several days of inventory log per error, to answer a question the
   * session already knew the answer to in the ordinary case: the person
   * packing at WDD-01 is the person signed in at WDD-01.
   *
   * The inventory-log lookup still runs in the background and still wins when
   * it lands — it is authoritative, and on a multi-piece shipment the packer
   * genuinely may not be whoever is standing here now. This just means the row
   * is never empty while waiting for it.
   *
   * The JWT also carries the WMS user id (`user.wms_id`, 182 for this account —
   * the same id that appears in `created_by` on container records) if an id is
   * ever needed rather than a display name.
   */
  function currentOperatorName() {
    try {
      const n = (localStorage.getItem('username') || '').trim();
      return n || null;
    } catch (_) { return null; }
  }

  /** This operator's Canary7 users.id, from the JWT (user.wms_id). 182 = Zaynne. */
  function currentOperatorWmsId() {
    try {
      const tok = getToken();
      if (!tok || tok.split('.').length !== 3) return null;
      const p = JSON.parse(atob(tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      return Number(p?.user?.wms_id) || null;
    } catch (_) { return null; }
  }

  function getToken() {
    for (const key of ['access_token', 'token', 'id_token', 'auth_token']) {
      const v = localStorage.getItem(key) || sessionStorage.getItem(key);
      if (v && v.length > 20) return v;
    }
    return null;
  }

  /**
   * Read x-session-id from Canary7's Angular app state.
   * The Angular HttpInterceptor adds this to every API call — it links requests
   * to the user's active session which has printer/print-route assignments.
   * Without it, create-consignment-pieces returns "No Print Route".
   *
   * Strategy: intercept an outgoing XHR/fetch from the Angular app to capture
   * the header value once, then reuse it. Falls back to localStorage search.
   */
  let _sessionId = null;

  function captureSessionId() {
    if (_sessionId) return;

    // Search localStorage and sessionStorage for a numeric session/shift value
    for (const store of [localStorage, sessionStorage]) {
      try {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i);
          const val = store.getItem(key);
          if (key && (key.toLowerCase().includes('session') || key.toLowerCase().includes('shift'))
              && val && /^\d+$/.test(val.trim())) {
            _sessionId = val.trim();
            return;
          }
        }
      } catch (_) {}
    }

    // Intercept the next Angular XHR to steal x-session-id from its headers
    // by monkey-patching XMLHttpRequest.setRequestHeader once
    if (!window._mpXHRPatched) {
      window._mpXHRPatched = true;
      const origSet = XMLHttpRequest.prototype.setRequestHeader;
      XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
        if (name.toLowerCase() === 'x-session-id' && value && !_sessionId) {
          _sessionId = String(value);
                // Restore original after capture
          XMLHttpRequest.prototype.setRequestHeader = origSet;
          window._mpXHRPatched = false;
        }
        return origSet.call(this, name, value);
      };
    }
  }

  function mkHeaders(extra = {}) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${getToken()}`,
      'x-warehouse-id': String(WAREHOUSE_ID),
      ...extra,
    };
    if (_sessionId) h['x-session-id'] = _sessionId;
    return h;
  }

  /** Wait for x-session-id to be captured (up to 1s) before firing API calls */
  async function waitForSession() {
    if (_sessionId) return;
    captureSessionId();
    for (let i = 0; i < 10 && !_sessionId; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
  }

  async function apiGet(path, _jrRetry) {
    await waitForSession();
    const res = await fetch(API_BASE + path, { method: 'GET', headers: mkHeaders() });
    if (res.status === 401) throw new Error('Session expired — please log in again.');
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      // v5.0.0 (JR) — "This job is already unassigned" on a move: someone took
      // the pack job off this packer in C7. Take it back (only if nobody else
      // owns it) and retry once.
      if (!_jrRetry && typeof JR !== 'undefined' && JR && JR.matches(path, body)) {
        if (await JR.reclaim('move')) return apiGet(path, true);
      }
      const e = new Error(`${body.message || `API error ${res.status}`} [${res.status}]`);
      e._body = body; e._status = res.status; // v3.3.84: carry full body so the consign path can surface real server detail
      e._url = API_BASE + path; e._method = 'GET';   // v3.7.0: for the error log
      throw e;
    }
    return res.json();
  }

  async function apiPost(path, data) {
    await waitForSession();
    const res = await fetch(API_BASE + path, {
      method: 'POST', headers: mkHeaders(), body: JSON.stringify(data),
    });
    if (res.status === 401) throw new Error('Session expired — please log in again.');
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const e = new Error(body.message || `API error ${res.status}`);
      e._body = body; e._status = res.status; // v3.3.84: carry full body so the consign path can surface real server detail
      e._url = API_BASE + path; e._method = 'POST';  // v3.7.0: for the error log
      throw e;
    }
    return res.json();
  }

  async function apiDelete(path) {
    await waitForSession();
    const res = await fetch(API_BASE + path, { method: 'DELETE', headers: mkHeaders() });
    if (res.status === 401) throw new Error('Session expired — please log in again.');
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.message || `API error ${res.status}`);
    }
    return res.json().catch(() => ({}));
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 2.  ASYNC API QUEUE
  //     Guarantees: concurrency cap, per-item dedup, exponential retry,
  //     clean rollback callback on failure.
  // ─────────────────────────────────────────────────────────────────────────────

  class APIQueue {
    constructor({ concurrency = 3, maxRetries = 3 } = {}) {
      this._concurrency = concurrency;
      this._maxRetries  = maxRetries;
      this._queue       = [];
      this._running     = 0;
      this._inFlight    = new Set(); // dedup keys
    }

    // Enqueue a task.  Returns a promise that resolves/rejects when done.
    enqueue({ key, fn, onSuccess, onFailure, priority = 0 }) {
      if (key && this._inFlight.has(key)) return Promise.resolve(null); // dedup
      if (key) this._inFlight.add(key);

      return new Promise((resolve, reject) => {
        this._queue.push({ key, fn, onSuccess, onFailure, priority, resolve, reject, attempt: 0 });
        this._queue.sort((a, b) => b.priority - a.priority);
        this._tick();
      });
    }

    _tick() {
      while (this._running < this._concurrency && this._queue.length) {
        const task = this._queue.shift();
        this._running++;
        this._run(task);
      }
    }

    async _run(task) {
      try {
        const result = await task.fn();
        if (task.key) this._inFlight.delete(task.key);
        task.onSuccess && task.onSuccess(result);
        task.resolve(result);
      } catch (err) {
        // completePacking() on null means the child ID is stale/split — never retry.
        // packShortV2() on null means the same. Retrying will always fail.
        const isStaleChild = err.message && (
          err.message.includes('completePacking') ||
          err.message.includes('packShortV2')
        );
        task.attempt++;
        if (!isStaleChild && task.attempt < this._maxRetries) {
          const delay = 500 * Math.pow(2, task.attempt - 1);
          await new Promise(r => setTimeout(r, delay));
          this._queue.unshift(task);
        } else {
          if (task.key) this._inFlight.delete(task.key);
          task.onFailure && task.onFailure(err);
          task.reject(err);
        }
      } finally {
        this._running--;
        this._tick();
      }
    }

    drain() {
      return new Promise(resolve => {
        const check = () => (this._running === 0 && this._queue.length === 0)
          ? resolve() : setTimeout(check, 50);
        check();
      });
    }
  }

  const Q = new APIQueue({ concurrency: 4, maxRetries: 3 });

  // ─────────────────────────────────────────────────────────────────────────────
  // 3.  STATE STORE
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * ShipmentCache — persists across containers for the same shipment.
   * Keyed by shipment_header_id so closing container #1 doesn't wipe items
   * that will go into container #2.
   */
  const ShipmentCache = {
    shipmentHeaderId: null,
    sourceContainerNo: null,
    sourceContainerId: null,
    shipmentHeader: null,
    company: null,
    jobInstruction: null,
    /** map childId → ItemTrack */
    items: {},

    clear() {
      this.shipmentHeaderId  = null;
      this.sourceContainerNo = null;
      this.sourceContainerId = null;
      this.shipmentHeader    = null;
      this.company           = null;
      this.jobInstruction    = null;
      this.items             = {};
    },

    /** Load from get-pack-container response array */
    loadFromGPC(containers) {
      // Use the first container for header/meta — it is always the source tote
      const c = containers[0];
      this.shipmentHeaderId  = c.shipment_header_id;
      this.sourceContainerId = c.id;
      this.sourceContainerNo = c.container_no;
      this.shipmentHeader    = c.shipmentHeader || c.shipment_header;
      this.company           = c.company;
      this.jobInstruction    = c.jobInstruction;
      ShipmentSnapshot.capture(this);   // v3.7.0 — survives resetForNextTote()

      // Collect children from ALL containers in the response — Canary7 sometimes
      // returns [source_tote, outbound_container] and children may appear in either.
      for (const container of containers) {
        for (const child of container.shipmentDetailChildren || []) {
          if (!this.items[child.id]) {
            this.items[child.id] = new ItemTrack(child, container);
          }
        }
      }

      // Store total original quantity once — used as denominator for proportional
      // weight calculation across multi-piece shipments. Never mutated by split.
      this.totalOriginalQty = Object.values(this.items)
        .filter(t => (Number(t.required) || 0) > 0)
        .reduce((s, t) => s + t.required, 0);
    },

    get allItems() { return Object.values(this.items).filter(t => (Number(t.required) || 0) > 0); },
    get pendingItems() { return this.allItems.filter(t => !t.done); },
    get doneItems()    { return this.allItems.filter(t => t.done); },
    get total()        { return this.allItems.reduce((s, t) => s + t.required, 0); },
    get packed()       { return this.allItems.reduce((s, t) => s + t.scanned, 0); },
    get pct()          { return this.total > 0 ? Math.round(this.packed / this.total * 100) : 0; },
    get allDone()      { return this.pendingItems.length === 0; },
  };


  /**
   * SourceToteCache — SIBP-safe tote-level counter state.
   * ShipmentCache remains shipment-scoped because scan matching, close, and
   * pack-short must never operate on future shipments in the same tote.
   * This cache is only for the titlebar detail counter and retain behaviour.
   */
  const SourceToteCache = {
    sourceContainerNo: null,
    /** map childId → lightweight tote counter row */
    items: {},

    clear() {
      this.sourceContainerNo = null;
      this.items = {};
    },

    ensure(containerNo) {
      const no = String(containerNo || '').trim();
      if (!no) return;
      if (this.sourceContainerNo !== no) {
        this.sourceContainerNo = no;
        this.items = {};
      }
    },

    hasInventoryRows() {
      return Object.values(this.items || {}).some(row => row?.source === 'inventory');
    },

    ingestFromGPC(containerNo, containers) {
      this.ensure(containerNo);
      // SIBP uses a tote/SKU-level counter from the Retool inventory workflow.
      // Do not accumulate one GPC child row per shipment/item scan, because that
      // makes Details in Container grow every time the operator verifies another
      // pre-consigned SIBP shipment from the same source tote.
      if (Workflow.usesItemInitiatedFlow()) return;

      for (const container of containers || []) {
        for (const child of container.shipmentDetailChildren || []) {
          if (!this.items[child.id]) {
            const track = new ItemTrack(child, container);
            this.items[child.id] = {
              key: String(child.id),
              childId: child.id,
              required: track.required,
              scanned: track.scanned,
              done: track.done,
              name: track.name,
              sku: track.sku,
              _childScans: { [child.id]: track.scanned },
            };
          }
        }
      }
    },

    /**
     * Load tote-wide inventory rows from inventory/inventory?license_plate_no=.
     * Rows are grouped by item code and required qty is total allocated_quantity.
     * On post-close refresh, scanned state is reset to 0 — the fresh C7 inventory
     * reflects what's still in the tote, not what was packed in previous shipments.
     */
    ingestFromInventory(containerNo, rows) {
      this.ensure(containerNo);
      const grouped = new Map();

      for (const row of rows || []) {
        const item = row.item || {};
        const sku = String(item.item_code || row.item_code || row.item_id || '—').trim();
        if (!sku || sku === '—') continue;
        const qty = Number(row.allocated_quantity ?? row.allocatedUnits ?? 0) || 0;
        if (qty <= 0) continue;

        const g = grouped.get(sku) || {
          key: `inv:${sku}`,
          source: 'inventory',
          required: 0,
          scanned: 0, // reset — C7 inventory is the source of truth after each close
          done: false,
          name: item.description || sku,
          sku,
          _childScans: {},
        };
        g.required += qty;
        grouped.set(sku, g);
      }

      if (!grouped.size) return;

      this.items = {};
      for (const row of grouped.values()) {
        row.done = row.scanned >= row.required;
        this.items[row.key] = row;
      }
    },

    syncFromTrack(track) {
      if (!track?.child?.id) return;

      // Old GPC-backed rows are keyed by child id.
      const childRow = this.items[track.child.id];
      if (childRow) {
        childRow.scanned = track.scanned;
        childRow.done = track.done;
        return;
      }

      // Inventory-backed rows are keyed by SKU and tick down as matching shipment
      // children are scanned, even when the current shipment changes inside one SIBP tote.
      const sku = track.sku || track.child?.shipmentDetail?.item?.item_code;
      const row = sku ? this.items[`inv:${sku}`] : null;
      if (!row) return;

      const childId = String(track.child.id);
      const prev = Number(row._childScans?.[childId] || 0);
      const next = Number(track.scanned || 0);
      const delta = next - prev;
      if (!delta) return;

      row._childScans = row._childScans || {};
      row._childScans[childId] = next;
      row.scanned = Math.min(Math.max(0, row.scanned + delta), row.required);
      row.done = row.scanned >= row.required;
    },

    get allItems() { return Object.values(this.items); },
    get remainingQty() {
      return this.allItems.reduce((sum, t) => sum + Math.max(0, t.required - t.scanned), 0);
    },
  };

  /** Per-item packing state */
  class ItemTrack {
    constructor(child, sourceContainer = null) {
      this.child    = child;
      this.required = child.quantity;
      this._originalRequired = child.quantity;
      this.sourceContainerNo = sourceContainer?.container_no || sourceContainer?.container_number || child.source_container_no || child.container_no || child.shipment_container_no || child.shipmentContainer?.container_no || null;
      this.sourceContainerId = sourceContainer?.id || child.source_container_id || child.container_id || child.shipment_container_id || child.shipmentContainer?.id || null;

      // Pre-populate from server status so already-packed items show correctly.
      // status_id 6/7 = fully packed, status_id 5 = partially packed.
      // quantity_packed is the server-confirmed packed quantity.
      const statusId     = child.status_id || child.status?.id || 0;
      const qtyPacked    = child.quantity_packed || 0;
      const alreadyDone  = statusId >= 6;
      this.scanned  = alreadyDone ? child.quantity : qtyPacked;
      this.done     = alreadyDone;
      this._apiOk   = alreadyDone; // server-confirmed if already done
      this._moveQueued = false;

      const item = child.shipmentDetail?.item || {};

      // The child's allocated UOM ID — used to scope barcode matching.
      // Each child is allocated against a specific UOM (Each, Carton etc).
      // We must only match barcodes for THAT UOM, not all UOMs on the item.
      // Otherwise a Carton-UOM child and an Each-UOM child for the same item
      // both match the same barcodes, causing move-into-container to fire
      // against the wrong child ID → C7 500 "completePacking() on null".
      const allocatedUomId = child.item_unit_of_measure_id
        || child.itemUnitOfMeasure?.id
        || null;

      // Build matchable barcodes scoped to the allocated UOM.
      // Always include item_code as a fallback (matches both UOM children,
      // but in that case the operator should scan the specific barcode).
      this.barcodes = new Set([
        (item.item_code || '').toLowerCase(),
        ...(item.itemUnitOfMeasures || [])
          .filter(u => !allocatedUomId || u.id === allocatedUomId)
          .flatMap(u =>
            (u.itemUnitOfMeasureReference || []).map(r => (r.reference || '').toLowerCase())
          ),
      ].filter(Boolean));

      // Store the allocated UOM for display/weight purposes
      this.allocatedUom = child.itemUnitOfMeasure || null;
      this.uomFactor    = child.itemUnitOfMeasure?.factor || 1;

      this.name = item.description || item.long_description || item.item_code || '—';
      this.sku  = item.item_code || '—';
      this.companyId = item.company_id;
    }

    matches(scan) {
      const s = scan.toLowerCase().trim();
      return this.barcodes.has(s) || [...this.barcodes].some(b => b && b === s);
    }
  }

  /** Active container session — reset for each outbound container */
  const Session = {
    profileId:         null,
    profile:           null, // full profile object
    packLocationId:    null,
    packLocationCode:  null,
    containerType:     null,
    confirmedCartonType: null,
    outboundContainer:   null, // created shipment-container object
    _nextContainerNo:    null, // pre-fetched for next container create
    phase:             'BOOT', // BOOT | PROFILE | SCAN_TOTE | SIBP_PROCESSING | SIBP_ITEM_SCAN | CHOOSE_BOX | PACKING | CLOSING | COMPLETE
    sibpSourceContainerNo: null,
    sibpProcessing: false,
    _piecesThisShipment: 1, // v3.4.0 — outbound pieces created for the loaded shipment

    reset() {
      this.containerType     = null;
      this.confirmedCartonType = null;
      this.outboundContainer = null;
      this.phase             = 'SCAN_TOTE';
      this._piecesThisShipment = 1;
    },

    resetAll() {
      Object.assign(this, {
        profileId: null, profile: null, packLocationId: null,
        packLocationCode: null, containerType: null, confirmedCartonType: null, containerTypes: null,
        outboundContainer: null, _nextContainerNo: null, phase: 'PROFILE', sibpSourceContainerNo: null, sibpProcessing: false,
        _piecesThisShipment: 1,
      });
      ShipmentCache.clear();
      SourceToteCache.clear();
    },
  };

  // ─────────────────────────────────────────────────────────────────────────────
  // 4b.  EVENT LOG
  //      In-memory log of operator-facing events (errors + successes).
  //      Append-only; cleared on close-container / full reset.
  //      DOM is lazy-built only when the operator opens the popover.
  // ─────────────────────────────────────────────────────────────────────────────

  const EventLog = {
    entries: [], // { type: 'ok'|'err', msg: string, time: string }

    _fmt() {
      const d = new Date();
      return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}`;
    },

    push(type, msg) {
      this.entries.push({ type, msg: String(msg || ''), time: this._fmt() });
      this._updatePill();
    },

    ok(msg)  { this.push('ok',  msg); },
    err(msg) { this.push('err', msg); },

    clear() {
      this.entries = [];
      this._updatePill();
      // If popover is open, re-render it empty
      const body = document.getElementById('mp-log-body');
      if (body) this._renderInto(body);
    },

    _updatePill() {
      const pill  = document.getElementById('mp-log-pill');
      const dot   = document.getElementById('mp-log-dot');
      const label = document.getElementById('mp-log-label');
      if (!pill || !dot || !label) return;
      const last = this.entries[this.entries.length - 1];
      if (!last) {
        dot.className   = 'mp-log-pill-dot';
        label.className = 'mp-log-pill-label';
        label.textContent = 'Console';
        return;
      }
      dot.className   = `mp-log-pill-dot ${last.type}`;
      label.className = `mp-log-pill-label ${last.type}`;
      label.textContent = last.msg;
    },

    _renderInto(body) {
      body.innerHTML = '';
      // v3.4.0 — persisted errored shipments sit above the live log and, unlike
      // it, survive tote loads and page reloads.
      const persisted = renderErrorLogInto(body);
      if (!this.entries.length) {
        if (!persisted) body.append(h('div', { cls: 'mp-log-empty' }, 'No events yet this shipment.'));
        return;
      }
      // Most recent first
      for (const e of [...this.entries].reverse()) {
        const row  = h('div', { cls: 'mp-log-row' });
        const dot  = h('div', { cls: `mp-log-row-dot ${e.type}` });
        const msg  = h('div', { cls: `mp-log-row-msg ${e.type}` }, e.msg);
        const time = h('div', { cls: 'mp-log-row-time' }, e.time);
        row.append(dot, msg, time);
        body.append(row);
      }
    },
  };

  // ─────────────────────────────────────────────────────────────────────────────
  // 4a. ERRORED SHIPMENTS — persisted across tote loads AND page reloads
  //
  //     EventLog lives in memory and is cleared on every tote scan. On MIBP and
  //     SIBP the next shipment loads automatically, so the record of what just
  //     broke was wiped before the operator could read it. This store keeps the
  //     shipment number and the reason.
  //
  //     It also backs the skip list: a shipment recorded here within
  //     ERRORED_SKIP_HOURS is not loaded again at this station. That is what
  //     actually frees the operator from the reload loop — the reassignment is
  //     what stops Canary7 offering it, but the skip list holds even if the
  //     reassignment call fails.
  // ─────────────────────────────────────────────────────────────────────────────

  const ErroredShipments = {
    _read() {
      try {
        const raw = localStorage.getItem(ERRORED_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr : [];
      } catch (_) { return []; }
    },
    _write(list) {
      try { localStorage.setItem(ERRORED_KEY, JSON.stringify(list.slice(0, ERRORED_MAX))); } catch (_) {}
    },
    get all() { return this._read(); },

    record({ shipmentNo, shipmentHeaderId, jobId, reason, stage, profile, packDesk, containerNo, sourceTote, userName, companyCode }) {
      const row = {
        shipmentNo:       shipmentNo || '—',
        shipmentHeaderId: shipmentHeaderId || null,
        jobId:            jobId || null,
        reason:           String(reason || 'Unknown error').slice(0, 300),
        stage:            stage || 'unknown',
        profile:          profile || null,
        // For the printed sheet. Both are captured at close time, not read
        // here — resetForNextTote() nulls Session.outboundContainer before the
        // consign-failure handoff runs.
        packDesk:         packDesk || null,
        containerNo:      containerNo || null,
        // The tote the stock came out of. Captured at close time for the same
        // reason as the two above — resetForNextTote() clears ShipmentCache
        // before the consign-failure handoff runs, so resolving it here would
        // read an already-emptied cache.
        sourceTote:       sourceTote || null,
        // Whose shipment it is, for the printed sheet's Client row. Comes off
        // the close-time snapshot rather than ShipmentCache, which clear()
        // nulls before the consign-failure handler runs — the same trap the
        // three fields above are captured early to avoid.
        companyCode:      companyCode || null,
        // Seeded with whoever is signed in at this station, then upgraded by
        // the inventory-log lookup if that lands. Null when this station did
        // not do the packing — see packedHere in handOffErroredShipment.
        userName:         userName || null,
        at:               Date.now(),
        handoff:          'pending',
        handoffNote:      null,
        printed:          'pending',
        printNote:        null,
      };
      // One row per shipment — a repeat error replaces the older entry.
      const list = this._read()
        .filter(r => !(row.shipmentHeaderId && r.shipmentHeaderId === row.shipmentHeaderId));
      list.unshift(row);
      this._write(list);
      return row;
    },

    setHandoff(shipmentHeaderId, state, note = null) {
      const list = this._read();
      const row = list.find(r => r.shipmentHeaderId === shipmentHeaderId);
      if (!row) return null;
      row.handoff = state;
      row.handoffNote = note;
      this._write(list);
      return row;
    },

    setUser(shipmentHeaderId, userName) {
      const list = this._read();
      const row = list.find(r => r.shipmentHeaderId === shipmentHeaderId);
      if (!row) return null;
      row.userName = userName || null;
      this._write(list);
      return row;
    },

    setPrinted(shipmentHeaderId, state, note = null) {
      const list = this._read();
      const row = list.find(r => r.shipmentHeaderId === shipmentHeaderId);
      if (!row) return null;
      row.printed = state;
      row.printNote = note;
      this._write(list);
      return row;
    },

    find(shipmentHeaderId) {
      if (!shipmentHeaderId) return null;
      return this._read().find(r => r.shipmentHeaderId === shipmentHeaderId) || null;
    },

    /** Handed off recently enough that this station must not pick it up again. */
    isSkipped(shipmentHeaderId) {
      if (!shipmentHeaderId) return false;
      const cutoff = Date.now() - ERRORED_SKIP_HOURS * 3600 * 1000;
      return this._read().some(r =>
        r.shipmentHeaderId === shipmentHeaderId && (r.at || 0) >= cutoff);
    },

    clear() { try { localStorage.removeItem(ERRORED_KEY); } catch (_) {} },
  };

  // ─────────────────────────────────────────────────────────────────────────────
  // 4b. ERROR LOG — ship failures to Supabase via canary7-proxy   (v3.7.0)
  //
  //     Fire-and-forget. Nothing here may throw, block, or slow the pack
  //     screen: an operator hitting an error is already having a bad time and
  //     the telemetry must not make it worse.
  //
  //     Transport is GM_xmlhttpRequest, and it has to be. The pack screen is
  //     https and the proxy is plain http on a LAN IP, so a page fetch is
  //     blocked as mixed content and never leaves the device. GM_xhr runs
  //     outside the page and is not subject to that (nor to the page CSP) —
  //     the same reason retoolWorkflowPost uses it. Needs @connect 192.168.1.27.
  // ─────────────────────────────────────────────────────────────────────────────

  const ERROR_LOG_URL = 'http://192.168.1.27:8790/errors';

  /**
   * Shipment context captured at LOAD time, keyed by shipment_header_id.
   *
   * The consign chain fails asynchronously, usually after resetForNextTote()
   * has cleared ShipmentCache and often after the next shipment has loaded.
   * Reading company/carrier/address at failure time therefore returns null —
   * or worse, the WRONG shipment's values. Snapshot at load, look up by id.
   *
   * Same trap the record() comments describe for packDesk/containerNo/
   * sourceTote, which is why those are passed as arguments rather than read.
   */
  const ShipmentSnapshot = {
    _byId: new Map(),
    _max: 20,

    capture(cache) {
      try {
        const sh = cache.shipmentHeader || {};
        // Store under BOTH ids. The cache keys itself on the container's
        // `shipment_header_id`, but the close path captures
        // `ShipmentCache.shipmentHeader?.id` — two different sources for what
        // should be one number. Keying on only one of them meant the lookup
        // silently missed and every snapshot field came back null.
        const ids = [cache.shipmentHeaderId, sh.id].filter(Boolean);
        if (!ids.length) return;
        const snap = {
          company_code:    cache.company?.company_code || null,
          shipment_number: sh.shipment_number || null,
          // Whole address object, verbatim. This script only ever names three
          // keys on it (ship_to_name / _phone_num / _email_address), so
          // picking fields apart would guess at what C7 calls the rest.
          ship_to:         sh.address || null,
          carrier:         sh.carrier?.name || null,
          carrier_service: sh.carrierService?.name || null,
        };
        for (const id of ids) this._byId.set(id, snap);
        while (this._byId.size > this._max) {
          this._byId.delete(this._byId.keys().next().value);
        }
      } catch (_) { /* never break a tote load over telemetry */ }
    },

    get(id) { return (id && this._byId.get(id)) || {}; },
  };

  /**
   * Picker by source tote, captured at tote-load time.
   *
   * PICKER AND PACKER ARE TWO DIFFERENT PEOPLE AND TWO DIFFERENT LOOKUPS.
   *   picker — fetchLastPickerForTote(sourceTote): who filled the tote.
   *   packer — fetchPackerForContainer(outbound): who packed the box.
   * ErroredShipments.userName holds the packer (seeded with the signed-in
   * operator, upgraded by the log lookup). Nothing here touches it, so the
   * two can no longer overwrite each other.
   *
   * Free, because the picker lookup already runs on every tote load to feed
   * the badge — this just keeps the answer instead of discarding it. No extra
   * call, and nothing added to the handoff path, which v3.6.0 deliberately
   * kept clear of slow lookups.
   */
  const PickerByTote = {
    _byTote: new Map(),
    _max: 20,
    set(tote, username) {
      try {
        const key = String(tote || '').trim();
        if (!key || !username) return;
        this._byTote.set(key, username);
        while (this._byTote.size > this._max) {
          this._byTote.delete(this._byTote.keys().next().value);
        }
      } catch (_) {}
    },
    get(tote) {
      try { return this._byTote.get(String(tote || '').trim()) || null; }
      catch (_) { return null; }
    },
  };

  /**
   * Everything the error log needs, captured at CLOSE time.
   *
   * v3.7.0 second pass. The first attempt looked all of this up at report
   * time — the snapshot by shipment id, the container off Session — and every
   * field came back null, because by then resetForNextTote() has cleared
   * ShipmentCache and nulled Session.outboundContainer. The script already
   * documents that trap at the shipNoAtClose/toteAtClose block and works
   * around it by capturing before the try. This does the same.
   *
   * Threaded through the handoff as an argument rather than looked up, for
   * exactly the reason packDesk, containerNo and sourceTote already are.
   */
  function _captureErrorState(sourceTote) {
    try {
      const sh = ShipmentCache.shipmentHeader || {};
      const c  = Session.outboundContainer || {};
      return {
        company_code:    ShipmentCache.company?.company_code || null,
        shipment_number: sh.shipment_number || null,
        ship_to:         sh.address || null,
        carrier:         sh.carrier?.name || null,
        carrier_service: sh.carrierService?.name || null,
        // Tote first, then the cache's own source container: on cluster
        // profiles resolveSourceTote() can return null, which is why picker
        // was empty on every Cluster Satchel row.
        picker:          PickerByTote.get(sourceTote)
                           || PickerByTote.get(ShipmentCache.sourceContainerNo)
                           || null,
        container: {
          number: c.container_no || null,
          type:   c.containerType?.name
                    || Session.confirmedCartonType?.name
                    || Session.containerType?.name || null,
          status: c.status ?? null,
          weight: c.weight ?? null,
          length: c.length ?? null,
          width:  c.width  ?? null,
          height: c.height ?? null,
        },
      };
    } catch (_) { return {}; }
  }

  /** Container state at report time — fallback only, usually already cleared. */
  function _containerStateForLog() {
    try {
      const c = Session.outboundContainer || {};
      return {
        number: c.container_no || null,
        type:   c.containerType?.name || Session.containerType?.name || null,
        status: c.status ?? null,
        weight: c.weight ?? null,
        length: c.length ?? null,
        width:  c.width  ?? null,
        height: c.height ?? null,
      };
    } catch (_) { return {}; }
  }

  /**
   * Fetch company / address / carrier straight from the shipment header.
   *
   * v3.7.4. The consign-pending path (tryConsignPendingContainer) never loads
   * ShipmentCache — the container is already packed, so there is no GPC call
   * and no close-time capture. Scavenging those fields from what that path
   * happens to hold was never going to work: get-consigning-container does not
   * expand them, and get-pack-container 500s ("Job does not exist for this
   * container") once the packing job is finished. Both confirmed by probe.
   *
   * This endpoint does work on a finished shipment. Confirmed against
   * TEST-SH-DDP-20260909##2: returns company.company_code, the full address
   * object, carrier.name and carrierService.name.
   *
   * One extra read, on an error path only, never awaited by anything the
   * operator is waiting on.
   */
  async function fetchShipmentHeaderForLog(shipmentNumber) {
    const no = String(shipmentNumber || '').trim();
    if (!no) return null;
    try {
      const rows = await apiGet(
        `shipment/shipment-header` +
        `&shipment_number=${encodeURIComponent(no)}` +
        `&warehouse_id=${WAREHOUSE_ID}` +
        `&expand=address,carrier,carrierService,company`
      );
      const h = Array.isArray(rows) ? rows[0] : rows;
      if (!h) return null;
      return {
        company_code:    h.company?.company_code || null,
        ship_to:         h.address || null,
        carrier:         h.carrier?.name || null,
        carrier_service: h.carrierService?.name || null,
      };
    } catch (_) {
      return null;   // telemetry must never surface an error of its own
    }
  }

  function _scriptVersion() {
    try {
      return (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || null;
    } catch (_) { return null; }
  }

  /**
   * POST one failure to the error log. Never awaited, never throws.
   *
   * @param {object}  row     the row ErroredShipments.record() just persisted
   * @param {Error?}  err     the original error, for _status/_body/_url/_method
   * @param {number?} consignmentId
   * @param {string?} packer  from fetchPackerForContainer; falls back to the
   *                          signed-in operator seeded into row.userName
   * @param {object?} state   captured by _captureErrorState() at close time.
   *                          Authoritative — the ShipmentSnapshot lookup below
   *                          is only a fallback for callers that have none.
   */
  async function reportPackError(row, err, consignmentId, packer, state) {
    try {
      let snap = (state && Object.keys(state).length)
        ? state
        : ShipmentSnapshot.get(row.shipmentHeaderId);
      const body = err && err._body;

      const shipNo = (row.shipmentNo && row.shipmentNo !== '—')
        ? row.shipmentNo : (snap.shipment_number || null);

      // Backfill whatever the capture could not reach. On the normal
      // pack-and-close path this is a no-op; on the consign-pending path it
      // is the only source for these four fields.
      if (!snap.company_code && shipNo) {
        const hdr = await fetchShipmentHeaderForLog(shipNo);
        if (hdr) {
          snap = Object.assign({}, snap, {
            company_code:    snap.company_code    || hdr.company_code,
            ship_to:         snap.ship_to         || hdr.ship_to,
            carrier:         snap.carrier         || hdr.carrier,
            carrier_service: snap.carrier_service || hdr.carrier_service,
          });
        }
      }

      const payload = {
        // No fallback to _lastConsignmentId. It is module-scoped and survives
        // between shipments, so falling back to it would confidently attribute
        // a PREVIOUS shipment's consignment to this failure. Null is correct
        // when the caller has none.
        consignment_id:   consignmentId || null,
        company_code:     snap.company_code || null,
        shipment_number:  shipNo,
        occurred_at:      new Date(row.at || Date.now()).toISOString(),

        // Two separate sources, so neither can clobber the other.
        picker:           snap.picker || PickerByTote.get(row.sourceTote),
        packer:           packer || row.userName || null,
        pack_desk:        row.packDesk || null,

        request_url:      (err && err._url)    || null,
        request_method:   (err && err._method) || null,
        status_code:      (err && err._status) || null,

        // C7 answers a business rejection with HTTP 500 and the real identity
        // in `code` — 1073 is "The Unit value must be at least 1." Group and
        // alert on the code; the message is prose that can be reworded.
        response_name:    (body && body.name)    || null,
        response_message: (body && body.message) || row.reason || null,
        response_code:    (body && typeof body.code === 'number') ? body.code : null,

        script:           'malpa-pack',
        script_version:   _scriptVersion(),
        device:           row.packDesk || Session.packLocationCode || null,

        json_state: {
          stage:           row.stage || null,
          profile:         row.profile || null,
          source_tote:     row.sourceTote || null,
          ship_to:         snap.ship_to || null,
          carrier:         snap.carrier || null,
          carrier_service: snap.carrier_service || null,
          container:       snap.container || _containerStateForLog(),
        },

        response_body: (body && typeof body === 'object') ? body : null,
      };

      if (typeof GM_xmlhttpRequest !== 'function') return;   // no grant, no send

      GM_xmlhttpRequest({
        method: 'POST',
        url: ERROR_LOG_URL,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
        timeout: 8000,
        onload:    (res) => orBreadcrumb('error_log', { status: res.status }),
        onerror:   ()    => orBreadcrumb('error_log', { status: 0, error: 'network' }),
        ontimeout: ()    => orBreadcrumb('error_log', { status: 0, error: 'timeout' }),
      });
    } catch (e) {
      // Swallowed on purpose. A broken reporter must never surface at a bench.
      try { console.warn('[MalpaPack] error log post failed:', e); } catch (_) {}
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 4c. CARTON OVERRIDE LOG                                          (v3.8.0)
  //
  //     When a packer scans a carton that differs from the one the pack screen
  //     suggested, post one row to pack_log.carton_overrides via canary7-proxy.
  //     Scanning the suggested carton, or the blank "confirm" scan, logs nothing.
  //
  //     Same rules as the error log: fire-and-forget over GM_xmlhttpRequest
  //     (the proxy is plain http, so a page fetch would be blocked as mixed
  //     content), never throws, never delays the close.
  // ─────────────────────────────────────────────────────────────────────────────

  const CARTON_LOG_URL = 'http://192.168.1.27:8790/carton-override';

  // The suggestion is ONE carton for the whole shipment. On piece 2+ of a
  // multi-container shipment the scanned carton is expected to differ, and with
  // no piece-number column those rows would be indistinguishable from genuine
  // overrides. Multi-container shipments were 1.0% of all orders over the 90
  // days to 24 Sep 2026 (2.3% of carton-packed ones), so only the first piece
  // is logged. Set true to log every piece.
  const CARTON_LOG_EVERY_PIECE = false;

  // From Canary7's shipment_type table, read 24 Sep 2026. An unknown id logs as
  // "type <id>" rather than null, so a newly added type shows up instead of
  // silently vanishing from the report.
  const SHIPMENT_TYPE_NAMES = {
    1: 'Sales Order',
    3: 'SIBP (Single Item Bulk Processing)',
    4: 'Cluster Picking',
    6: 'Wholesale',
    7: 'LOCOD (Label On Carton Out Door)',
    8: 'MIBP (Multi Item Bulk Processing)',
    9: 'Bulky Cluster',
    10: 'Wavepick Cluster',
    11: 'Order Hold',
  };

  // One row per shipment + piece. A close that fails and is retried would
  // otherwise log the same override twice.
  const _cartonOverrideLogged = new Set();

  /** item_category_1 for each shipment detail line, in order: "3, 3, 4". */
  function _itemCategoriesForLog() {
    const seen = new Set();
    const cats = [];
    for (const t of ShipmentCache.allItems || []) {
      const sd = t.child?.shipmentDetail || {};
      // One detail line can be split across several children (UOM or
      // allocation splits). Count the DETAIL once, as specified.
      const key = sd.id ?? t.child?.shipment_detail_id ?? t.child?.id;
      if (key != null && seen.has(key)) continue;
      if (key != null) seen.add(key);
      const c = sd.item?.item_category_1;
      cats.push(c === null || c === undefined || c === '' ? '-' : String(c));
    }
    return cats.length ? cats.join(', ') : null;
  }

  /** shipment_header.shipment_detail_qty_sum, falling back to summing the children. */
  function _shipmentQtyTotalForLog() {
    const sh = ShipmentCache.shipmentHeader || {};
    const n = Number(sh.shipment_detail_qty_sum ?? sh.total_quantity);
    if (Number.isFinite(n) && n > 0) return n;
    const sum = (ShipmentCache.allItems || [])
      .reduce((a, t) => a + (Number(t._originalRequired ?? t.required) || 0), 0);
    return sum || null;
  }

  function buildCartonOverridePayload(suggested, scanned) {
    const sh = ShipmentCache.shipmentHeader || {};
    const typeId = sh.shipment_type_id;
    return {
      company:            ShipmentCache.company?.company_code || null,
      shipment_number:    sh.shipment_number || null,
      item_categories:    _itemCategoriesForLog(),
      // 'None' when the lookup had nothing for this shipment (NOT IN LOOKUP /
      // LOOKUP UNAVAILABLE). Those rows are the shipments the carton lookup
      // is missing — kept on purpose.
      suggested_carton:   suggested ? cartonLabel(suggested) : 'None',
      scanned_carton:     cartonLabel(scanned),
      shipment_qty_total: _shipmentQtyTotalForLog(),
      shipment_type:      typeId == null ? null : (SHIPMENT_TYPE_NAMES[typeId] || `type ${typeId}`),
      packer:             currentOperatorName(),
    };
  }

  /**
   * Log a carton override if — and only if — the packer scanned a different
   * carton from the suggestion, OR scanned a carton when there was no
   * suggestion at all (logged with suggested_carton = 'None').
   * Scanning the suggested carton logs nothing.
   */
  function reportCartonOverride(suggested, scanned) {
    try {
      if (!scanned) return;
      if (suggested && (suggested === scanned
          || (suggested.id != null && suggested.id === scanned.id))) return;

      const piece = piecesForCurrentShipment() || 1;
      if (!CARTON_LOG_EVERY_PIECE && piece > 1) return;

      const shKey = ShipmentCache.shipmentHeader?.id || ShipmentCache.shipmentHeaderId || '?';
      const dedupeKey = `${shKey}:${piece}`;
      if (_cartonOverrideLogged.has(dedupeKey)) return;
      _cartonOverrideLogged.add(dedupeKey);

      if (typeof GM_xmlhttpRequest !== 'function') return;   // no grant, no send

      GM_xmlhttpRequest({
        method: 'POST',
        url: CARTON_LOG_URL,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(buildCartonOverridePayload(suggested, scanned)),
        timeout: 8000,
        onload:    (res) => orBreadcrumb('carton_override', { status: res.status }),
        onerror:   ()    => orBreadcrumb('carton_override', { status: 0, error: 'network' }),
        ontimeout: ()    => orBreadcrumb('carton_override', { status: 0, error: 'timeout' }),
      });
    } catch (e) {
      try { console.warn('[MalpaPack] carton override post failed:', e); } catch (_) {}
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 4.  WORKFLOW ENGINE
  //     Translates profile flags into UI behaviour decisions.
  // ─────────────────────────────────────────────────────────────────────────────

  const Workflow = {
    /** Does this profile require weight/dimension confirmation on close? */
    requiresDimsConfirm: () => !!Session.profile?.confirm_dimensions,
    requiresWeightConfirm: () => !!Session.profile?.confirm_weight,

    /** Auto-generate container number or let user type one? */
    autoGenerateContainer: () => !!Session.profile?.auto_generate_container_check,

    /** Whether to log item verification call
     * HAR analysis shows native C7 fires this regardless of log_packing flag.
     * Always enabled — it is best-effort and never blocks the operator.
     */
    logVerification: () => true,

    /** SIBP profiles are item-initiated: scan tote once, then scan an item to load its shipment. */
    // NETLOG nl.6: the 'TESTING - DO NOT USE' profile also counts as SIBP in this test build.
    isSIBP: () => /sibp|testing\W*do\W*not\W*use/i.test(String(Session.profile?.name || Session.profile?.profile_name || '')),

    /** MIBP keeps the previous retained-source-container/reload flow. */
    isMIBP: () => /mibp/i.test(String(Session.profile?.name || Session.profile?.profile_name || '')),

    usesRetainedSourceFlow: () => Workflow.isMIBP(),

    usesItemInitiatedFlow: () => Workflow.isSIBP(),

    /** Continue to consigning after close-to-container? SIBP is pre-consigned. */
    continueToConsigning: () => !Workflow.isSIBP() && !!Session.profile?.continue_to_consigning,

    /** Profile-specific consigning profile ID. SIBP is pre-consigned, so none. */
    consigningProfileId: () => Workflow.isSIBP() ? null : (Session.profile?.consigning_profile_id || null),

    /** Default container type from profile */
    defaultContainerTypeId: () => Session.profile?.default_container_type_id || null,

    /** Whether user must confirm container type (vs auto-select default) */
    confirmContainerType: () => !!Session.profile?.confirm_container_type_check,

    /**
     * Allow closing with items still remaining (multi-container shipments).
     *
     * v3.8.0 — MIBP now allowed. It was excluded alongside SIBP, which left an
     * MIBP shipment unable to go out in more than one container: the Close
     * button stayed disabled until every item was scanned, then auto-closed.
     * The mid-shipment path (close → next piece → final close → consign) is
     * profile-agnostic and does not touch MIBP's retained source tote — that is
     * only handled in resetForNextTote(), after the FINAL close.
     *
     * SIBP stays excluded: it is single-item and pre-consigned, so there is no
     * second piece to create.
     */
    allowEarlyClose: () => !Workflow.isSIBP(),

    /**
     * Determine close-to-container location.
     * HAR analysis shows close_to_location_id must always be the operator's
     * resolved pack station location — NOT profile.close_container_location_id,
     * which Canary7 uses internally only and returns ID=1 (invalid for close).
     */
    /** Whether to calculate container weight from packed items */
    calculateWeight: () => !!Session.profile?.calculate_container_weight,

    /**
     * Calculate total packed weight from items in ShipmentCache.
     * Used when calculate_container_weight=1 on the profile.
     * Falls back to container type default if item weights are unavailable.
     */
    /**
     * Calculate weight for this container from scanned items only.
     * Mirrors native C7 behaviour — each close sends the weight of items
     * packed into that specific container (confirmed via HAR: multi-piece
     * shipment weight=1.00 + weight=22.00 = total_net_weight 23.00).
     *
     * Tries item.weight / item.net_weight / item.gross_weight fields first.
     * If item weights are missing from GPC (common), falls back to a
     * proportional share of shipmentHeader.total_net_weight based on
     * scanned qty vs total qty.
     */
    calcPackedWeight() {
      const items = ShipmentCache.allItems;
      const sh = ShipmentCache.shipmentHeader || {};

      // Attempt 1: exact weights for units scanned in THIS piece only.
      // Weight source: GPC returns child.itemUnitOfMeasure.weight as null — the
      // real weight lives in item.itemUnitOfMeasures[], matched by the child's
      // allocated UOM id (confirmed via HAR).
      // Piece accounting: each track counts only its delta since the last close
      // (scanned − _scannedAtPieceStart), so a line split across pieces weighs
      // exactly what physically went into this box.
      let total = 0;
      let hasWeights = false;
      for (const track of items) {
        const pieceUnits = (track.scanned || 0) - (track._scannedAtPieceStart || 0);
        if (pieceUnits <= 0) continue;
        const ch   = track.child || {};
        const uom  = ch.itemUnitOfMeasure || {};
        const item = ch.shipmentDetail?.item || {};
        const matchedUom = (item.itemUnitOfMeasures || []).find(u => u.id === ch.item_unit_of_measure_id)
          || (item.itemUnitOfMeasures || [])[0]
          || uom;
        const w = parseFloat(
          matchedUom?.weight ||
          uom.weight ||
          item.weight ||
          item.net_weight ||
          item.gross_weight ||
          item.itemWeights?.[0]?.weight ||
          0
        );
        if (w > 0) hasWeights = true;
        total += w * pieceUnits;
      }
      if (hasWeights && total > 0) return Math.round(total * 1000) / 1000;

      // Attempt 2: proportional share of total_net_weight.
      // Use Session._currentPieceScannedQty which tracks only items scanned
      // in the current container — reset by onNewContainer each piece.
      const totalNetWeight = parseFloat(sh.total_net_weight || 0);
      if (totalNetWeight > 0) {
        const totalQty   = ShipmentCache.totalOriginalQty ||
          items.reduce((s, t) => s + (t._originalRequired ?? t.required ?? 0), 0);
        const scannedQty = Session._currentPieceScannedQty || 0;
        if (totalQty > 0 && scannedQty > 0) {
          return Math.round((totalNetWeight * scannedQty / totalQty) * 1000) / 1000;
        }
      }

      return null;
    },

    closeLocationId: () => Session.packLocationId,

    /**
     * Build verification API params from profile verification rules.
     * verification id 4 = "Only Accept Reference" → reference scan only.
     */
    verificationParams(track) {
      const sh  = ShipmentCache.shipmentHeader;
      const item = track.child.shipmentDetail?.item || {};
      return {
        item_code:     item.item_code,
        reference:     sh?.id || sh?.shipment_header_id,
        company_id:    track.companyId,
        item_code_use: 'Yes',
        screen:        'Packing',
        status:        'success',
      };
    },
  };

  // ─────────────────────────────────────────────────────────────────────────────
  // 5.  CORE API ACTIONS
  // ─────────────────────────────────────────────────────────────────────────────

  /** Called once per source container */
  async function fetchPackContainer(containerNo, profileId, itemCode = null) {
    const t0 = perfNow();
    const itemParam = itemCode ? encodeURIComponent(itemCode) : 'null';
    try {
      const result = await apiGet(
        `shipment/shipment-container/get-pack-container` +
        `&container_no=${encodeURIComponent(containerNo)}` +
        `&item_code=${itemParam}&profile=${profileId}&expand=${GPC_EXPAND}`
      );
      perfMark('get-pack-container', t0, itemCode ? `item ${itemCode}` : `container ${containerNo}`);
      return result;
    } catch (err) {
      perfMark('get-pack-container failed', t0, err.message);
      throw err;
    }
  }

  // Retool workflow proxy for tote inventory details.
  // Used because floor operators may not have C7 inventory/inventory permissions.
  // The workflow runs under a privileged service account that does.
  const RETOOL_TOTE_DETAILS_WORKFLOW_URL = 'https://api.retool.com/v1/workflows/b6bc8588-78ad-4a00-8a40-5cc6f495b4ed/startTrigger';
  const RETOOL_TOTE_DETAILS_API_KEY = 'retool_wk_9ab058313edc4add9ff09efdd342e8b3';

  /**
   * v3.5.0 — generalised from retoolWorkflowRequest so a second workflow (the
   * error-sheet printer) can reuse the same transport instead of copy-pasting
   * it. GM_xmlhttpRequest first because the page's own CSP does not apply to
   * it; plain fetch as the fallback when the grant is unavailable.
   */
  function retoolWorkflowPost(url, apiKey, body, label = 'retool_workflow') {
    const headers = {
      'Content-Type': 'application/json',
      'X-Workflow-Api-Key': apiKey,
    };

    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        const t0 = perfNow(); // v3.3.85: for the OpenReplay breadcrumb below
        GM_xmlhttpRequest({
          method: 'POST',
          url,
          headers,
          data: JSON.stringify(body),
          timeout: 20000,
          onload: (res) => {
            orBreadcrumb(label, { status: res.status, ms: Math.round(perfNow() - t0) });
            let payload = null;
            try { payload = res.responseText ? JSON.parse(res.responseText) : null; }
            catch (_) { payload = res.responseText; }
            if (res.status < 200 || res.status >= 300) {
              reject(new Error(`Retool workflow ${res.status}`));
              return;
            }
            resolve(payload);
          },
          onerror:   (e) => { orBreadcrumb(label, { status: 0, error: 'network', ms: Math.round(perfNow() - t0) }); console.error(`[MalpaPack] ${label}: onerror`, e); reject(new Error('Retool workflow request failed')); },
          ontimeout: ()  => { orBreadcrumb(label, { status: 0, error: 'timeout', ms: Math.round(perfNow() - t0) }); console.error(`[MalpaPack] ${label}: timeout`); reject(new Error('Retool workflow request timed out')); },
        });
      });
    }

    return fetch(url, {
      method: 'POST', headers, body: JSON.stringify(body),
    }).then(async (res) => {
      const payload = await res.json().catch(() => res.text());
      if (!res.ok) throw new Error(`Retool workflow ${res.status}`);
      return payload;
    });
  }

  function retoolWorkflowRequest(body) {
    return retoolWorkflowPost(
      RETOOL_TOTE_DETAILS_WORKFLOW_URL, RETOOL_TOTE_DETAILS_API_KEY, body, 'retool_tote_details');
  }

  /**
   * Normalise whatever shape the Retool workflow returns into a flat array of rows.
   * Retool workflows can return data nested under different keys depending on how
   * the workflow output block is configured. We check every known shape.
   */
  function normaliseRetoolRows(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.rows)) return payload.rows;
    if (Array.isArray(payload.result)) return payload.result;
    if (Array.isArray(payload.output)) return payload.output;
    if (Array.isArray(payload.queryResult?.data)) return payload.queryResult.data;
    for (const key of Object.keys(payload)) {
      const v = payload[key];
      if (Array.isArray(v)) return v;
      if (Array.isArray(v?.data)) return v.data;
      if (Array.isArray(v?.rows)) return v.rows;
    }
    console.warn('[MalpaPack] normaliseRetoolRows: no array found. Keys:', Object.keys(payload));
    return [];
  }

  /**
   * Tote-wide inventory details for the titlebar detail counter.
   * Routes through the Retool workflow so floor operators (who may lack
   * C7 inventory permissions) can still get tote counts.
   */
  async function fetchToteInventoryDetails(containerNo) {
    const container = String(containerNo || '').trim();
    if (!container) return [];
    const payload = await retoolWorkflowRequest({ container });
    return normaliseRetoolRows(payload);
  }

  async function fetchPackingProfiles() {
    // v5.2.0 — expand=jobTypes: the job types each profile packs (JT, wrong-profile popup).
    return apiGet('configuration/shipment-packing-profile&per-page=100&page=1&expand=jobTypes');
  }

  async function fetchContainerTypes() {
    return apiGet('configuration/container-type/get-shipment-container-type');
  }

  function publishContainerTypesForPackPrompt(types) {
    const list = Array.isArray(types) ? types : [];
    if (!list.length) return;
    try {
      sessionStorage.setItem('mp_pack_prompt_container_types', JSON.stringify(list));
      localStorage.setItem('mp_pack_prompt_container_types', JSON.stringify(list));
    } catch (_) {}
    try {
      window.dispatchEvent(new CustomEvent('malpa-pack-container-types', {
        detail: { containerTypes: list },
      }));
    } catch (_) {}
  }

  /** Fetch a single container type by ID — used after auto-create to get dims for pre-fill */
  async function fetchContainerTypeById(id) {
    return apiGet(`shipment/shipment-container/container-type&container_type_id=${id}`);
  }

  async function fetchLocationByCode(code) {
    return apiGet(
      `configuration/location/view-by-code&code=${encodeURIComponent(code.toLowerCase())}` +
      `&warehouse_id=${WAREHOUSE_ID}&location_class_id=6`
    );
  }

  async function autoGenerateContainerNumber() {
    const r = await apiGet('shipment/shipment-container/auto-generate-container-number');
    return r.container_number;
  }

  async function createShipmentContainer(containerNo, containerTypeId) {
    const sh = ShipmentCache.shipmentHeader;
    const ji = ShipmentCache.jobInstruction;
    return apiPost('shipment/shipment-container/create', {
      container_no:                containerNo,
      status_id:                   5,
      shipment_header_id:          sh.id,
      consignment_id:              sh.consignment_id,
      to_container:                1,
      job_instruction_id:          ji?.id || null,
      consolidation_dock_id:       null,
      container_type_id:           containerTypeId,
      status:                      0,
      allow_inter_warehouse_transfer: 0,
      restrict_twofactor:          0,
    });
  }

  /**
   * Fetch any existing open outbound containers for the current shipment.
   * Used to detect and reuse containers created before a page refresh,
   * rather than creating a new empty one each time.
   * Returns array of container objects, or empty array if none found.
   */
  async function fetchOpenOutboundContainersForShipment(shipmentHeaderId) {
    try {
      const data = await apiGet(
        `shipment/shipment-container` +
        `&shipment_header_id=${shipmentHeaderId}` +
        `&status_id=5` +   // 5 = open/packing
        `&to_container=1` + // outbound containers only
        `&per-page=10&page=1`
      );
      const items = Array.isArray(data) ? data : (data?.items || []);
      return items;
    } catch (err) {
      console.warn('[MalpaPack] Could not check for existing open containers:', err.message);
      return [];
    }
  }

  /**
   * Same query as fetchOpenOutboundContainersForShipment, but it THROWS on
   * failure instead of returning []. Used by verifyContainerClosed, where an
   * empty list must mean "genuinely no longer open" and never "the read failed".
   */
  async function fetchOpenOutboundContainersStrict(shipmentHeaderId) {
    const data = await apiGet(
      `shipment/shipment-container` +
      `&shipment_header_id=${shipmentHeaderId}` +
      `&status_id=5` +
      `&to_container=1` +
      `&per-page=10&page=1`
    );
    return Array.isArray(data) ? data : (data?.items || []);
  }

  /**
   * v3.4.0 — did close-to-container actually close the container?
   *
   * Canary7 returns HTTP 500 for two very different things:
   *   (a) the container closed and a POST-close side effect failed
   *       (print routing, label generation) — safe to carry on; and
   *   (b) the close itself blew up server-side (SQL/integrity constraint on the
   *       inventory move) — the container is still OPEN and nothing moved.
   *
   * The message alone cannot be trusted, so re-read the shipment's open
   * containers and look for ours.
   *
   * @returns {Promise<boolean|null>} true = closed, false = still open,
   *          null = could not verify.
   */
  async function verifyContainerClosed(containerId, shipmentHeaderId) {
    if (!containerId || !shipmentHeaderId) return null;
    try {
      const open = await fetchOpenOutboundContainersStrict(shipmentHeaderId);
      if (!Array.isArray(open)) return null;
      // NETLOG nl.5: C7 ignores the status_id=5 filter and returns closed rows too
      // (seen live 10 Nov: closed SIBP box came back with status_id 9). Only status 5 is open.
      return !open.some(c => Number(c.id) === Number(containerId) && Number(c.status_id) === 5);
    } catch (err) {
      console.warn('[MalpaPack] Close verification read failed:', err.message);
      return null;
    }
  }

  /**
   * Server-side exception signatures. These NEVER come from post-close print
   * routing — they mean the close transaction itself failed. Used only as the
   * fallback when verifyContainerClosed could not reach the API.
   */
  const CLOSE_HARD_FAIL_SIGNATURES = [
    'sqlstate',
    'integrity constraint',
    'foreign key',
    'the sql being executed was',
    'cannot delete or update a parent row',
    'cannot add or update a child row',
    'call to a member function',
    'syntax error',
    'deadlock',
  ];

  function looksLikeHardCloseFailure(msg) {
    const m = String(msg || '').toLowerCase();
    return CLOSE_HARD_FAIL_SIGNATURES.some(sig => m.includes(sig));
  }

  async function deleteAbandonedContainer(containerId) {
    try {
      await apiDelete(`shipment/shipment-container/delete&id=${containerId}`);
    } catch (err) {
      console.warn('[MalpaPack] Could not delete abandoned container:', containerId, err.message);
    }
  }

  /**
   * Delete EMPTY closed (status 7) outbound containers for a shipment at tote
   * load. An abandoned mid-shipment session leaves closed containers holding a
   * weight but no children (partial units are never moved). When the operator
   * reloads the tote, scan state is gone and those units get re-verified — so
   * every empty closed container's weight would be declared twice. Deleting
   * them at load self-heals the shipment: total declared weight stays exact
   * no matter how many times a session is abandoned.
   *
   * Never touches: open containers (5), consigned containers (9 — label
   * already exists), containers with children, or other shipments' containers
   * (the detail endpoint returns the whole consignment group — filter hard).
   */
  async function cleanupEmptyClosedContainers(shipmentHeaderId) {
    try {
      const listData = await apiGet(
        `shipment/shipment-container` +
        `&shipment_header_id=${shipmentHeaderId}` +
        `&status_id=7` +
        `&to_container=1` +
        `&per-page=20&page=1`
      );
      const closed = (Array.isArray(listData) ? listData : (listData?.items || []))
        .filter(c => c.status_id === 7 && c.to_container === 1 && c.shipment_header_id === shipmentHeaderId);
      if (!closed.length) return;

      const removed = [];
      for (const c of closed) {
        try {
          // Detail fetch to check emptiness. CRITICAL: this endpoint returns
          // every container in the consignment group — match id AND shipment.
          const detail = await apiGet(
            `shipment/shipment-container` +
            `&id=${c.id}` +
            `&expand=shipmentDetailChildren`
          );
          const arr = Array.isArray(detail) ? detail : [detail];
          const me = arr.find(d =>
            d && d.id === c.id && d.shipment_header_id === shipmentHeaderId
          );
          if (!me) continue; // can't confirm — leave it alone
          if ((me.shipmentDetailChildren || []).length > 0) continue; // has real contents

          await apiDelete(`shipment/shipment-container/delete&id=${c.id}`);
          removed.push(c.container_no);
        } catch (err) {
          console.warn(`[MalpaPack] Could not clean up empty container ${c.container_no}:`, err.message);
          EventLog.err(`⚠ Empty closed container ${c.container_no} could not be removed — check before consigning.`);
        }
      }

      if (removed.length) {
        // Verify they are actually gone — a silent delete failure would cause
        // a duplicate container at consign.
        const verify = await apiGet(
          `shipment/shipment-container` +
          `&shipment_header_id=${shipmentHeaderId}` +
          `&status_id=7&to_container=1&per-page=20&page=1`
        );
        const still = (Array.isArray(verify) ? verify : (verify?.items || []))
          .filter(c => removed.includes(c.container_no))
          .map(c => c.container_no);
        const gone = removed.filter(no => !still.includes(no));
        if (gone.length) {
          EventLog.ok(`Removed ${gone.length} empty container(s) from a previous session: ${gone.join(', ')} — repack those items.`);
          setStatus(`♻ Removed ${gone.length} empty container(s) from a previous session — repack those items.`, 'ok');
        }
        for (const no of still) {
          EventLog.err(`⚠ Container ${no} reported deleted but still exists — check before consigning.`);
        }
      }
    } catch (err) {
      console.warn('[MalpaPack] Empty-container cleanup failed:', err.message);
    }
  }

  /**
   * If an outbound container was created but never closed, delete it.
   * Only deletes containers in phase PACKING or CHOOSE_BOX — not CLOSING or COMPLETE.
   */
  function maybeDeleteAbandonedContainer() {
    const c = Session.outboundContainer;
    const phase = Session.phase;
    if (!c?.id) return;
    // v5.0.0 (SG) — never try to delete a box that holds stock (SBDC#71868).
    if (typeof SG !== 'undefined' && SG && SG.units() > 0) return;
    // Only abandon if we were mid-pack and never closed
    if (phase === 'PACKING' || phase === 'CHOOSE_BOX') {
      deleteAbandonedContainer(c.id);
    }
  }

  function enqueueVerification(track) {
    if (!Workflow.logVerification()) return;
    const p = Workflow.verificationParams(track);
    Q.enqueue({
      key: `verify-${track.child.id}`,
      fn: () => apiGet(
        `configuration/item/process-log-item-verification` +
        `&item_code=${encodeURIComponent(p.item_code)}` +
        `&reference=${p.reference}&company_id=${p.company_id}` +
        `&item_code_use=Yes&screen=Packing&status=success`
      ),
      // Verification is best-effort; don't rollback on failure
      onFailure: (err) => console.warn('[MalpaPack] Verification log failed:', err.message),
    });
  }

  function enqueueMoveIntoContainer(track, onFailure) {
    if (EP.deferMove(track, onFailure)) return; // NETLOG nl.7: box still being created
    const c    = Session.outboundContainer;
    const loc  = Session.packLocationId;
    if (!c || !loc) return;
    // Use the real C7 child ID — local-only placeholders have _realChildId set
    const childId = track.child?._realChildId || track.child.id;
    if (track.child?._localOnly && !track.child?._realChildId) {
      // No real ID available — skip the API call entirely
      track._apiOk = true;
      updateCloseButtonReady();
      return;
    }
    const t0 = perfNow();
    track._moveQueued = true;
    track._apiOk = false;
    updateCloseButtonReady();
    Q.enqueue({
      key: `move-${childId}`,
      fn: () => apiGet(
        `shipment/shipment-container/move-into-container-v2` +
        `&shipment_detail_child_id=${childId}` +
        `&container_id=${c.id}` +
        `&into_location=${loc}` +
        `&custom_field_1=null&custom_field_2=null` +
        `&profile_id=${Session.profileId}`
      ),
      onSuccess: () => {
        track._apiOk = true;
        track._moveQueued = false;
        perfMark('move-into-container confirmed', t0, `child ${childId}`);
        updateCloseButtonReady();
      },
      onFailure: (err) => {
        track._moveQueued = false;
        perfMark('move-into-container failed', t0, `child ${childId}: ${err.message}`);
        // If C7 says completePacking() on null, the child ID is stale — it was
        // already split by a prior session or MIBP wave. Retrying the same ID
        // will never work. Refresh GPC to get the current child IDs instead.
        if (err.message && err.message.includes('completePacking')) {
          console.warn(`[MalpaPack] Stale child ${childId} — refreshing GPC to find replacement children.`);
          EventLog.err(`Child ${childId} was already split — refreshing shipment data…`);
          _refreshGPCAfterStaleChild(childId);
          return; // do not call onFailure — we're recovering
        }
        updateCloseButtonReady();
        onFailure && onFailure(err);
      },
    });
  }

  /**
   * Called when move-into-container returns completePacking() on null —
   * meaning the child was already split by a prior wave/session.
   * Re-fetches GPC to get the current children and moves those instead.
   */
  async function _refreshGPCAfterStaleChild(staleChildId) {
    try {
      const containerNo = ShipmentCache.sourceContainerNo;
      if (!containerNo || !Session.profileId) return;
      const data = await fetchPackContainer(containerNo, Session.profileId);
      const containers = Array.isArray(data) ? data : [data];
      // Rebuild ShipmentCache with fresh data — preserves already-scanned tracks
      const freshItems = {};
      for (const container of containers) {
        for (const child of container.shipmentDetailChildren || []) {
          if (!freshItems[child.id]) {
            // Carry over scanned state if we already had this child
            const existing = ShipmentCache.items[child.id];
            const track = new ItemTrack(child, container);
            if (existing) {
              track.scanned  = existing.scanned;
              track.done     = existing.done;
              track._apiOk   = existing._apiOk;
            }
            freshItems[child.id] = track;
          }
        }
      }
      ShipmentCache.items = freshItems;
      renderItems(R.rhFil?.value || '');
      updateProgress();
      updateDetailCounter();
      updateCloseButtonReady();
      EventLog.ok('Shipment data refreshed — stale children replaced. Rescan if needed.');
      setStatus('Shipment refreshed — check items and rescan if any show 0/N.', 'warn');
    } catch (err) {
      console.warn('[MalpaPack] GPC refresh after stale child failed:', err.message);
      EventLog.err(`Could not refresh shipment data: ${err.message}`);
    }
  }

  async function closeContainer(weight, length, width, height) {
    const t0 = perfNow();
    const c   = Session.outboundContainer;
    const loc = Workflow.closeLocationId();
    const url = API_BASE +
      `shipment/shipment-container/close-to-container` +
      `&close_to_location_id=${loc}` +
      `&container_id=${c.id}` +
      `&profile_id=${Session.profileId}` +
      `&weight=${weight}&length=${length}&width=${width}&height=${height}` +
      `&expand=shipmentHeader`;

    let res = await fetch(url, { method: 'GET', headers: mkHeaders() });
    let body = await res.json().catch(() => ({}));
    // v5.0.0 (JR) — same self-heal as apiGet, for the close.
    if (!res.ok && typeof JR !== 'undefined' && JR && JR.matches('close-to-container', body) && await JR.reclaim('close')) {
      res = await fetch(url, { method: 'GET', headers: mkHeaders() });
      body = await res.json().catch(() => ({}));
    }

    if (res.status === 401) throw new Error('Session expired — please log in again.');

    if (!res.ok) {
      // Log the full error body so it appears in DevTools for diagnosis
      console.warn('[MalpaPack] close-to-container non-200:', res.status, JSON.stringify(body));

      // v3.4.0 — a 500 from close-to-container is NOT automatically soft.
      //
      // Until 3.3.86 every 500 was swallowed and a fake `status_id: 7` was
      // returned. That was right for post-close print-routing failures and
      // catastrophically wrong for the other case: when C7 fails to tear down
      // the source inventory row it answers
      //   "SQLSTATE[23000] ... Cannot delete or update a parent row ...
      //    DELETE FROM inventory where id = ..."
      // The container is still OPEN, the stock never moved and the last item
      // un-verifies — but the script believed the close, saw items remaining
      // and called onNewContainer(). Every retry minted another container:
      // the 40-container shipments.
      //
      // So: re-read the shipment's open containers and let C7 tell us.
      if (res.status === 500) {
        const msg = body.message || `Server error ${res.status}`;
        const shipmentHeaderId = ShipmentCache.shipmentHeader?.id;
        const closed = await verifyContainerClosed(c.id, shipmentHeaderId);

        // Confirmed still open — the close did not happen.
        // Confirmed-unreadable + an exception signature — treat as failed too.
        if (closed === false || (closed === null && looksLikeHardCloseFailure(msg))) {
          perfMark('close-to-container hard-500', t0, msg);
          const e = new Error(msg);
          e._closeDidNotHappen = true;
          e._containerNo = c.container_no;
          throw e;
        }

        // Container is gone from the open list (or unverifiable with a benign
        // message) — the close committed and a post-close side effect failed.
        perfMark('close-to-container soft-500', t0, msg);
        return {
          id:             c.id,
          container_no:   c.container_no,
          status_id:      7,
          consignment_id: ShipmentCache.shipmentHeader?.consignment_id,
          _softError:     msg,   // surfaced as a UI warning, not a hard stop
          _unverified:    closed === null,
        };
      }

      perfMark('close-to-container failed', t0, body.message || `API error ${res.status}`);
      throw new Error(body.message || `API error ${res.status}`);
    }

    perfMark('close-to-container', t0, `container ${c?.container_no || c?.id || ''}`);
    return body;
  }


  async function createConsignmentPieces(consignmentId) {
    const cpId = Workflow.consigningProfileId();
    if (!cpId) return null;
    return apiPost(
      `shipment/shipment-container/create-consignment-pieces` +
      `&consignment_id=${consignmentId}` +
      `&additional_label=0` +
      `&profile_id=${cpId}` +
      `&piece_creation_method=1`,
      {}
    );
  }

  // Container status 7. Canary7's own status table calls this "Consigning
  // Pending"; the packing side of this file calls the same id "closed". Same
  // state, two vocabularies — the container is shut and waiting for a label.
  const CONSIGNING_PENDING_STATUS_ID = 7;

  async function fetchConsigningContainer(containerNo) {
    return apiGet(
      `shipment/shipment-container/get-consigning-container` +
      // shipmentHeader is what gives the errored row a real shipment number
      // (PORTAL-B4-093428) instead of the container number. Confirmed accepted
      // against staging 10 Sep — worth knowing that Canary7 answers 403, not
      // 400, for an expand it does not support, so do not add to this list
      // speculatively.
      `&expand=status,stagingDock,consignment,containerType,shipmentHeader` +
      `&container_no=${encodeURIComponent(containerNo)}` +
      `&initiation_method_id=1&item_code=null`
    );
  }

  /**
   * A container that will not load for PACKING may simply be past packing.
   *
   * Consigning Pending sits two steps after Pack Pending, so there is nothing
   * left to pack — the box is shut and waiting for a label. Rather than telling
   * the operator the tote will not load, finish the job: consign it and print.
   *
   * Deliberately NOT prompted (Zaynne, 10 Sep). The trigger is the server's own
   * status rather than the AC prefix, which is what makes that safe: a
   * container mid-packing is not at status 7, so a mis-scan during packing
   * still just fails to load exactly as it does today.
   *
   * The status check is a WHITELIST. Only 7 consigns. Already-consigned (9),
   * still-open (5) and any status Canary7 adds later all fall through to a
   * refusal that names the state, rather than being enumerated and guessed at.
   *
   * @returns {boolean} true if this handled the scan — including a refusal, so
   *   the caller does not also report a packing error for the same scan.
   */
  async function tryConsignPendingContainer(containerNo, t0 = perfNow()) {
    let row = null;
    try {
      const data = await fetchConsigningContainer(containerNo);
      const arr  = Array.isArray(data) ? data : (data ? [data] : []);
      row = arr[0] || null;
    } catch (_) {
      return false; // not a consigning container — let the packing error stand
    }
    if (!row) return false;

    // 5.3.0 — every refusal below used to end in setStatus + EventLog only, both
    // invisible since 5.1.4: the packer was left on a blank "No Container Loaded".
    const refuse = (title, text) => {
      try { JT.showConsignRefusal(containerNo, title, text); } catch (_) {}
      return true;
    };

    // 5.3.0 — a SOURCE tote (to_container not 1) that failed GPC is a packing
    // problem (wrong profile, someone else's job…), not a consigning one. Let
    // JT.handleLoadFailure decide instead of claiming "not consigning it".
    if (Number(row.to_container) !== 1 && Number(row.status_id) !== CONSIGNING_PENDING_STATUS_ID) {
      try { if (typeof __NL !== 'undefined' && __NL) __NL.event('jt_consign_check_source_tote', { containerNo, status: row.status_id }); } catch (_) {}
      return false;
    }

    if (Number(row.status_id) !== CONSIGNING_PENDING_STATUS_ID) {
      const what = row.status?.description || `status ${row.status_id}`;
      setStatus(`${containerNo} is at "${what}" — not consigning it.`, 'warn');
      EventLog.err(`${containerNo} not consigned — status is "${what}", not Consigning Pending.`);
      beep('err');
      return refuse('Box not ready to consign', `Box <b>${esc5(containerNo)}</b> is at <b>${esc5(what)}</b>, not Consigning Pending. Nothing was done. Tell a supervisor if this box should be finished.`);
    }

    if (Number(row.to_container) !== 1) {
      setStatus(`${containerNo} is not an outbound container — not consigning it.`, 'warn');
      EventLog.err(`${containerNo} not consigned — to_container is not 1.`);
      beep('err');
      return refuse('Not a box', `<b>${esc5(containerNo)}</b> is not an outbound box, so it can't be consigned. Tell a supervisor.`);
    }

    const consignmentId = row.consignment_id || row.consignment?.id || null;
    if (!consignmentId) {
      setStatus(`${containerNo} is ready to consign but has no consignment attached.`, 'err');
      EventLog.err(`${containerNo} is Consigning Pending with no consignment_id — tell a supervisor.`);
      beep('err');
      return refuse('No consignment', `Box <b>${esc5(containerNo)}</b> is ready to consign but has no consignment attached. <b>Tell a supervisor.</b>`);
    }

    // consigningProfileId() is null on SIBP (pre-consigned) and on any profile
    // with none configured. createConsignmentPieces returns null and does
    // nothing at all in that case — the operator would scan and get silence,
    // which is the worst outcome available. Say why instead.
    const cpId = Workflow.consigningProfileId();
    if (!cpId) {
      setStatus(`${containerNo} is ready to consign, but ${Session.profile?.name || 'this profile'} has no consigning profile.`, 'err');
      EventLog.err(`Cannot consign ${containerNo} — no consigning_profile_id on ${Session.profile?.name || 'this profile'}.`);
      beep('err');
      return refuse('Profile can\'t consign', `Box <b>${esc5(containerNo)}</b> is ready to consign, but <b>${esc5(Session.profile?.name || 'this profile')}</b> has no consigning profile. Change profile, or tell a supervisor.`);
    }

    // Falls back to the container number if the expand ever stops coming back,
    // so the errored row stays identifiable rather than becoming an em dash.
    const shipNo = row.shipmentHeader?.shipment_number || containerNo;

    setStatus(`${containerNo} is already packed — consigning…`, 'loading');
    EventLog.ok(`${containerNo} is Consigning Pending — skipping the packing steps.`);

    try {
      const body = await createConsignmentPieces(consignmentId);
      _lastConsignmentId = consignmentId;
      if (R.reprintBtn) {
        R.reprintBtn.disabled = false;
        R.reprintBtn.title = `Reprint label for consignment ${consignmentId}`;
      }
      const tracking = normalizePiecesResponse(body)
        .map(p => p.tracking_number || p.carrier_piece_number)
        .filter(Boolean)
        .join(', ');
      const desk = row.stagingDock?.location_code || Session.packLocationCode || 'your desk';
      setStatus(`✅ ${containerNo} consigned${tracking ? ` — ${tracking}` : ''}. Label printing at ${desk}.`, 'ok');
      EventLog.ok(`Consigned ${containerNo} (consignment ${consignmentId})${tracking ? ` — ${tracking}` : ''}.`);
      beep('ok');
      perfMark('consign-only path', t0, containerNo);
      return true;
    } catch (err) {
      // Same annotation the post-close consign uses, so the operator sees the
      // carrier's actual complaint rather than a generic failure.
      const e = annotateConsignError(err);

      // v3.6.0 fix — route through the SAME failure machinery as the post-close
      // consign. The first cut of this path handled its own failure with a
      // status line and nothing else, which meant a consign failure here
      // produced no errored-shipment record, no handoff to Jamieson, no banner
      // and no print choice — and because the skip list keys off a row that was
      // never written, the operator could load the same tote straight back.
      // A shipment that fails to consign is broken in exactly the way the
      // handoff exists for (code 1073 is a bad address), so it takes the same
      // road as every other consign failure.
      //
      // get-consigning-container returns job_id: null. No lookup here —
      // handOffErroredShipment resolves it from the container for every path,
      // so doing it twice would just cost an extra read.
      const jobId = row.job_id || null;

      _onConsignFailure(e, {
        shipNo,
        consId: consignmentId,
        shipmentHeaderId: row.shipment_header_id || null,
        jobId,
        packDesk: row.stagingDock?.location_code || Session.packLocationCode || null,
        containerNo,
        // Nothing was packed in this session — there is no source tote in hand,
        // and inventing one would put a wrong bin on the error sheet.
        sourceTote: null,
        // v3.7.2 — error log. THIS PATH NEVER LOADS ShipmentCache: the
        // container is already packed, so there is no GPC call and no
        // close-time capture to thread through. Everything must come off the
        // get-consigning-container row instead.
        //
        // company_code, ship_to, carrier and carrier_service are null here
        // because that endpoint's expand does not return them, and
        // api-traps.md warns that C7 answers 403 (not 400) for an expand it
        // does not support — so widening the list needs a live probe, not a
        // guess. Until then these are genuinely unavailable on this path.
        state: {
          company_code:    null,
          shipment_number: row.shipmentHeader?.shipment_number || null,
          ship_to:         null,
          carrier:         null,
          carrier_service: null,
          picker:          PickerByTote.get(containerNo),
          container: {
            number: row.container_no || containerNo || null,
            type:   row.containerType?.name || null,
            status: (row.status && typeof row.status === 'object')
                      ? (row.status.name ?? row.status.id ?? null)
                      : (row.status ?? null),
            weight: row.weight ?? null,
            length: row.length ?? null,
            width:  row.width  ?? null,
            height: row.height ?? null,
          },
        },
      });
      return true;
    }
  }

  async function setCarrierPieceNo(consignmentId, containerNo = undefined) {
    const containerParam = containerNo
      ? encodeURIComponent(containerNo)
      : 'undefined';
    return apiGet(
      `shipment/consignment-piece/set-carrier-piece-no` +
      `&container_no=${containerParam}&piece_number=` +
      `&consignment_id=${consignmentId}` +
      `&do_not_associate_container=1&do_not_verify_pieces=1`
    );
  }

  function associatePreConsignedSibpPiece(consignmentId, closeResp = {}) {
    if (!Workflow.isSIBP() || !consignmentId) return Promise.resolve();
    const containerNo = Session.outboundContainer?.container_no || closeResp?.container_no || '';
    if (!containerNo) return Promise.resolve();

    return setCarrierPieceNo(consignmentId, containerNo)
      .then(body => {
        _lastConsignmentId = consignmentId;
        if (R.reprintBtn) {
          R.reprintBtn.disabled = false;
          R.reprintBtn.title = `Reprint label for consignment ${consignmentId}`;
        }
        const tracking = normalizePiecesResponse(body)
          .map(p => p.tracking_number || p.carrier_piece_number)
          .filter(Boolean)
          .join(', ');
        console.log('[MalpaPack] SIBP pre-consigned carrier piece associated', tracking || consignmentId);
      })
      .catch(err => {
        // v3.3.84: surface the server's ACTUAL error, same as the standard consign
        // path — don't bury a specific carrier error under unrelated guesses.
        throw annotateConsignError(err);
      });
  }

  function normalizePiecesResponse(body) {
    if (!body) return [];
    if (Array.isArray(body)) return body;
    if (Array.isArray(body.items)) return body.items;
    if (Array.isArray(body.consignmentPieces)) return body.consignmentPieces;
    return [body];
  }

  /**
   * Validate shipment data before attempting to consign.
   * Returns an array of warning strings — empty means all clear.
   * These checks mirror the validations C7 performs server-side, surfacing
   * them to the operator before the consign call so they know what to fix.
   */
  function preConsignValidation() {
    const warnings = [];
    const sh  = ShipmentCache.shipmentHeader || {};
    const addr = sh.address || {};

    // Phone number
    const phone = String(addr.ship_to_phone_num || '').trim();
    if (!phone) warnings.push('No phone number on shipment address');

    // Email address
    const email = String(addr.ship_to_email_address || '').trim();
    if (!email) warnings.push('No email address on shipment address');

    // Shipment weight
    const weight = parseFloat(sh.total_net_weight || 0);
    if (!weight) warnings.push('Shipment total net weight is zero or missing');

    return warnings;
  }

  // v3.3.84: build the fullest human-readable error from a C7 API failure. C7 can
  // return a generic top-level message ("No Print Route") while the real carrier /
  // validation reason sits in a nested field (code / cause / errors / data). We
  // surface all of it so the operator sees the ACTUAL failure, not a downstream
  // symptom. Falls back to err.message when there is nothing richer.
  function consignErrorDetail(err) {
    const b = err && err._body;
    if (!b || typeof b !== 'object') return (err && err.message) || 'Unknown error';
    const parts = [];
    if (b.message) parts.push(String(b.message));
    const nested = b.cause || b.detail || b.errors || b.error || b.data;
    if (nested != null) {
      const s = typeof nested === 'string' ? nested : JSON.stringify(nested);
      if (s && s !== '{}' && s !== '[]' && !parts.some(p => p.includes(s))) parts.push(s);
    }
    if (b.code != null && !parts.some(p => p.includes(String(b.code)))) parts.push(`(code ${b.code})`);
    const out = (parts.length ? parts.join(' — ') : ((err && err.message) || 'Unknown error'))
      .replace(/\s+/g, ' ').trim();
    return out.length > 500 ? out.slice(0, 497) + '…' : out;
  }

  // v3.3.84: only C7's genuinely non-specific failures warrant the phone/email/
  // weight heuristics. A specific carrier error must never be buried under guesses.
  function isVagueConsignError(msg) {
    const m = String(msg || '').toLowerCase().trim();
    return !m
      || m === 'no print route'
      || /^api error \d+/.test(m)
      || /^server error \d+/.test(m);
  }

  // v3.3.84: turn a raw consign failure into the operator-facing Error — real
  // server detail first, phone/email/weight hints only when the server was vague.
  // Also logs the raw error body to the console for DevTools diagnosis.
  function annotateConsignError(err) {
    if (err && err._body) {
      try { console.warn('[MalpaPack] consign error body:', JSON.stringify(err._body)); } catch (_) {}
    }
    const detail = consignErrorDetail(err);
    // v3.3.86: breadcrumb so consign failures are findable in an OpenReplay session
    // (console line + custom event) even when C7's tracker isn't capturing the fetch
    // itself. gm_xhr:false — this goes through page fetch, unlike the two GM calls.
    orBreadcrumb('consign_error', { status: (err && err._status) || 0, detail, gm_xhr: false });
    // v3.7.0 — carry the raw context onto the new Error. Without this the
    // consign path receives a message and nothing else, and the error log
    // cannot record status, code or URL for the failure that matters most.
    const carry = (e) => {
      if (err) {
        e._body   = err._body;
        e._status = err._status;
        e._url    = err._url;
        e._method = err._method;
      }
      return e;
    };

    if (isVagueConsignError(detail)) {
      const warnings = preConsignValidation();
      if (warnings.length) {
        return carry(new Error(`${detail} — possible cause: ${warnings.join(' | ')}`));
      }
    }
    return carry(new Error(detail));
  }

  // The carrier rejects a consignment when any parcel on it has no weight.
  // In practice that parcel is the SOURCE PICKING TOTE: the pick creates a
  // container row against the shipment carrying the same consignment_id, and
  // once packing moves the units into the outbound satchel that row is left
  // behind — empty, no weight, still on the consignment. Canary7 counts it
  // (`no_of_containers: 2`, `container_type: "Multiple"`) and Australia Post
  // refuses the lot.
  //
  // Confirmed on shipment 20614 / header 778063 (22 Sep): tote G512, class 3,
  // to_container null, weight null, zero children, consignment_id 1306689 —
  // alongside satchel AC000000766930 at 0.346kg holding both units.
  //
  // cleanupEmptyClosedContainers cannot help: it only considers status 7 AND
  // to_container 1, and this row is status 5 with to_container null.
  const EMPTY_PARCEL_ERROR_RE = /parcels?\s+must\s+have\s+a\s+weight/i;

  /**
   * Delete every container on a shipment that holds nothing.
   *
   * Emptiness is the only test — status is deliberately NOT considered
   * (Zaynne, 22 Sep): a container with no children is not a parcel whatever
   * Canary7 thinks its status is.
   *
   * @returns {string[]} container numbers actually removed, VERIFIED gone.
   *   Empty array means "changed nothing" — so the caller must not retry and
   *   must report the original failure.
   */
  async function deleteEmptyContainersForShipment(shipmentHeaderId) {
    if (!shipmentHeaderId) return [];
    const list = () => apiGet(
      `shipment/shipment-container` +
      `&shipment_header_id=${shipmentHeaderId}` +
      `&expand=shipmentDetailChildren` +
      `&per-page=50&page=1`
    );
    const rowsOf = (d) => (Array.isArray(d) ? d : (d?.items || []))
      .filter(c => c && c.shipment_header_id === shipmentHeaderId);

    const removed = [];
    try {
      const rows   = rowsOf(await list());
      const empty  = rows.filter(c => (c.shipmentDetailChildren || []).length === 0);
      const filled = rows.filter(c => (c.shipmentDetailChildren || []).length > 0);
      if (!empty.length) return [];

      // Never strip a shipment of every container. If nothing holds stock then
      // something is wrong upstream and deleting is not the answer.
      if (!filled.length) {
        EventLog.err('Every container on this shipment is empty — not deleting any.');
        return [];
      }

      for (const c of empty) {
        try {
          await apiDelete(`shipment/shipment-container/delete&id=${c.id}`);
          removed.push(c.container_no || String(c.id));
        } catch (e) {
          // FK violations are common here — see the SQLSTATE[23000] rows in the
          // error log. Fail soft; the caller reports the original consign error.
          EventLog.err(`Could not remove empty container ${c.container_no}: ${e.message}`);
        }
      }
      if (!removed.length) return [];

      // VERIFY. A Canary7 200 means the request was accepted, never that the
      // thing happened — this codebase has been caught by that three times.
      // Retrying a consign on the strength of a delete that did not land would
      // just produce the same failure with an extra call in front of it.
      const after = rowsOf(await list()).map(c => c.container_no);
      const survived = removed.filter(no => after.includes(no));
      if (survived.length) {
        EventLog.err(`Still on the shipment after delete: ${survived.join(', ')} — not retrying.`);
        return [];
      }

      EventLog.ok(`Removed empty container(s) from the shipment: ${removed.join(', ')}.`);
      orBreadcrumb('empty_container_removed', { count: removed.length, containers: removed.join(',') });
      return removed;
    } catch (err) {
      EventLog.err(`Empty-container cleanup failed: ${err.message}`);
      return [];
    }
  }

  function startPostCloseConsigning(consignmentId, closeResp = {}) {
    // SIBP is pre-consigned. Do not create pieces and do not call
    // set-carrier-piece-no here; live tests returned C7 500s for that endpoint.
    // NETLOG nl.4: with print-first the profile no longer prints on close, so a
    // normal (fallback) close must reprint the label itself.
    if (Workflow.isSIBP()) return PF.eligible() ? PF.classicReprint(consignmentId, closeResp) : Promise.resolve();
    if (!Workflow.continueToConsigning() || !consignmentId) return Promise.resolve();

    const cpId = Workflow.consigningProfileId();
    if (!cpId) return Promise.resolve();

    const containerNo = Session.outboundContainer?.container_no || closeResp?.container_no || '';

    // NOTE: errors are NOT caught here — they propagate to the caller so the
    // UI can surface them to the operator and stay on the packing screen.
    // Store the consignment ID upfront so the reprint button works even if
    // create-consignment-pieces fails — the consignment exists in C7 regardless.
    _lastConsignmentId = consignmentId;
    if (R.reprintBtn) {
      R.reprintBtn.disabled = false;
      R.reprintBtn.title = `Reprint label for consignment ${consignmentId}`;
    }
    const shipmentHeaderId = ShipmentCache.shipmentHeader?.id || closeResp?.shipment_header_id || null; // NETLOG nl.9

    const releaseQueue = _consignRelease; _consignRelease = null; // NETLOG nl.9
    const runChain = () => createConsignmentPieces(consignmentId)
      .then(() => { if (releaseQueue) releaseQueue(); return _enqueueScp(() => setCarrierPieceNo(consignmentId, containerNo)); })
      .then(body => {
        const tracking = normalizePiecesResponse(body)
          .map(p => p.tracking_number || p.carrier_piece_number)
          .filter(Boolean)
          .join(', ');
        if (tracking) console.log('[MalpaPack] Tracking number assigned:', tracking);
      });

    return runChain().catch(async (err) => {
      const msg = String(err?.message || err?._body?.message || '');

      // v3.7.1 — ONE automatic recovery, and only for the weightless-parcel
      // rejection. This is the manual fix the floor already performs — delete
      // the empty container, consign again — so it is automating a known-good
      // procedure rather than guessing at a new one.
      //
      // Nothing is reported while this is working: a recovery that succeeds is
      // not an error the operator or the error log needs to hear about
      // (Zaynne, 22 Sep). Only a failed RETRY throws.
      if (EMPTY_PARCEL_ERROR_RE.test(msg)) {
        EventLog.err('Carrier refused — a parcel on this shipment has no weight. Removing empty containers and retrying.');
        const removed = await deleteEmptyContainersForShipment(shipmentHeaderId);
        if (removed.length) {
          try {
            await runChain();
            EventLog.ok(`Consigned after removing ${removed.join(', ')}.`);
            orBreadcrumb('consign_recovered', { containers: removed.join(','), after: 'empty_parcel' });
            return;
          } catch (retryErr) {
            // The retry is the one that gets reported. If this still fails the
            // empty container was not the cause, and the real error is here.
            throw annotateConsignError(retryErr);
          }
        }
        // Nothing was removed — fall through and report the original failure
        // rather than a misleading one about the cleanup.
      }

      // v3.3.84: surface the server's ACTUAL error (nested carrier detail and
      // all), and only fall back to the phone/email/weight heuristics when C7's
      // message is genuinely vague — never bury a specific carrier error.
      throw annotateConsignError(err);
    });
  }

  /** Track the last successfully consigned consignment_id for reprint */
  let _lastConsignmentId = null;

  // ── v3.3.80: CONSIGN FIFO ──────────────────────────────────────────────────
  // Packing may overlap the previous shipment's consign chain, but consign
  // chains themselves must NEVER run concurrently: C7 handles concurrent
  // consignments fine, yet the printer gives no ordering guarantee — two boxes
  // on the bench with out-of-order labels risks wrong-label-on-box. All
  // create-consignment-pieces / set-carrier-piece-no chains queue here FIFO.
  // A failed chain keeps the queue alive (failure is surfaced separately).
  let _consignChain = Promise.resolve();
  // NETLOG nl.9: the queue moves on when this order's label call returns (its label is
  // already with PrintNode), not when its set-carrier-piece-no finishes.
  let _consignRelease = null;
  let _consignActive = 0;   // 5.1.0 — consign chains queued or running (unassign guard)
  function _enqueueConsign(fn) {
    let release; const released = new Promise(r => { release = r; });
    _consignActive++;
    const run = _consignChain.then(() => { _consignRelease = release; return fn(); });
    run.then(() => { _consignActive--; }, () => { _consignActive--; });
    _consignChain = Promise.race([run.catch(() => {}), released]);
    return run;
  }
  let _scpChain = Promise.resolve();   // set-carrier-piece-no calls stay one at a time
  function _enqueueScp(fn) { const run = _scpChain.then(() => fn()); _scpChain = run.catch(() => {}); return run; }

  // v3.3.80: generation counter — increments every time a new shipment loads.
  // Async consign-failure handlers capture the generation at close time and
  // must not touch phase/scan-lock UI if a newer shipment is already active
  // (they still surface the error via badge/log/beep/reprint).
  let _shipmentGen = 0;
  /** Track the job_id for the currently loaded (or blocked) container */
  let _currentJobId = null;

  async function reprintLabel(consignmentId) {
    return apiGet(`shipment/consignment/reprint&consignment_id=${consignmentId}`);
  }

  /**
   * Canary7 answers these with HTTP 200 and the real outcome in the BODY:
   *   {"code":200,"status":"success"}
   * confirmed in a HAR of the Canary7 UI's own assign flow (11 Sep).
   *
   * So `res.ok` proves the request was accepted, NOT that the job moved. This
   * file has now been caught by that shape three times — the close-to-container
   * 500s, APITemplate answering 200 with status:'error', and this. Here it meant
   * the banner told an operator "Allocated to Jamieson Jensen" while the job sat
   * untouched with `user_id` still set to them (PORTAL-B4-093428987, job
   * 1646985). A handoff that lies is worse than one that fails, because nobody
   * goes looking.
   *
   * Throws on anything that is not an explicit success, so the existing
   * 'unassigned' / 'failed' handoff states do their job and the banner stays
   * honest.
   */
  function assertJobCallSucceeded(body, what) {
    const status = String(body?.status ?? '').toLowerCase();
    const code   = Number(body?.code ?? 0);
    // Canary7 signals success in more than one shape. Both are real:
    //   {"code":200,"status":"success"}  — assign/unassign, per the HAR
    //   {"status":200}                   — e.g. shipment-detail delete
    // So accept an explicit success string, or a 200 in either field. Anything
    // else — 'error', a 4xx code, an empty body — is a failure, which is the
    // whole point: a refused assign arrives as HTTP 200.
    if (status === 'success' || code === 200 || Number(status) === 200) return body;
    const why = body?.message || body?.error || status || 'no status in the response';
    throw new Error(`${what} did not take — ${why}`);
  }

  /**
   * Find the job that actually needs handing off, by SHIPMENT not container.
   *
   * v3.6.0 — the bug this exists to fix, from iugb.har (11 Sep):
   *
   *   03:16:52  Canary7 creates job 1647332, type 68 "Consigning", user_id null
   *   03:16:55  the script unassigns and reassigns job 1647114 — the PACKING
   *             job it read from GPC at tote-load — and Canary7 answers
   *             {"code":200,"status":"success"}
   *
   * Both calls succeeded. The banner said "Allocated to Jamieson Jensen". And
   * the consigning job sat unowned until someone assigned it by hand, because
   * nothing had ever looked at it. Reassigning a finished job is a no-op that
   * reports success, which is the worst kind of wrong.
   *
   * `reference_number=<shipment_number>` is the query Canary7's own UI uses to
   * list a shipment's jobs — the container is the wrong handle, because the
   * job that matters is created against the shipment after the close.
   *
   * Only ever returns a job that is **unassigned or already this operator's**.
   * Taking someone else's job would be a quiet theft of their work, and the
   * whole point here is to stop being confidently wrong.
   *
   * ONE attempt by default, no sleeping. The consigning job already exists by
   * the time we look — in the capture it was created at 03:16:52 against an
   * assign at 03:16:55 — and a retry loop here is not free: it sits inside
   * `_handoffInFlight`, so it blocks the banner's buttons and any second
   * handoff for as long as it runs. `attempts` is left adjustable for tests.
   */
  async function findJobToHandOff(shipmentNo, { attempts = 1, delayMs = 0 } = {}) {
    if (!shipmentNo) return null;
    const mine = currentOperatorWmsId();
    for (let i = 0; i < attempts; i++) {
      try {
        const data = await apiGet(
          `job/job&expand=job_type` +
          `&per-page=50&page=1` +
          `&fields=id,job_type_id,user_id,job_no,created_at,job_type.name` +
          `&close=1&reference_number=${encodeURIComponent(shipmentNo)}`
        );
        const rows = Array.isArray(data) ? data : (data?.items || []);
        const candidates = rows
          .filter(j => j && (j.user_id == null || (mine && Number(j.user_id) === mine)))
          .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
        if (candidates.length) return candidates[0];
      } catch (_) { /* try again, or fall through to null */ }
      if (i < attempts - 1) await new Promise(r => setTimeout(r, delayMs));
    }
    return null;
  }

  /**
   * Does this job belong to that shipment?
   *
   * `job_no` is the shipment number, optionally suffixed `##N` for split jobs —
   * e.g. shipment PORTAL-B4-093428987 has job_no PORTAL-B4-093428987##1.
   */
  function jobBelongsToShipment(job, shipmentNo) {
    const no = String(shipmentNo || '').trim();
    const jn = String(job?.job_no || '').trim();
    if (!no || !jn) return false;
    return jn === no || jn.startsWith(`${no}##`);
  }

  /** Unassign a job so the current user can load it */
  async function unassignJob(jobId) {
    return assertJobCallSucceeded(
      await apiGet(`job/job/unassign-job&job_id=${jobId}`),
      `unassign of job ${jobId}`,
    );
  }

  /**
   * Assign a job to a user.
   *
   * CONFIRMED v3.5.0 against a HAR capture of the Canary7 UI's own assign flow:
   *   GET index.php?r=job/job/assign-job&job_id=7000&user_id=196   -> 200
   *   GET index.php?r=job/job/unassign-job&job_id=7000             -> 200
   * Both are GETs despite mutating, which is why they read oddly next to the
   * rest of the API.
   *
   * The handoff unassigns before assigning. Reassigning straight over an
   * existing owner was not exercised in the capture, and unassign-job is
   * cheap and confirmed, so the two-step avoids relying on behaviour nobody
   * has observed.
   */
  async function assignJobToUser(jobId, userId) {
    return assertJobCallSucceeded(
      await apiGet(`job/job/assign-job&job_id=${jobId}&user_id=${userId}`),
      `assign of job ${jobId} to user ${userId}`,
    );
  }

  /**
   * Print the packing-error sheet to the operator's own pack desk.
   *
   * Fire-and-forget by design: a printer that is offline, out of labels or
   * simply not mapped must never block the handoff or the operator. The result
   * is recorded on the persisted row and shown on the banner, so a sheet that
   * did not print is visible rather than silently missing.
   *
   * The workflow does the two steps the Retool app already does:
   *   create-pdf  (template_id + this payload)  ->  download_url
   *   printjobs   (contentType 'pdf_uri', content = download_url)
   * and chooses the printer itself, by NAME, from PrintNode's live printer
   * list (v3.9.0). The id from Canary7 print_routing is sent only as a hint.
   */
  async function printErrorSheet(row) {
    if (!ERROR_SHEET_WORKFLOW_URL || !ERROR_SHEET_WORKFLOW_KEY) {
      ErroredShipments.setPrinted(row.shipmentHeaderId, 'skipped', 'print workflow not configured');
      EventLog.err('Error sheet NOT printed — print workflow not configured in the script.');
      return null;
    }
    if (!row.packDesk) {
      ErroredShipments.setPrinted(row.shipmentHeaderId, 'failed', 'no pack desk known');
      EventLog.err('Error sheet NOT printed — pack desk unknown, cannot pick a printer.');
      return null;
    }

    // v3.9.0 — the PRINTER IS CHOSEN BY NAME IN THE WORKFLOW, not here.
    //
    // The workflow lists PrintNode's live printers and picks the one whose
    // name carries this pack desk (pickPrinter block). That survives a rename:
    // on 17 Sep WPD-04 was renamed "WPD-04 ZD421", Windows issued a new id,
    // and the id Canary7 stored went dead. Only the workflow can see live
    // names — the PrintNode key lives there, never on a bench.
    //
    // Canary7 print-routing is still read, but only as a HINT: its id is the
    // fallback for a desk whose printer does not carry the desk code. A desk
    // with no Canary7 route is no longer a reason to refuse to print.
    let printer = null;
    try {
      printer = await resolvePackDeskPrinter(row.packDesk);
    } catch (err) {
      console.warn('[MalpaPack] print-routing lookup failed (hint only):', err.message);
    }

    // v3.6.0 — NOTHING is looked up here. Print what the row already knows.
    //
    // This briefly retried the packer lookup when the name was missing, on the
    // reasoning that a click landing seconds later would find the `packing`
    // transaction that did not exist at handoff. That was wrong on the floor:
    // an operator who clicks Print the moment the banner appears is the one
    // most likely to hit an unresolved lookup, and both banner buttons are
    // disabled while the print runs — so the slowest possible path trapped
    // them with nothing to do and no way out.
    //
    // A missing name costs an em dash on one field. Blocking the only action
    // available to the operator costs the station. The background lookup
    // started at handoff usually lands well before anyone reads the banner;
    // when it does not, the sheet prints without it.
    const userName = row.userName;

    const payload = {
      shipment_number: row.shipmentNo,
      error_time:      fmtSheetTime(row.at),
      pack_desk:       row.packDesk,
      user_name:       userName || '',
      // The client, for the sheet's Client row. The Retool workflow forwards
      // `payload` wholesale, so this needed no change at that end.
      company_code:    row.companyCode || '',
      // The Retool workflow forwards `payload` wholesale
      // (JSON.stringify(startTrigger.data.payload)) rather than enumerating
      // fields, so adding a key here needs no change at that end. The template
      // already has the row and prints an em dash when it is empty.
      source_tote:     row.sourceTote || '',
      container_no:    row.containerNo || '',
      error_message:   row.reason,
      stage:           row.stage,
    };

    try {
      const res = await retoolWorkflowPost(
        ERROR_SHEET_WORKFLOW_URL, ERROR_SHEET_WORKFLOW_KEY,
        {
          template_id: ERROR_SHEET_TEMPLATE_ID,
          pack_desk: row.packDesk,
          printer_id: printer ? printer.printerId : null,   // hint / fallback only
          payload,
        },
        'error_sheet_print');

      // Do not trust a 200, and do not trust silence either.
      //
      // A webhook-triggered Retool workflow only returns its own data if it has
      // a Response block. Without one the reply is just the run envelope —
      // { success: true, workflow_run: {...} } — which means "the run started",
      // NOT "a sheet came out". Treating that as success would tell the
      // operator to tag a shipment with a sheet that never printed, which is
      // the worst outcome available: they walk away believing it is handled.
      //
      // So: 'success' is the only thing that earns 'done'. A recognisable
      // envelope with no status is 'queued'. Anything else is a failure.
      const status = res?.status || res?.data?.status || null;

      if (!status) {
        const async = !!(res && (res.workflow_run || res.success !== undefined));
        ErroredShipments.setPrinted(row.shipmentHeaderId, async ? 'queued' : 'failed',
          async ? 'workflow started, no Response block to confirm it'
                : 'workflow returned nothing recognisable');
        EventLog.err(async
          ? `Error sheet sent to ${row.packDesk} but not confirmed — add a Response block to the workflow.`
          : `Error sheet print gave no usable answer for ${row.shipmentNo}.`);
        return res;
      }

      if (String(status).toLowerCase() !== 'success') {
        const why = res?.reason || res?.data?.reason || status;
        ErroredShipments.setPrinted(row.shipmentHeaderId, 'failed', `workflow: ${why}`);
        EventLog.err(`Error sheet failed to print for ${row.shipmentNo} — ${why}.`);
        return res;
      }
      // The printer the workflow actually used, not the one Canary7 suggested.
      const usedName = res?.printer_name ?? res?.data?.printer_name
        ?? printer?.printerName ?? printer?.printerId ?? 'unknown printer';
      const warning  = res?.warning ?? res?.data?.warning ?? null;

      // "success" means PrintNode accepted the job. If the chosen printer is
      // offline it queues instead of printing — say so rather than "printed".
      if (warning) {
        ErroredShipments.setPrinted(row.shipmentHeaderId, 'queued',
          `sent to ${usedName} — ${warning}`);
        EventLog.err(`Error sheet sent to ${usedName} but it is offline — it will print when the printer is back. Check it, or write the details down.`);
        return res;
      }
      ErroredShipments.setPrinted(row.shipmentHeaderId, 'done',
        `sent to ${row.packDesk} (${usedName})`);
      EventLog.ok(`Error sheet sent to ${usedName}.`);
      return res;
    } catch (err) {
      ErroredShipments.setPrinted(row.shipmentHeaderId, 'failed', err.message);
      EventLog.err(`Error sheet did not print: ${err.message}. Write the details down instead.`);
      return null;
    }
  }

  /**
   * dd/mm/yyyy h:mm:ss AM/PM, operator local time. Brisbane has no DST.
   *
   * The `% 12 || 12` is the bit worth not rewriting casually: midnight is
   * 12 AM and noon is 12 PM, not 0. Both are covered by tests.
   */
  function fmtSheetTime(ts) {
    const d = new Date(ts || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    const h24 = d.getHours();
    const ampm = h24 < 12 ? 'AM' : 'PM';
    const h12 = h24 % 12 || 12;
    return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} `
         + `${h12}:${p(d.getMinutes())}:${p(d.getSeconds())} ${ampm}`;
  }

  // Resolved pack desk -> PrintNode printer. Cached for the session: print
  // routing does not change mid-shift, and this only runs on an error anyway.
  let _printerCache = null;

  /**
   * Resolve which PrintNode printer belongs to a pack desk, live from Canary7.
   *
   * Deliberately a lookup and not a hardcoded map. Malpa adds and re-maps pack
   * desks, and a map baked into a script version goes stale silently — a sheet
   * quietly printing at the wrong desk is worse than none. Add a desk with a
   * print route in Canary7 and this picks it up with no code change.
   *
   * The match is on print_routing.name, which carries the desk code
   * ("WDD-01 CL"). It cannot be the printer's own name: WDD-03's printer is
   * called "HIP-001", so name-matching the printer would miss it entirely.
   */
  async function resolvePackDeskPrinter(packDesk) {
    const desk = String(packDesk || '').trim().toUpperCase();
    if (!desk) return null;

    if (!_printerCache) {
      const data = await apiGet(
        `configuration/print-routing` +
        `&expand=printer,printProcedure` +
        `&per-page=200&page=1`
      );
      _printerCache = Array.isArray(data) ? data : (data?.items || []);
    }

    const candidates = _printerCache.filter(r =>
      Number(r.status) === 1 &&
      r.printer?.printer_id &&
      SHEET_PRINT_PROCEDURES.includes(r.printProcedure?.name) &&
      String(r.name || '').trim().toUpperCase().split(/\s+/)[0] === desk
    );
    if (!candidates.length) return null;

    candidates.sort((a, b) => {
      const pa = SHEET_PRINT_PROCEDURES.indexOf(a.printProcedure.name);
      const pb = SHEET_PRINT_PROCEDURES.indexOf(b.printProcedure.name);
      return pa !== pb ? pa - pb : (a.sequence || 0) - (b.sequence || 0);
    });

    const win = candidates[0];
    return {
      printerId: Number(win.printer.printer_id),
      printerName: win.printer.name || null,
      via: win.printProcedure.name,
    };
  }

  /**
   * The tote the stock came OUT of, as opposed to the outbound container this
   * station made. Printed on the error sheet so whoever fixes the shipment
   * knows where to go looking. No new API call — the script already tracks it.
   *
   * The cache selection mirrors the one at the tote-counter read (see the
   * `tracks` ternary in renderItems): on retained-source and item-initiated
   * flows the tote the operator physically scanned lives on SourceToteCache,
   * and ShipmentCache may be holding the outbound container instead. Reading
   * only ShipmentCache would blank this field on exactly MIBP and SIBP — the
   * two profiles where the source tote differs from the container, which is
   * the case the field exists to serve.
   *
   * Checks run in order of confidence rather than as a single read, because
   * GPC cannot be trusted positionally: loadFromGPC's own comment notes the
   * response is sometimes [source_tote, outbound_container], so containers[0]
   * is occasionally the AC container.
   */
  function resolveSourceTote() {
    const notAutogen = (v) => {
      const t = String(v || '').trim();
      return t && !AUTOGEN_CONTAINER_RE.test(t) ? t : null;
    };

    const retained = Workflow.usesRetainedSourceFlow() || Workflow.usesItemInitiatedFlow();
    if (retained && SourceToteCache.allItems.length) {
      const fromTote = notAutogen(SourceToteCache.sourceContainerNo);
      if (fromTote) return fromTote;
    }

    const cached = notAutogen(ShipmentCache.sourceContainerNo);
    if (cached) return cached;

    for (const track of ShipmentCache.allItems) {
      const fromItem = notAutogen(track.sourceContainerNo);
      if (fromItem) return fromItem;
    }

    // Last, because on MIBP/SIBP the box holds a retained tote that may have
    // moved on by now.
    return notAutogen(R.toteIn?.value) || null;
  }

  let _handoffInFlight = false;

  /**
   * A shipment errored in a way this operator cannot clear. Record it, take the
   * job off this station, push it to Jamieson, and let the operator carry on.
   *
   * MIBP/SIBP only. Those two load the next shipment automatically, so without
   * this the broken shipment is handed straight back. Cluster and standard
   * profiles already let the operator escape by scanning a different tote, so
   * reassigning there would take work off them for no reason.
   */
  async function handOffErroredShipment({
    reason, stage, shipmentNo, shipmentHeaderId, jobId, packDesk, containerNo,
    sourceTote = null,
    error = null, consignmentId = null, state = null,   // v3.7.0 — error log only
  }) {
    if (_handoffInFlight) return null;
    _handoffInFlight = true;
    try { if (typeof OB !== 'undefined' && OB) OB.forgetNo(containerNo); } catch (_) {}   // v5.0.0

    // Record FIRST — before any network call — so the shipment is never lost to
    // a failed request or a page reload.
    const row = ErroredShipments.record({
      shipmentNo, shipmentHeaderId, jobId, reason, stage,
      profile: Session.profile?.name || null,
      packDesk: packDesk || Session.packLocationCode || null,
      containerNo,
      sourceTote,
      // `state` is the close-time snapshot the error log already captures and
      // it carries company_code — so this needed a read, not a new capture.
      // The live cache is the last resort: on the consign-failure path
      // ShipmentCache.company has usually been nulled by clear() already.
      companyCode: state?.company_code || ShipmentCache.company?.company_code || null,
      // Always seeded, including on the consign-only path.
      //
      // That path briefly did NOT seed, on the reasoning that whoever scans an
      // already-packed container is not the packer and naming them would be
      // confidently wrong. True in principle, useless in practice: with the
      // print no longer waiting on the inventory-log lookup, the field simply
      // printed blank every time — three floor tests running, telling nobody
      // anything. A name to go and ask beats an empty box, and the log lookup
      // still overwrites it with the real packer whenever it lands.
      userName: currentOperatorName(),
    });
    EventLog.err(`⛔ ${row.shipmentNo} failed at ${stage}: ${row.reason}`);
    try { if (typeof PK !== 'undefined') PK.exceptions(row.shipmentNo, shipmentHeaderId, row.reason); } catch (_) {}

    // v3.6.0 — show the banner NOW, before the three network calls below.
    //
    // The handoff does unassign, then assign, then a multi-day inventory-log
    // lookup before the row is complete. That was several seconds in which the
    // station appeared frozen and a modal then arrived out of nowhere — often
    // after the operator had moved on to the next tote.
    //
    // That was merely annoying while the banner was an acknowledgement. Now it
    // carries a DECISION, and a late decision modal asks a question about work
    // they have already stopped thinking about — which is how a mis-aimed
    // click happens. So: the stop is instant, and the choice appears when it
    // is a real choice. While `resolving` is set the buttons render disabled,
    // because there is nothing worth printing until the row is filled in.
    // v3.6.0 — kick the packer lookup off NOW, in parallel with the unassign
    // and assign below, and never await it on this path.
    //
    // It reads several days of inventory log and is by far the slowest call
    // here. The operator's decision does not depend on it — only the printed
    // sheet carries the name — so awaiting it held the banner's buttons
    // disabled behind a stage they could do nothing about, and behind a
    // progress line about a task that is none of their business.
    //
    // Starting it here rather than after the handoff means it has the whole
    // unassign/assign round trip to resolve in, so by the time anyone reaches
    // for Print it has usually landed. If it has not, printErrorSheet retries
    // the lookup itself.
    const packerPromise = fetchPackerForContainer(containerNo).catch(() => null);

    // v3.7.0 — error log. Hung off packerPromise rather than fired above,
    // because at record() time row.userName is still only the seeded
    // signed-in operator; the real packer arrives with this lookup. The
    // error_writer role is INSERT-only by design, so there is no UPDATE
    // available to correct the name later — it has to be right first time.
    //
    // Nothing awaits this, so the banner and the handoff are unaffected. The
    // 5s race exists so a stalled lookup costs us the packer's name, not the
    // entire row.
    Promise.race([
      packerPromise,
      new Promise(resolve => setTimeout(() => resolve(null), 5000)),
    ])
      .then(packer => reportPackError(row, error, consignmentId, packer, state))
      .catch(() => reportPackError(row, error, consignmentId, null, state));

    // Warm the print-routing cache while we are here. resolvePackDeskPrinter
    // fetches the whole routing table once per session and memoises it in
    // _printerCache — but the FIRST error of a shift would otherwise pay for
    // that fetch on the Print click, where the operator is waiting. Errors are
    // rare and the handoff has dead time in it, so spend it here instead.
    // Fire-and-forget: if it fails, the click falls back to fetching it.
    const deskForPrinter = packDesk || Session.packLocationCode || null;
    if (deskForPrinter) resolvePackDeskPrinter(deskForPrinter).catch(() => {});

    showHandoffBanner(row, { resolving: 'Taking the job off this station…' });

    // v3.6.0 — resolve the job from the container when we were not handed one.
    //
    // `_currentJobId` is set at TOTE-LOAD time from the GPC jobInstruction —
    // the packing job — and onCloseContainer captures it before the close. By
    // the time a consign fails, that job is finished and the job actually
    // outstanding is a consigning job the script never saw. So the handoff had
    // nothing to reassign and quietly left the work with the operator.
    //
    // Observed on PORTAL-B4-093428987: job 1646985 still carried user_id 182
    // (the operator) after a handoff that reported nothing wrong.
    //
    // The container is the stable handle — job/job sorted by -updated_at gives
    // the job that is current for it. Source tote first, since that is where
    // the shipment's own job lives, then the outbound container.
    try {
      // Inside the try on purpose: `_handoffInFlight` is cleared in the finally
      // below, so anything that can throw must sit where that finally covers
      // it. Resolving the job outside it once stranded the flag true, and every
      // later handoff then returned null without explanation.
      const target = await findJobToHandOff(shipmentNo);
      if (target) {
        if (target.id !== jobId) {
          EventLog.ok(
            `Handing off job ${target.id} (${target.job_type?.name || `type ${target.job_type_id}`})` +
            `${jobId ? ` — not ${jobId}, which is already finished` : ''}.`
          );
        }
        jobId = target.id;
      } else if (!jobId) {
        // Nothing found by shipment. The container is a weaker handle, and a
        // DANGEROUS one unguarded: on MIBP/SIBP the tote is retained across
        // shipments, so the newest job against it may belong to the shipment
        // the operator has just loaded and is actively packing. Handing that to
        // Jamieson would take live work off them.
        //
        // So match on job_no — it carries the shipment number — and take
        // nothing that is not demonstrably this failure's job.
        for (const handle of [sourceTote, containerNo]) {
          if (!handle) continue;
          try {
            const data = await apiGet(
              `job/job&expand=jobInstruction` +
              `&per-page=10&page=1&sort=-updated_at` +
              `&fields=id,job_no,user_id` +
              `&close=1&container_number=${encodeURIComponent(handle)}`
            );
            const rows = Array.isArray(data) ? data : (data?.items || []);
            const match = rows.find(j => jobBelongsToShipment(j, shipmentNo));
            if (match?.id) {
              jobId = match.id;
              EventLog.ok(`Job ${jobId} found against ${handle} for ${shipmentNo}.`);
              break;
            }
            if (rows.length) {
              EventLog.err(`Jobs against ${handle} belong to other shipments — not touching them.`);
            }
          } catch (_) { /* try the next handle */ }
        }
      }

      if (!jobId) {
        ErroredShipments.setHandoff(shipmentHeaderId, 'failed', 'no job linked — assign manually');
        EventLog.err(`${row.shipmentNo}: no job linked to this container, cannot hand off — tell a supervisor.`);
      } else {
        // v3.6.0 — only unassign a job that is actually assigned to someone.
        //
        // findJobToHandOff deliberately returns jobs with user_id null — an
        // unowned consigning job is precisely what we are looking for — and the
        // old unconditional unassign-then-assign then hit "This job is already
        // unassigned [500]" on exactly the job we most wanted. The unassign
        // threw, so the assign never ran, and the banner reported NOT
        // allocated. Honest, but nothing moved.
        // ASSIGN FIRST. Zaynne, 11 Sep: "just fetch the new job id for the
        // shipment and assign it to jamieson".
        //
        // The unassign-then-assign pair came from a HAR of the Canary7 UI
        // reassigning a job that HAD an owner. The job we target usually has
        // none — findJobToHandOff looks for precisely that — and unassigning an
        // unowned job returns 500 "This job is already unassigned", which
        // aborted the handoff before it ever reached the assign. Putting a
        // call that can only fail in front of the one that matters was the
        // whole bug.
        //
        // So: assign. Only if Canary7 refuses do we unassign and try again,
        // which covers a job still held by this operator.
        try {
          await assignJobToUser(jobId, HANDOFF_USER_ID);
          ErroredShipments.setHandoff(shipmentHeaderId, 'done', `assigned to ${HANDOFF_USER_NAME}`);
          EventLog.ok(`Job ${jobId} assigned to ${HANDOFF_USER_NAME}.`);
        } catch (firstErr) {
          EventLog.err(`Direct assign of job ${jobId} refused — ${firstErr.message}. Unassigning, then retrying.`);
          let cameOffStation = false;
          try {
            await unassignJob(jobId);
            cameOffStation = true;
            EventLog.ok(`Job ${jobId} unassigned from this station.`);
            await assignJobToUser(jobId, HANDOFF_USER_ID);
            ErroredShipments.setHandoff(shipmentHeaderId, 'done', `assigned to ${HANDOFF_USER_NAME}`);
            EventLog.ok(`Job ${jobId} assigned to ${HANDOFF_USER_NAME}.`);
          } catch (secondErr) {
            // Two different states, and the difference matters to whoever reads
            // the log: 'unassigned' means it left this station but never
            // reached Jamieson; 'failed' means nothing moved at all and the
            // operator still holds it.
            const state = cameOffStation ? 'unassigned' : 'failed';
            ErroredShipments.setHandoff(shipmentHeaderId, state,
              cameOffStation ? `assign failed: ${secondErr.message}`
                             : `unassign failed: ${secondErr.message}`);
            EventLog.err(`Job ${jobId} NOT assigned to ${HANDOFF_USER_NAME} — ${secondErr.message}.`);
          }
        }
      }
    } catch (err) {
      ErroredShipments.setHandoff(shipmentHeaderId, 'failed', `unassign failed: ${err.message}`);
      EventLog.err(`Could not unassign job ${jobId}: ${err.message}`);
    } finally {
      _handoffInFlight = false;
      _currentJobId = null;
    }

    // Who was packing, for the sheet. Lands on the stored row whenever it
    // arrives — nothing waits for it, and the operator is never shown a stage
    // for it. If they print first, printErrorSheet retries the lookup, so the
    // sheet still carries a name rather than an em dash.
    packerPromise.then((packer) => {
      if (packer) {
        ErroredShipments.setUser(shipmentHeaderId, packer);
        EventLog.ok(`Packer identified as ${packer}.`);
      } else {
        EventLog.err('Could not identify the packer from the inventory log.');
      }
      const b = document.getElementById('mp-log-body');
      if (b) EventLog._renderInto(b);
    });

    // v3.6.0 — the sheet is NOT printed here any more. It prints only when the
    // operator asks for it on the banner.
    //
    // Why: the diagnostic signal is printer SILENCE. A failed shipment used to
    // produce no label, and that absence is what made an operator stop and look.
    // Auto-printing replaced the silence with a 4x6 label — off the same
    // printer, on the same stock, at the exact moment they expect a carrier
    // label. A distracted operator can stick it on the parcel and ship it.
    //
    // The handoff above still resolves the printer and the packer, so the row is
    // complete and the banner can name the desk. Only the print itself waits.
    const finalRow = ErroredShipments.find(shipmentHeaderId) || row;
    showHandoffBanner(finalRow);
    const body = document.getElementById('mp-log-body');
    if (body) EventLog._renderInto(body);
    return finalRow;
  }

  /**
   * Loud, non-auto-dismissing banner. The operator must acknowledge it — on a
   * handheld this is the only thing that reliably lands, and unlike the status
   * line it cannot be overwritten by the next shipment loading behind it.
   * Built with text nodes, never innerHTML: `reason` is a raw server message.
   */
  // Only one banner may be on screen. It is now re-rendered in place as the
  // handoff resolves, so without this the three renders would stack three
  // overlays — and two errors in quick succession would have stacked two even
  // before that change.
  let _handoffBannerNodes = null;

  function showHandoffBanner(row, { resolving = null } = {}) {
    const replacing = !!_handoffBannerNodes;
    if (replacing) {
      _handoffBannerNodes.forEach(n => { try { n.remove(); } catch (_) {} });
      _handoffBannerNodes = null;
    }
    const overlay = h('div', { cls: 'mp-popup-overlay' });
    const popup   = h('div', { cls: 'mp-handoff-popup' });
    // The allocation line stays honest per state — never tell an operator
    // Jamieson has it when the assign call did not actually succeed. The
    // physical instruction below is the same either way, so it is constant.
    const allocated = row.handoff === 'done';
    const stateLine = allocated
      ? `Allocated to ${HANDOFF_USER_NAME}.`
      : row.handoff === 'unassigned'
        ? `Taken off your station — waiting for ${HANDOFF_USER_NAME} to pick it up.`
        : `⚠ NOT allocated — ${row.handoffNote || 'tell a supervisor'}.`;
    // The instruction depends on whether a sheet actually printed. Telling an
    // operator to tag the shipment when no sheet came out leaves them holding
    // stock with nothing to attach — so 'queued' gets its own wording rather
    // than being rounded up to success.
    //
    // v3.6.0 — 'pending' now means "the operator has not chosen yet", because
    // printing no longer happens during the handoff. It must NOT fall through to
    // the NO SHEET PRINTED wording: at this point nothing has failed, and
    // telling them a sheet failed before they have been offered one is a lie
    // that trains them to ignore the line.
    const undecided    = !row.printed || row.printed === 'pending';
    const printedOk    = row.printed === 'done';
    const printedMaybe = row.printed === 'queued';
    const declined     = row.printed === 'declined';
    // Wording is Zaynne's (11 Sep). Note it says "hand off to Jamieson" where
    // the printed sheet's own band still says TAG SHIPMENT AND PLACE ON
    // BOOKSHELF — see the note in the handover before changing either.
    const action = undecided
      ? `Print an error label for this shipment and hand off to Jamieson.`
      : printedOk
        ? `Tag the shipment with the sheet from ${row.packDesk || 'your printer'}, then hand off to Jamieson.`
        : printedMaybe
          ? `Check ${row.packDesk || 'your printer'} for the sheet. If nothing comes out, write the order number and the error above on a label. Then hand off to Jamieson.`
          : declined
            ? 'No label printed — write the order number and the error above on a label, then hand off to Jamieson.'
            : 'NO SHEET PRINTED — write the order number and the error above on a label, then hand off to Jamieson.';

    popup.append(
      h('div', { cls: 'mp-handoff-icon' }, '⛔'),
      h('div', { cls: 'mp-handoff-title' }, 'This shipment has an Error'),
      // Big and selectable — the operator may have to copy this onto paper.
      h('div', { cls: 'mp-handoff-shipno' }, row.shipmentNo || '—'),
      h('div', { cls: 'mp-handoff-reason' }, row.reason || 'Unknown error'),
      h('div', { cls: 'mp-handoff-state' + (allocated ? '' : ' warn') }, stateLine),
      h('div', { cls: 'mp-handoff-action' + (printedOk || printedMaybe ? '' : ' warn') }, action),
      h('div', { cls: 'mp-handoff-sub' },
        'Then carry on with the next tote — it stays in your error log.'),
    );
    const close = () => {
      overlay.remove();
      popup.remove();
      _handoffBannerNodes = null;
    };
    const refreshLog = () => {
      const b = document.getElementById('mp-log-body');
      if (b) EventLog._renderInto(b);
    };

    if (undecided) {
      // v3.6.0 — the print decision, as two deliberate CLICKS.
      //
      // THE SCANNER IS THE HAZARD. Scan guns send Enter. If either button holds
      // focus, or is the implicit default, or the popup listens for Enter, then
      // one stray scan answers this dialog with nobody having read a word — and
      // if the answer it lands on is "print", we have rebuilt the auto-print
      // this change exists to remove.
      //
      // So, all deliberate and none of it decorative:
      //   · no autofocus on either button
      //   · no keydown/Enter handler anywhere on the popup
      //   · no default/submit button (type="button", never inside a form)
      //   · no Escape-to-dismiss, no backdrop-click-to-dismiss — a dismissal
      //     that is not an explicit choice is indistinguishable from a
      //     scanned-through yes
      //   · the two actions styled differently and stacked apart, so they are
      //     not interchangeable at a glance on a handheld
      const printBtn = h('button', { cls: 'mp-handoff-print', type: 'button' }, '🖨  Print error label');
      const noBtn    = h('button', { cls: 'mp-handoff-decline', type: 'button' }, "No label — I'll write it down");

      // Still filling the row in. The operator can read the shipment number and
      // the error immediately — that is the point of showing this early — but
      // there is nothing worth printing yet, so the choice is visible and
      // inert rather than absent. A button that appears late is a button that
      // can be hit by accident on the way to something else.
      if (resolving) {
        printBtn.disabled = true;
        noBtn.disabled = true;
        popup.append(h('div', { cls: 'mp-handoff-resolving' }, resolving));
      }

      printBtn.addEventListener('click', () => {
        // Close FIRST, then print.
        //
        // The Retool workflow takes ~4.2s measured on the floor — APITemplate
        // renders the PDF through Puppeteer, then PrintNode accepts the job.
        // None of that is something the operator can hurry or influence, and
        // holding a modal over them for four seconds on the path where nothing
        // has gone wrong is the wrong way round. Let them get on with the next
        // tote.
        close();
        setStatus(`Printing error sheet for ${row.shipmentNo}…`, 'loading');

        printErrorSheet(row)
          .catch(() => null)
          .then(() => {
            const after = ErroredShipments.find(row.shipmentHeaderId)
              || { ...row, printed: 'unknown' };
            refreshLog();

            if (after.printed === 'done') {
              // Deliberately NO second interruption. A label coming out of the
              // printer is its own confirmation — the same reasoning that makes
              // printer silence the diagnostic signal in the first place.
              setStatus(`✅ Error sheet printed at ${after.packDesk || 'your printer'} for ${after.shipmentNo}.`, 'ok');
              return;
            }

            // Anything else and they may be holding a shipment with no paper
            // for it. That is worth interrupting for a second time, because the
            // instruction changes: write it down instead.
            setStatus(`⚠ Error sheet for ${after.shipmentNo} did not confirm — check ${after.packDesk || 'the printer'}.`, 'err');
            beep('err');
            showHandoffBanner(after);
          });
      });

      noBtn.addEventListener('click', () => {
        ErroredShipments.setPrinted(row.shipmentHeaderId, 'declined',
          'operator chose to write it down');
        EventLog.err(`No error sheet for ${row.shipmentNo} — declined at the desk. Reprintable from the error log.`);
        close();
        refreshLog();
      });

      const choices = h('div', { cls: 'mp-handoff-choices' });
      choices.append(printBtn, noBtn);
      popup.append(choices);
    } else {
      const btn = h('button', { cls: 'mp-handoff-dismiss', type: 'button' }, 'Continue →');
      btn.addEventListener('click', close);
      popup.append(btn);
    }

    // 5.1.0-test.6 — mount inside the pack screen, not on the page. On the page
    // it followed the packer to every other Canary7 tab (e.g. to make the label
    // by hand) and blocked all of it. In the view it hides with the pack screen
    // and is still waiting when they come back.
    const _hostView = document.getElementById('mp-tab-view');
    if (_hostView) { overlay.classList.add('mp-in-view'); popup.classList.add('mp-in-view'); _hostView.append(overlay, popup); }
    else document.body.append(overlay, popup);
    _handoffBannerNodes = [overlay, popup];
    // 5.1.0-test.6 — never leave the choice greyed out for good: if the
    // hand-off lookup stalls, offer the buttons anyway after 20 s.
    if (resolving) setTimeout(() => {
      try {
        if (_handoffBannerNodes && _handoffBannerNodes[1] === popup && popup.isConnected) {
          showHandoffBanner(ErroredShipments.find(row.shipmentHeaderId) || row);
        }
      } catch (_) {}
    }, 20000);
    // Once per error, not once per re-render as the handoff resolves.
    if (!replacing) beep('err');
  }

  /**
   * Persisted errored-shipment block for the console popover. Rendered above the
   * live event log and, unlike it, survives tote loads and page reloads.
   */
  function renderErrorLogInto(body) {
    if (!body) return 0;
    const rows = ErroredShipments.all;
    if (!rows.length) return 0;

    const wrap = h('div', { cls: 'mp-errlog' });
    const head = h('div', { cls: 'mp-errlog-head' });
    head.append(h('span', {}, `⛔ Errored shipments (${rows.length})`));
    const clearBtn = h('button', { cls: 'mp-errlog-clear' }, 'Clear');
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ErroredShipments.clear();
      const b = document.getElementById('mp-log-body');
      if (b) EventLog._renderInto(b);
    });
    // v3.6.0 — reprint the most recent error label, on demand.
    //
    // An operator can hit "No" by accident, or change their mind, or have the
    // printer eat it. Every field the sheet needs is already persisted on the
    // row, so this works after a page reload and across a shift change.
    //
    // Scoped to the NEWEST row by decision (Zaynne, 10 Sep) rather than a
    // per-row button. The cost of that choice: with two failures in quick
    // succession the older one is unreachable from here. It is still in the log
    // below, and still rolls off at ERRORED_MAX = 20.
    const last = rows[0];
    const printLastBtn = h('button', { cls: 'mp-errlog-print', type: 'button' }, '🖨 Print last sheet');
    printLastBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      printLastBtn.disabled = true;
      printLastBtn.textContent = 'Printing…';
      await printErrorSheet(last);
      const b = document.getElementById('mp-log-body');
      if (b) EventLog._renderInto(b);
    });
    head.append(printLastBtn, clearBtn);
    wrap.append(head);

    for (const r of rows) {
      const when = new Date(r.at || Date.now());
      const hhmm = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
      const badge = r.handoff === 'done' ? `→ ${HANDOFF_USER_NAME}`
        : r.handoff === 'unassigned' ? 'unassigned'
        : 'NOT handed off';
      const printBadge = r.printed === 'done' ? `sheet @ ${r.packDesk || '?'}`
        : r.printed === 'queued' ? `sheet sent to ${r.packDesk || '?'} (unconfirmed)`
        // v3.6.0 — 'declined' is an operator CHOICE, not a failure. It reads
        // differently from 'SHEET FAILED' on purpose: nothing is broken, and a
        // supervisor scanning this log should not be sent chasing a printer.
        : r.printed === 'declined' ? 'no sheet — written down'
        : r.printed === 'skipped' ? 'no sheet (not configured)'
        : r.printed === 'failed' ? 'SHEET FAILED'
        : 'sheet not yet chosen';
      const row = h('div', { cls: 'mp-errlog-row' + (r.handoff === 'done' ? '' : ' warn') });
      row.append(
        h('div', { cls: 'mp-errlog-ship' }, r.shipmentNo || '—'),
        h('div', { cls: 'mp-errlog-reason' }, r.reason || ''),
        h('div', { cls: 'mp-errlog-meta' }, `${hhmm} · ${r.stage || '?'} · ${badge} · ${printBadge}`),
      );
      wrap.append(row);
    }
    body.append(wrap);
    return rows.length;
  }

  /**
   * Shared guard for both auto-loading flows: if GPC just handed us a shipment
   * we already handed off, refuse it and put the station back to a scannable
   * state instead of loading it again.
   * @returns {object|null} the stored row if refused, else null
   */
  function refuseHandedOffShipment(containers, sourceLabel) {
    // v3.5.0 — all profiles. With the job reassigned, Canary7 should not offer
    // it back anyway; this is the belt to that braces, and it costs nothing on
    // profiles that never auto-load.
    const shipmentId = containers?.[0]?.shipment_header_id || null;
    if (!ErroredShipments.isSkipped(shipmentId)) return null;
    const row = ErroredShipments.find(shipmentId);

    _autoReloadAfterClose = false;
    clearRetainedToteNumber();
    if (R.retainChk) {
      R.retainChk.checked = false;
      try { localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, '0'); } catch (_) {}
    }
    ShipmentCache.clear();
    Session.phase = Workflow.usesItemInitiatedFlow() ? 'SIBP_ITEM_SCAN' : 'SCAN_TOTE';
    renderItems('');
    EventLog.err(`${sourceLabel} still holds handed-off shipment ${row?.shipmentNo || shipmentId} — set it aside.`);
    setStatus(`⛔ ${row?.shipmentNo || 'That shipment'} was handed off — set this tote aside and scan a different one.`, 'err');
    showHandoffBanner(row || { shipmentNo: String(shipmentId), reason: 'Previously handed off', handoff: 'done' });
    return row || { shipmentHeaderId: shipmentId };
  }

  /**
   * Look up a job_id from a container number.
   * Used only when GPC fails (job assigned to another user) and we need the
   * job_id to offer the unassign button without requiring the operator to know it.
   */
  async function fetchJobIdByContainer(containerNo) {
    const data = await apiGet(
      `job/job&expand=jobInstruction` +
      `&per-page=10&page=1&sort=-updated_at` +
      `&fields=id,job_no,jobInstruction` +
      `&close=1&container_number=${encodeURIComponent(containerNo)}`
    );
    const items = Array.isArray(data) ? data : (data?.items || []);
    if (!items.length) throw new Error('No job found for this container.');
    // Prefer the job linked via jobInstruction, else take the first result
    return items[0].id;
  }

  /**
   * Look up the last picker for a source tote using inventory-log.
   * Searches the last 3 days sorted by most recent transaction first.
   * Returns the username string, or null if not found.
   * Purely informational — always fires in background, never blocks the operator.
   */
  async function fetchLastPickerForTote(containerNo) {
    const pad  = n => String(n).padStart(2, '0');
    const fmt  = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const now  = new Date();
    const past = new Date(now);
    past.setDate(past.getDate() - 3);
    const startDate = fmt(past);
    const endDate   = fmt(now);

    const data = await apiGet(
      `logging/inventory-log` +
      `&expand=no_of_pieces` +
      `&per-page=1` +
      `&page=1` +
      `&sort=-transaction_time` +
      `&start_date=${startDate}` +
      `&end_date=${endDate}` +
      `&transaction_type=picking` +
      `&license_plate_no=${encodeURIComponent(containerNo)}`
    );
    const rows = Array.isArray(data) ? data : (data?.items || []);
    return rows[0]?.username || null;
  }

  /**
   * Who was packing. Same endpoint as fetchLastPickerForTote, different
   * transaction type — inventory-log rows for `packing` carry the operator's
   * name in `username`, and the outbound container's license_plate_no is
   * unique to this shipment at this desk.
   *
   * Not the picker: fetchLastPickerForTote answers "who filled this tote",
   * which is usually a different person and the wrong name to print on an
   * error sheet.
   *
   * The log is append-only, so the rows survive even when the close that
   * failed rolled the inventory move back.
   */
  async function fetchPackerForContainer(containerNo) {
    const no = String(containerNo || '').trim();
    if (!no) return null;
    const pad = n => String(n).padStart(2, '0');
    const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const now = new Date();
    const past = new Date(now);
    past.setDate(past.getDate() - 1);
    try {
      const data = await apiGet(
        `logging/inventory-log` +
        `&per-page=1&page=1` +
        `&sort=-transaction_time` +
        `&start_date=${fmt(past)}` +
        `&end_date=${fmt(now)}` +
        `&transaction_type=packing` +
        `&license_plate_no=${encodeURIComponent(no)}`
      );
      const rows = Array.isArray(data) ? data : (data?.items || []);
      return rows[0]?.username || null;
    } catch (err) {
      console.warn('[MalpaPack] packer lookup failed:', err.message);
      return null;
    }
  }

  /** Update the picker badge in the log pill. Pass null to hide it. */
  /** Update the shipment number badge in the titlebar. */
  function updateShipBadge(shipmentNo, hasError = false) {
    const badge = document.getElementById('mp-ship-badge');
    if (!badge) return;
    // Only display human-readable shipment numbers — never raw numeric IDs
    // (consignment_id, header id etc). A pure number with no prefix is likely
    // an internal DB id that leaked in rather than a shipment number.
    const val = shipmentNo ? String(shipmentNo).trim() : '';
    const display = (val && !/^\d+$/.test(val)) ? val : (val ? `#${val}` : '—');
    badge.textContent = display;
    badge.classList.toggle('mp-ship-badge--error', !!hasError);
    // 5.3.0 — last-digit colour, only for a real shipment number (SIBP puts the tote here first).
    try {
      const isShip = !!val && (val === String(ShipmentCache.shipmentHeader?.shipment_number || '') || val === String((LS.get() || {}).shipNo || ''));
      DC.paint(badge, isShip && !hasError ? val : null);
    } catch (_) {}
    badge.title = hasError
      ? `Shipment ${display} — consign failed, check details`
      : `Last shipment: ${display}`;
  }

  function updatePickerBadge(username) {
    const badge = document.getElementById('mp-picker-badge');
    if (!badge) return;
    if (username) {
      badge.textContent = '';
      const _pl = document.createElement('span'); _pl.className = 'mp-picker-l'; _pl.textContent = 'Picked by:';
      const _pn = document.createElement('b'); _pn.textContent = username;
      badge.append(_pl, ' ', _pn);
      badge.title = `Picked by ${username}`;
      badge.style.display = '';
    } else {
      badge.style.display = 'none';
    }
  }

  async function packShortApiCall(childId, shortQty) {
    const c   = Session.outboundContainer;
    const loc = Session.packLocationId;
    return apiGet(
      `shipment/shipment-container/pack-short-v2` +
      `&into_location=${loc}` +
      `&shipment_detail_child_id=${childId}` +
      `&short_quantity=${shortQty}` +
      `&container_id=${c.id}` +
      `&custom_field_1=null&custom_field_2=null` +
      `&profile_id=${Session.profileId}`
    );
  }

  async function splitRemainingItemsForNextContainer() {
    const remainingTracks = ShipmentCache.pendingItems.slice();
    if (!remainingTracks.length) return 0;

    setStatus(`Closing this piece — moving ${remainingTracks.length} remaining line(s) to the next container…`, 'loading');

    let moved = 0;
    for (const track of remainingTracks) {
      const qtyRemaining = Math.max(0, track.required - track.scanned);
      if (qtyRemaining <= 0) continue;

      // Use the original child ID for the first pack-short call.
      // C7 may return a NEW child ID from pack-short — if so, subsequent
      // calls within this loop must use that new ID, not the original.
      // Using the fake fallback ID for subsequent pack-short calls causes
      // C7 500s because the fake ID doesn't exist in C7.
      let currentChildId = track.child.id;

      for (let i = 0; i < qtyRemaining; i++) {
        try {
          const shortResp = await packShortApiCall(currentChildId, 1);
          const nextChildId = shortResp?.id || shortResp?.child_id
            || shortResp?.shipmentDetailChild?.id
            || shortResp?.shipment_detail_child?.id;

          if (nextChildId && nextChildId !== currentChildId) {
            // C7 created a genuinely new child — store it and use it for next iteration
            const nextChild = shortResp?.shipmentDetailChild || shortResp?.shipment_detail_child || shortResp;
            const childForNext = { ...track.child, ...nextChild, id: nextChildId, quantity: 1, quantity_packed: 0, status_id: 0 };
            ShipmentCache.items[nextChildId] = new ItemTrack(childForNext, {
              id: track.sourceContainerId,
              container_no: track.sourceContainerNo,
            });
            // Next iteration uses the newly created child ID
            currentChildId = nextChildId;
          } else if (nextChildId && nextChildId === currentChildId) {
            // C7 returned the same ID — this unit stays on the same child.
            // Create a local placeholder only for UI tracking — do NOT send
            // this fake ID to C7 for pack-short or move-into-container.
            // The actual packing will be handled by the real child ID.
            const fallbackId = `${currentChildId}-local-${Date.now()}-${i}`;
            const childForNext = { ...track.child, id: fallbackId, quantity: 1, quantity_packed: 0, status_id: 0, _localOnly: true };
            ShipmentCache.items[fallbackId] = new ItemTrack(childForNext, {
              id: track.sourceContainerId,
              container_no: track.sourceContainerNo,
            });
            ShipmentCache.items[fallbackId]._realChildId = currentChildId;
          } else {
            // No usable ID returned — skip, don't create fake IDs
            console.warn('[MalpaPack] pack-short returned no usable child ID for', currentChildId);
          }

          track.required = Math.max(track.scanned, track.required - 1);
          track.done = track.scanned >= track.required;
          track._apiOk = track.done ? track._apiOk : false;
          moved++;
        } catch (shortErr) {
          console.warn('[MalpaPack] pack-short split error for child', currentChildId, shortErr.message);
          throw shortErr;
        }
      }
    }

    updateProgress();
    updateDetailCounter();
    renderItems(R.rhFil?.value || '');
    return moved;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 6.  AUDIO
  // ─────────────────────────────────────────────────────────────────────────────

  let _actx = null;
  function ac() {
    if (!_actx) _actx = new (window.AudioContext || window.webkitAudioContext)();
    return _actx;
  }
  function beep(type = 'ok') {
    try {
      const ctx = ac();
      const now = ctx.currentTime;

      if (type === 'scan_partial') {
        // ── Partial scan: single bright sine tick at C6 (1047 Hz) ──────────
        // Short, satisfying, leaves operator wanting more. Cuts through
        // warehouse noise cleanly. Fast attack, short decay.
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination);
        o.type = 'sine';
        o.frequency.value = 1047;
        g.gain.setValueAtTime(0, now);
        g.gain.linearRampToValueAtTime(0.32, now + 0.008);
        g.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
        o.start(now); o.stop(now + 0.14);

      } else if (type === 'scan_done') {
        // ── Item fully verified: A5 → E6 perfect fifth (880 → 1319 Hz) ────
        // Two-note rising interval — musically "resolved", clearly more
        // rewarding than the partial tick. Sine waves feel clean and bright.
        // Slightly longer than partial so the difference is felt, not just heard.
        [[880, 0], [1319, 0.13]].forEach(([freq, offset]) => {
          const o = ctx.createOscillator(), g = ctx.createGain();
          o.connect(g); g.connect(ctx.destination);
          o.type = 'sine';
          o.frequency.value = freq;
          const t = now + offset;
          g.gain.setValueAtTime(0, t);
          g.gain.linearRampToValueAtTime(0.30, t + 0.010);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.20);
          o.start(t); o.stop(t + 0.20);
        });

      } else if (type === 'all_done') {
        // ── All items verified: G5 → C6 → G6 triumphant arpeggio ───────────
        // Three ascending notes, triangle wave for warmth and presence.
        // Swell attack makes it feel like a reward, not a warning.
        // Clearly more celebratory than item_done; distinct from beepContainerEmpty.
        [[784, 0], [1047, 0.16], [1568, 0.32]].forEach(([freq, offset]) => {
          const o = ctx.createOscillator(), g = ctx.createGain();
          o.connect(g); g.connect(ctx.destination);
          o.type = 'triangle';
          o.frequency.value = freq;
          const t = now + offset;
          g.gain.setValueAtTime(0, t);
          g.gain.linearRampToValueAtTime(0.36, t + 0.030);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.26);
          o.start(t); o.stop(t + 0.26);
        });

      } else if (type === 'container_closed') {
        // ── Container closed + label printed: 5-note major cascade + shimmer ─
        // This is the highest reward tier in the packing cycle — the moment the
        // physical box is sealed and the label is printing. Needs to feel final,
        // ceremonial, and unmistakably different from the 3-note all_done.
        //
        // Pattern: C5 → E5 → G5 → C6 → E6 (C major arpeggio, full octave + third)
        // then a high shimmer at G6 after a brief pause for a "crown" effect.
        // Triangle wave throughout for warmth; volume swell on each note so it
        // builds rather than just plays flat. Slight pitch vibrato on final note
        // adds sparkle without feeling electronic.
        const cascade = [
          [523,  0.00, 0.32, 0.038],   // C5 — foundation
          [659,  0.08, 0.30, 0.032],   // E5 — rises
          [784,  0.16, 0.30, 0.030],   // G5 — builds
          [1047, 0.25, 0.38, 0.028],   // C6 — arrival
          [1319, 0.34, 0.36, 0.025],   // E6 — peak
          [1568, 0.46, 0.28, 0.020],   // G6 — shimmer crown
        ];
        cascade.forEach(([freq, offset, gain, attack]) => {
          const o = ctx.createOscillator(), g = ctx.createGain();
          o.connect(g); g.connect(ctx.destination);
          o.type = 'triangle';
          o.frequency.value = freq;
          const t = now + offset;
          g.gain.setValueAtTime(0, t);
          g.gain.linearRampToValueAtTime(gain, t + attack);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.30);
          o.start(t); o.stop(t + 0.30);
        });

      } else if (type === 'err') {
        // ── Error: descending sawtooth — harsh, impossible to miss ──────────
        [320, 160].forEach((freq, i) => {
          const o = ctx.createOscillator(), g = ctx.createGain();
          o.connect(g); g.connect(ctx.destination);
          o.type = 'sawtooth';
          o.frequency.value = freq;
          const t = now + i * 0.14;
          g.gain.setValueAtTime(0.28, t);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
          o.start(t); o.stop(t + 0.18);
        });

      } else if (type === 'warn') {
        // ── Warning: flat two-tone ───────────────────────────────────────────
        [440, 380].forEach((freq, i) => {
          const o = ctx.createOscillator(), g = ctx.createGain();
          o.connect(g); g.connect(ctx.destination);
          o.frequency.value = freq;
          const t = now + i * 0.13;
          g.gain.setValueAtTime(0.24, t);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
          o.start(t); o.stop(t + 0.18);
        });

      } else {
        // ── Legacy fallback for any remaining 'ok' / 'done' callers ─────────
        const seqs = { ok: [880, 1100], done: [660, 880, 1100] };
        const seq  = seqs[type] || seqs.ok;
        seq.forEach((freq, i) => {
          const o = ctx.createOscillator(), g = ctx.createGain();
          o.connect(g); g.connect(ctx.destination);
          o.frequency.value = freq;
          const t = now + i * 0.13;
          g.gain.setValueAtTime(0.28, t);
          g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
          o.start(t); o.stop(t + 0.18);
        });
      }
    } catch (_) {}
  }

  function beepContainerEmpty() {
    // Triumphant ascending fanfare — clearly different from normal 'done'
    try {
      const ctx  = ac();
      const seq  = [523, 659, 784, 1047]; // C5 E5 G5 C6
      seq.forEach((freq, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination);
        o.frequency.value = freq;
        o.type = 'triangle';
        const t = ctx.currentTime + i * 0.18;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.35, t + 0.04);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
        o.start(t); o.stop(t + 0.28);
      });
    } catch (_) {}
  }


  // ─────────────────────────────────────────────────────────────────────────────

  function injectCSS() {
    if (document.getElementById('mp-css')) return;
    document.head.insertAdjacentHTML('beforeend', `
<style id="mp-css">
/* ── Canary7-matched design tokens ── */
:root {
  /* Option 2 — C7-paired high-performance palette */
  --c7-bg:       #eef1f5;
  --c7-surf:     #ffffff;
  --c7-surf2:    #f9f9fa;
  --c7-surf3:    #eef9fd;
  --c7-border:   #e1e6ef;
  --c7-border2:  #c0cadd;
  --c7-text:     #394967;
  --c7-muted:    #9faecb;
  --c7-muted2:   #6b7280;
  --c7-teal:     #2ea8d6;
  --c7-amber:    #fabb3d;
  --mp-brand:    #6fc3eb;
  --c7-green:    #79c447;
  --c7-green-bg: #eff9eb;
  --c7-green-bd: #bde5ae;
  --c7-red:      #ff5454;
  --c7-amber-bg: #fff7e6;
  --c7-font:     -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
  --c7-mono:     'SF Mono', 'Fira Code', Consolas, monospace;
  --c7-r:        4px;
}

/* ══ TAB INTEGRATION — Canary7 tab-bar style ══ */
/* The pack view fills the main content area like a native C7 tab */
#mp-tab-view {
  position: fixed;
  /* Positioned by positionTabView() based on actual C7 content area */
  top: 0; left: 0; right: 0; bottom: 0;
  z-index: 100;
  background: var(--c7-surf2);
  display: flex;
  flex-direction: column;
  animation: mpTabIn .12s ease;
  overflow: hidden;
}
@keyframes mpTabIn { from { opacity: 0 } to { opacity: 1 } }

/* Tab chip injected into C7's tab bar */
.mp-tab-chip {
  display: inline-flex; align-items: center; gap: 6px;
  height: 40px; padding: 0 14px 0 12px;
  background: var(--c7-surf2);
  border-bottom: 2px solid var(--c7-teal);
  color: #fff;
  font-family: var(--c7-font); font-size: 17px; font-weight: 500;
  cursor: pointer; user-select: none; flex-shrink: 0;
  position: relative;
}
.mp-tab-chip .mp-tab-icon {
  width: 16px; height: 16px;
  background: var(--c7-amber);
  border-radius: 3px;
  display: flex; align-items: center; justify-content: center;
  font-size: 12px; font-weight: 800; color: #173140;
  flex-shrink: 0;
}
.mp-tab-chip .mp-tab-close {
  margin-left: 4px; font-size: 18px;
  color: var(--c7-muted2); background: none; border: none;
  cursor: pointer; padding: 0 2px; line-height: 1;
  border-radius: 3px; transition: color .1s, background .1s;
}
.mp-tab-chip .mp-tab-close:hover { color: var(--c7-text); background: var(--c7-surf3); }

/* ══ MAIN LAYOUT ══ */
.mp-layout {
  display: grid;
  grid-template-columns: 420px 1fr;
  flex: 1;
  overflow: hidden;
  border-top: 1px solid var(--c7-border);
}

/* ══ LEFT PANEL ══ */
.mp-left {
  background: var(--c7-surf);
  border-right: 1px solid var(--c7-border);
  display: flex; flex-direction: column;
  overflow-y: auto;
  overflow-x: hidden;
}
.mp-left::-webkit-scrollbar { width: 4px; }
.mp-left::-webkit-scrollbar-thumb { background: var(--c7-border2); border-radius: 2px; }

/* ══ TAB TITLEBAR — spans full width of view, looks like C7 tab ══ */
.mp-titlebar {
  background: var(--c7-surf);
  border-bottom: 1px solid var(--c7-border);
  display: flex; align-items: center; gap: 0;
  height: 44px; flex-shrink: 0;
  padding: 0;
}
.mp-titlebar-tab {
  display: flex; align-items: center; gap: 8px;
  height: 100%; padding: 0 16px;
  border-bottom: 2px solid #6fc3eb;
  background: var(--c7-surf2);
  flex-shrink: 0;
}
.mp-titlebar-icon {
  width: 24px; height: 24px; background: transparent;
  border-radius: 4px; overflow: hidden; flex-shrink: 0;
  display: flex; align-items: center; justify-content: center;
}
.mp-titlebar-icon img { width: 100%; height: 100%; object-fit: cover; border-radius: 4px; }
.mp-titlebar-icon-fb { font-size: 14px; font-weight: 800; color: #fff; background: #6fc3eb;
  width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; border-radius: 4px; }
.mp-titlebar-name {
  font-size: 17px; font-weight: 500; color: var(--c7-text); white-space: nowrap;
}
.mp-titlebar-close {
  background: none; border: none; cursor: pointer;
  color: var(--c7-muted2); font-size: 20px; line-height: 1;
  padding: 2px 4px; border-radius: 3px; margin-left: 6px;
  transition: color .1s, background .1s;
}
.mp-titlebar-close:hover { color: var(--c7-text); background: var(--c7-surf3); }
.mp-titlebar-spacer { flex: 1; }
.mp-titlebar-queue {
  margin-right: 12px;
  font-family: var(--c7-mono); font-size: 14px; color: var(--c7-muted2);
  background: var(--c7-surf3); border: 1px solid var(--c7-border);
  border-radius: 10px; padding: 2px 10px; white-space: nowrap;
}
.mp-titlebar-queue.busy { color: var(--c7-amber); border-color: #f2c15a; }

/* ══ LEFT PANEL HEADER ══ */
.mp-lph {
  padding: 14px 16px 12px;
  border-bottom: 1px solid var(--c7-border);
  flex-shrink: 0;
}
.mp-lph-title {
  font-size: 17px; font-weight: 600; color: var(--c7-text);
  display: flex; align-items: center; gap: 8px;
}
.mp-lph-title .mp-lph-icon {
  width: 22px; height: 22px; background: var(--c7-amber);
  border-radius: 4px; display: flex; align-items: center; justify-content: center;
  font-size: 13px; font-weight: 800; color: #173140; flex-shrink: 0;
}
.mp-lph-sub { font-size: 15px; color: var(--c7-muted); margin: 0; }

/* ══ SECTION BLOCKS ══ */
.mp-section {
  padding: 14px 16px;
  border-bottom: 1px solid var(--c7-border);
  flex-shrink: 0;
}
.mp-section:last-child { border-bottom: none; }

/* ══ FIELD LABELS (C7 style) ══ */
.mp-lbl {
  font-size: 15px; font-weight: 700; letter-spacing: 1px;
  text-transform: uppercase; color: var(--c7-text);
  margin: 0 0 8px;
  display: block;
}

/* ══ INPUTS ══ */
.mp-sg { display: flex; gap: 6px; }
.mp-si {
  flex: 1; background: var(--c7-bg);
  border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); color: var(--c7-text);
  font-family: var(--c7-font); font-size: 22px;
  padding: 14px 16px; outline: none;
  min-height: 54px;
  transition: border-color .12s;
}
.mp-si:focus { border-color: var(--c7-teal); }
.mp-si::placeholder { color: var(--c7-muted); }
.mp-si:disabled { opacity: .5; cursor: not-allowed; }

/* ══ QTY ROW — sits between scan label and scan input ══ */
.mp-qty-row {
  display: flex; align-items: center; gap: 8px;
  margin-bottom: 6px;
}
.mp-qty-lbl {
  font-size: 12px; font-weight: 600; color: var(--c7-muted2);
  text-transform: uppercase; letter-spacing: .04em;
  white-space: nowrap;
}
.mp-qty-in {
  flex: 1;
  background: var(--c7-card2); color: var(--c7-text);
  border: 1px solid var(--c7-border); border-radius: 6px;
  font-size: 15px; font-weight: 700; text-align: center;
  padding: 0 6px; height: 38px;
  -moz-appearance: textfield;
}
.mp-qty-in::-webkit-outer-spin-button,
.mp-qty-in::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.mp-qty-in:focus { border-color: var(--c7-teal); outline: none; }
.mp-qty-in:disabled { opacity: .5; cursor: not-allowed; }

/* ══ BUTTONS ══ */
.mp-sb {
  background: var(--c7-teal); color: #fff;
  font-weight: 600; font-size: 21px; font-family: var(--c7-font);
  border: none; border-radius: var(--c7-r);
  padding: 0 18px; cursor: pointer; white-space: nowrap; flex-shrink: 0;
  transition: background .1s; min-height: 54px;
}
.mp-sb:hover { background: #1985ac; }
.mp-sb:disabled { background: var(--c7-border2); color: var(--c7-muted2); cursor: not-allowed; }

.mp-btn {
  border: none; border-radius: var(--c7-r);
  padding: 10px 14px; cursor: pointer;
  font-family: var(--c7-font); font-size: 17px; font-weight: 600;
  display: flex; align-items: center; justify-content: center; gap: 6px;
  transition: background .1s, opacity .1s; white-space: nowrap;
}
.mp-btn:disabled { opacity: .35; cursor: not-allowed; pointer-events: none; }
.btn-green  { background: #79c447; color: #fff; }
.btn-green:hover:not(:disabled) { background: #5aa632; }
.btn-ghost  { background: var(--c7-surf3); color: var(--c7-text); border: 1px solid var(--c7-border2); }
.btn-ghost:hover:not(:disabled) { background: #eef9fd; }
.mp-row { display: flex; gap: 8px; }
.mp-row .mp-btn { flex: 1; }

/* ══ CUSTOM DROPDOWN ══ */
.mp-dd { position: relative; width: 100%; user-select: none; }
.mp-dd-btn {
  width: 100%; background: var(--c7-bg); border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); color: var(--c7-text);
  font-family: var(--c7-font); font-size: 17px;
  padding: 8px 12px; outline: none; cursor: pointer;
  display: flex; align-items: center; justify-content: space-between;
  transition: border-color .12s; box-sizing: border-box; height: 38px;
}
.mp-dd-btn:hover { border-color: var(--c7-teal); }
.mp-dd-btn.open  { border-color: var(--c7-teal); border-bottom-color: transparent; border-radius: var(--c7-r) var(--c7-r) 0 0; }
.mp-dd-btn .arr  { font-size: 14px; color: var(--c7-muted); transition: transform .15s; }
.mp-dd-btn.open .arr { transform: rotate(180deg); }
.mp-dd-list {
  position: absolute; top: 100%; left: 0; right: 0; z-index: 9999;
  background: var(--c7-bg); border: 1px solid var(--c7-teal);
  border-top: none; border-radius: 0 0 var(--c7-r) var(--c7-r);
  max-height: 200px; overflow-y: auto;
  box-shadow: 0 8px 24px rgba(0,0,0,.5);
}
.mp-dd-opt {
  padding: 9px 12px; font-size: 17px; cursor: pointer;
  border-bottom: 1px solid var(--c7-border);
  color: var(--c7-text); font-family: var(--c7-font);
  transition: background .08s;
}
.mp-dd-opt:last-child { border-bottom: none; }
.mp-dd-opt:hover  { background: var(--c7-surf3); }
.mp-dd-opt.active { background: var(--c7-surf2); color: var(--c7-teal); }

/* ══ SKELETON LOADING ROWS (v3.3.82) ══ */
.mp-skel-row {
  display: flex; align-items: center; gap: 14px;
  padding: 14px 16px; border-bottom: 1px solid var(--c7-border);
}
.mp-skel {
  background: linear-gradient(90deg, var(--c7-bg) 25%, var(--c7-surf3) 50%, var(--c7-bg) 75%);
  background-size: 200% 100%;
  animation: mpSkel 1.1s linear infinite;
  border-radius: 4px;
}
@keyframes mpSkel { from { background-position: 200% 0 } to { background-position: -200% 0 } }
.mp-skel-info { flex: 1; display: flex; flex-direction: column; gap: 8px; }
.mp-skel-loading-note {
  padding: 12px 16px; font-size: 15px; color: var(--c7-muted2);
  display: flex; align-items: center; gap: 8px;
}

/* ══ INFO CARDS ══ */
.mp-card {
  background: var(--c7-bg); border: 1px solid var(--c7-border);
  border-radius: var(--c7-r); padding: 12px;
}
.mp-crow {
  display: flex; justify-content: space-between; align-items: center;
  padding: 5px 0; border-bottom: 1px solid var(--c7-border); font-size: 16px;
}
.mp-crow:last-child { border-bottom: none; padding-bottom: 0; }
.mp-crow:first-child { padding-top: 0; }
.mp-ck { color: var(--c7-muted); font-size: 15px; }
.mp-cv {
  font-family: var(--c7-mono); font-size: 15px; font-weight: 500;
  text-align: right; max-width: 180px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--c7-text);
}
.mp-cv.hi     { color: var(--c7-amber); }
.mp-cv.green  { color: var(--c7-green); }
.mp-cv.blue   { color: var(--c7-teal);  }
.mp-crow:has(.mp-cv.order) .mp-ck,
.mp-cv.order { font-weight: 800; }

/* ══ CONTAINER TYPE PICKER ══ */
.mp-ctypes { display: flex; flex-direction: column; gap: 4px; }
.mp-ctype {
  background: var(--c7-bg); border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); padding: 10px 12px; cursor: pointer;
  transition: border-color .12s; display: flex; align-items: center; gap: 10px;
}
.mp-ctype:hover { border-color: var(--c7-teal); }
.mp-ctype.sel   { border-color: var(--c7-teal); background: #eef9fd; }
.mp-ctype-name  { font-weight: 600; font-size: 17px; color: var(--c7-text); }
.mp-ctype-dims  { font-size: 15px; color: var(--c7-muted); font-family: var(--c7-mono); margin-top: 2px; }
.mp-ctype-icon  { font-size: 24px; flex-shrink: 0; }

/* ══ DIMS ══ */
.mp-dims { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }

.mp-carton-confirm { display: flex; flex-direction: column; gap: 10px; }
.mp-expected-carton {
  border: 1px solid rgba(34,211,238,.28);
  background: rgba(34,211,238,.08);
  border-radius: 10px;
  padding: 12px;
  text-align: center;
  align-self: center;
  width: 100%;
  box-sizing: border-box;
}
.mp-expected-title {
  font-size: 15px;
  text-transform: uppercase;
  letter-spacing: .08em;
  color: var(--c7-muted);
  margin-bottom: 4px;
}
.mp-expected-name {
  font-size: 19px;
  font-weight: 800;
  color: var(--c7-text);
  line-height: 1.25;
}
.mp-expected-dims {
  margin-top: 6px;
  font-family: var(--c7-mono);
  font-size: 16px;
  color: var(--c7-muted);
}
.mp-carton-confirmed .mp-expected-carton {
  border-color: rgba(16,185,129,.45);
  background: rgba(16,185,129,.10);
}
.mp-dim-wrap { display: flex; flex-direction: column; gap: 4px; }
.mp-dim-label { font-size: 14px; color: var(--c7-muted); letter-spacing: .6px; text-transform: uppercase; }
.mp-dim-in {
  background: var(--c7-bg); border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); color: var(--c7-text);
  font-family: var(--c7-font); font-size: 18px;
  padding: 7px 10px; outline: none; width: 100%; box-sizing: border-box;
  transition: border-color .12s;
}
.mp-dim-in:focus { border-color: var(--c7-teal); }

/* ══ PROGRESS BAR ══ */
.mp-prog { background: var(--c7-border); border-radius: 2px; height: 4px; overflow: hidden; }
.mp-progb { height: 100%; background: var(--c7-teal); border-radius: 2px; transition: width .3s ease; }
.mp-progb.full { background: var(--c7-green); }

/* ══ ROLLBACK BANNER ══ */
.mp-rollback-banner {
  margin: 0 16px 0;
  background: #fff0f0; border: 1px solid #ffc9c9;
  border-radius: var(--c7-r); padding: 10px 12px; font-size: 16px;
  color: var(--c7-red); display: flex; gap: 8px;
}

/* ══ RIGHT PANEL ══ */
.mp-right { display: flex; flex-direction: column; overflow: hidden; background: var(--c7-surf2); }

/* ══ ITEMS HEADER ══ */
.mp-rh {
  padding: 0 20px;
  background: var(--c7-surf);
  border-bottom: 1px solid var(--c7-border);
  display: flex; align-items: center; gap: 12px;
  height: 52px; flex-shrink: 0;
}
.mp-rh-title {
  font-size: 18px; font-weight: 600; color: var(--c7-text);
  display: flex; align-items: center; gap: 8px;
}
.mp-rh-cnt {
  display: inline-flex; align-items: center; justify-content: center;
  background: var(--c7-surf3); color: var(--c7-muted);
  font-size: 15px; font-weight: 700; font-family: var(--c7-mono);
  min-width: 22px; height: 20px; padding: 0 6px;
  border-radius: 10px;
}
.mp-rh .sp { flex: 1; }
.mp-filter {
  background: var(--c7-bg); border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); color: var(--c7-text);
  font-size: 17px; padding: 6px 12px; outline: none; width: 180px;
  transition: border-color .12s; font-family: var(--c7-font);
}
.mp-filter:focus { border-color: var(--c7-teal); }
.mp-filter::placeholder { color: var(--c7-muted); }

/* ══ QUEUE BADGE ══ */
.mp-tb-queue {
  font-family: var(--c7-mono); font-size: 14px; color: var(--c7-muted2);
  background: var(--c7-surf3); border: 1px solid var(--c7-border);
  border-radius: 10px; padding: 2px 8px; white-space: nowrap;
}
.mp-tb-queue.busy { color: var(--c7-amber); border-color: #f2c15a; }

/* ══ ITEM LIST ══ */
.mp-list { flex: 1; overflow-y: auto; padding: 0; }
.mp-list::-webkit-scrollbar { width: 6px; }
.mp-list::-webkit-scrollbar-thumb { background: var(--c7-border2); border-radius: 3px; }
.mp-list::-webkit-scrollbar-track { background: transparent; }

/* ══ ITEM ROW — warehouse-optimised: large, clear, readable at arm's length ══ */
.mp-item {
  display: grid;
  grid-template-columns: 1fr 260px;
  align-items: center;
  min-height: 100px;
  padding: 0;
  border-bottom: 3px solid var(--c7-border2);
  border-left: 4px solid transparent;
  cursor: default;
  transition: background .08s, border-left-color .15s;
  position: relative;
}
.mp-item:hover { background: var(--c7-surf3); }

/* Pending — waiting to be scanned */
.mp-item.pending {
  border-left-color: transparent;
  background: var(--c7-surf2);
}

/* Partial — some units scanned */
.mp-item.partial {
  border-left-color: var(--c7-amber);
  background: rgba(245,158,11,0.08);
}

/* Done — fully verified ✓ — bright and unmistakable */
.mp-item.done {
  border-left: 6px solid #79c447 !important;
  border-right: 4px solid #79c447 !important;
  background: linear-gradient(90deg, rgba(16,185,129,0.25) 0%, rgba(16,185,129,0.12) 40%, rgba(16,185,129,0.08) 100%) !important;
}

/* Done banner — full-width green strip at top of done rows */
.mp-item.done::before {
  content: '';
  position: absolute;
  top: 0; left: 0; right: 0;
  height: 4px;
  background: #79c447;
  opacity: 1;
}

/* Done row bottom border — full green */
.mp-item.done::after {
  content: '';
  position: absolute;
  bottom: 0; left: 0; right: 0;
  height: 3px;
  background: rgba(16,185,129,0.55);
}

/* Rollback */
.mp-item.rollback {
  border-left-color: var(--c7-red);
  background: #fff0f0;
  animation: shake .3s ease;
}
@keyframes shake {
  0%,100% { transform: translateX(0); }
  25% { transform: translateX(-5px); }
  75% { transform: translateX(5px); }
}

/* Item info column */
.mp-item-info {
  padding: 16px 12px 16px 20px;
  display: flex; flex-direction: column; justify-content: center; gap: 5px;
  min-width: 0;
}
.mp-iname {
  font-size: 24px; font-weight: 700; color: var(--c7-text);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  line-height: 1.2;
}
.mp-isku {
  font-family: var(--c7-mono); font-size: 19px; color: var(--c7-muted);
  font-weight: 500;
}
.mp-icontainer {
  display: inline-flex; align-items: center; gap: 6px;
  width: fit-content; margin-top: 2px; padding: 3px 9px;
  border: 1px solid rgba(220,38,38,.35);
background: rgba(220,38,38,.12);
color: #b91c1c;
  font-family: var(--c7-mono); font-size: 17px; font-weight: 800;
  letter-spacing: .2px;
}
.mp-item.done .mp-iname { color: #4f9c2f; }
.mp-item.done .mp-isku  { color: #5aa632; }
.mp-item.done .mp-icontainer { color: #4f9c2f; border-color: rgba(121,196,71,.35); background: rgba(121,196,71,.12); }

/* Quantity column */
.mp-item-qty {
  display: flex;
  flex-wrap: nowrap;
  align-items: center; justify-content: center;
  padding: 16px 20px 16px 0; gap: 8px;
  white-space: nowrap;
}
.mp-iqty-main,
.mp-iqty-of {
  min-width: 64px;
  padding: 8px 10px;
  border-radius: var(--c7-r);
  font-family: var(--c7-mono); font-size: 44px; font-weight: 800;
  line-height: 1; text-align: center;
}
.mp-iqty-main {
  background: var(--c7-surf);
  border: 2px solid var(--c7-border2);
  color: var(--c7-text);
}
.mp-iqty-of {
  background: var(--c7-surf3);
  border: 2px dashed var(--c7-border2);
  color: var(--c7-muted2);
}
.mp-iqty-sep {
  font-family: var(--c7-mono); font-size: 40px; font-weight: 800;
  color: var(--c7-muted2);
}
.mp-item.done  .mp-iqty-main { color: var(--c7-green); border-color: var(--c7-green); }
.mp-item.partial .mp-iqty-main { color: var(--c7-amber); border-color: var(--c7-amber); }
.mp-undo {
  font-size: 15px; font-weight: 600; background: none;
  border: 1px solid var(--c7-border2); color: var(--c7-muted2);
  border-radius: 3px; padding: 3px 8px; cursor: pointer;
  font-family: var(--c7-font);
  transition: all .1s;
}
.mp-undo:hover { border-color: var(--c7-red); color: var(--c7-red); }
/* v3.4.0 — errored-shipment handoff banner + persisted error log */
.mp-handoff-popup {
  position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
  z-index: 2147483000; width: min(92vw, 460px);
  background: #fff; border: 3px solid var(--c7-red, #d9534f);
  border-radius: 10px; padding: 22px 20px; text-align: center;
  box-shadow: 0 12px 48px rgba(0,0,0,.45); font-family: var(--c7-font);
}
.mp-handoff-icon   { font-size: 40px; line-height: 1; margin-bottom: 8px; }
.mp-handoff-title  { font-size: 17px; font-weight: 800; color: #b8332f; margin-bottom: 8px; }
.mp-handoff-shipno {
  font-size: 30px; font-weight: 800; line-height: 1.15; color: #111;
  letter-spacing: .5px; word-break: break-all; margin-bottom: 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  user-select: all; -webkit-user-select: all;
}
.mp-handoff-action {
  font-size: 14px; font-weight: 700; color: #7a4a00;
  background: #fff7e6; border: 1px solid #f0d9a8; border-radius: 6px;
  padding: 10px 12px; margin-bottom: 10px; text-align: left;
}
.mp-handoff-action.warn { color: #8a1c18; background: #fdecea; border-color: #f2b8b5; }
.mp-handoff-reason {
  font-size: 13px; color: #444; background: #fdf2f2; border: 1px solid #f0c9c7;
  border-radius: 6px; padding: 8px 10px; margin-bottom: 10px;
  max-height: 6.5em; overflow-y: auto; word-break: break-word; text-align: left;
}
.mp-handoff-state { font-size: 14px; font-weight: 700; color: #1f5c2f; margin-bottom: 10px; }
.mp-handoff-state.warn { color: #b8332f; }
.mp-handoff-sub   { font-size: 12px; color: #777; margin-bottom: 16px; }
.mp-handoff-dismiss {
  width: 100%; padding: 13px; font-size: 16px; font-weight: 700;
  background: var(--c7-red, #d9534f); color: #fff; border: 0;
  border-radius: 6px; cursor: pointer; font-family: var(--c7-font);
}
/* v3.6.0 — the print choice. The gap is not decoration: these two must never
   read as one button with a slightly different label, because the operator is
   often reading this at arm's length on a handheld while holding a parcel. */
.mp-handoff-choices { display: flex; flex-direction: column; gap: 10px; margin-top: 4px; }
/* Shown while the handoff is still resolving. Amber, not red: nothing is
   wrong, the sheet just is not ready to print yet. */
.mp-handoff-resolving {
  font-size: 12px; font-weight: 700; color: #8a6d1a;
  background: #fdf6e0; border: 1px solid #e8d48a;
  border-radius: 5px; padding: 6px 8px; margin-bottom: 10px;
}
.mp-handoff-print {
  width: 100%; padding: 13px; font-size: 16px; font-weight: 700;
  background: var(--c7-red, #d9534f); color: #fff; border: 0;
  border-radius: 6px; cursor: pointer; font-family: var(--c7-font);
}
/* Deliberately quiet. Declining is a legitimate, common answer — it must not
   look like the dangerous one, or operators will print by reflex to avoid the
   scary-looking button, which is auto-print with extra steps. */
.mp-handoff-decline {
  width: 100%; padding: 11px; font-size: 14px; font-weight: 700;
  background: #fff; color: #555; border: 1px solid #bbb;
  border-radius: 6px; cursor: pointer; font-family: var(--c7-font);
}
.mp-handoff-print:disabled,
.mp-handoff-decline:disabled { opacity: .55; cursor: default; }
.mp-errlog-print {
  font-size: 10px; font-weight: 700; padding: 2px 8px; cursor: pointer;
  background: transparent; color: #888; border: 1px solid #ccc; border-radius: 3px;
  font-family: var(--c7-font); margin-right: 6px;
}
.mp-errlog-print:hover { color: var(--c7-red, #d9534f); border-color: var(--c7-red, #d9534f); }
.mp-errlog-print:disabled { opacity: .55; cursor: default; }
.mp-errlog { margin-bottom: 10px; border-bottom: 1px solid rgba(0,0,0,.12); padding-bottom: 8px; }
.mp-errlog-head {
  display: flex; align-items: center; justify-content: space-between;
  font-size: 11px; font-weight: 800; letter-spacing: .4px;
  text-transform: uppercase; color: #b8332f; margin-bottom: 6px;
}
.mp-errlog-clear {
  font-size: 10px; font-weight: 700; padding: 2px 8px; cursor: pointer;
  background: transparent; color: #888; border: 1px solid #ccc; border-radius: 3px;
  font-family: var(--c7-font);
}
.mp-errlog-clear:hover { color: var(--c7-red, #d9534f); border-color: var(--c7-red, #d9534f); }
.mp-errlog-row {
  padding: 6px 8px; margin-bottom: 4px; border-radius: 5px;
  background: #f6f8fa; border-left: 3px solid #9aa5b1;
}
.mp-errlog-row.warn { background: #fdf2f2; border-left-color: var(--c7-red, #d9534f); }
.mp-errlog-ship   { font-size: 13px; font-weight: 800; color: #222; }
.mp-errlog-reason { font-size: 11px; color: #555; word-break: break-word; margin: 2px 0; }
.mp-errlog-meta   { font-size: 10px; color: #888; }
.mp-locked-label {
  display: inline-block; margin-top: 4px; padding: 2px 8px;
  font-size: 11px; font-weight: 700; letter-spacing: .3px;
  color: #8a6d1a; background: #fdf6e0; border: 1px solid #e8d48a;
  border-radius: 4px; cursor: default; white-space: nowrap;
}

/* Verified banner overlay */
.mp-item.done .mp-verified-label {
  display: flex;
}
.mp-verified-label {
  display: none;
  position: absolute;
  top: 6px; right: 8px;
  background: var(--c7-green);
  color: #fff; font-size: 14px; font-weight: 700;
  letter-spacing: 0.8px; text-transform: uppercase;
  padding: 2px 8px; border-radius: 10px;
}

/* Flash animations */
@keyframes fG {
  0%   { background: rgba(16,185,129,0.15); }
  25%  { background: rgba(16,185,129,0.55); border-left-color: #4f9c2f; }
  100% { background: rgba(16,185,129,0.12); border-left-color: #79c447; }
}
@keyframes fA {
  0%   { background: rgba(245,158,11,0.05); }
  30%  { background: rgba(245,158,11,0.25); }
  100% { background: rgba(245,158,11,0.08); }
}
.mp-item.fG { animation: fG .5s ease forwards; }
.mp-item.fA { animation: fA .4s ease; }

/* ══ EMPTY STATE ══ */
.mp-empty {
  display: flex; flex-direction: column;
  align-items: center; justify-content: center;
  flex: 1; padding: 60px 20px;
  color: var(--c7-muted); text-align: center; gap: 10px;
  height: 100%;
}
.mp-empty .ico { font-size: 52px; opacity: .2; }
.mp-empty .t   { font-size: 20px; font-weight: 600; color: var(--c7-text); }
.mp-empty .s   { font-size: 17px; color: var(--c7-muted); }

/* ══ REPRINT BUTTON — inline in titlebar ══ */
.mp-reprint-btn {
  background: var(--c7-surf3);
  border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r);
  color: var(--c7-muted);
  font-family: var(--c7-font); font-size: 16px; font-weight: 600;
  padding: 0 14px; height: 30px;
  cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
  transition: background .1s, color .1s, border-color .1s;
  white-space: nowrap; flex-shrink: 0; margin-right: 10px;
}
.mp-reprint-btn:hover:not(:disabled) {
  background: #eef9fd; border-color: var(--c7-teal); color: var(--c7-teal);
}
.mp-reprint-btn:disabled { opacity: .4; cursor: not-allowed; }
.mp-reprint-btn.active { color: var(--c7-teal); border-color: var(--c7-teal); }

/* ══ UNASSIGN JOB BUTTON — inline in tabChip ══ */
.mp-unassign-btn {
  display: inline-flex; align-items: center; gap: 5px;
  margin-left: 8px;
  background: var(--c7-surf3);
  border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r);
  color: var(--c7-muted);
  font-family: var(--c7-font); font-size: 16px; font-weight: 600;
  padding: 0 12px; height: 26px;
  cursor: pointer; white-space: nowrap; flex-shrink: 0;
  transition: background .1s, color .1s, border-color .1s;
}
.mp-unassign-btn:hover:not(:disabled) {
  background: #fff0f0; border-color: var(--c7-red); color: var(--c7-red);
}
.mp-unassign-btn:disabled { opacity: .35; cursor: not-allowed; }
/* Alert state — pulsing amber border when job is blocking a load */
.mp-unassign-btn.mp-unassign-alert {
  border-color: var(--c7-amber); color: var(--c7-amber);
  background: var(--c7-amber-bg);
  animation: mpUnassignPulse 1.5s ease-in-out infinite;
}
@keyframes mpUnassignPulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(245,158,11,0); }
  50%       { box-shadow: 0 0 0 4px rgba(245,158,11,0.25); }
}

.mp-retain-wrap {
  display: flex; align-items: center; gap: 7px;
  margin-top: 10px; padding: 8px 10px;
  background: var(--c7-surf3); border: 1px solid var(--c7-border);
  border-radius: var(--c7-r); cursor: pointer; user-select: none;
}
.mp-retain-wrap input[type=checkbox] {
  width: 15px; height: 15px; accent-color: var(--c7-teal);
  cursor: pointer; flex-shrink: 0; margin: 0;
}
.mp-retain-label {
  font-size: 16px; color: var(--c7-muted); font-family: var(--c7-font);
  line-height: 1.3;
}
.mp-retain-wrap:has(input:checked) { border-color: var(--c7-teal); background: #eef9fd; }
.mp-retain-wrap:has(input:checked) .mp-retain-label { color: var(--c7-teal); }

/* ══ DETAIL COUNTER PILL — inline in titlebar tabChip ══ */
.mp-dc-pill {
  display: inline-flex; align-items: center; gap: 6px;
  margin-left: 12px;
  background: var(--c7-surf3); border: 1px solid var(--c7-border2);
  border-radius: 20px; padding: 0 12px; height: 26px;
  cursor: pointer; user-select: none; flex-shrink: 0;
  transition: border-color .12s, background .12s;
}
.mp-dc-pill:hover { border-color: var(--c7-teal); background: #eef9fd; }
.mp-dc-pill-total {
  font-family: var(--c7-mono); font-size: 17px; font-weight: 700;
  color: var(--c7-amber);
  transition: color .2s;
}
.mp-dc-pill-total.zero { color: var(--c7-green); }
.mp-dc-pill-label {
  font-size: 15px; font-weight: 500; color: var(--c7-muted);
  text-transform: uppercase; letter-spacing: .5px;
}

/* ══ DETAIL COUNTER POPOVER — drops below titlebar on pill click ══ */
.mp-dc-popover {
  position: absolute;
  top: 44px; left: 0;           /* flush under the titlebar, left-aligned */
  z-index: 500;
  width: 260px;
  background: var(--c7-surf);
  border: 1px solid var(--c7-border2);
  border-top: none;
  border-radius: 0 0 var(--c7-r) var(--c7-r);
  box-shadow: 0 8px 24px rgba(0,0,0,.5);
  overflow: hidden;
}
.mp-dc-pop-title {
  padding: 8px 12px;
  background: var(--c7-surf2);
  border-bottom: 1px solid var(--c7-border);
  font-size: 14px; font-weight: 700; letter-spacing: 1px;
  text-transform: uppercase; color: var(--c7-muted);
}
.mp-dc-body { max-height: 260px; overflow-y: auto; }
.mp-dc-body::-webkit-scrollbar { width: 4px; }
.mp-dc-body::-webkit-scrollbar-thumb { background: var(--c7-border2); border-radius: 2px; }
.mp-dc-row {
  display: flex; align-items: center; justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--c7-border);
  font-size: 16px;
}
.mp-dc-row:last-child { border-bottom: none; }
.mp-dc-row-sku {
  font-family: var(--c7-mono); font-weight: 600;
  color: var(--c7-text); min-width: 0;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  flex: 1; margin-right: 10px;
}
.mp-dc-row-qty {
  font-family: var(--c7-mono); font-size: 17px; font-weight: 700;
  color: var(--c7-amber); flex-shrink: 0; min-width: 28px; text-align: right;
}
.mp-dc-row-qty.done { color: var(--c7-green); }
.mp-dc-row.all-done { opacity: .55; }

/* ══ MULTI-TOTE AWARENESS MODAL ══ */
.mp-multitote-overlay {
  position: fixed; inset: 0; z-index: 9998;
  background: rgba(0,0,0,.6);
  animation: fadeIn .15s ease;
}
.mp-multitote-modal {
  position: fixed;
  top: 50%; left: 50%;
  transform: translate(-50%, -50%) scale(0.92);
  z-index: 9999;
  background: var(--c7-surf);
  border: 2px solid var(--c7-amber);
  border-radius: 12px;
  padding: 44px 52px;
  min-width: 520px; max-width: 640px; width: 100%;
  box-shadow: 0 32px 80px rgba(0,0,0,.75);
  animation: mpPopIn .2s cubic-bezier(.34,1.56,.64,1) forwards;
  font-family: var(--c7-font);
}
.mp-multitote-icon {
  font-size: 52px; line-height: 1; margin-bottom: 14px; text-align: center;
}
.mp-multitote-title {
  font-size: 30px; font-weight: 800; color: var(--c7-amber);
  margin-bottom: 8px; text-align: center;
}
.mp-multitote-sub {
  font-size: 18px; color: var(--c7-muted); margin-bottom: 22px; text-align: center;
  line-height: 1.4;
}
.mp-multitote-list {
  background: var(--c7-bg); border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); padding: 6px 18px;
  margin-bottom: 28px;
  display: flex; flex-direction: column; gap: 0;
}
.mp-multitote-list-item {
  display: flex; align-items: center; gap: 14px;
  font-size: 19px; color: var(--c7-text);
  padding: 12px 0; border-bottom: 1px solid var(--c7-border);
}
.mp-multitote-list-item:last-child { border-bottom: none; }
.mp-multitote-list-item .mt-idx {
  font-family: var(--c7-mono); font-size: 15px; font-weight: 700;
  color: var(--c7-muted2); min-width: 28px;
}
.mp-multitote-list-item .mt-no {
  font-family: var(--c7-mono); font-size: 26px; font-weight: 800;
  color: var(--c7-teal); letter-spacing: .5px;
}
.mp-multitote-list-item .mt-cur {
  margin-left: auto; font-size: 14px; font-weight: 800;
  color: var(--c7-green); letter-spacing: 1px; text-transform: uppercase;
}
.mp-multitote-confirm {
  width: 100%; background: var(--c7-amber); color: #173140;
  border: none; border-radius: var(--c7-r);
  padding: 18px 0; font-size: 22px; font-weight: 800;
  cursor: pointer; font-family: var(--c7-font);
  transition: background .1s; letter-spacing: .5px;
}
.mp-multitote-confirm:hover { background: #e8a824; }

/* ══ EMPTY CONTAINER POPUP ══ */
.mp-empty-popup {
  position: fixed;
  top: 50%; left: 50%;
  transform: translate(-50%, -50%) scale(0.92);
  z-index: 9999;
  background: var(--c7-surf);
  border: 2px solid var(--c7-green);
  border-radius: 12px;
  padding: 40px 48px;
  text-align: center;
  box-shadow: 0 24px 64px rgba(0,0,0,.7);
  animation: mpPopIn .2s cubic-bezier(.34,1.56,.64,1) forwards;
  min-width: 320px;
}
@keyframes mpPopIn {
  from { opacity: 0; transform: translate(-50%,-50%) scale(0.85); }
  to   { opacity: 1; transform: translate(-50%,-50%) scale(1); }
}
.mp-empty-popup-icon { font-size: 60px; line-height: 1; margin-bottom: 12px; }
.mp-empty-popup-title {
  font-size: 28px; font-weight: 800; color: var(--c7-green);
  margin-bottom: 6px; font-family: var(--c7-font);
}
.mp-empty-popup-sub {
  font-size: 18px; color: var(--c7-muted); margin-bottom: 24px;
  font-family: var(--c7-font);
}
.mp-empty-popup-dismiss {
  background: var(--c7-green); color: #fff;
  border: none; border-radius: var(--c7-r);
  padding: 12px 32px; font-size: 19px; font-weight: 700;
  cursor: pointer; font-family: var(--c7-font);
  transition: background .1s;
}
.mp-empty-popup-dismiss:hover { background: #5aa632; }
.mp-popup-overlay {
  position: fixed; inset: 0; z-index: 9998;
  background: rgba(0,0,0,.55);
  animation: fadeIn .15s ease;
}
@keyframes fadeIn { from { opacity:0; } to { opacity:1; } }

#mp-tab-close {
  display: inline-flex !important;
  align-items: center;
  justify-content: center;
  background: transparent !important;
  border: 0 !important;
  color: inherit !important;
  font-size: inherit;
  line-height: inherit;
  text-decoration: none !important;
  margin-left: 4px;
  padding: 0;
  vertical-align: middle;
  flex-shrink: 0;
  opacity: .7;
}
#mp-tab-close:hover {
  background: transparent !important;
  color: inherit !important;
  opacity: 1;
}
#mp-tab-close i.icon-close { display: inline-block; }

/* ══ EVENT CONSOLE PILL + DROPDOWN ══ */
.mp-log-pill {
  display: inline-flex; align-items: center; gap: 8px;
  height: 26px; padding: 0 12px;
  border-radius: 20px; border: 1px solid var(--c7-border2);
  background: var(--c7-surf3);
  font-family: var(--c7-mono); font-size: 13px; font-weight: 700;
  cursor: pointer; user-select: none;
  flex: 1; min-width: 0; /* grow to fill space between unassign and reprint */
  transition: border-color .12s, background .12s;
  margin: 0 12px;
}
.mp-log-pill:hover { border-color: var(--c7-teal); background: #eef9fd; }
.mp-log-pill-dot {
  width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
  background: var(--c7-muted2);
  transition: background .2s;
}
.mp-log-pill-dot.ok  { background: var(--c7-green); }
.mp-log-pill-dot.err { background: var(--c7-red); }
.mp-log-pill-label {
  color: var(--c7-muted2); font-size: 13px; letter-spacing: .3px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  flex: 1; min-width: 0;
}
.mp-log-pill-label.ok  { color: var(--c7-green); }
.mp-log-pill-label.err { color: var(--c7-red); }
.mp-log-pill-arr {
  font-size: 11px; color: var(--c7-muted2); flex-shrink: 0; margin-left: 2px;
  transition: transform .15s;
}
.mp-log-pill.open .mp-log-pill-arr { transform: rotate(180deg); }

/* ══ PICKER BADGE — sits right of the console label, left of the arrow ══ */
.mp-log-pill-picker {
  display: inline-flex; align-items: center;
  flex-shrink: 0;
  font-size: 12px; font-weight: 600;
  color: var(--c7-teal);
  background: rgba(34,211,238,.10);
  border: 1px solid rgba(34,211,238,.25);
  border-radius: 10px;
  padding: 0 7px; height: 18px;
  white-space: nowrap;
  margin-left: 4px;
}

/* ══ SHIPMENT BADGE — persistent shipment number in titlebar ══ */
.mp-ship-badge {
  display: inline-flex; align-items: center;
  flex-shrink: 0;
  font-size: 12px; font-weight: 600;
  color: var(--c7-muted2);
  background: rgba(255,255,255,.06);
  border: 1px solid rgba(255,255,255,.12);
  border-radius: 10px;
  padding: 0 8px; height: 20px;
  white-space: nowrap;
  margin-left: 6px;
  cursor: default;
}
.mp-ship-badge::before { content: '📦 '; font-size: 11px; margin-right: 3px; }
.mp-ship-badge.mp-ship-badge--error {
  color: var(--mp-red, #f87171);
  border-color: rgba(248,113,113,.35);
  background: rgba(248,113,113,.10);
}

.mp-log-popover {
  position: absolute;
  top: 44px; right: 0;
  z-index: 500;
  width: 420px;
  background: var(--c7-surf);
  border: 1px solid var(--c7-border2);
  border-top: none;
  border-radius: 0 0 var(--c7-r) var(--c7-r);
  box-shadow: 0 8px 24px rgba(0,0,0,.5);
  overflow: hidden;
  display: none;
}
.mp-log-pop-title {
  padding: 8px 12px;
  background: var(--c7-surf2);
  border-bottom: 1px solid var(--c7-border);
  font-size: 13px; font-weight: 700; letter-spacing: 1px;
  text-transform: uppercase; color: var(--c7-muted);
  display: flex; align-items: center; justify-content: space-between;
}
.mp-log-pop-clear {
  font-size: 12px; font-weight: 600; color: var(--c7-muted2);
  cursor: pointer; letter-spacing: 0; text-transform: none;
  background: none; border: none; padding: 0;
  font-family: var(--c7-font);
}
.mp-log-pop-clear:hover { color: var(--c7-red); }
.mp-log-body {
  max-height: 280px; overflow-y: auto;
}
.mp-log-body::-webkit-scrollbar { width: 4px; }
.mp-log-body::-webkit-scrollbar-thumb { background: var(--c7-border2); border-radius: 2px; }
.mp-log-row {
  display: flex; align-items: flex-start; gap: 8px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--c7-border);
  font-size: 14px;
}
.mp-log-row:last-child { border-bottom: none; }
.mp-log-row-dot {
  width: 7px; height: 7px; border-radius: 50%;
  flex-shrink: 0; margin-top: 4px;
}
.mp-log-row-dot.ok  { background: var(--c7-green); }
.mp-log-row-dot.err { background: var(--c7-red); }
.mp-log-row-msg {
  font-family: var(--c7-font); color: var(--c7-text);
  flex: 1; line-height: 1.4; word-break: break-word;
}
.mp-log-row-msg.err { color: var(--c7-red); }
.mp-log-row-msg.ok  { color: var(--c7-text); }
.mp-log-row-time {
  font-family: var(--c7-mono); font-size: 12px;
  color: var(--c7-muted2); flex-shrink: 0; margin-top: 2px;
}
.mp-log-empty {
  padding: 16px 12px; font-size: 14px;
  color: var(--c7-muted); text-align: center;
  font-family: var(--c7-font);
}

/* ══ NAV ITEM (first position in C7 sidebar) ══ */
#mp-nav-li { order: -1; }
#mp-nav {
  display: flex !important; align-items: center;
  gap: 10px; padding: 10px 12px;
  color: #fabb3d !important; font-weight: 500;
  cursor: pointer; transition: background .1s;
  text-decoration: none !important;
  position: relative;
}
#mp-nav:hover { background: rgba(245,158,11,.08); }
#mp-nav .mp-nav-icon {
  width: 20px; height: 20px; flex-shrink: 0;
  background: transparent; border-radius: 4px; overflow: hidden;
  display: flex; align-items: center; justify-content: center;
}
#mp-nav .mp-nav-icon img { width: 20px; height: 20px; object-fit: contain; border-radius: 4px; }
#mp-nav .mp-nav-label { font-size: 17px; font-weight: 500; }
#mp-nav .mp-nav-badge { display: none; }

/* ══ FINALISING / PRINTING LOCK OVERLAY ══ */
.mp-finalise-overlay {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: none;
  align-items: center;
  justify-content: center;
  background: rgba(15, 23, 42, .30);
  backdrop-filter: blur(2px);
  pointer-events: all;
}
#mp-tab-view.finalising .mp-layout,
#mp-tab-view.finalising .mp-foot {
  filter: blur(1.5px);
  opacity: .55;
}
#mp-tab-view.finalising .mp-finalise-overlay { display: flex; }
.mp-finalise-card {
  min-width: 280px;
  padding: 22px 24px;
  border: 1px solid var(--c7-border2);
  border-radius: 8px;
  background: var(--c7-surf);
  color: var(--c7-text);
  box-shadow: 0 16px 50px rgba(0,0,0,.35);
  display: flex;
  align-items: center;
  gap: 14px;
  font-size: 18px;
  font-weight: 700;
}
.mp-finalise-spinner {
  width: 28px;
  height: 28px;
  border: 3px solid var(--c7-border2);
  border-top-color: var(--c7-amber);
  border-radius: 50%;
  animation: mpSpin .75s linear infinite;
}
@keyframes mpSpin { to { transform: rotate(360deg); } }

/* ══ FOOTER STATUS BAR ══ */
.mp-foot {
  background: var(--c7-surf);
  border-top: 1px solid var(--c7-border);
  padding: 0 20px; height: 36px;
  display: flex; align-items: center; gap: 20px;
  flex-shrink: 0;
}
.mp-fi { font-size: 15px; color: var(--c7-muted); display: flex; align-items: center; gap: 4px; }
.mp-fi strong { color: var(--c7-text); font-weight: 600; font-family: var(--c7-mono); font-size: 15px; }
.mp-fi-sep { color: var(--c7-border2); }

/* ══ COLLAPSIBLE SHIPMENT CARD ══ */
.mp-ship-toggle {
  width: 100%; background: var(--c7-bg); border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); color: var(--c7-text);
  font-family: var(--c7-font); font-size: 15px; font-weight: 800;
  text-transform: uppercase; letter-spacing: 1px;
  padding: 10px 12px; cursor: pointer;
  display: flex; align-items: center; justify-content: space-between;
}
.mp-ship-toggle:hover { border-color: var(--c7-teal); }
.mp-ship-toggle .arr { transition: transform .15s; color: var(--c7-muted); }
.mp-ship-card.open .mp-ship-toggle .arr { transform: rotate(180deg); }
.mp-ship-body { display: none; margin-top: 10px; }
.mp-ship-card.open .mp-ship-body { display: block; }

/* ══ 5.1.0 — feature CSS only. The script's original look is unchanged; these
   rules use its own --c7-* palette. ══ */
:root { --mp-box: #5a3fb5; --mp-box-bg: #f1edfd; }

/* Tote / item / container rows: the input gives way so the button is never cut off. */
.mp-sg > .mp-si { min-width: 0; width: 100%; }
.mp-sg > .mp-sb { flex: 0 0 auto; }
.mp-sb.secondary { background: var(--c7-surf3); color: var(--c7-text); border: 1px solid var(--c7-border2); }
.mp-sb.secondary:hover:not(:disabled) { background: var(--c7-bg); }

.mp-print-grp { display: flex; align-items: center; gap: 6px; margin-right: 10px; flex-shrink: 0; }
.mp-print-grp .mp-reprint-btn { margin-right: 0; }
.mp-unassign-btn.mp-unassign-busy { border-style: dashed; cursor: help; animation: none; }

.mp-note { position: absolute; top: 48px; left: 50%; transform: translateX(-50%); z-index: 20; max-width: min(760px, 92%);
  padding: 10px 16px; border-radius: var(--c7-r); font: 600 17px var(--c7-font); border: 1px solid; }
.mp-note.warn { background: var(--c7-amber-bg); color: #92400e; border-color: #f2c15a; }
.mp-note.crit { background: #fff0f0; color: #b91c1c; border-color: #ffc9c9; }

/* ══ 5.1.0 — the carton step: its own colour, words and sound, so it can't be
   mistaken for the item-verify scan ══ */
.mp-carton-confirm { border: 4px solid var(--mp-box) !important; border-radius: 10px; margin: 10px 12px;
  background: var(--mp-box-bg); padding: 14px !important; animation: mpBoxPulse 1.6s ease-in-out infinite; }
@keyframes mpBoxPulse { 0%,100% { box-shadow: 0 0 0 0 rgba(90,63,181,0); } 50% { box-shadow: 0 0 0 8px rgba(90,63,181,.22); } }
.mp-carton-confirm.mp-carton-confirmed { animation: none; border-color: var(--c7-green) !important; background: var(--c7-green-bg); }
.mp-carton-confirm .mp-expected-carton { border-color: var(--mp-box); background: var(--c7-surf); }
.mp-box-step-head { display: block; font-size: 24px; font-weight: 800; color: var(--mp-box); text-transform: none; letter-spacing: 0; }
.mp-expected-title { text-transform: none !important; }
.mp-expected-name { font-size: 26px !important; }
.mp-box-scan-in { border: 3px solid var(--mp-box) !important; font-size: 22px !important; font-weight: 700; text-align: center; background: #fff !important; }
.mp-box-scan-in::placeholder { color: var(--mp-box) !important; opacity: .8; }
.mp-box-hint { min-height: 20px; font-size: 16px; font-weight: 600; color: var(--mp-box); text-align: center; }
.mp-box-hint.bad { color: var(--c7-red); }
.mp-box-shake { animation: mpBoxShake .35s ease; }
@keyframes mpBoxShake { 0%,100% { transform: none } 25% { transform: translateX(-6px) } 75% { transform: translateX(6px) } }

/* test.6 — Confirm the Carton is a popup: centred over the pack screen, the rest dimmed. */
#mp-tab-view > .mp-carton-confirm { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
  z-index: 36; width: min(620px, calc(100% - 32px)); max-height: calc(100% - 32px); overflow: auto; margin: 0;
  box-sizing: border-box; padding: 22px !important; border-width: 6px !important; border-radius: 14px;
  animation: mpBoxPop .18s ease-out, mpBoxPulse 1.6s ease-in-out .18s infinite; }
#mp-tab-view > .mp-carton-confirm .mp-box-step-head { font-size: 30px; text-align: center; margin-bottom: 6px; }
#mp-tab-view > .mp-carton-confirm .mp-expected-carton { margin-bottom: 14px; }
#mp-tab-view > .mp-carton-confirm .mp-box-scan-in { width: 100%; box-sizing: border-box; padding: 14px !important; font-size: 26px !important; }
#mp-tab-view > .mp-carton-confirm.mp-carton-confirmed { animation: none; }
#mp-tab-view > .mp-carton-confirm.mp-box-shake { animation: mpBoxPopShake .35s ease; }
@keyframes mpBoxPop { from { opacity: 0; transform: translate(-50%, -50%) scale(.92); } to { opacity: 1; transform: translate(-50%, -50%) scale(1); } }
@keyframes mpBoxPopShake { 0%,100% { transform: translate(-50%, -50%) } 25% { transform: translate(calc(-50% - 8px), -50%) } 75% { transform: translate(calc(-50% + 8px), -50%) } }
.mp-box-backdrop { display: none; position: absolute; inset: 0; z-index: 35; background: rgba(30, 16, 70, .55); }
#mp-tab-view > .mp-carton-confirm:not([style*="none"]) + .mp-box-backdrop { display: block; }
#mp-tab-view.finalising > .mp-carton-confirm, #mp-tab-view.finalising > .mp-box-backdrop { display: none !important; }
/* the title bar (Unassign Job, Reprint, Update Consignment) stays usable above the dimmed screen */
#mp-tab-view:has(> .mp-carton-confirm:not([style*="none"])) > .mp-titlebar { position: relative; z-index: 37; }

/* test.6 — the error hand-off popup lives in the pack screen (hides with it) */
#mp-tab-view > .mp-popup-overlay.mp-in-view { position: absolute; z-index: 60; }
#mp-tab-view > .mp-handoff-popup.mp-in-view { position: absolute; z-index: 61; max-height: calc(100% - 24px); overflow: auto; }

/* 5.1.12 — packed-orders list: Reprint label + Update consignment side by side */
.mp-orders-acts { display: flex; gap: 6px; flex-shrink: 0; }

/* 5.1.10 — item-row tote badge in its tote's colour */
.mp-icontainer[data-tote="blue"]   { background: #dbeafe; border-color: #2563eb; color: #1e40af; }
.mp-icontainer[data-tote="green"]  { background: #dcfce7; border-color: #16a34a; color: #166534; }
.mp-icontainer[data-tote="orange"] { background: #ffedd5; border-color: #ea580c; color: #9a3412; }
.mp-icontainer[data-tote="purple"] { background: #ede9fe; border-color: #7c3aed; color: #5b21b6; }
.mp-icontainer[data-tote="red"]    { background: #fee2e2; border-color: #dc2626; color: #b91c1c; }
.mp-icontainer[data-tote="white"]  { background: #ffffff; border-color: #6b7280; color: #374151; }
/* 5.1.10 — title bar fits: shorter last-order badge, tighter pack-time labels */
.mp-titlebar .mp-orders-btn .mp-ship-badge { max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-block; }
.mp-titlebar .mp-tb-pt .mp-pt-chip { padding: 0 8px; }
.mp-titlebar .mp-tb-pt .mp-pt-l { letter-spacing: .01em; margin-right: 4px; }

/* 5.1.9 — tidy title bar: one height, one gap; every clickable control is solid blue */
.mp-titlebar { gap: 8px; padding-right: 10px; }
.mp-titlebar .mp-titlebar-tab { margin-right: 4px; }
.mp-titlebar .mp-tb-pt, .mp-titlebar .mp-ship-mini, .mp-titlebar .mp-tools, .mp-titlebar .mp-orders-btn,
.mp-titlebar .mp-picker-chip { margin: 0; }
.mp-titlebar .mp-dc-pill, .mp-titlebar .mp-ship-mini-btn, .mp-titlebar .mp-orders-btn, .mp-titlebar .mp-tools-btn {
  height: 30px; padding: 0 12px; border-radius: 6px; border: 1px solid #2ea8d6; background: #2ea8d6; color: #fff;
  font-family: var(--c7-font); font-size: 14px; font-weight: 600; box-shadow: none;
  display: inline-flex; align-items: center; gap: 6px; cursor: pointer; white-space: nowrap; }
.mp-titlebar .mp-dc-pill:hover, .mp-titlebar .mp-ship-mini-btn:hover, .mp-titlebar .mp-orders-btn:hover, .mp-titlebar .mp-tools-btn:hover,
.mp-titlebar .mp-ship-mini.open .mp-ship-mini-btn, .mp-titlebar .mp-orders-btn.open, .mp-titlebar .mp-tools-btn.open {
  background: #1f8fbc; border-color: #1f8fbc; color: #fff; }
.mp-titlebar .mp-dc-pill { margin-left: 4px; }
.mp-titlebar .mp-dc-pill .mp-dc-pill-total, .mp-titlebar .mp-dc-pill .mp-dc-pill-total.zero { color: #fff; font-size: 15px; }
.mp-titlebar .mp-dc-pill .mp-dc-pill-label { color: #fff; font-size: 13px; font-weight: 600; letter-spacing: .03em; }
.mp-titlebar .mp-ship-mini-btn .arr, .mp-titlebar .mp-orders-arr { color: #fff; }
.mp-titlebar .mp-orders-btn .mp-ship-badge { background: transparent; border: 0; padding: 0; height: auto; color: #fff; font-size: 14px; font-weight: 600; }
.mp-titlebar .mp-orders-btn .mp-ship-badge::before { font-size: 12px; }
.mp-titlebar .mp-orders-btn .mp-ship-badge.mp-ship-badge--error { background: #dc2626; padding: 1px 6px; border-radius: 4px; }
.mp-titlebar .mp-orders-count { background: #fff; color: #1f8fbc; }
.mp-titlebar .mp-tools-btn.alert { background: var(--c7-amber); border-color: var(--c7-amber); color: #fff; }
.mp-titlebar .mp-ship-mini-body { left: auto; right: 0; }
/* not clickable: plain text and one grey group */
.mp-titlebar .mp-picker-chip { border: 0; background: transparent; padding: 0 4px; font-size: 14px; font-weight: 500; color: var(--c7-text); max-width: 260px; }
.mp-titlebar .mp-picker-l { color: var(--c7-muted2); }
.mp-titlebar .mp-tb-pt .mp-pt { gap: 0; height: 30px; border: 1px solid var(--c7-border2); border-radius: 6px; background: var(--c7-surf3); }
.mp-titlebar .mp-tb-pt .mp-pt-chip { height: 28px; border: 0; border-radius: 0; background: transparent; padding: 0 10px; }
.mp-titlebar .mp-tb-pt .mp-pt-chip + .mp-pt-chip { border-left: 1px solid var(--c7-border2); }

/* 5.1.7 — units-left count and pack times in the title bar */
.mp-titlebar .mp-tb-cnt { margin-left: 8px; height: 24px; font-size: 13px; flex-shrink: 0; white-space: nowrap; }
.mp-tb-pt { display: flex; align-items: center; margin-left: 8px; min-width: 0; flex-shrink: 1; overflow: hidden; }
.mp-tb-pt .mp-pt-team, .mp-tb-pt .mp-pt-chip { height: 28px; }
.mp-titlebar .mp-orders-btn { margin: 0 8px 0 6px; }
.mp-tb-pt .mp-pt { gap: 5px; }
.mp-titlebar .mp-tb-cnt, .mp-titlebar .mp-tb-pt, .mp-titlebar .mp-ship-mini { margin-left: 6px; }

/* 5.1.6 — Shipment Information: small expandable toggle in the title bar */
.mp-ship-mini { position: relative; margin-left: 8px; flex-shrink: 0; }
.mp-ship-mini-btn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px;
  border: 1px solid var(--c7-border2); border-radius: var(--c7-r); background: var(--c7-surf3);
  font-family: var(--c7-font); font-size: 14px; font-weight: 600; color: var(--c7-text); cursor: pointer; white-space: nowrap; }
.mp-ship-mini-btn:hover, .mp-ship-mini.open .mp-ship-mini-btn { border-color: var(--c7-teal); background: #eef9fd; color: var(--c7-teal); }
.mp-ship-mini-btn .arr { font-size: 11px; transition: transform .15s; }
.mp-ship-mini.open .mp-ship-mini-btn .arr { transform: rotate(180deg); }
.mp-ship-mini-body { display: none; position: absolute; left: 0; top: calc(100% + 7px); z-index: 600; min-width: 360px; max-width: 480px;
  padding: 8px 12px; background: var(--c7-surf); border: 1px solid var(--c7-border); border-radius: 8px;
  box-shadow: 0 10px 30px rgba(0,0,0,.18); }
.mp-ship-mini.open .mp-ship-mini-body { display: block; }
.mp-ship-mini-body .mp-crow { font-size: 14px; }
.mp-ship-mini-body .mp-cv { white-space: normal; overflow: visible; text-overflow: clip; max-width: none; text-align: right; overflow-wrap: anywhere; }
.mp-ship-mini-body .mp-ck { flex-shrink: 0; margin-right: 14px; }

/* 5.1.4 — Tools menu, "Picked by:" chip, tote colours */
.mp-titlebar-sp { flex: 1; min-width: 0; }
.mp-picker-chip { margin-left: 12px; padding: 3px 10px; border-radius: var(--c7-r); border: 1px solid var(--c7-border2);
  background: var(--c7-surf3); font-family: var(--c7-font); font-size: 15px; font-weight: 600; color: var(--c7-text);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 240px; flex-shrink: 0; }
.mp-tools { position: relative; flex-shrink: 0; margin-right: 10px; }
.mp-tools-btn { height: 30px; padding: 0 14px; border-radius: var(--c7-r); border: 1px solid var(--c7-border2);
  background: var(--c7-surf3); color: var(--c7-text); font-family: var(--c7-font); font-size: 16px; font-weight: 600;
  cursor: pointer; white-space: nowrap; }
.mp-tools-btn:hover, .mp-tools-btn.open { border-color: var(--c7-teal); background: #eef9fd; color: var(--c7-teal); }
.mp-tools-btn.alert { border-color: var(--c7-amber); color: var(--c7-amber); background: var(--c7-amber-bg);
  animation: mpUnassignPulse 1.5s ease-in-out infinite; }
.mp-tools-menu { position: absolute; right: 0; top: calc(100% + 7px); z-index: 600; min-width: 270px;
  flex-direction: column; gap: 4px; padding: 6px; background: var(--c7-surf); border: 1px solid var(--c7-border);
  border-radius: 8px; box-shadow: 0 10px 30px rgba(0,0,0,.18); }
.mp-tools-menu > button { display: flex !important; align-items: center; justify-content: flex-start; width: 100%; height: 40px;
  margin: 0 !important; padding: 0 12px; border-radius: 6px; border: 1px solid transparent; background: transparent;
  font-family: var(--c7-font); font-size: 16px; font-weight: 600; color: var(--c7-text); cursor: pointer; white-space: nowrap; }
.mp-tools-menu > button:hover:not(:disabled) { background: #eef9fd; border-color: var(--c7-teal); color: var(--c7-teal); }
.mp-tools-menu > button:disabled { opacity: .4; cursor: not-allowed; }
.mp-tools-menu > .mp-unassign-btn.mp-unassign-alert { border-color: var(--c7-amber); color: var(--c7-amber); background: var(--c7-amber-bg); animation: none; }
.mp-tools-menu > .mp-tool-abort { color: #b91c1c; }
.mp-tools-menu > .mp-tool-abort:hover:not(:disabled) { background: #fff0f0; border-color: #fca5a5; color: #b91c1c; }
.mp-ctype[data-tote] { border-left-width: 10px; }
.mp-ctype[data-tote="blue"]   { background: #dbeafe; border-color: #2563eb; }
.mp-ctype[data-tote="green"]  { background: #dcfce7; border-color: #16a34a; }
.mp-ctype[data-tote="orange"] { background: #ffedd5; border-color: #ea580c; }
.mp-ctype[data-tote="purple"] { background: #ede9fe; border-color: #7c3aed; }
.mp-ctype[data-tote="red"]    { background: #fee2e2; border-color: #dc2626; }
.mp-ctype[data-tote="white"]  { background: #ffffff; border-color: #9ca3af; }
.mp-ctype[data-tote].sel { box-shadow: 0 0 0 3px var(--c7-teal); }
/* 5.3.0 — Mispick tool, footer Last shipment + digit colours */
.mp-tools-menu > .mp-tool-mispick { color: #b45309; }
.mp-tools-menu > .mp-tool-mispick:hover:not(:disabled) { background: #fff7ed; border-color: #fdba74; color: #b45309; }
.mp-ls-btn, .mp-dc-btn { height: 26px; padding: 0 10px; border-radius: var(--c7-r); border: 1px solid var(--c7-border2); background: var(--c7-surf3);
  color: var(--c7-text); font-family: var(--c7-font); font-size: 14px; font-weight: 600; cursor: pointer; white-space: nowrap; }
.mp-ls-btn:hover:not(:disabled), .mp-dc-btn:hover, .mp-dc-btn.open { border-color: var(--c7-teal); color: var(--c7-teal); }
.mp-ls-btn:disabled { opacity: .5; cursor: default; }
.mp-ls-btn .mp-ls-no { font-family: var(--c7-mono); }
.mp-dc-slot { gap: 6px; }
.mp-dc-row { gap: 3px; align-items: center; }
.mp-dc-sw { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 4px;
  border: 1px solid var(--c7-border2); font-family: var(--c7-mono); font-size: 13px; font-weight: 700; color: var(--c7-muted); background: transparent; }
.mp-ls-pop { position: fixed; left: 16px; bottom: 44px; z-index: 700; width: min(640px, calc(100vw - 32px)); max-height: 60vh; overflow: auto;
  background: var(--c7-surf); color: var(--c7-text); border: 1px solid var(--c7-border); border-radius: 8px; box-shadow: 0 10px 30px rgba(0,0,0,.22);
  padding: 12px 14px; font-family: var(--c7-font); font-size: 15px; box-sizing: border-box; }
.mp-ls-head { display: flex; align-items: center; gap: 10px; margin-bottom: 6px; }
.mp-ls-pno { font-family: var(--c7-mono); font-size: 18px; }
.mp-ls-st { font-size: 13px; font-weight: 700; color: var(--c7-muted); }
.mp-ls-st-done { color: #15803d; } .mp-ls-st-error { color: #b91c1c; }
.mp-ls-x { margin-left: auto; border: 0; background: transparent; font-size: 22px; line-height: 1; cursor: pointer; color: var(--c7-muted); }
.mp-ls-meta { color: var(--c7-muted); margin-bottom: 4px; }
.mp-ls-err { color: #b91c1c; font-weight: 700; margin-bottom: 4px; }
.mp-ls-tbl { width: 100%; border-collapse: collapse; margin-top: 6px; }
.mp-ls-tbl th { text-align: left; font-size: 13px; color: var(--c7-muted); border-bottom: 1px solid var(--c7-border); padding: 4px 6px; }
.mp-ls-tbl td { padding: 4px 6px; border-bottom: 1px solid var(--c7-border2); }
.mp-ls-tbl td:first-child { font-family: var(--c7-mono); white-space: nowrap; }
.mp-ls-tbl td:last-child { text-align: right; font-weight: 700; white-space: nowrap; }
.mp-ls-off { color: #b91c1c; }

/* 5.1.1 — packed-orders list from Metabase: per-order pack time */
.mp-orders-time-chip { font-family: var(--c7-mono); font-size: 13px; font-weight: 700; color: var(--c7-text); white-space: nowrap; }
.mp-orders-note { padding: 6px 14px; font-size: 13px; color: #92400e; background: var(--c7-amber-bg); }

/* 5.1.0 — pack-time strip next to Items to Pack */
.mp-rh-title { white-space: nowrap; flex-shrink: 0; }
.mp-rh .sp { min-width: 0; }
.mp-pt { display: flex; align-items: center; gap: 6px; font-family: var(--c7-font); font-size: 13px; color: var(--c7-text); flex-wrap: nowrap; min-width: 0; flex-shrink: 1; overflow: hidden; }
.mp-pt.stale { opacity: .6; }
.mp-pt-l { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--c7-muted2); margin-right: 5px; }
.mp-pt-team, .mp-pt-chip { display: inline-flex; align-items: center; height: 30px; padding: 0 8px; flex-shrink: 0; border: 1px solid var(--c7-border2);
  border-radius: var(--c7-r); background: var(--c7-surf); white-space: nowrap; }
.mp-pt-cat { padding: 2px 6px; margin-left: 1px; border-radius: 10px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--c7-muted); }
.mp-pt-cat.on { background: var(--c7-teal); color: #fff; }
.mp-pt-v { font-weight: 800; font-size: 15px; font-variant-numeric: tabular-nums; }
.mp-pt-pm { margin-left: 5px; padding: 1px 6px; border-radius: 10px; font-weight: 800; font-size: 13px; font-variant-numeric: tabular-nums; }
.mp-pt-pm.good { background: var(--c7-green-bg); color: #3f7f24; }
.mp-pt-pm.slow { background: #fff0f0; color: #b91c1c; }
.mp-pt-chip.brk .mp-pt-v { color: var(--c7-muted2); }

/* test.8 — order badge: its own button, with the list of orders packed here */
.mp-orders-btn { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px 0 4px; margin: 0 16px 0 10px;
  background: var(--c7-surf); border: 1px solid var(--c7-border2); border-radius: var(--c7-r); cursor: pointer;
  font-family: var(--c7-font); flex-shrink: 0; color: var(--c7-text); }
.mp-orders-btn:hover, .mp-orders-btn.open { border-color: var(--c7-teal); background: #eef9fd; }
.mp-orders-btn .mp-ship-badge { margin-left: 0; height: 22px; font-size: 13px; cursor: pointer; }
.mp-orders-count { min-width: 20px; height: 20px; padding: 0 6px; border-radius: 10px; background: var(--c7-teal); color: #fff;
  font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; }
.mp-orders-arr { font-size: 12px; color: var(--c7-muted); }
.mp-orders-pop { position: absolute; top: 44px; z-index: 500; width: min(600px, calc(100% - 16px)); max-height: 70%; overflow: auto;
  background: var(--c7-surf); border: 1px solid var(--c7-border); border-radius: 0 0 8px 8px; box-shadow: 0 10px 30px rgba(0,0,0,.18);
  font-family: var(--c7-font); color: var(--c7-text); }
.mp-orders-head { position: sticky; top: 0; display: flex; justify-content: space-between; align-items: center; padding: 10px 14px;
  background: var(--c7-surf2); border-bottom: 1px solid var(--c7-border); font-weight: 700; font-size: 15px; }
.mp-orders-sub { font-weight: 600; font-size: 13px; color: var(--c7-muted2); }
.mp-orders-empty { padding: 18px 14px; color: var(--c7-muted2); font-size: 15px; }
.mp-orders-day { padding: 8px 14px 4px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--c7-muted2); }
.mp-orders-row { display: flex; align-items: center; gap: 10px; padding: 8px 14px; border-top: 1px solid var(--c7-border); }
.mp-orders-info { flex: 1; min-width: 0; }
.mp-orders-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mp-orders-time { font-family: var(--c7-mono); font-size: 13px; color: var(--c7-muted2); }
.mp-orders-no { font-weight: 700; font-size: 15px; }
.mp-orders-st { font-size: 12px; font-weight: 700; padding: 1px 8px; border-radius: 10px; }
.mp-orders-st.ok { background: var(--c7-green-bg); color: #4f9c2f; }
.mp-orders-st.err { background: #fff0f0; color: #b91c1c; }
.mp-orders-st.run { background: var(--c7-amber-bg); color: #92400e; }
.mp-orders-meta { font-size: 13px; color: var(--c7-muted2); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mp-orders-fix { flex-shrink: 0; font: 600 13px var(--c7-font); padding: 5px 10px; border-radius: var(--c7-r); cursor: pointer;
  border: 1px solid var(--c7-border2); background: var(--c7-surf); color: var(--c7-text); }
.mp-orders-fix:hover { border-color: var(--c7-teal); color: var(--c7-teal); }

/* test.6 — ✕ on the finishing card */
.mp-nl9-fin-x { margin-left: 10px; width: 34px; height: 34px; border-radius: 50%; border: 2px solid currentColor;
  background: #fff; color: inherit; font-size: 18px; font-weight: 800; line-height: 1; cursor: pointer; flex: 0 0 auto; }
.mp-nl9-fin-x:hover { background: rgba(0,0,0,.06); }

/* ══ 5.1.0 — UPDATE CONSIGNMENT panel ══ */
.mp-uc-overlay { position: fixed; inset: 0; z-index: 2147483640; background: rgba(0,0,0,.5);
  display: flex; align-items: center; justify-content: center; font-family: var(--c7-font); }
.mp-uc-card { background: var(--c7-surf); color: var(--c7-text); width: min(860px, 94vw); max-height: 88vh; overflow: auto;
  border-radius: 10px; border: 1px solid var(--c7-border); box-shadow: 0 16px 48px rgba(0,0,0,.3); }
.mp-uc-head { display: flex; align-items: center; gap: 10px; padding: 16px 20px; border-bottom: 1px solid var(--c7-border); border-top: 4px solid var(--c7-teal); border-radius: 10px 10px 0 0; }
.mp-uc-head h2 { margin: 0; font-size: 22px; font-weight: 700; }
.mp-uc-x { margin-left: auto; background: none; border: 0; font-size: 26px; cursor: pointer; color: var(--c7-muted2); }
.mp-uc-body { padding: 16px 20px; display: flex; flex-direction: column; gap: 14px; font-size: 17px; }
.mp-uc-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.mp-uc-in { font: inherit; font-size: 18px; padding: 8px 10px; border: 1px solid var(--c7-border2); border-radius: var(--c7-r); color: var(--c7-text); background: #fff; }
.mp-uc-in:focus { outline: none; border-color: var(--c7-teal); }
.mp-uc-btn { font: inherit; font-weight: 600; font-size: 17px; padding: 9px 16px; border-radius: var(--c7-r); cursor: pointer;
  border: 1px solid var(--c7-border2); background: var(--c7-surf); color: var(--c7-text); }
.mp-uc-btn:hover:not(:disabled) { background: var(--c7-surf3); }
.mp-uc-btn:disabled { opacity: .45; cursor: not-allowed; }
.mp-uc-btn.primary { background: var(--c7-teal); border-color: var(--c7-teal); color: #fff; }
.mp-uc-btn.primary:hover:not(:disabled) { background: #1985ac; }
.mp-uc-table { width: 100%; border-collapse: collapse; }
.mp-uc-table th { text-align: left; font-size: 13px; text-transform: uppercase; letter-spacing: .05em; color: var(--c7-muted2); padding: 6px; border-bottom: 1px solid var(--c7-border); }
.mp-uc-table td { padding: 6px; border-bottom: 1px solid var(--c7-border); vertical-align: middle; }
.mp-uc-table td .mp-uc-in { width: 84px; }
.mp-uc-table td.trk { font-family: var(--c7-mono); font-size: 13px; color: var(--c7-muted2); }
.mp-uc-table tr.new td.trk { color: var(--c7-teal); }
.mp-uc-msg { padding: 10px 12px; border-radius: var(--c7-r); font-size: 16px; display: none; }
.mp-uc-msg.ok { display: block; background: var(--c7-green-bg); color: #4f9c2f; }
.mp-uc-msg.err { display: block; background: #fff0f0; color: #b91c1c; }
.mp-uc-msg.info { display: block; background: var(--c7-surf3); color: var(--c7-text); }
.mp-uc-foot { display: flex; gap: 10px; justify-content: flex-end; padding: 14px 20px; border-top: 1px solid var(--c7-border); background: var(--c7-surf2); border-radius: 0 0 10px 10px; }
.mp-uc-pick { display: flex; flex-direction: column; gap: 6px; }
</style>`);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 8.  DOM HELPERS
  // ─────────────────────────────────────────────────────────────────────────────

  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'cls') el.className = v;
      else if (k === 'style') el.style.cssText = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    }
    for (const kid of kids) {
      if (typeof kid === 'string') el.append(kid);
      else if (kid) el.append(kid);
    }
    return el;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 9.  UI REFS & BUILD
  // ─────────────────────────────────────────────────────────────────────────────

  let R = {}; // live DOM refs
  let _queuePollInterval = null;
  let _autoReloadAfterClose = false;
  let _autoLoadInFlight = false;

  /**
   * Measure the actual Canary7 content area from the DOM and position
   * the tab view to fill it exactly — works regardless of C7 version/layout.
   * Falls back to sidebar-width + header-height heuristics if DOM measurement fails.
   */
  function positionTabView(view) {
    const sidebar = document.querySelector('div.sidebar, .sidebar');
    const tabBar  = document.querySelector('ul.nav.nav-tabs[role="tablist"]');
    let top = 56, left = 200;
    if (sidebar) { const r = sidebar.getBoundingClientRect(); left = Math.round(r.right); }
    if (tabBar)  { const r = tabBar.getBoundingClientRect();  top  = Math.round(r.bottom); }
    view.style.top    = top  + 'px';
    view.style.left   = left + 'px';
    view.style.right  = '0px';
    view.style.bottom = '0px';
  }

  function buildUI() {
    // Always start Malpa Pack clean. Native C7 can leave retained source tote
    // state checked/preloaded after refresh; this script should not inherit it.
    resetRetainedToteState();

    // Find the native C7 tab bar
    const tabBar = document.querySelector('ul.nav.nav-tabs[role="tablist"]');
    if (!tabBar) {
      console.error('[MalpaPack] Cannot find C7 tab bar');
      return;
    }

    // ── Inject native tab chip into C7 tab bar ────────────────────────────
    const _logoUrl = 'data:image/png;base64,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';

    const tabLi = document.createElement('li');
    tabLi.id        = 'mp-tab-li';
    tabLi.className = 'nav-item ng-star-inserted active';

    // Build with createElement — browsers strip nested <a> inside <a> when using
    // innerHTML, but Angular's own tabs use this structure. createElement bypasses
    // the browser's HTML parser sanitisation.
    const tabA = document.createElement('a');
    tabA.className = 'nav-link active';
    tabA.href = 'javascript:void(0);';
    tabA.setAttribute('role', 'tab');
    tabA.setAttribute('aria-selected', 'true');

    const tabSpan = document.createElement('span');

    const tabDdWrap = document.createElement('div');
    tabDdWrap.className = 'dropdown inherit-dropdown d-inline-block ng-star-inserted';
    const tabDd = document.createElement('div');
    tabDd.setAttribute('aria-expanded', 'false');
    tabDd.setAttribute('aria-haspopup', 'true');
    tabDd.className = 'tab-dropdown';
    const tabImg = document.createElement('img');
    tabImg.src = _logoUrl;
    tabImg.style.cssText = 'width:14px;height:14px;border-radius:3px;object-fit:cover;vertical-align:middle;margin-right:4px';
    tabImg.onerror = () => tabImg.style.display = 'none';
    tabDd.appendChild(tabImg);
    tabDd.appendChild(document.createTextNode('Malpa Pack \u00a0'));
    tabDdWrap.appendChild(tabDd);

    // Close button — sibling of the dropdown, inside nav-link (matches C7 exactly)
    const tabClose = document.createElement('a');
    tabClose.id        = 'mp-tab-close';
    tabClose.className = 'ng-star-inserted';
    tabClose.href      = 'javascript:void(0);';
    // i.icon-close is hidden by CSS; ::after renders the × character
    const tabCloseI = document.createElement('i');
    tabCloseI.className = 'icon-close';
    tabClose.appendChild(tabCloseI);

    tabA.appendChild(tabSpan);
    tabA.appendChild(tabDdWrap);
    tabA.appendChild(tabClose);
    tabLi.appendChild(tabA);

    // ── Tab switching logic ───────────────────────────────────────────────
    // Two mechanisms working together:
    // 1. Direct click on our tab → show view
    // 2. Direct click on another C7 tab → hide view immediately
    // 3. Poll checks if our li was REMOVED by Angular navigation → hide view
    //    (does NOT check active class — that would fight other-tab clicks)

    let _mpViewVisible = true; // track our intended state

    function activateMalpaTab() {
      tabBar.querySelectorAll('li.nav-item').forEach(li => {
        if (li.id !== 'mp-tab-li') {
          li.classList.remove('active');
          const a = li.querySelector('a.nav-link');
          if (a) { a.classList.remove('active'); a.setAttribute('aria-selected','false'); }
        }
      });
      tabLi.classList.add('active');
      tabA.classList.add('active');
      tabA.setAttribute('aria-selected','true');
      const mpView = document.getElementById('mp-tab-view');
      if (mpView) mpView.style.display = 'flex';
      _mpViewVisible = true;
    }

    // Our tab clicked
    tabA.addEventListener('click', (e) => {
      e.preventDefault();
      activateMalpaTab();
    });

    // Close button clicked
    tabClose.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeUI();
    });


    // Any other C7 tab clicked → hide our view immediately
    tabBar.addEventListener('click', (e) => {
      const li = e.target.closest('li.nav-item');
      if (li && li.id !== 'mp-tab-li') {
        const mpView = document.getElementById('mp-tab-view');
        if (mpView) mpView.style.display = 'none';
        tabLi.classList.remove('active');
        tabA.classList.remove('active');
        tabA.setAttribute('aria-selected', 'false');
        _mpViewVisible = false;
      }
    }, true);

    // Sidebar nav click → C7 opens a new tab and switches to it.
    // We need to hide our view when the sidebar is clicked (any item).
    const sidebar = document.querySelector('div.sidebar, .sidebar, nav.sidebar');
    if (sidebar) {
      sidebar.addEventListener('click', (e) => {
        const mpView = document.getElementById('mp-tab-view');
        if (!mpView) return;
        // Only hide if the click is on a nav link (not search, not our item)
        const navLink = e.target.closest('a.nav-link, li.nav-item');
        if (navLink && navLink.id !== 'mp-nav' && !navLink.contains(document.getElementById('mp-nav'))) {
          mpView.style.display = 'none';
          tabLi.classList.remove('active');
          tabA.classList.remove('active');
          tabA.setAttribute('aria-selected', 'false');
          _mpViewVisible = false;
        }
      }, true);
    }

    // Poll checks two things:
    // 1. If our li was REMOVED by Angular navigation → hide view
    // 2. If another tab became active (C7 gave it active class) → hide our view
    //    This handles sidebar-opened tabs that Angular activates directly
    window._mpTabPoll = setInterval(() => {
      const mpView = document.getElementById('mp-tab-view');
      if (!mpView) { clearInterval(window._mpTabPoll); return; }
      const mpLi = document.getElementById('mp-tab-li');
      if (!mpLi) {
        mpView.style.display = 'none';
        _mpViewVisible = false;
        return;
      }
      // Check if C7 activated another tab (Angular router added active to a different li)
      if (_mpViewVisible) {
        const anotherActive = tabBar.querySelector('li.nav-item.active:not(#mp-tab-li)');
        if (anotherActive) {
          mpView.style.display = 'none';
          tabLi.classList.remove('active');
          tabA.classList.remove('active');
          tabA.setAttribute('aria-selected', 'false');
          _mpViewVisible = false;
        }
      }
    }, 200);

    tabBar.appendChild(tabLi);

    // ── Main view — fixed positioned, covers C7 content area ──────────────
    const view = h('div', { id: 'mp-tab-view' });
    view.style.cssText = 'display:flex;flex-direction:column;';

    // ── Titlebar with queue badge ─────────────────────────────────────────
    const titlebar   = h('div', { cls: 'mp-titlebar' });
    const tabChip    = h('div', { cls: 'mp-titlebar-tab' });
    const queueBadge = h('span', { cls: 'mp-titlebar-queue', style: 'display:none' }, 'QUEUE 0');
    tabChip.append(
      (() => {
        const ic = h('span', { cls: 'mp-titlebar-icon' });
        const im = document.createElement('img');
        im.src = 'data:image/png;base64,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';
        im.style.cssText = 'width:100%;height:100%;object-fit:cover;border-radius:4px';
        im.onerror = () => { ic.innerHTML = ''; const fb = document.createElement('span'); fb.className = 'mp-titlebar-icon-fb'; fb.textContent = 'M'; ic.append(fb); };
        ic.append(im); return ic;
      })(),
      h('span', { cls: 'mp-titlebar-name' }, 'Malpa Pack'),
    );

    // ── Detail counter pill — sits in tabChip, right of "Malpa Pack" ─────
    // Hidden until a container is loaded. Click opens a dropdown popover.
    const dcPill = h('div', { cls: 'mp-dc-pill', style: 'display:none' });
    const dcPillTotal = h('span', { cls: 'mp-dc-pill-total' }, '0');
    const dcPillLabel = h('span', { cls: 'mp-dc-pill-label' }, 'Units to Pack');
    dcPill.append(dcPillTotal, dcPillLabel);

    // Popover — drops below the titlebar, aligned to pill
    const dcPopover = h('div', { cls: 'mp-dc-popover', style: 'display:none' });
    const dcPopoverTitle = h('div', { cls: 'mp-dc-pop-title' }, 'Units left by SKU');
    const dcBody = h('div', { cls: 'mp-dc-body' });
    dcPopover.append(dcPopoverTitle, dcBody);

    // Alias dcTotal → dcPillTotal for updateDetailCounter compatibility
    const dcTotal = dcPillTotal;
    const dcPanel = dcPill; // used by hide/show logic in reset functions

    // Toggle popover on pill click
    dcPill.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = dcPopover.style.display !== 'none';
      dcPopover.style.display = isOpen ? 'none' : '';
    });
    // Close popover on outside click
    document.addEventListener('click', () => { dcPopover.style.display = 'none'; });

    tabChip.append(dcPill);

    // ── Unassign Job button — sits in tabChip, right of detail pill ───────
    // Enabled when a job_id is known (from successful GPC or from job lookup on error).
    const unassignBtn = h('button', { cls: 'mp-unassign-btn' }, '⛔ Unassign Job');
    unassignBtn.disabled = true;
    unassignBtn.title = 'Enter a tote number, then click to unassign its job';
    unassignBtn.addEventListener('click', async () => {
      // 5.1.0 — never pull a job out from under work that is still running.
      const busyWhy = unassignBlockedReason();
      if (busyWhy) {
        flashNote(`🔒 Unassign is locked: ${busyWhy}`, 'warn');
        setStatus(`Can't unassign now — ${busyWhy}`, 'warn');
        EventLog.err(`Unassign refused: ${busyWhy}`);
        beep('err');
        return;
      }
      unassignBtn.disabled = true;

      try {
        // Resolve job_id — use cached value if available, otherwise look up from tote input
        let jobId = _currentJobId;
        if (!jobId) {
          const containerNo = R.toteIn?.value?.trim();
          if (!containerNo) {
            setStatus('Enter a tote number first, then click Unassign Job.', 'warn');
            unassignBtn.disabled = false;
            return;
          }
          unassignBtn.textContent = '⛔ Looking up job…';
          setStatus(`Looking up job for container ${containerNo}…`, 'loading');
          jobId = await fetchJobIdByContainer(containerNo);
          _currentJobId = jobId;
        }

        // Re-check: the job lookup above awaited, and a load may have started.
        const busyNow = unassignBlockedReason();
        if (busyNow) throw new Error(`stopped — ${busyNow}`);
        unassignBtn.textContent = '⛔ Unassigning…';
        setStatus(`Unassigning job ${jobId}…`, 'loading');
        try {
          await unassignJob(jobId);
        } catch (e) {
          // Already free is the outcome the operator wanted.
          if (!/already unassigned/i.test(String(e.message))) throw e;
        }
        try { JR.release(jobId); } catch (_) {}

        _currentJobId = null;
        unassignBtn.classList.remove('mp-unassign-alert');
        unassignBtn.textContent = '✓ Job Unassigned';
        unassignBtn.title = 'Job unassigned — click Load to proceed';
        setStatus(`Job ${jobId} unassigned — click Load to proceed.`, 'ok');
        EventLog.ok(`Job ${jobId} unassigned successfully.`);
        beep('ok');
        // Re-focus tote input so operator can immediately hit Load
        setTimeout(() => {
          unassignBtn.textContent = '⛔ Unassign Job';
          unassignBtn.disabled = false;
          R.toteIn && R.toteIn.focus();
        }, 1500);

      } catch (err) {
        unassignBtn.textContent = '⛔ Unassign Failed';
        setStatus(`Unassign error: ${err.message}`, 'err');
        EventLog.err(`Unassign job failed: ${err.message}`);
        beep('err');
        setTimeout(() => {
          unassignBtn.textContent = '⛔ Unassign Job';
          unassignBtn.disabled = false;
        }, 2500);
      }
    });
    tabChip.append(unassignBtn);

    // Popover is appended to view after view is created (needs to be outside tabChip flow)
    // ── Shipment number badge — persistent in titlebar for troubleshooting ──
    // Shows the shipment number of the last loaded tote. Stays visible after
    // the order completes so operators can look up the shipment if a label
    // failed or a consign error occurred.
    const shipBadge = h('span', { cls: 'mp-ship-badge', id: 'mp-ship-badge', title: 'Last shipment scanned' }, '—');

    // ── Reprint Label button — inline in titlebar, right of spacer ───────
    const reprintBtn = h('button', { cls: 'mp-reprint-btn' }, '🖨 Reprint Last Label');
    reprintBtn.disabled = true;
    reprintBtn.title = 'No label to reprint yet — complete a consignment first';
    reprintBtn.addEventListener('click', async () => {
      if (!_lastConsignmentId) return;
      reprintBtn.disabled = true;
      reprintBtn.textContent = '🖨 Reprinting…';
      try {
        await reprintLabel(_lastConsignmentId);
        reprintBtn.textContent = '✓ Sent to Printer';
        reprintBtn.classList.add('active');
        setTimeout(() => {
          reprintBtn.textContent = '🖨 Reprint Last Label';
          reprintBtn.classList.remove('active');
          reprintBtn.disabled = false;
        }, 2000);
      } catch (err) {
        reprintBtn.textContent = '✕ Reprint Failed';
        setTimeout(() => {
          reprintBtn.textContent = '🖨 Reprint Last Label';
          reprintBtn.disabled = false;
        }, 2500);
      }
    });

    // ── Event Console pill — sits between spacer and reprint button ──────
    const logPill   = h('div', { cls: 'mp-log-pill', id: 'mp-log-pill' });
    const logDot    = h('div', { cls: 'mp-log-pill-dot', id: 'mp-log-dot' });
    const logLbl    = h('div', { cls: 'mp-log-pill-label', id: 'mp-log-label' }, 'Console');
    const pickerBadge = h('span', { cls: 'mp-log-pill-picker', id: 'mp-picker-badge', style: 'display:none' });
    const logArr    = h('span', { cls: 'mp-log-pill-arr' }, '▼');
    logPill.append(logDot, logLbl, pickerBadge, logArr);

    const logPopover = h('div', { cls: 'mp-log-popover', id: 'mp-log-popover' });
    const logPopTitle = h('div', { cls: 'mp-log-pop-title' });
    logPopTitle.append(
      document.createTextNode('Event Console'),
    );
    const logClearBtn = h('button', { cls: 'mp-log-pop-clear' }, 'Clear');
    logPopTitle.append(logClearBtn);
    const logBody = h('div', { cls: 'mp-log-body', id: 'mp-log-body' });
    logBody.append(h('div', { cls: 'mp-log-empty' }, 'No events yet this shipment.'));
    logPopover.append(logPopTitle, logBody);

    // Toggle popover on pill click; lazy-render entries each open
    logPill.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = logPopover.style.display === 'block';
      logPopover.style.display = open ? 'none' : 'block';
      logPill.classList.toggle('open', !open);
      if (!open) EventLog._renderInto(logBody);
    });
    logClearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      EventLog.clear();
    });
    // Close on outside click — deferred so the pill's own click doesn't immediately close it
    document.addEventListener('click', (e) => {
      if (!logPill.contains(e.target) && !logPopover.contains(e.target)) {
        logPopover.style.display = 'none';
        logPill.classList.remove('open');
      }
    });

    // 5.1.0 — fix a consignment's parcels at AusPost and reprint (see UC).
    const updConsBtn = h('button', { cls: 'mp-reprint-btn mp-updcons-btn', title: 'Change the boxes on a consignment at AusPost and reprint its labels' }, '📦 Update Consignment');
    updConsBtn.addEventListener('click', (e) => { e.stopPropagation(); UC.open(); });
    const printGrp = h('div', { cls: 'mp-print-grp' });
    printGrp.append(reprintBtn, updConsBtn);
    // 5.1.0-test.8 — the order badge is its own button (it sat against Reprint
    // and read as part of it). It opens the list of orders this packer packed.
    const ordersBtn = h('button', { cls: 'mp-orders-btn', id: 'mp-orders-btn', type: 'button', title: 'Last order. Click for every order you packed here' });
    const ordersCount = h('span', { cls: 'mp-orders-count', id: 'mp-orders-count' }, '0');
    ordersBtn.append(shipBadge, ordersCount, h('span', { cls: 'mp-orders-arr' }, '▾'));
    // 5.1.4 — the Event Console is gone from the window (EventLog still keeps it,
    // off-screen, for the error log). Who picked the tote gets its own chip.
    // Unassign Job, Abort order, Reprint and Update Consignment live in Tools.
    logPill.style.display = 'none';
    pickerBadge.className = 'mp-picker-chip';
    const toolsWrap = h('div', { cls: 'mp-tools' });
    const toolsBtn = h('button', { cls: 'mp-tools-btn', id: 'mp-tools-btn', type: 'button',
      title: 'Unassign Job, Abort order, Reprint Last Label, Update Consignment, Mispick' }, '🛠 Tools ▾');
    const toolsMenu = h('div', { cls: 'mp-tools-menu', id: 'mp-tools-menu', style: 'display:none' });
    toolsMenu.append(unassignBtn, reprintBtn, updConsBtn);   // Abort order is added by AB, after Unassign
    toolsWrap.append(toolsBtn, toolsMenu);
    const _toolsHide = () => { toolsMenu.style.display = 'none'; toolsBtn.classList.remove('open'); };
    toolsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (toolsMenu.style.display === 'none') { toolsMenu.style.display = 'flex'; toolsBtn.classList.add('open'); }
      else _toolsHide();
    });
    // Capture phase: some items stop propagation (Update Consignment). Close after their own click runs.
    toolsMenu.addEventListener('click', (e) => { if (e.target.closest('button') && !e.target.closest('button').disabled) setTimeout(_toolsHide, 0); }, true);
    document.addEventListener('click', (e) => { if (!toolsWrap.contains(e.target)) _toolsHide(); });
    // A job blocking a load makes Unassign pulse; show that on Tools, since the menu is closed.
    setInterval(() => { try { toolsBtn.classList.toggle('alert', unassignBtn.classList.contains('mp-unassign-alert')); } catch (_) {} }, 400);
    titlebar.append(tabChip, pickerBadge, h('div', { cls: 'mp-titlebar-sp' }), logPill, ordersBtn, toolsWrap);
    view.append(titlebar);
    view.append(dcPopover); // popover sits outside tabChip so it can overflow below titlebar
    view.append(logPopover); // log popover also outside tabChip, right-aligned
    // 5.1.0-test.8 — PK is defined further down the script: attach once it exists.
    const _pkAttach = () => { try { if (typeof PK !== 'undefined' && PK) PK.attach(ordersBtn, view); else setTimeout(_pkAttach, 200); } catch (_) {} };
    _pkAttach();

    // ── Layout: left panel + right panel ──────────────────────────────────
    const layout = h('div', { cls: 'mp-layout' });

    // ════════════ LEFT PANEL ═════════════════════════════════════════════

    const left = h('div', { cls: 'mp-left' });

    // ── Profile section ──────────────────────────────────────────────────
    const profSection = h('div', { cls: 'mp-section' });
    const profLbl     = h('label', { cls: 'mp-lbl' }, 'Packing Profile');
    const profDd      = h('div', { cls: 'mp-dd' });
    const profBtn     = h('div', { cls: 'mp-dd-btn', tabindex: '0' });
    const profBtnTxt  = h('span', {}, 'Loading profiles…');
    const profBtnArr  = h('span', { cls: 'arr' }, '▼');
    profBtn.append(profBtnTxt, profBtnArr);
    const profList = h('div', { cls: 'mp-dd-list', style: 'display:none' });
    profDd.append(profBtn, profList);
    const profSel = {
      _profiles: [], _value: '', _btn: profBtn, _btnTxt: profBtnTxt, _list: profList,
      get value() { return this._value; },
      set disabled(v) {
        profBtn.style.opacity = v ? '.5' : '';
        profBtn.style.pointerEvents = v ? 'none' : '';
      },
      get disabled() { return profBtn.style.pointerEvents === 'none'; },
      innerHTML: '',
    };
    profSection.append(profLbl, profDd);

    // ── Location section ─────────────────────────────────────────────────
    const locSection = h('div', { cls: 'mp-section' });
    // Declare always so R refs never throw ReferenceError
    let locIn = null, locBtn = null, locGrp = null;
    // When auto-set: render compactly at top as a confirmation strip, not a form
    if (_preloadedLocationId) {
      locSection.style.cssText = 'padding:8px 16px;border-bottom:1px solid var(--c7-border);background:rgba(16,185,129,0.06);flex-shrink:0';
      const locConfirm = h('div', {}, '');
      locConfirm.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:16px;color:var(--c7-muted)';
      locConfirm.innerHTML = `<span style="color:var(--c7-green);font-size:18px">✓</span> Pack location <strong style="color:var(--c7-text);font-family:var(--c7-mono)">${_preloadedLocation}</strong> <span style="margin-left:auto;font-size:14px;color:var(--c7-muted2);cursor:pointer" id="mp-loc-edit">change</span>`;
      locSection.appendChild(locConfirm);
      // "change" link restores the full input
      setTimeout(() => {
        const editLink = document.getElementById('mp-loc-edit');
        if (editLink) editLink.addEventListener('click', () => {
          locSection.style.cssText = 'padding:14px 16px;border-bottom:1px solid var(--c7-border);flex-shrink:0';
          locSection.innerHTML = '';
          const lbl2 = h('label', { cls: 'mp-lbl' }, 'Pack-To Location');
          const grp2 = h('div', { cls: 'mp-sg' });
          const in2  = h('input', { cls: 'mp-si', type: 'text', value: _preloadedLocation || '', autocomplete: 'off' });
          const btn2 = h('button', { cls: 'mp-sb' }, 'Set');
          btn2.addEventListener('click', () => onSetLocation(in2.value.trim()));
          in2.addEventListener('keydown', e => { if (e.key === 'Enter') onSetLocation(in2.value.trim()); });
          grp2.append(in2, btn2);
          locSection.append(lbl2, grp2);
          R.locIn = in2; R.locBtn = btn2; R.locGrp = grp2;
          in2.focus();
        });
      }, 200);
    } else {
      // Not auto-set — show full input form
      const locLbl  = h('label', { cls: 'mp-lbl' }, 'Pack-To Location');
      locGrp  = h('div', { cls: 'mp-sg' });
      locIn   = h('input', { cls: 'mp-si', type: 'text', placeholder: 'e.g. WDD-01', autocomplete: 'off' });
      locBtn  = h('button', { cls: 'mp-sb' }, 'Set');
      locGrp.append(locIn, locBtn);
      locSection.append(locLbl, locGrp);
    }

    // ── Status is log-only now; no visible status section ────────────────
    const statusEl  = h('div');
    const statusIco = h('span');
    const statusTxt = h('span');

    // ── Tote scan ─────────────────────────────────────────────────────────
    const toteSection = h('div', { cls: 'mp-section', style: 'display:none' });
    const toteLbl = h('label', { cls: 'mp-lbl' }, 'Scan Source Container / Tote');
    const toteGrp = h('div', { cls: 'mp-sg' });
    const retainedToteNo = '';
    const toteIn  = h('input', { cls: 'mp-si', type: 'text', placeholder: 'Scan tote barcode…', autocomplete: 'off', value: retainedToteNo });
    const toteBtn = h('button', { cls: 'mp-sb' }, 'Load');
    toteGrp.append(toteIn, toteBtn);

    // Retain container number checkbox
    const retainWrap = h('label', { cls: 'mp-retain-wrap' });
    const retainChk  = h('input', { type: 'checkbox' });
    // Restore persisted state
    retainChk.checked = false;
    retainChk.addEventListener('change', () => {
      localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, retainChk.checked ? '1' : '0');
      if (!retainChk.checked) clearRetainedToteNumber();
      else if (toteIn.value.trim()) rememberRetainedTote(toteIn.value.trim());
    });
    const retainLbl = h('span', { cls: 'mp-retain-label' }, 'Retain container number after packing');
    retainWrap.append(retainChk, retainLbl);

    toteSection.append(toteLbl, toteGrp, retainWrap);

    // ── Shipment info card ────────────────────────────────────────────────
    // 5.1.5 — shipment information sits in the title bar, after "Picked by:".
    // Same element (R.shipCard), so every show/hide of it still works.
    const shipCard = h('div', { cls: 'mp-ship-mini', id: 'mp-ship-mini', style: 'display:none' });
    toolsWrap.before(shipCard);

    // ── Container type picker ─────────────────────────────────────────────
    const boxSection = h('div', { cls: 'mp-section', style: 'display:none' });
    const boxLbl  = h('label', { cls: 'mp-lbl' }, 'Select Container Type');
    const boxList = h('div', { cls: 'mp-ctypes' });
    boxSection.append(boxLbl, boxList);

    // ── Custom container number ───────────────────────────────────────────
    const contNoSection = h('div', { cls: 'mp-section', style: 'display:none' });
    const contNoLbl = h('label', { cls: 'mp-lbl' }, 'Outbound Container Number');
    const contNoGrp = h('div', { cls: 'mp-sg' });
    const contNoIn  = h('input', { cls: 'mp-si', type: 'text', placeholder: 'Scan container barcode…', autocomplete: 'off' });
    const contNoBtn = h('button', { cls: 'mp-sb' }, 'Create');
    contNoGrp.append(contNoIn, contNoBtn);
    contNoSection.append(contNoLbl, contNoGrp);

    // ── Active container card ─────────────────────────────────────────────
    const newContCard = h('div', { cls: 'mp-section', style: 'display:none' });

    // ── Carton confirmation section ───────────────────────────────────────
    const dimsSection = h('div', { cls: 'mp-section mp-carton-confirm', style: 'display:none' });
    const dimsLbl  = null;
    const expectedCarton = h('div', { cls: 'mp-expected-carton' });
    const expectedCartonTitle = h('div', { cls: 'mp-expected-title' });
    expectedCartonTitle.innerHTML = '<span class="mp-box-step-head">📦 Confirm the Carton</span>';
    const expectedCartonName = h('div', { cls: 'mp-expected-name' }, '—');
    const expectedCartonDims = h('div', { cls: 'mp-expected-dims' }, 'Dimensions —');
    expectedCarton.append(expectedCartonTitle, expectedCartonName, expectedCartonDims);
    const cartonScanIn = h('input', { cls: 'mp-si mp-box-scan-in', type: 'text', placeholder: 'Scan Carton', autocomplete: 'off' });
    const cartonHint = h('div', { cls: 'mp-box-hint' }, '');
    const lIn  = mkHiddenDimInput('length');
    const wdIn = mkHiddenDimInput('width');
    const htIn = mkHiddenDimInput('height');
    const wIn  = mkHiddenDimInput('weight');
    dimsSection.append(expectedCarton, cartonScanIn, cartonHint, lIn.inp, wdIn.inp, htIn.inp, wIn.inp);

    // ── Item scan ─────────────────────────────────────────────────────────
    const scanSection = h('div', { cls: 'mp-section', style: 'display:none' });
    const scanLbl = h('label', { cls: 'mp-lbl' }, 'Scan items');
    const scanGrp = h('div', { cls: 'mp-sg' });
    const scanIn  = h('input', { cls: 'mp-si', type: 'text', placeholder: 'Scan item barcode or SKU…', autocomplete: 'off' });
    const scanBtn = h('button', { cls: 'mp-sb' }, 'OK');
    scanGrp.append(scanIn, scanBtn);

    // Qty row — sits above scan input, labelled clearly
    const qtyRow  = h('div', { cls: 'mp-qty-row' });
    const qtyLbl  = h('label', { cls: 'mp-qty-lbl' }, 'Qty');
    const qtyIn   = h('input', { cls: 'mp-qty-in', id: 'mp-qty-in', type: 'number', value: '1', min: '1', max: '999', autocomplete: 'off' });
    qtyRow.append(qtyLbl, qtyIn);

    scanSection.append(scanLbl, qtyRow, scanGrp);

    // ── Progress bar ──────────────────────────────────────────────────────
    const progWrap = h('div', { cls: 'mp-prog', style: 'display:none; margin: 0 16px 12px' });
    const progBar  = h('div', { cls: 'mp-progb', style: 'width:0%' });
    progWrap.append(progBar);

    // ── Rollback banner ───────────────────────────────────────────────────
    const rollbackBanner = h('div', { cls: 'mp-rollback-banner', style: 'display:none; margin: 0 16px 8px' });

    // ── Action buttons ────────────────────────────────────────────────────
    const actSection = h('div', { cls: 'mp-section', style: 'display:none; flex-direction:column; gap:8px' });
    const btnClose   = h('button', { cls: 'mp-btn btn-green', style: 'width:100%; font-size:18px; padding:12px' }, '✓  Close Container');
    const btnNewCont = null;
    const btnReset   = null;
    const btnShort = null;
    const btnPrint = null;
    actSection.style.display = 'none';
    actSection.style.flexDirection = 'column';
    actSection.append(btnClose);

    left.append(
      locSection, profSection,
      toteSection, boxSection, contNoSection,
      newContCard, scanSection,
      progWrap, rollbackBanner, actSection,
    );

    // ════════════ RIGHT PANEL ════════════════════════════════════════════

    const right = h('div', { cls: 'mp-right' });

    // Items header
    const rh = h('div', { cls: 'mp-rh' });
    const rhTitleWrap = h('div', { cls: 'mp-rh-title' });
    rhTitleWrap.append('Items to Pack');
    const rhCnt = h('span', { cls: 'mp-rh-cnt' }, '—');
    rhTitleWrap.append(rhCnt);
    const rhFil = h('input', { cls: 'mp-filter', type: 'text', placeholder: 'Filter items…' });
    rhFil.style.display = 'none';
    rh.append(rhTitleWrap, h('div', { cls: 'sp' }));
    // 5.1.0 — pack times (team by category, you, last order). PT is defined further down.
    // 5.1.7 — no "Items to Pack" bar: its units-left count and the pack times
    // move up into the title bar, after Shipment Information.
    rh.style.display = 'none';
    // 5.1.8 — the units/lines-left count is not shown at all.
    const ptHost = h('span', { cls: 'mp-tb-pt' });
    // 5.1.11 — centred between "Picked by" and the order-list button: a spacer each side.
    pickerBadge.after(h('div', { cls: 'mp-titlebar-sp' }), ptHost);
    const _ptAttach = () => { try { if (typeof PT !== 'undefined' && PT) PT.attach(ptHost); else setTimeout(_ptAttach, 200); } catch (_) {} };
    _ptAttach();

    const list = h('div', { cls: 'mp-list' });
    const emptyEl = h('div', { cls: 'mp-empty' });
    emptyEl.innerHTML = `<div class="ico">📦</div>
      <div class="t">No Container Loaded</div>
      <div class="s">Select a packing profile and scan a tote to begin</div>`;
    list.append(emptyEl);
    right.append(rh, list);

    // ── Footer status bar ─────────────────────────────────────────────────
    const foot = h('div', { cls: 'mp-foot' });
    foot.innerHTML = `
      <span class="mp-fi">Profile <strong id="mp-f-prof">—</strong></span>
      <span class="mp-fi-sep">|</span>
      <span class="mp-fi">Container <strong id="mp-f-cont">—</strong></span>
      <span class="mp-fi-sep">|</span>
      <span class="mp-fi">Shipment <strong id="mp-f-ship">—</strong></span>
      <span class="mp-fi-sep">|</span>
      <span class="mp-fi mp-ls-slot" id="mp-ls-slot"></span>
      ${SHOW_DIGIT_LEGEND ? '<span class="mp-fi mp-dc-slot" id="mp-dc-slot"></span>' : ''}
      <span class="mp-fi" style="margin-left:auto; color:var(--c7-muted2)">Malpa Pack ${VERSION}</span>`;

    layout.append(left, right);
    const finaliseOverlay = h('div', { cls: 'mp-finalise-overlay' });
    finaliseOverlay.innerHTML = `<div class="mp-finalise-card"><span class="mp-finalise-spinner"></span><span id="mp-finalise-text">Finalising container… printing label</span></div>`;
    // 5.1.0-test.6 — the carton step sits over the whole pack screen, not in the column.
    const boxBackdrop = h('div', { cls: 'mp-box-backdrop' });
    view.append(layout, foot, finaliseOverlay, dimsSection, boxBackdrop);

    // Inject view into body — fixed positioned overlay
    document.body.appendChild(view);
    // 5.3.0 — footer Last shipment + digit colour legend (LS / DC are defined further down).
    const _lsAttach = (n = 0) => { try { if (typeof LS !== 'undefined' && LS && typeof DC !== 'undefined' && DC) { LS.attach(foot.querySelector('#mp-ls-slot')); if (SHOW_DIGIT_LEGEND) DC.attach(foot.querySelector('#mp-dc-slot')); } else if (n < 50) setTimeout(() => _lsAttach(n + 1), 200); } catch (_) {} };
    _lsAttach();
    positionTabView(view);
    window.addEventListener('resize', () => positionTabView(view));
    // 5.1.0 — collapsing C7's sidebar fires no window resize, so the view kept
    // its old left edge and C7's own tab showed through beside it. Follow it.
    try {
      const sb = document.querySelector('div.sidebar, .sidebar');
      if (sb && typeof ResizeObserver === 'function') new ResizeObserver(() => positionTabView(view)).observe(sb);
    } catch (_) {}
    const _posTimer = setInterval(() => { if (!view.isConnected) { clearInterval(_posTimer); return; } positionTabView(view); }, 500);

    // Activate our tab in the tab bar
    activateMalpaTab();

    // ── Store refs ────────────────────────────────────────────────────────
    R = {
      overlay: view,  // alias so closeUI() still removes it
      win: view,
      finaliseOverlay,
      queueBadge,
      reprintBtn,
      updConsBtn,
      retainChk,
      profSel,
      locSection, locIn, locBtn, locGrp,
      statusEl, statusIco, statusTxt,
      toteSection, toteIn, toteBtn,
      shipCard, boxSection, boxList,
      contNoSection, contNoIn, contNoBtn,
      newContCard,
      dimsSection,
      expectedCartonName, expectedCartonDims, cartonScanIn, cartonHint,
      wIn: wIn.inp, lIn: lIn.inp, wdIn: wdIn.inp, htIn: htIn.inp,
      scanSection, scanIn, scanBtn, qtyIn,
      progWrap, progBar,
      rollbackBanner,
      actSection, btnClose, btnShort, btnNewCont, btnReset, btnPrint,
      list, rhCnt, rhFil,
      dcPanel, dcTotal, dcBody, dcPopover,
      unassignBtn,
      shipBadge,
    };

    // ── Wire events ───────────────────────────────────────────────────────
    if (locBtn) locBtn.addEventListener('click',  () => onSetLocation(locIn.value.trim()));
    if (locIn)  locIn.addEventListener('keydown', e => { if (e.key === 'Enter') onSetLocation(locIn.value.trim()); });
    toteBtn.addEventListener('click',  () => onLoadTote(toteIn.value.trim()));
    toteIn.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      if (EP.routeToteEnter(toteIn)) return; // NETLOG nl.7
      onLoadTote(toteIn.value.trim());
    });
    toteIn.addEventListener('change', () => { if (retainChk.checked) rememberRetainedTote(toteIn.value.trim()); });
    // Gate unassign button on tote input having content — covers keyboard and scanner input
    const _syncUnassignBtn = () => {
      if (R.unassignBtn && !R.unassignBtn.classList.contains('mp-unassign-alert')) {
        R.unassignBtn.disabled = !toteIn.value.trim();
        R.unassignBtn.title = toteIn.value.trim()
          ? 'Click to unassign the job for this tote'
          : 'Enter a tote number above, then click to unassign its job';
      }
    };
    toteIn.addEventListener('input',  _syncUnassignBtn);
    toteIn.addEventListener('change', _syncUnassignBtn);
    scanBtn.addEventListener('click',  () => onScan(scanIn.value.trim()));
    scanIn.addEventListener('keydown', e => { if (e.key === 'Enter') onScan(scanIn.value.trim()); });
    cartonScanIn.addEventListener('keydown', e => { if (e.key === 'Enter') onCartonConfirmScan(cartonScanIn.value.trim()); });
    contNoBtn.addEventListener('click',  () => onCreateWithCustomNo(contNoIn.value.trim()));
    contNoIn.addEventListener('keydown', e => { if (e.key === 'Enter') onCreateWithCustomNo(contNoIn.value.trim()); });
    btnClose.addEventListener('click',   () => CF.requestClose('button')); // NETLOG nl.9
    if (btnNewCont) btnNewCont.addEventListener('click', onNewContainer);
    if (btnReset) btnReset.addEventListener('click',   onFullReset);
    rhFil.addEventListener('input', () => renderItems(rhFil.value));
    document.addEventListener('keydown', onGlobalKey);

    _queuePollInterval = setInterval(updateQueueBadge, 250);
    loadProfiles(); // auto-opens dropdown after load if location is pre-resolved
  }

  function mkHiddenDimInput(dimName) {
    const inp = h('input', {
      cls: 'mp-dim-in',
      type: 'hidden',
      name: dimName,
      id: `mp-${dimName}-input`,
      formcontrolname: dimName,
      'data-mp-dim': dimName,
      'data-dimension': dimName,
      autocomplete: 'off',
    });
    return { inp };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 10.  STATUS & QUEUE BADGE
  // ─────────────────────────────────────────────────────────────────────────────

  function setStatus(msg, type = 'idle') {
    if (!R.statusEl) return;
    console.log(`[MalpaPack] ${type}: ${msg}`);
  }

  /**
   * 5.1.0 — why the Unassign Job button must not run right now, or null.
   *
   * v5 (JR) takes a pack job straight back whenever a move or close is told the
   * job is "already unassigned". So pressing Unassign mid-order did nothing
   * useful: the next scan re-assigned the job. Unassign is for a job that is
   * blocking a LOAD, so it is only allowed when this screen is idle.
   */
  function unassignBlockedReason() {
    try {
      const ph = Session.phase;
      // Each reason names what would physically go wrong (PATTERNS 2.4).
      if (_closeInFlight || ph === 'CLOSING') return 'a box is closing. Unassigning now can leave it without a label.';
      if (EP.loading) return 'a tote is still loading. Wait for it, then try again.';
      if (Session.sibpProcessing) return 'an item is still being processed. Wait a moment.';
      if (typeof AB !== 'undefined' && AB.busy) return 'this order is being sent to the error handler.';
      // 5.1.3 — Unassign only unassigns. An open order is finished, or stopped
      // with ⛔ Abort order… (which sends it to the error handler).
      if (['CHOOSE_BOX', 'PACKING'].includes(ph)) return 'an order is open here. Unassigning would strand its half-packed box. Finish it, or use ⛔ Abort order… to stop it.';
      if (Session.outboundContainer) return 'a box is still open here. Unassigning would strand it. Close it first.';
      if (Q._running + Q._queue.length > 0) return 'item moves are still going to Canary7. Unassigning now loses them.';
      if (_consignActive > 0) return 'a label is still being made. Unassigning now can stop it printing.';
      if (typeof PF !== 'undefined' && PF.pending() > 0) return 'a label is still being made. Unassigning now can stop it printing.';
      if (R.win && R.win.classList.contains('finalising')) return 'the last box is still finalising. Wait for its label.';
      const j = (typeof FIN !== 'undefined') ? FIN.job : null;
      if (j && !j.done && Date.now() - (Number(j.stepT0 || j.t0) || 0) < 90000) return 'the last order is still finishing. Wait for its label.';
    } catch (_) {}
    return null;
  }

  function syncUnassignBusy() {
    const b = R.unassignBtn;
    if (!b) return;
    const why = unassignBlockedReason();
    // Locked, not greyed out: it stays clickable and a click says why (PATTERNS 2.4).
    if (why) {
      if (!b.classList.contains('mp-unassign-busy')) {
        b.classList.add('mp-unassign-busy');
        b.disabled = false;
        if (/Unassign Job$/.test(b.textContent)) b.textContent = '🔒 Unassign Job';
      }
      b.title = `Locked: ${why}`;
    } else if (b.classList.contains('mp-unassign-busy')) {
      b.classList.remove('mp-unassign-busy');
      if (b.textContent === '🔒 Unassign Job') b.textContent = '⛔ Unassign Job';
      const hasTote = !!(R.toteIn && R.toteIn.value.trim());
      b.disabled = !(hasTote || _currentJobId || b.classList.contains('mp-unassign-alert'));
      b.title = b.disabled ? 'Enter a tote number above, then click to unassign its job'
                           : 'Click to unassign the job for this tote';
    }
  }

  /** 5.1.0 — a short visible note under the title bar. setStatus() only reaches the Console. */
  let _noteTimer = null;
  function flashNote(text, tone = 'warn', ms = 6000) {
    try {
      if (!R.win) return;
      let n = R.win.querySelector('.mp-note');
      if (!n) { n = document.createElement('div'); n.className = 'mp-note'; n.setAttribute('role', 'status'); R.win.appendChild(n); }
      n.textContent = text;
      n.className = `mp-note ${tone}`;
      clearTimeout(_noteTimer);
      _noteTimer = setTimeout(() => { try { n.remove(); } catch (_) {} }, ms);
    } catch (_) {}
  }

  function updateQueueBadge() {
    syncUnassignBusy();
    if (!R.queueBadge) return;
    const n = Q._running + Q._queue.length;
    R.queueBadge.textContent = `QUEUE ${n}`;
    R.queueBadge.className = n > 0 ? 'mp-titlebar-queue busy' : 'mp-titlebar-queue';
    R.queueBadge.style.display = 'none';
  }

  function showRollback(track, err) {
    if (!R.rollbackBanner) return;
    track.scanned  = Math.max(0, track.scanned - 1);
    if (track.scanned < track.required) track.done = false;
    R.rollbackBanner.textContent = `⚠ Move failed for ${track.sku}: ${err.message}. Item de-scanned — rescan required.`;
    R.rollbackBanner.style.display = '';
    EventLog.err(`Move failed for ${track.sku}: ${err.message}. Rescan required.`);
    flashRow(track.child.id, 'rollback');
    beep('err');
    SourceToteCache.syncFromTrack(track);
    updateProgress();
    updateDetailCounter();
    renderItems(R.rhFil?.value || '');
    setTimeout(() => { if (R.rollbackBanner) R.rollbackBanner.style.display = 'none'; }, 6000);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 11.  PROFILE LOADING
  // ─────────────────────────────────────────────────────────────────────────────

  /** Auto-detect the user's packing station location */
  async function autoDetectLocation() {
    // 1. Check localStorage for cached location from previous session
    const cached = localStorage.getItem('mp_pack_location');
    if (cached) {
        return cached;
    }
    // 2. Try labour/shift-user — active shift may have a workstation with location
    try {
      const shifts = await apiGet(
        `labour/shift-user&status_id=1&warehouse_id=${WAREHOUSE_ID}&expand=workstation,location`
      );
      const arr = Array.isArray(shifts) ? shifts : [];
      for (const s of arr) {
        const loc = s.workstation?.location_code || s.location?.location_code
          || s.packing_location_code || s.location_code;
        if (loc) return loc;
      }
    } catch (_) {}
    // 3. Try configuration/location with location_class_id=6 (packing) for this user
    try {
      const userId = (() => {
        // Try to get user ID from localStorage/window
        for (const key of ['user_id','userId','currentUserId']) {
          const v = localStorage.getItem(key);
          if (v && /^\d+$/.test(v)) return v;
        }
        return null;
      })();
      if (userId) {
        const locs = await apiGet(
          `configuration/location&warehouse_id=${WAREHOUSE_ID}&location_class_id=6&user_id=${userId}&per-page=1`
        );
        const arr2 = Array.isArray(locs) ? locs : [locs];
        if (arr2[0]?.location_code) return arr2[0].location_code;
      }
    } catch (_) {}
    return null;
  }

  async function loadProfiles() {
    try {
      // C: Fetch profiles + container types in parallel at startup.
      const [profiles, rawTypes] = await Promise.all([
        fetchPackingProfiles(),
        fetchContainerTypes().catch(() => []),
        ExpectedCartonCache.load().catch(() => null),
      ]);
      // Apply pre-resolved location if available (resolved at boot time).
      // buildUI already pre-fills the input — here we just set the Session state.
      if (_preloadedLocationId && !Session.packLocationId) {
        Session.packLocationId   = _preloadedLocationId;
        Session.packLocationCode = _preloadedLocation;
        updateFooter();
        if (Session.profileId) revealToteScan();
      } else if (_preloadedLocation && !_preloadedLocationId && R.locIn && !Session.packLocationId) {
        // Code known but ID still resolving — fill input so user can press Set
        R.locIn.value = _preloadedLocation;
      }
      if (!Session.containerTypes) {
        Session.containerTypes = Array.isArray(rawTypes) ? rawTypes : [];
      }
      publishContainerTypesForPackPrompt(Session.containerTypes);
      if (!R.profSel) return;
      R.profSel._profiles = profiles;
      R.profSel._list.innerHTML = '';

      // Toggle dropdown open/close
      R.profSel._btn.onclick = () => {
        if (R.profSel.disabled) return;
        const isOpen = R.profSel._list.style.display !== 'none';
        R.profSel._list.style.display = isOpen ? 'none' : '';
        R.profSel._btn.classList.toggle('open', !isOpen);
      };

      // Close on outside click — guard against R.profSel being stale after UI reset
      document.addEventListener('click', (e) => {
        if (!R.profSel?._btn) return;
        if (!R.profSel._btn.contains(e.target) && !R.profSel._list.contains(e.target)) {
          R.profSel._list.style.display = 'none';
          R.profSel._btn.classList.remove('open');
        }
      });

      for (const p of profiles) {
        const opt = h('div', { cls: 'mp-dd-opt' }, p.name);
        opt.addEventListener('click', () => {
          // Deselect previous
          R.profSel._list.querySelectorAll('.mp-dd-opt').forEach(o => o.classList.remove('active'));
          opt.classList.add('active');
          R.profSel._value = String(p.id);
          R.profSel._btnTxt.textContent = p.name;
          R.profSel._list.style.display = 'none';
          R.profSel._btn.classList.remove('open');
          onProfileChange();
        });
        R.profSel._list.append(opt);
      }
      R.profSel._btnTxt.textContent = '— Select profile —';

      // If location is already pre-resolved, open the dropdown now that options are ready.
      // Operator just needs to click their profile — nothing else required.
      if (_preloadedLocationId && !Session.profileId) {
        R.profSel._list.style.display = '';
        R.profSel._btn.classList.add('open');
      }
    } catch (err) {
      setStatus(`Failed to load profiles: ${err.message}`, 'err');
    }
  }

  function onProfileChange() {
    const sel = R.profSel;
    if (!sel.value) return;
    const profiles = sel._profiles || [];
    Session.profile   = profiles.find(p => String(p.id) === sel.value) || null;
    Session.profileId = Session.profile?.id || null;

    // If a packing session is active, reset it cleanly when the operator
    // switches profiles — otherwise the mid-session guard permanently blocks
    // the new tote scan with no way to recover except a page refresh.
    const activePhases = ['CHOOSE_BOX', 'PACKING', 'CLOSING', 'COMPLETE'];
    if (activePhases.includes(Session.phase) || Session.outboundContainer) {
      // If the container has no scanned items, delete it silently — it's an
      // empty orphan in C7. If items were already scanned, leave it open so
      // the operator or supervisor can close/unassign it manually in C7.
      const hasScannedItems = ShipmentCache.allItems.some(t => t.scanned > 0);
      if (Session.outboundContainer && !hasScannedItems) {
        deleteAbandonedContainer(Session.outboundContainer.id);
        EventLog.ok(`Empty container ${Session.outboundContainer.container_no} deleted — profile switched.`);
      } else if (Session.outboundContainer && hasScannedItems) {
        EventLog.ok(`Container ${Session.outboundContainer.container_no} left open in C7 — items were already scanned. Close or unassign manually if needed.`);
      }
      ShipmentCache.clear();
      Session.outboundContainer = null;
      Session.phase = 'SCAN_TOTE';
      updatePickerBadge(null);
      renderItems('');
      if (R.scanSection) R.scanSection.style.display = 'none';
      if (R.actSection)  R.actSection.style.display  = 'none';
      if (R.shipCard)    R.shipCard.style.display     = 'none';
      if (R.dimsSection) R.dimsSection.style.display  = 'none';
      if (R.progWrap)    R.progWrap.style.display     = 'none';
    }

    // v4.0.0 (F2) — leaving SIBP used to keep phase SIBP_ITEM_SCAN, the cart
    // number and the "Scan Item From Cart" box, and the focus keeper then put
    // the cursor in that stale box, so the first tote scan was swallowed
    // (WPD-01 21 Nov 08:36, 23 Nov 11:31). Reset all of it when the new profile
    // is not item-initiated.
    const leftSibp = !Workflow.usesItemInitiatedFlow() &&
      (Session.phase === 'SIBP_ITEM_SCAN' || Session.phase === 'SIBP_PROCESSING' || !!Session.sibpSourceContainerNo);
    if (leftSibp) {
      const cart = Session.sibpSourceContainerNo;
      Session.sibpSourceContainerNo = null;
      Session.sibpProcessing = false;
      Session.phase = 'SCAN_TOTE';
      ShipmentCache.clear();
      SourceToteCache.clear();
      if (R.scanSection) {
        R.scanSection.style.display = 'none';
        const lbl = R.scanSection.querySelector('.mp-lbl');
        if (lbl) lbl.textContent = 'Scan items';
      }
      if (R.scanIn) {
        R.scanIn.value = '';
        R.scanIn.disabled = false;
        R.scanIn.placeholder = 'Scan item barcode or SKU…';
      }
      if (R.dcPanel) R.dcPanel.style.display = 'none';
      renderItems('');
      if (cart) EventLog.ok(`Left SIBP cart ${cart} — scan a tote.`);
    }
    // v4.0.0 (F2) — the retain box follows the profile: ticked for MIBP,
    // unticked for everything else (3.9.2 only ever ticked it).
    if (Workflow.usesRetainedSourceFlow()) {
      if (R.retainChk) R.retainChk.checked = true;
      try { localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, '1'); } catch (_) {}
    } else if (!Workflow.usesItemInitiatedFlow()) {
      resetRetainedToteState();
    }
    updateFooter();
    updateDetailCounter();
    // If location already set, reveal tote scan
    if (Session.packLocationId) revealToteScan();
    setStatus(`Profile "${Session.profile?.name}" selected.`, 'ok');
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 12.  LOCATION
  // ─────────────────────────────────────────────────────────────────────────────

  function renderLocationCompact(locationCode) {
    const code = String(locationCode || Session.packLocationCode || '').trim();
    if (!R.locSection || !code) return;
    R.locSection.style.cssText = 'padding:8px 16px;border-bottom:1px solid var(--c7-border);background:rgba(16,185,129,0.06);flex-shrink:0';
    R.locSection.innerHTML = '';
    const locConfirm = h('div', {}, '');
    locConfirm.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:16px;color:var(--c7-muted)';
    locConfirm.innerHTML = `<span style="color:var(--c7-green);font-size:18px">✓</span> Pack location <strong style="color:var(--c7-text);font-family:var(--c7-mono)">${code}</strong> <span style="margin-left:auto;font-size:14px;color:var(--c7-muted2);cursor:pointer" id="mp-loc-edit">change</span>`;
    R.locSection.appendChild(locConfirm);
    R.locIn = null;
    R.locBtn = null;
    R.locGrp = null;
    const editLink = locConfirm.querySelector('#mp-loc-edit');
    if (editLink) editLink.addEventListener('click', renderLocationEditable);
  }

  function renderLocationEditable() {
    if (!R.locSection) return;
    R.locSection.style.cssText = 'padding:14px 16px;border-bottom:1px solid var(--c7-border);flex-shrink:0';
    R.locSection.innerHTML = '';
    const lbl = h('label', { cls: 'mp-lbl' }, 'Pack-To Location');
    const grp = h('div', { cls: 'mp-sg' });
    const inp = h('input', { cls: 'mp-si', type: 'text', value: Session.packLocationCode || _preloadedLocation || '', placeholder: 'e.g. WDD-01', autocomplete: 'off' });
    const btn = h('button', { cls: 'mp-sb' }, 'Set');
    btn.addEventListener('click', () => onSetLocation(inp.value.trim()));
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') onSetLocation(inp.value.trim()); });
    grp.append(inp, btn);
    R.locSection.append(lbl, grp);
    R.locIn = inp;
    R.locBtn = btn;
    R.locGrp = grp;
    inp.focus();
    inp.select?.();
  }

  async function onSetLocation(code) {
    // Strip any non-alphanumeric characters except hyphen/underscore from location code
    code = code.replace(/[^a-zA-Z0-9\-_]/g, '').toUpperCase();
    if (!code) { setStatus('Enter a location code.', 'err'); return; }
    setStatus(`Resolving ${code}…`, 'loading');
    R.locBtn.disabled = true;
    try {
      const loc = await fetchLocationByCode(code);
      Session.packLocationId   = loc.id;
      Session.packLocationCode = loc.location_code;
      if (R.locIn) R.locIn.value = loc.location_code;
      renderLocationCompact(loc.location_code);
      // Cache for next session
      try { localStorage.setItem('mp_pack_location', loc.location_code); } catch(_) {}
      updateFooter();
      setStatus(`Location "${loc.location_code}" (ID ${loc.id}) set.`, 'ok');
      if (Session.profileId) revealToteScan();
    } catch (err) {
      setStatus(`Location error: ${err.message}`, 'err');
    }
    if (R.locBtn) R.locBtn.disabled = false;
  }

  function revealToteScan() {
    if (!R.toteSection) return;
    R.toteSection.style.display = '';
    setTimeout(() => R.toteIn && R.toteIn.focus(), 80);
    if (Session.phase === 'BOOT') Session.phase = 'SCAN_TOTE';
    // Only enable unassign if the tote field already has a value — prevents
    // clicking it on an empty field.
    if (R.unassignBtn) {
      const hasTote = !!(R.toteIn?.value?.trim());
      R.unassignBtn.disabled = !hasTote;
      R.unassignBtn.title = hasTote
        ? 'Click to unassign the job for this tote'
        : 'Enter a tote number above, then click to unassign its job';
    }
  }

  function showSibpItemScan(sourceContainerNo) {
    Session.sibpSourceContainerNo = String(sourceContainerNo || '').trim();
    Session.phase = 'SIBP_ITEM_SCAN';
    ShipmentCache.clear();
    if (R.shipCard) R.shipCard.style.display = 'none';
    if (R.boxSection) R.boxSection.style.display = 'none';
    if (R.contNoSection) R.contNoSection.style.display = 'none';
    if (R.newContCard) R.newContCard.style.display = 'none';
    if (R.dimsSection) R.dimsSection.style.display = 'none';
    if (R.progWrap) R.progWrap.style.display = 'none';
    if (R.actSection) R.actSection.style.display = 'none';
    if (R.scanSection) {
      R.scanSection.style.display = '';
      const lbl = R.scanSection.querySelector('.mp-lbl');
      if (lbl) lbl.textContent = 'Scan Item From Cart';
    }
    if (R.scanIn) {
      R.scanIn.placeholder = 'Scan any item to load its shipment…';
      R.scanIn.disabled = !!Session.sibpProcessing;
      R.scanIn.value = '';
      if (!Session.sibpProcessing) setTimeout(() => R.scanIn && R.scanIn.focus(), 80);
    }
    renderItems('');
    updateDetailCounter();
    updateFooter();
    setStatus(Session.sibpProcessing
      ? `Processing ${Session.sibpSourceContainerNo} — wait for label/container finish…`
      : `SIBP source ${Session.sibpSourceContainerNo} loaded — scan any item.`,
      Session.sibpProcessing ? 'loading' : 'ok'
    );
  }

  function setSibpItemScanEnabled(enabled) {
    if (!R.scanIn) return;
    R.scanIn.disabled = !enabled;
    R.scanIn.placeholder = enabled
      ? 'Scan any item to load its shipment…'
      : 'Waiting for previous container to finish…';
    if (enabled) {
      R.scanIn.value = '';
      setTimeout(() => R.scanIn && R.scanIn.focus(), 80);
    }
  }

  async function onSibpItemScan(raw) {
    const t0 = perfNow();
    if (Session.sibpProcessing) {
      if (R.scanIn) R.scanIn.value = '';
      setStatus('Still processing previous SIBP container — wait for it to finish.', 'loading');
      beep('err');
      return;
    }
    const itemCode = String(raw || '').trim();
    if (!itemCode || !Session.sibpSourceContainerNo) return;
    if (R.scanIn) R.scanIn.value = '';
    // NETLOG nl.4: hold the next item while the print-first close backlog is full,
    // or while a test alert is waiting to be read.
    if (PF.eligible() && !(await PF.waitForCapacity())) { if (R.scanIn) R.scanIn.value = ''; return; }
    setStatus(`Finding shipment for ${itemCode}…`, 'loading');
    renderLoadingItems(itemCode); // v3.3.82 — instant visual feedback
    try {
      const data = await fetchPackContainer(Session.sibpSourceContainerNo, Session.profileId, itemCode);
      const containers = Array.isArray(data) ? data : [data];
      if (!containers.length) throw new Error('No packing data found for that item.');

      // v3.4.0 — never reload a shipment we just handed off.
      if (refuseHandedOffShipment(containers, `Item ${itemCode}`)) {
        setSibpItemScanEnabled(true);
        return;
      }

      ShipmentCache.clear();
      ShipmentCache.loadFromGPC(containers);
      ShipmentCache.sourceContainerNo = Session.sibpSourceContainerNo;
      TG.noteLoad(Session.sibpSourceContainerNo); // NETLOG nl.8
      _shipmentGen++; // v3.3.80 — a new shipment is now active
      // v3.6.0 — THIS LINE IS THE FALLBACK ONLY, and this is the exact spot
      // that made the cap useless: on SIBP every item scan reaches here, so
      // the old scalar guard reset continuously and never counted past 2.
      // The real guard is PieceCounts, keyed on shipment_header_id, which this
      // does not touch. Do not "restore" the scalar as the authority.
      Session._piecesThisShipment = 1;
      refreshExpectedCartonForCurrentShipment(); // v3.3.83 — fire-and-forget; pick up post-tab-open shipments

      // Update ship badge with the real shipment number now that GPC has resolved
      updateShipBadge(ShipmentCache.shipmentHeader?.shipment_number || Session.sibpSourceContainerNo);

      renderShipCard();
      renderItems('');
      updateDetailCounter();
      beep('ok');
      Session.phase = 'CHOOSE_BOX';
      await initiateContainerCreation();
      perfMark('SIBP item scan to packing ready', t0, itemCode);

      // Process the initiating scan against the now-loaded shipment.
      onScan(itemCode);
    } catch (err) {
      // NETLOG nl.8: a tote barcode in the item box is a tote change, not an item error.
      if (TG.itemBoxTote(itemCode)) { Session.phase = 'SIBP_ITEM_SCAN'; renderItems(''); return; }
      setStatus(`SIBP item load error: ${err.message}`, 'err');
      EventLog.err(`SIBP item scan failed: ${err.message}`);
      beep('err');
      shakeStatus();
      Session.phase = 'SIBP_ITEM_SCAN';
      renderItems(''); // v3.3.82 — clear loading skeletons on failure
      if (R.scanIn) R.scanIn.focus();
    }
  }

  async function maybeAutoLoadRetainedTote(reason = 'retained') {
    if (_autoLoadInFlight) return false;
    if (!R.retainChk?.checked) return false;
    if (!Session.profileId || !Session.packLocationId) return false;

    const retainedNo = (localStorage.getItem(RETAIN_TOTE_NO_KEY) || R.toteIn?.value || '').trim();
    if (!retainedNo) return false;

    _autoLoadInFlight = true;
    try {
      if (R.toteIn) R.toteIn.value = retainedNo;
      setStatus(reason === 'after-close'
        ? `Loading next shipment from retained tote ${retainedNo}…`
        : `Auto-loading retained tote ${retainedNo}…`, 'loading');
      await onLoadTote(retainedNo, { auto: true });
      return true;
    } finally {
      _autoLoadInFlight = false;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 12b.  MULTI-TOTE AWARENESS MODAL
  //       Fires after GPC when the shipment spans more than one source container.
  //       Returns a Promise that resolves only when the operator dismisses it —
  //       initiateContainerCreation() is awaited after this resolves.
  // ─────────────────────────────────────────────────────────────────────────────

  function showMultiToteModal(toteNumbers, currentToteNo) {
    return new Promise(resolve => {
      const overlay = h('div', { cls: 'mp-multitote-overlay' });
      const modal   = h('div', { cls: 'mp-multitote-modal' });

      const icon  = h('div', { cls: 'mp-multitote-icon' }, '🗂️');
      const title = h('div', { cls: 'mp-multitote-title' },
        `Multi-Tote Shipment — ${toteNumbers.length} Totes`);
      const sub   = h('div', { cls: 'mp-multitote-sub' },
        'This shipment spans multiple source totes. Pack each tote in sequence.');

      const list = h('div', { cls: 'mp-multitote-list' });
      toteNumbers.forEach((no, i) => {
        const isCurrent = String(no).trim() === String(currentToteNo).trim();
        const row = h('div', { cls: 'mp-multitote-list-item' });
        row.append(
          h('span', { cls: 'mt-idx' }, `#${i + 1}`),
          h('span', { cls: 'mt-no'  }, String(no)),
        );
        if (isCurrent) row.append(h('span', { cls: 'mt-cur' }, '← CURRENT'));
        list.append(row);
      });

      const confirmBtn = h('button', { cls: 'mp-multitote-confirm' }, 'I Understand');

      const dismiss = () => {
        overlay.remove();
        modal.remove();
        document.removeEventListener('keydown', onKey, true);
        resolve();
        // Return focus to the scan input so the operator can scan immediately
        // without having to manually click the field.
        setTimeout(() => {
          const target = R.scanIn || R.toteIn;
          if (target && !target.disabled) target.focus();
        }, 50);
      };

      confirmBtn.addEventListener('click', dismiss);

      // Also allow Enter key to dismiss while modal is open
      const onKey = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          dismiss();
        }
      };
      document.addEventListener('keydown', onKey, true);

      modal.append(icon, title, sub, list, confirmBtn);
      // Append overlay and modal separately to document.body — same pattern as
      // showContainerEmptyPopup — so the modal's fixed 50%/50% centres correctly.
      document.body.append(overlay, modal);

      // Focus the button so Enter works immediately without mouse interaction
      setTimeout(() => confirmBtn.focus(), 80);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 13.  LOAD TOTE (get-pack-container — called ONCE)
  // ─────────────────────────────────────────────────────────────────────────────

  // NETLOG nl.7: wrapper so a load that never reaches packing drops its held scans.
  async function onLoadTote(containerNo, opts = {}) {
    const g = await TG.beforeLoad(containerNo, opts); // NETLOG nl.8: unfinished-tote guard
    if (!g.proceed) return false;
    containerNo = g.target;
    const seqBefore = EP.seq();
    let result;
    try { result = await _onLoadToteNl7(containerNo, opts); }
    finally { EP.endLoad(seqBefore); }
    // v5.2.0 (JT) — the tote's job was someone else's and has just been moved to
    // this operator: load it again, once, as if it had never been assigned.
    if (result === JT.RETRY) {
      const seq2 = EP.seq();
      try { result = await _onLoadToteNl7(containerNo, { ...opts, _jtRetry: true }); }
      finally { EP.endLoad(seq2); }
      const note = JT.takeNote();
      if (note) EventLog.ok(note);
      if (result === JT.RETRY) result = false;
    }
    return result;
  }

  async function _onLoadToteNl7(containerNo, opts = {}) {
    const t0 = perfNow();
    if (!containerNo) { setStatus('Enter a container number.', 'err'); return; }
    if (!Session.profileId)      { setStatus('Select a packing profile first.', 'err'); return; }
    if (!Session.packLocationId) { setStatus('Set a pack-to location first.', 'err'); return; }

    // ── Mid-session guard ─────────────────────────────────────────────────────
    // If a container is already open in C7, block loading a new tote entirely.
    // Scanning a second tote mid-pack creates a ghost container in C7 because
    // the first outbound container is left open with no items moved to it.
    const activePhases = ['CHOOSE_BOX', 'PACKING', 'CLOSING'];
    if (activePhases.includes(Session.phase) || Session.outboundContainer) {
      setStatus('⚠ Close the current container before scanning a new tote.', 'err');
      beep('err');
      shakeStatus();
      if (R.toteIn) R.toteIn.value = '';
      return;
    }

    // ── Clear stale shipment data before loading new tote ─────────────────────
    // Ensures items from an abandoned session never bleed into the new shipment.
    ShipmentCache.clear();
    Session._currentPieceScannedQty = 0;
    EventLog.clear(); // clear log only when a new tote is scanned, not on consign
    renderItems('');

    // v3.3.80: prefetch the first container number in parallel with GPC.
    // Later containers are already prefetched by _revealPackingUI; this covers
    // the first container after script load (saves ~0.7s, HAR-measured).
    if (Workflow.autoGenerateContainer() && !Session._nextContainerNo) {
      autoGenerateContainerNumber()
        .then(no => { Session._nextContainerNo = no; })
        .catch(() => {});
    }

    if (Workflow.usesItemInitiatedFlow()) {
      Session.sibpSourceContainerNo = String(containerNo || '').trim();
      Session.sibpProcessing = false;
      if (R.retainChk?.checked) rememberRetainedTote(Session.sibpSourceContainerNo);
      // For SIBP the source-tote detail counter is informational only. Do not
      // block item scanning while the Retool inventory workflow runs.
      SourceToteCache.ensure(Session.sibpSourceContainerNo);
      showSibpItemScan(Session.sibpSourceContainerNo);
      perfMark('SIBP source tote ready for item scan', t0, Session.sibpSourceContainerNo);
      loadToteInventoryDetailsInBackground(Session.sibpSourceContainerNo, { label: 'SIBP source tote detail' });
      // ── Picker badge ─────────────────────────────────────────────────────
      updatePickerBadge(null);
      fetchLastPickerForTote(Session.sibpSourceContainerNo)
        .then(username => {
          PickerByTote.set(Session.sibpSourceContainerNo, username); // v3.7.0 — error log
          updatePickerBadge(username);
        })
        .catch(() => {});
      // ── Ship badge — show tote number immediately, shipment number will
      // update once GPC resolves on first item scan
      updateShipBadge(Session.sibpSourceContainerNo);
      return true;
    }

    setStatus(`Loading ${containerNo}…`, 'loading');
    renderLoadingItems(containerNo); // v3.3.82 — instant visual feedback
    EP.beginLoad(containerNo); // NETLOG nl.7: item box live now; scans held until GPC returns
    R.toteBtn.disabled = true;
    // Lock profile + location so re-firing during active session is prevented
    if (R.profSel) R.profSel.disabled = true;
    if (R.locBtn)  R.locBtn.disabled  = true;
    if (R.locIn)   R.locIn.disabled   = true;
    try {
      // A: Fire GPC, container types, and open-container check in parallel.
      // The open-container check detects any containers created before a page
      // refresh — we reuse them instead of creating empty duplicates.
      // If types already cached from startup (opt C), the second promise resolves instantly.
      const [data, rawTypes, existingOpenContainers] = await Promise.all([
        fetchPackContainer(containerNo, Session.profileId),
        Session.containerTypes ? Promise.resolve(Session.containerTypes)
          : fetchContainerTypes().catch(() => []),
        Promise.resolve([]), // placeholder — filled after we have shipmentHeaderId from GPC
      ]);
      if (!Session.containerTypes) {
        Session.containerTypes = Array.isArray(rawTypes) ? rawTypes : [];
      }
      publishContainerTypesForPackPrompt(Session.containerTypes);
      const containers = Array.isArray(data) ? data : [data];
      if (!containers.length) throw new Error('No packing data found for that container.');

      // v3.4.0 — never reload a shipment we just handed off.
      if (refuseHandedOffShipment(containers, `Tote ${containerNo}`)) {
        R.toteBtn.disabled = false;
        if (R.profSel) R.profSel.disabled = false;
        if (R.locBtn)  R.locBtn.disabled  = false;
        if (R.locIn)   R.locIn.disabled   = false;
        return false;
      }

      ShipmentCache.loadFromGPC(containers);
      try { BO.noteLoaded(!!opts.auto); } catch (_) {} // 5.3.0 — between-orders window starts now (5.3.2: auto loads only)
      ShipmentCache.sourceContainerNo = containerNo;
      TG.noteLoad(containerNo); // NETLOG nl.8
      _shipmentGen++; // v3.3.80 — a new shipment is now active
      // v3.6.0 — fallback only; the authority is PieceCounts, keyed on
      // shipment_header_id and untouched here. A rescan of the same tote must
      // not hand the shipment a fresh allowance of 12.
      Session._piecesThisShipment = 1;
      refreshExpectedCartonForCurrentShipment(); // v3.3.83 — fire-and-forget; pick up post-tab-open shipments

      // Now we have the shipmentHeaderId — fetch open containers for this shipment
      const shipmentHeaderId = ShipmentCache.shipmentHeader?.id;

      // Self-heal abandoned sessions: empty closed (status 7) containers hold
      // stranded weights for units the operator is about to re-verify. Remove
      // them now so the shipment's declared weight cannot inflate. Runs in the
      // background — never blocks the operator.
      // v3.3.80: kicked off BEFORE awaiting the open-container check so both
      // requests run in parallel instead of back-to-back (HAR showed them
      // serialised at ~750ms each).
      if (shipmentHeaderId) {
        cleanupEmptyClosedContainers(shipmentHeaderId).catch(() => {});
      }

      // v3.3.81: start the open-container check now but DON'T await it yet —
      // the items list only needs GPC data, so it renders first (operators
      // reported 2-3s tote-scan-to-items; this puts items on screen at GPC
      // time). The result is awaited below, before container create/reuse.
      // fetchOpenOutboundContainersForShipment never rejects (returns [] on
      // error), so holding the un-awaited promise is safe.
      const openContainersPromise = shipmentHeaderId
        ? fetchOpenOutboundContainersForShipment(shipmentHeaderId)
        : Promise.resolve([]);
      SourceToteCache.ingestFromGPC(containerNo, containers);
      if (Workflow.usesRetainedSourceFlow()) {
        loadToteInventoryDetailsInBackground(containerNo, {
          label: 'MIBP source tote detail',
          fallbackContainers: containers,
        });
      }
      if (Workflow.usesRetainedSourceFlow() && R.retainChk) {
        R.retainChk.checked = true;
        localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, '1');
      }
      if (R.retainChk?.checked) rememberRetainedTote(containerNo);

      // Store job_id from jobInstruction — enables unassign button
      const ji = ShipmentCache.jobInstruction;
      _currentJobId = ji?.job_id || ji?.id || null;
      if (R.unassignBtn) {
        R.unassignBtn.disabled = !_currentJobId;
        R.unassignBtn.title = _currentJobId
          ? `Unassign job ${_currentJobId} from this container`
          : 'No job linked to this container';
      }

      renderShipCard();
      JT.noteLoaded(containerNo, _currentJobId, Session.profile);   // v5.2.0 — background: flags a mixed-job-type tote
      // Items rendered here; also re-rendered in _revealPackingUI for safety
      renderItems('');
      if (!EP.activeLoad()) beep('ok'); // NETLOG nl.7: early packing beeps once, when the item box is ready
      Session.phase = 'CHOOSE_BOX';
      setStatus(`Loaded — ${EP.unitsText()}.`, 'ok');
      EventLog.ok(`Tote ${containerNo} loaded — ${EP.unitsText()}.`);

      // Update shipment badge with the loaded shipment number
      updateShipBadge(ShipmentCache.shipmentHeader?.shipment_number || containerNo);

      // ── Picker badge: fire background lookup, never blocks operator ───────
      updatePickerBadge(null); // clear any previous tote's badge immediately
      fetchLastPickerForTote(containerNo)
        .then(username => {
          PickerByTote.set(containerNo, username);   // v3.7.0 — error log
          updatePickerBadge(username);
        })
        .catch(() => {}); // silent fail — informational only

      // Multi-tote awareness: if the shipment spans more than one distinct source
      // container, surface a modal before proceeding so the operator knows to
      // expect multiple totes and can see all tote numbers at once.
      const allToteNos = [...new Set(
        containers
          .map(c => c.container_no || c.container_number)
          .filter(Boolean)
      )];
      if (allToteNos.length > 1) {
        await showMultiToteModal(allToteNos, containerNo);
      }

      // NETLOG nl.7: auto-create profiles scan now; the box is made behind the packer.
      if (EP.activeLoad()) { EP.startBackground(openContainersPromise, t0); return true; }
      const openContainers = await openContainersPromise; // v3.3.81
      await initiateContainerCreation(openContainers);
      perfMark('tote load to packing ready', t0, containerNo);
      return true;
    } catch (err) {
      // v5.2.0 (JT) — "Shipment not ready for packing": not an error for the
      // operator. Neutral bookshelf popup, no red status, no unassign alert.
      if (JT.isNotReady(err)) {
        renderItems('');
        R.toteBtn.disabled = false;
        if (R.profSel) R.profSel.disabled = false;
        if (R.locBtn)  R.locBtn.disabled  = false;
        if (R.locIn)   R.locIn.disabled   = false;
        JT.showNotReady(containerNo);
        return false;
      }

      // v3.6.0 — before reporting a load failure, ask whether this container is
      // simply past packing. Hooked HERE rather than at the empty-GPC check so
      // it covers both shapes of "won't load": GPC returning nothing, and GPC
      // erroring outright. Costs one extra read only on a scan that already
      // failed, so the happy path is untouched.
      const handled = await tryConsignPendingContainer(containerNo, t0);
      if (handled) {
        renderItems('');
        // One place rather than at each of the six exits inside: consigned,
        // refused by status, refused for no profile — the scan is over either
        // way and the box should be ready for the next one.
        clearToteInputUnlessRetained();
        R.toteBtn.disabled = false;
        if (R.profSel) R.profSel.disabled = false;
        if (R.locBtn)  R.locBtn.disabled  = false;
        if (R.locIn)   R.locIn.disabled   = false;
        return true;
      }

      // v5.2.0 (JT) — someone else's job (take it, once) or the wrong profile
      // for this tote's job type (popup). Anything else: the old path below.
      const jt = await JT.handleLoadFailure(err, containerNo, opts);
      if (jt === JT.RETRY) return JT.RETRY;
      if (jt === true) {
        renderItems('');
        R.toteBtn.disabled = false;
        if (R.profSel) R.profSel.disabled = false;
        if (R.locBtn)  R.locBtn.disabled  = false;
        if (R.locIn)   R.locIn.disabled   = false;
        return false;
      }

      setStatus(`Load error: ${err.message}`, 'err');
      EventLog.err(`Load error: ${err.message}`);
      renderItems(''); // v3.3.82 — clear loading skeletons on failure
      beep('err');
      // Re-enable controls so operator can retry
      if (R.profSel) R.profSel.disabled = false;
      if (R.locBtn)  R.locBtn.disabled  = false;
      if (R.locIn)   R.locIn.disabled   = false;

      // If the error looks like a job-assignment block, look up the job_id
      // so the operator can unassign and retry without leaving the screen.
      // 5.3.0 — and always say so on screen: setStatus/EventLog are invisible,
      // so this path used to end on a blank "No Container Loaded".
      let relatedJobId = null;
      if (containerNo) {
        try {
          relatedJobId = await fetchJobIdByContainer(containerNo);
          _currentJobId = relatedJobId;
          if (R.unassignBtn) {
            R.unassignBtn.disabled = false;
            R.unassignBtn.title = `Unassign job ${relatedJobId}, then retry loading the tote`;
            R.unassignBtn.classList.add('mp-unassign-alert');
          }
          setStatus(`Load failed — ${err.message}. Found related job ${relatedJobId}, but this does not prove it is assigned to another user. Do not unassign unless C7 shows it is locked.`, 'warn');
        } catch (_) { /* no job found: the popup says so without one */ }
      }
      JT.showLoadFailed(containerNo, err.message, relatedJobId);
    }
    R.toteBtn.disabled = false;
    return false;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 14.  CHOOSE BOX TYPE
  // ─────────────────────────────────────────────────────────────────────────────

  /*
   * ── CONTAINER CREATION — THREE PATHS BASED ON PROFILE FLAGS ────────────────
   *
   *  PATH A — auto_generate=1, default_container_type_id set
   *    → Silently auto-generate number + use default type → create immediately.
   *    → No user prompt at all.
   *    → Examples: profiles 7, 11, 15, 16, 18, 19.
   *
   *  PATH B — auto_generate=0, confirm_container_type=1
   *    → Show type-picker cards. After selection: auto-generate number → create.
   *    → Examples: profiles 12 (LOCOD), 17 (Cluster Packing).
   *
   *  PATH C — auto_generate=0, confirm_container_type=0, no default type
   *    → Show container number scan input only. No type picker shown.
   *    → container_type_id is resolved from the scanned barcode prefix,
   *      matching against the prefixes in get-shipment-container-type.
   *    → This is exactly what the native Canary7 app does.
   *    → Examples: profiles 9 (Full Manual), 10 (Bulky), 14 (Wholesale).
   *
   *  Container types are fetched once and cached in Session.containerTypes
   *  for prefix-matching in Path C.
   */

  async function initiateContainerCreation(openContainers = []) {
    const auto    = Workflow.autoGenerateContainer();
    const confirm = Workflow.confirmContainerType();
    const defId   = Workflow.defaultContainerTypeId();

    // Pre-fetch container types for all paths (needed for prefix matching in Path C)
    if (!Session.containerTypes) {
      try {
        const types = await fetchContainerTypes();
        Session.containerTypes = Array.isArray(types) ? types : [types];
        publishContainerTypesForPackPrompt(Session.containerTypes);
      } catch (_) {
        Session.containerTypes = [];
      }
    }

    // ── Refresh recovery: reuse an existing open container ─────────────────────
    // If an open outbound container already exists for this shipment, the operator
    // likely refreshed mid-session. Reuse it instead of creating a new empty one.
    // Safety checks: must be for this shipment (shipment_header_id match) and
    // must be open (status_id 5) and must be an outbound container (to_container 1).
    const sh = ShipmentCache.shipmentHeader;
    const existingOpen = openContainers.find(c =>
      c.shipment_header_id === sh?.id &&
      c.status_id === 5 &&
      c.to_container === 1
    );

    if (existingOpen) {
      // An open outbound container exists for this shipment — always reuse it.
      // Previously empty containers were deleted and recreated, but this caused
      // consignment issues when operators refreshed mid-session before scanning
      // any items: the delete API call could fail silently, leaving an orphaned
      // empty container that then caused a duplicate container on consign.
      // An empty open container is perfectly valid to pack into — just resume it.
      const ct = (Session.containerTypes || []).find(t => t.id === existingOpen.container_type_id)
        || existingOpen.containerType
        || { id: existingOpen.container_type_id };
      Session.outboundContainer = existingOpen;
      Session.containerType = ct;
      _prefillDims(ct);
      const packedChildren = (existingOpen.shipmentDetailChildren || [])
        .filter(c => (c.quantity_packed || c.quantity || 0) > 0);
      if (packedChildren.length > 0) {
        EventLog.ok(`Resumed container ${existingOpen.container_no} — refreshed session detected.`);
        setStatus(`Resumed — container ${existingOpen.container_no} ready. Scan items.`, 'ok');
      } else {
        EventLog.ok(`Resuming container ${existingOpen.container_no} — ready to scan.`);
        setStatus(`Container ${existingOpen.container_no} ready. Scan items.`, 'ok');
      }
      _revealPackingUI(existingOpen, ct);
      return;
    }

    if (auto && defId) {
      await _autoCreateContainer(defId);
    } else if (!auto && confirm) {
      await _showTypePicker();
    } else {
      _showContainerScanInput();
    }
  }

  // ── PATH A ──────────────────────────────────────────────────────────────────
  async function _autoCreateContainer(containerTypeId) {
    setStatus('Creating outbound container…', 'loading');
    try {
      // B+OPT2: Use pre-fetched container number if available, else fetch in parallel with type.
      const cached = (Session.containerTypes || []).find(t => t.id === containerTypeId);
      const preNo  = Session._nextContainerNo;
      Session._nextContainerNo = null; // consume it
      const needsDims = Workflow.requiresDimsConfirm() || Workflow.requiresWeightConfirm();
      const [containerNo, ct] = await Promise.all([
        preNo ? Promise.resolve(preNo) : autoGenerateContainerNumber(),
        // Only fetch full container type if we need dims for display.
        // If dims are hidden (most auto-generate profiles), use cached type or minimal stub.
        (needsDims && !cached)
          ? fetchContainerTypeById(containerTypeId)
          : Promise.resolve(cached || { id: containerTypeId }),
      ]);
      Session.containerType = ct;
      const created = await createShipmentContainer(containerNo, containerTypeId);
      Session.outboundContainer = created;
      _prefillDims(ct);
      _revealPackingUI(created, ct);
    } catch (err) {
      setStatus(`Container create error: ${err.message}`, 'err');
      EventLog.err(`Container create failed: ${err.message}`);
      beep('err');
    }
  }

  // ── PATH B ──────────────────────────────────────────────────────────────────
  let _selBoxEl = null;

  async function _showTypePicker() {
    R.boxList.innerHTML = '';
    const arr = Session.containerTypes || [];
    for (const ct of arr) {
      const btn = h('div', { cls: 'mp-ctype', onclick: () => _onTypeSelected(ct, btn) });
      // 5.1.4 — a tote type block takes its tote's colour ("Tote Blue" -> blue).
      const _tc = /\btote\s+(blue|green|orange|purple|red|white)\b/i.exec(ct.name || '');
      if (_tc) btn.dataset.tote = _tc[1].toLowerCase();
      const icon = ct.name.toLowerCase().includes('satchel') ? '📮'
        : ct.name.toLowerCase().includes('box') ? '📦' : '🗃️';
      const info = h('div', {});
      info.append(
        h('div', { cls: 'mp-ctype-name' }, ct.name),
        h('div', { cls: 'mp-ctype-dims' },
          `${ct.container_length}×${ct.container_width}×${ct.container_height} cm  |  max ${ct.container_max_weight} kg`),
      );
      btn.append(h('span', { cls: 'mp-ctype-icon' }, icon), info);
      R.boxList.append(btn);
    }
    R.boxSection.style.display = '';
    setStatus('Select the outbound container type.', 'idle');
  }

  async function _onTypeSelected(ct, el) {
    if (_selBoxEl) _selBoxEl.classList.remove('sel');
    el.classList.add('sel');
    _selBoxEl = el;
    Session.containerType = ct;
    _prefillDims(ct);
    R.boxSection.style.display = 'none';
    setStatus('Creating outbound container…', 'loading');
    try {
      const containerNo = await autoGenerateContainerNumber();
      const created = await createShipmentContainer(containerNo, ct.id);
      Session.outboundContainer = created;
      _revealPackingUI(created, ct);
    } catch (err) {
      setStatus(`Container create error: ${err.message}`, 'err');
      EventLog.err(`Container create failed: ${err.message}`);
      beep('err');
    }
  }

  // ── PATH C ──────────────────────────────────────────────────────────────────
  function _showContainerScanInput() {
    if (R.contNoSection) {
      R.contNoIn.placeholder = 'Scan outbound container barcode…';
      R.contNoIn.value = '';
      R.contNoSection.style.display = '';
      setTimeout(() => R.contNoIn && R.contNoIn.focus(), 80);
    }
    setStatus('Scan the outbound container barcode.', 'idle');
  }

  /**
   * Resolve container_type_id from a scanned container number by matching
   * its prefix against known container type prefixes.
   * e.g. "RSC-001" → type 27 (Small Box), "#12345" → type 41 (WHOLESALE)
   * Sorts by prefix length descending so longer prefixes match first.
   */
  function _resolveTypeFromBarcode(no) {
    const types = Session.containerTypes || [];
    const sorted = [...types]
      .filter(t => t.container_number_prefix)
      .sort((a, b) => b.container_number_prefix.length - a.container_number_prefix.length);
    const upper = no.toUpperCase();
    for (const t of sorted) {
      if (upper.startsWith(t.container_number_prefix.toUpperCase())) {
        return t;
      }
    }
    return null;
  }

  async function onCreateWithCustomNo(no) {
    if (!no) { setStatus('Scan the outbound container barcode.', 'err'); return; }
    R.contNoBtn.disabled = true;
    setStatus('Creating outbound container…', 'loading');
    try {
      // Resolve type from barcode prefix — matches native Canary7 behaviour
      const ct = _resolveTypeFromBarcode(no);
      if (!ct) {
        // No prefix match — inform operator and ask them to check the barcode
        setStatus(`Cannot determine container type from barcode "${no}". Check the label prefix.`, 'err');
        EventLog.err(`Unknown container barcode "${no}" — prefix not recognised.`);
        beep('err');
        R.contNoBtn.disabled = false;
        return;
      }
      Session.containerType = ct;
      _prefillDims(ct);
      const created = await createShipmentContainer(no, ct.id);
      Session.outboundContainer = created;
      _revealPackingUI(created, ct);
    } catch (err) {
      setStatus(`Container create error: ${err.message}`, 'err');
      EventLog.err(`Container create failed: ${err.message}`);
      beep('err');
    }
    R.contNoBtn.disabled = false;
  }

  // ── SHARED HELPERS ───────────────────────────────────────────────────────────

  function _prefillDims(ct) {
    // Keep carton fields visually empty for the operator/scanner workflow.
    // The hidden weight field is also left empty: carton/satchel profiles should
    // use calculate_container_weight so close uses packed item weight instead.
    Session.confirmedCartonType = null;
    if (R.wIn)  R.wIn.value  = '';
    if (R.lIn)  R.lIn.value  = '';
    if (R.wdIn) R.wdIn.value = '';
    if (R.htIn) R.htIn.value = '';
    updateCartonConfirmUI(ct);
  }

  function _revealPackingUI(created, ct) {
    R.boxSection.style.display    = 'none';
    R.contNoSection.style.display = 'none';
    // Dimension/weight prompts stay hidden until every item is verified.
    // Carton workflows should feel normal while scanning items, then prompt for
    // L/W/H at the end before close-to-container fires.
    R.dimsSection.style.display   = 'none';
    R.scanSection.style.display   = '';
    R.progWrap.style.display      = 'block';
    R.actSection.style.display    = 'flex';
    R.actSection.style.flexDirection = 'column';
    renderNewContCard(created, ct);
    renderItems('');           // always re-render items when entering PACKING phase
    _containerEmptyShown = false; // reset so popup can fire for this container
    updateProgress();
    updateDetailCounter();
    updateFooter();
    Session.phase = 'PACKING';
    if (!created._nl7Placeholder) { // NETLOG nl.7: box still being created in the background
      setStatus(`Container ${created.container_no} ready — scan items now.`, 'ok');
      EventLog.ok(`Outbound container ${created.container_no} created — ready to scan.`);
    }
    beep('ok');
    // Close button: disabled until at least one item is scanned and confirmed.
    // For early-close profiles (Cluster), unlocks after first item move confirms.
    // For all-items-required profiles, unlocks only when all items are done.
    if (R.btnClose) {
      R.btnClose.disabled = true;
      R.btnClose.style.opacity = '.55';
      R.btnClose.title = Workflow.allowEarlyClose()
        ? 'Scan at least one item before closing this container'
        : 'Scan and confirm all items before closing this container';
    }
    setTimeout(() => R.scanIn && R.scanIn.focus(), 120);

    // OPT2: Pre-fetch next container number in background while operator scans.
    // Only for auto-generate profiles — stored in Session._nextContainerNo.
    // Eliminates ~330ms wait when operator hits New Container.
    if (Workflow.autoGenerateContainer()) {
      Session._nextContainerNo = null;
      autoGenerateContainerNumber()
        .then(no => { Session._nextContainerNo = no; })
        .catch(() => {}); // silent — will fall back to fresh fetch if this fails
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 15.  SCAN (OPTIMISTIC)
  //      1. Match barcode client-side → instant feedback
  //      2. Enqueue verification (fire-and-forget, best effort)
  //      3. Enqueue move-into-container → rollback on failure
  // ─────────────────────────────────────────────────────────────────────────────

  function lockScanForFinalising(text = 'Finalising container… printing label') {
    if (R.scanIn) {
      R.scanIn.value = '';
      R.scanIn.disabled = true;
    }
    if (R.scanBtn) R.scanBtn.disabled = true;
    if (R.qtyIn)  R.qtyIn.disabled = true;
    setFinalising(true, text);
    setStatus(text, 'loading');
  }

  function unlockScanAfterFinalising() {
    if (R.scanBtn) R.scanBtn.disabled = false;
    if (R.scanIn)  R.scanIn.disabled  = false;
    if (R.qtyIn)   { R.qtyIn.disabled = false; R.qtyIn.value = '1'; }
  }

  /** 5.1.0 — units scanned into the box that is open now (not earlier pieces). */
  function unitsInCurrentBox() {
    return ShipmentCache.allItems.reduce((s, t) =>
      s + Math.max(0, (Number(t.scanned) || 0) - (Number(t._scannedAtPieceStart) || 0)), 0);
  }

  /**
   * 5.1.0 — refuse to close an empty box. An empty box still gets a consignment
   * piece and an AusPost label, which is how "too many containers" turns into a
   * manual fix at AusPost. Returns true when it refused.
   *
   * Before this, Close was enabled on a new box as soon as ANY unit of the order
   * had been scanned, including units already shut in the previous box.
   */
  function refuseEmptyBoxClose(via) {
    try {
      if (Session.phase !== 'PACKING' || !Session.outboundContainer) return false;
      if (!ShipmentCache.allItems.length || unitsInCurrentBox() > 0) return false;
      const box = Session.outboundContainer.container_no || 'This box';
      EventLog.err(`Close refused: ${box} is empty (${via || 'close'}).`);
      setStatus(`⛔ ${box} is empty. Scan an item into it before closing it.`, 'err');
      beep('err');
      try {
        CF.ask({ kind: 'empty_box', tone: 'red', title: `⛔ ${box} is empty`,
          lines: ['Nothing has been scanned into this box, so it can\'t be closed. An empty box would still get its own AusPost label.',
                  'Scan the next item into this box. If the order is already fully packed, call a supervisor.'],
          yes: 'OK', data: { via: via || 'close', box } }).catch(() => {});
      } catch (_) {}
      return true;
    } catch (_) { return false; }
  }

  function updateCloseButtonReady() {
    if (!R.btnClose || Session.phase !== 'PACKING') return;
    const allDone  = ShipmentCache.allDone;
    const inBox    = unitsInCurrentBox();
    const earlyOk  = Workflow.allowEarlyClose() && inBox > 0;
    const empty    = !!Session.outboundContainer && inBox === 0;

    R.btnClose.disabled = empty || (!allDone && !earlyOk);
    R.btnClose.style.opacity = R.btnClose.disabled ? '.55' : '';
    R.btnClose.title = empty
      ? 'This box is empty — scan an item into it first'
      : (!allDone && !earlyOk)
      ? 'Scan at least one item before closing this container'
      : allDone
        ? 'Close this container'
        : 'Close this container — remaining items will continue in the next piece';
  }

  function onScan(raw, _boOk) {
    if (Workflow.usesItemInitiatedFlow() && Session.phase === 'SIBP_ITEM_SCAN') {
      onSibpItemScan(raw);
      return;
    }
    if (EP.capture(raw)) return; // NETLOG nl.7
    if (!raw || Session.phase !== 'PACKING') return;
    if (R.scanIn) R.scanIn.value = '';

    const scan = raw.trim();

    // 5.3.0 (BO) — the first scans of a new order that match the order just
    // finished are asked about, not silently counted to the new order.
    if (!_boOk && BO.intercept(scan)) return;

    // Read optional quantity — defaults to 1 if blank or invalid
    const qtyRaw = parseInt(R.qtyIn?.value || '1', 10);
    const qty    = (Number.isFinite(qtyRaw) && qtyRaw >= 1) ? qtyRaw : 1;
    // Reset qty back to 1 after use so next scan is single-unit by default
    if (R.qtyIn) R.qtyIn.value = '1';

    // Client-side match — skip local-only placeholder children (created by split
    // fallback) and already-confirmed children to avoid double moves to C7.
    let matched = null;
    for (const track of ShipmentCache.allItems) {
      if (track.done) continue;
      if (track.child?._localOnly) continue; // fake split placeholder — not a real C7 child
      if (track.matches(scan)) { matched = track; break; }
    }

    if (!matched && findContainerTypeByCartonScan(scan)) {
      // 5.1.0 — a box E-code on the item step.
      EventLog.err(`Carton barcode "${raw}" scanned on the item step — ignored.`);
      setStatus('That is a carton barcode. Scan the items first; the carton comes after the last item.', 'err');
      flashNote('📦 That is a carton barcode. Scan the items first. The carton comes after the last item.', 'crit');
      beep('err');
      if (R.scanIn) R.scanIn.focus();
      return;
    }

    if (!matched) {
      EventLog.err(`Scan rejected: "${raw}" not found in this shipment.`);
      CF.wrongItem(raw); // NETLOG nl.9: red popup, mouse only
      return;
    }

    // NETLOG nl.9: more than the line still needs → nothing counted, red popup.
    if ((matched.scanned || 0) + qty > matched.required) {
      EventLog.err(`Scan rejected: ${qty} × ${matched.sku} entered, only ${matched.required - (matched.scanned || 0)} left.`);
      CF.tooMany(matched, qty);
      return;
    }

    BO.accepted(); // 5.3.0 — a unit counted to this order: the between-orders window is over

    // Optimistic increment by qty (capped at required)
    const prev = matched.scanned;
    matched.scanned = Math.min(matched.scanned + qty, matched.required);

    const actualAdded = matched.scanned - prev;
    const fullyScanned = matched.scanned >= matched.required;
    if (fullyScanned) matched.done = true;
    SourceToteCache.syncFromTrack(matched);

    // Track units scanned in current piece for proportional weight calculation
    Session._currentPieceScannedQty = (Session._currentPieceScannedQty || 0) + actualAdded;

    // Immediate UI feedback
    beep(fullyScanned ? 'scan_done' : 'scan_partial');
    if (fullyScanned) {
      EventLog.ok(`✓ ${matched.sku} — fully verified (${matched.required}/${matched.required})`);
    } else {
      EventLog.ok(`${matched.sku} — ${matched.scanned}/${matched.required} scanned${actualAdded > 1 ? ` (+${actualAdded})` : ''}`);
    }
    flashRow(matched.child.id, fullyScanned ? 'fG' : 'fA');
    updateProgress();
    updateDetailCounter();
    renderItems(R.rhFil?.value || '');
    LV.afterScan(matched); // NETLOG nl.7: show the next line to scan
    if (R.scanIn) R.scanIn.focus();

    // Async: verification (best effort)
    enqueueVerification(matched);

    // Async: move-into-container (with rollback). Enqueue before any close
    // decision so fast operators cannot close before the move exists in Q.
    if (fullyScanned) {
      enqueueMoveIntoContainer(matched, (err) => {
        showRollback(matched, err);
      });
    }

    updateCloseButtonReady();

    if (ShipmentCache.allDone) {
      beep('all_done');
      FIN.begin('scan'); // NETLOG nl.9
      if (Session.phase === 'PACKING') {
        if (_requiresClosePrompt()) {
          if (R.scanIn) {
            R.scanIn.value = '';
            R.scanIn.disabled = true;
          }
          if (R.scanBtn) R.scanBtn.disabled = true;
          showClosePrompt('All items verified — scan carton details to close.', 'loading');
        } else {
          // Final item accepted. Lock the scan UI immediately so operators do
          // not keep scanning while C7 move/close/print work is settling.
          lockScanForFinalising('Final item verified — closing container and printing label…');
          Q.drain().then(() => {
            // v3.9.2 — do NOT call updateCloseButtonReady() here. It sets
            // btnClose.disabled = false (allDone is true by definition on this
            // branch), which re-arms both the click and the global-Enter path
            // for the entire duration of the close that is about to start —
            // the scan gun's trailing CR then lands on a live Close button.
            // The close itself owns the button state from here.
            if (Session.phase === 'PACKING') onCloseContainer();
          });
        }
      }
    }
  }

  function _requiresClosePrompt() {
    return Workflow.requiresDimsConfirm() || Workflow.requiresWeightConfirm();
  }

  function extractCartonCode(value) {
    const m = String(value || '').match(/E[-\s]?(\d+(?:\.\d+)?)/i);
    return m ? `E-${m[1]}`.toUpperCase() : '';
  }

  function cartonLabel(ct) {
    return ct?.description || ct?.name || ct?.container_number_prefix || '—';
  }

  function findContainerTypeByPackPromptLabel(label) {
    const target = normPackPromptValue(label).replace(/[{}]/g, '');
    if (!target) return null;
    const types = Session.containerTypes || [];
    for (const ct of types) {
      const values = [ct?.name, ct?.description, ct?.container_number_prefix].filter(Boolean);
      const descCode = String(ct?.description || '').match(/\{(E-\d+(?:\.\d+)?)\}/i)?.[1];
      if (descCode) values.push(descCode);
      for (const v of values) {
        const key = normPackPromptValue(v).replace(/[{}]/g, '');
        if (key && (key === target || key.includes(target) || target.includes(key))) return ct;
      }
    }
    return null;
  }

  function getExpectedCartonLabelForCurrentShipment() {
    // Mirror Pack Prompt v17.2 exactly — same field priority, same norm function.
    const sh = ShipmentCache.shipmentHeader || {};
    const ji = ShipmentCache.jobInstruction || {};
    const shipment =
      sh.shipment_number ||
      sh.shipment_no     ||
      ji.reference_number ||
      ji.job?.job_no;
    const label = shipment ? (ExpectedCartonCache.get(shipment) || null) : null;
    return label;
  }

  // v3.3.83: the expected-carton lookup is a snapshot taken at tab-open; shipments
  // that entered C7 afterwards (client integrations wave new orders all shift) are
  // absent from it, so the panel showed UNKNOWN until the operator logged out.
  // Called on every shipment load: if the current shipment is missing, fire a
  // debounced background refresh and repaint the panel when it lands. STRICTLY
  // fire-and-forget — never awaited on the tote-scan critical path (see v3.3.81/82).
  function refreshExpectedCartonForCurrentShipment() {
    const sh = ShipmentCache.shipmentHeader || {};
    const ji = ShipmentCache.jobInstruction || {};
    const shipment =
      sh.shipment_number ||
      sh.shipment_no     ||
      ji.reference_number ||
      ji.job?.job_no;
    if (!shipment) return;
    // Hit — the snapshot already has it; nothing to do (the common case, O(1)).
    if (ExpectedCartonCache.get(shipment)) return;

    // Miss — log once per shipment, then fire the debounced refresh.
    console.log(`[MalpaPack] expected carton miss for shipment ${shipment} (lookup size ${ExpectedCartonCache.byShipment.size}) — background refresh`);
    const genAtTrigger = _shipmentGen; // v3.3.80 pattern — guard against a newer shipment
    ExpectedCartonCache.refresh()
      .then(() => {
        // Repaint ONLY if this is still the current shipment AND no carton has been
        // confirmed — a late updateCartonConfirmUI(confirmed=false) would otherwise
        // knock a confirmed panel back to unconfirmed. Both guards are mandatory.
        if (_shipmentGen !== genAtTrigger) return;
        if (Session.confirmedCartonType !== null) return;
        updateCartonConfirmUI();
      })
      .catch(() => {}); // a lookup failure must never break packing
  }

  function getSuggestedCartonType() {
    const label = getExpectedCartonLabelForCurrentShipment();
    if (!label) return null;
    return findContainerTypeByPackPromptLabel(label);
  }

  function cartonDimsLabel(ct) {
    const l = Number(ct?.container_length || 0);
    const w = Number(ct?.container_width || 0);
    const h = Number(ct?.container_height || 0);
    return (l && w && h) ? `${l} × ${w} × ${h} cm` : 'Dimensions —';
  }

  function findContainerTypeByCartonScan(scan) {
    const target = extractCartonCode(scan);
    if (!target) return null;
    const targetNorm = target.toLowerCase();
    return (Session.containerTypes || []).find(ct => {
      const descCode = extractCartonCode(ct?.description);
      if (descCode && descCode.toLowerCase() === targetNorm) return true;
      return false;
    }) || null;
  }

  function applyCartonTypeForClose(ct) {
    if (!ct) return false;
    Session.confirmedCartonType = ct;
    Session.containerType = ct;
    if (R.lIn)  R.lIn.value  = ct.container_length  || '';
    if (R.wdIn) R.wdIn.value = ct.container_width   || '';
    if (R.htIn) R.htIn.value = ct.container_height  || '';
    if (R.wIn && !Workflow.calculateWeight()) R.wIn.value = ct.container_weight || '';
    updateCartonConfirmUI(ct, true);
    return true;
  }

  function _dimsReady() {
    if (!Workflow.requiresDimsConfirm()) return true;
    return !!(Session.confirmedCartonType && parseFloat(R.lIn?.value) > 0 && parseFloat(R.wdIn?.value) > 0 && parseFloat(R.htIn?.value) > 0);
  }

  function updateCartonConfirmUI(ct = Session.confirmedCartonType || getSuggestedCartonType(), confirmed = false) {
    const expectedLabel = !confirmed ? getExpectedCartonLabelForCurrentShipment() : null;
    // v3.3.83: split the old single UNKNOWN into two honest states —
    //   • lookup working but shipment absent → NOT IN LOOKUP
    //   • lookup empty / failed to load      → LOOKUP UNAVAILABLE
    // Both stay non-blocking: the operator can still scan the carton E-code to close.
    let displayName;
    if (confirmed) displayName = cartonLabel(ct);
    else if (expectedLabel) displayName = expectedLabel;
    else displayName = ExpectedCartonCache.available ? 'NOT IN LOOKUP' : 'LOOKUP UNAVAILABLE';
    if (R.expectedCartonName) R.expectedCartonName.textContent = displayName;
    if (R.expectedCartonDims) R.expectedCartonDims.textContent = ct ? cartonDimsLabel(ct) : 'Dimensions —';
    if (R.dimsSection) R.dimsSection.classList.toggle('mp-carton-confirmed', !!confirmed);
  }

  // 5.1.0 — the box step. Packers were scanning their item "confirm" barcode out
  // of habit straight after the last item, which landed on this prompt and
  // accepted the suggested box without anyone looking at it. So: it looks and
  // sounds different, a blank/confirm scan in the first BOX_ARM_MS is refused,
  // and an item barcode here gets told what it is.
  const BOX_ARM_MS = 1500;
  function boxHint(msg, bad) {
    if (!R.cartonHint) return;
    R.cartonHint.textContent = msg || '';
    R.cartonHint.classList.toggle('bad', !!bad);
    if (bad && R.dimsSection) {
      R.dimsSection.classList.remove('mp-box-shake');
      void R.dimsSection.offsetWidth;
      R.dimsSection.classList.add('mp-box-shake');
    }
  }
  function boxStepChime() {
    try {
      const ctx = ac();
      const now = ctx.currentTime;
      [[523, 0], [392, 0.16], [523, 0.32]].forEach(([f, off]) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.connect(g); g.connect(ctx.destination);
        o.type = 'triangle'; o.frequency.value = f;
        const t = now + off;
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(0.35, t + 0.01);
        g.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
        o.start(t); o.stop(t + 0.16);
      });
    } catch (_) {}
  }

  function showClosePrompt(statusMessage = 'All items verified — scan carton reference to apply dimensions and close.', statusType = 'idle') {
    const firstShow = !R.dimsSection || R.dimsSection.style.display === 'none';
    if (firstShow) { Session._boxPromptAt = Date.now(); boxStepChime(); boxHint(''); }
    const suggested = getSuggestedCartonType();
    updateCartonConfirmUI(Session.confirmedCartonType || suggested, !!Session.confirmedCartonType);
    if (R.dimsSection) R.dimsSection.style.display = '';
    if (R.scanSection) R.scanSection.style.display = 'none';
    if (R.btnClose) {
      R.btnClose.disabled = false;
      R.btnClose.style.opacity = '';
      R.btnClose.title = 'Scan carton reference to apply dimensions and close';
    }
    setStatus(statusMessage, statusType);
    setTimeout(() => {
      if (R.cartonScanIn) {
        R.cartonScanIn.focus();
        R.cartonScanIn.select?.();
      }
    }, 80);
  }

  async function onCartonConfirmScan(raw) {
    if (Session.phase !== 'PACKING') return;

    // 5.1.0 — an item barcode on the box step: say so, change nothing.
    const asItem = String(raw || '').trim();
    if (asItem && !extractCartonCode(asItem) && ShipmentCache.allItems.some(t => t.matches(asItem))) {
      if (R.cartonScanIn) { R.cartonScanIn.value = ''; R.cartonScanIn.focus(); }
      setStatus('That is an ITEM barcode. The items are done. Scan the carton now.', 'err');
      boxHint('⚠ That was an item. Scan the carton E-code, or the confirm barcode.', true);
      EventLog.err(`Item barcode "${asItem}" scanned on the carton step — ignored.`);
      beep('err');
      return;
    }
    // 5.1.0 — a blank/confirm scan straight after the prompt appeared is a
    // habit scan from the item step, not a decision about the box.
    if (!asItem && Date.now() - (Session._boxPromptAt || 0) < BOX_ARM_MS) {
      if (R.cartonScanIn) { R.cartonScanIn.value = ''; R.cartonScanIn.focus(); }
      setStatus('Check the suggested carton, then scan confirm again.', 'err');
      boxHint('⚠ Too quick. That looked like the item confirm scan. Check the carton, then scan again.', true);
      EventLog.err('Confirm scan on the carton step ignored — it came within 1.5 s of the prompt.');
      beep('err');
      return;
    }

    // Empty scan (e.g. space + Enter from a "confirm" barcode label) — treat as
    // "accept the suggested carton". This mirrors native C7 behaviour where scanning
    // the confirm label accepts whatever carton is currently suggested on screen.
    if (!raw) {
      const suggested = Session.confirmedCartonType || getSuggestedCartonType();
      if (suggested) {
        if (R.cartonScanIn) R.cartonScanIn.value = '';
        applyCartonTypeForClose(suggested);
        setStatus(`Carton confirmed: ${cartonLabel(suggested)} — closing container…`, 'ok');
        beep('ok');
        await onCloseContainer();
      } else {
        setStatus('No suggested carton — scan the E-code from the carton label.', 'err');
        beep('err');
        if (R.cartonScanIn) { R.cartonScanIn.value = ''; R.cartonScanIn.focus(); }
      }
      return;
    }

    const ct = findContainerTypeByCartonScan(raw);
    if (!ct) {
      setStatus(`Unknown carton reference "${raw}". Scan the E-code from the carton.`, 'err');
      beep('err');
      shakeStatus();
      if (R.cartonScanIn) { R.cartonScanIn.value = ''; R.cartonScanIn.focus(); }
      return;
    }
    if (R.cartonScanIn) R.cartonScanIn.value = '';
    // v3.8.0 — log it if the packer overrode the suggestion. Read the
    // suggestion BEFORE applying the scan, and never let the log touch the close.
    reportCartonOverride(getSuggestedCartonType(), ct);
    applyCartonTypeForClose(ct);
    setStatus(`Carton confirmed: ${cartonLabel(ct)} — closing container…`, 'ok');
    beep('ok');
    await onCloseContainer();
  }

  function maybeAutoCloseAfterDims() {}

  // ─────────────────────────────────────────────────────────────────────────────
  // 16.  CLOSE CONTAINER
  // ─────────────────────────────────────────────────────────────────────────────

  function setFinalising(active, text = 'Finalising container… printing label') {
    if (!R.win) return;
    R.win.classList.toggle('finalising', !!active);
    const txt = R.win.querySelector('#mp-finalise-text');
    if (txt) txt.textContent = text;
    const disabled = !!active;
    [R.scanIn, R.toteIn, R.contNoIn, R.btnClose, R.toteBtn, R.contNoBtn].forEach(el => {
      if (el) el.disabled = disabled;
    });
  }

  /**
   * v3.9.2 — re-entrancy guard on close.
   *
   * `R.btnClose.disabled` is a UI affordance, not a mutex. It stops a second
   * mouse CLICK and nothing else, and close is reached by four other doors
   * that never touch the button:
   *   - onScan()'s all-done branch, which auto-closes after Q.drain()
   *   - onCartonConfirmScan(), both the suggested-carton and scanned-E-code paths
   *   - F4
   *   - Enter on the focused Close button (a click leaves the BUTTON focused,
   *     so a scan gun's trailing CR lands here)
   * and the function yields at `await Q.drain()` long before it has committed
   * anything, so two invocations interleave happily.
   *
   * Ecoy 87460 is what that looks like in C7: containers created 11:31:40,
   * :45 and :47 on 12 Oct for a TWO-UNIT order, two of them empty, each one
   * consigned as its own piece. Only piece 1 got a tracking number from
   * AusPost — and piece 1 is the empty one. A sweep of the preceding week
   * found 29 shipments carrying stray empty containers, 10 of them minted
   * 0–2 seconds apart, which is not a human pressing a button twice.
   *
   * The flag is held across the WHOLE close, including the mid-shipment
   * `onNewContainer()`. That is deliberate: the window in which the next
   * container is being minted is exactly where a second trigger produces an
   * extra empty piece, and onNewContainer re-enables btnClose on its way
   * through (line ~7487), re-arming the Enter path mid-flight.
   *
   * Note this does NOT subsume the piece cap (MAX_PIECES_PER_SHIPMENT). That
   * catches a close that legitimately runs many times; this catches one close
   * running twice at once. Different failures, both still worth having.
   */
  let _closeInFlight = false;

  async function onCloseContainer() {
    if (!_closeInFlight && refuseEmptyBoxClose('close')) return;   // 5.1.0
    if (_closeInFlight) {
      console.warn('[MalpaPack] close already in flight — ignoring duplicate trigger');
      perfMark('close re-entry blocked', perfNow());
      EventLog.ok('Ignored a duplicate Close — one close is already running.');
      return;
    }
    _closeInFlight = true;
    try {
      return await _closeContainer();
    } finally {
      _closeInFlight = false;
    }
  }

  async function _closeContainer() {
    const t0 = perfNow();
    const genAtClose = _shipmentGen; // v3.3.80 — see _shipmentGen
    if (!(await EP.waitForContainer('close'))) return; // NETLOG nl.7
    if (!Session.outboundContainer) { setStatus('No container open.', 'err'); return; }
    if (_requiresClosePrompt() && !_dimsReady()) {
      const hasRemaining = ShipmentCache.pendingItems.length > 0;
      const msg = hasRemaining
        ? 'Scan carton reference to apply dimensions — remaining items will continue in the next piece.'
        : 'Scan carton reference to apply dimensions, then close container.';
      showClosePrompt(msg, 'idle');
      beep('err');
      return;
    }

    R.btnClose.disabled = true;

    // Close must not race item move confirmation. SIBP showed C7 can return
    // close-to-container before a just-scanned move has committed, leaving the
    // shipment awaiting dispatch confirmation. Drain all queued/running packing
    // calls before close, even if local _apiOk flags look current.
    if (Q._running > 0 || Q._queue.length > 0) {
      const drainStart = perfNow();
      setStatus('Waiting for item moves to confirm before closing…', 'loading');
      await Q.drain();
      perfMark('API queue drain before close', drainStart);
    }

    const unconfirmedDone = ShipmentCache.allItems.filter(t => t.done && !t._apiOk);
    if (unconfirmedDone.length) {
      setStatus(`Waiting for ${unconfirmedDone.length} item move(s) to confirm before closing…`, 'loading');
      await Q.drain();
    }
    const stillUnconfirmed = ShipmentCache.allItems.filter(t => t.done && !t._apiOk);
    if (stillUnconfirmed.length) {
      setStatus('Cannot close yet — item move confirmation is still pending.', 'err');
      R.btnClose.disabled = false;
      updateCloseButtonReady();
      return;
    }

    const remainingBeforeClose = ShipmentCache.pendingItems.length;

    // v3.4.0 — captured BEFORE the try: the catch and the async consign
    // failure handler both run after resetForNextTote() may have cleared
    // ShipmentCache and _currentJobId.
    const shipNoAtClose  = ShipmentCache.shipmentHeader?.shipment_number || null;
    const shipIdAtClose  = ShipmentCache.shipmentHeader?.id || null;
    const jobIdAtClose   = _currentJobId || null;
    const contNoAtClose  = Session.outboundContainer?.container_no || null;
    const deskAtClose    = Session.packLocationCode || null;
    // Captured HERE, beside the two above and before the try block, for the
    // same reason they are: resetForNextTote() clears ShipmentCache before the
    // consign-failure handoff runs, so resolving the tote inside the failure
    // handler would read an already-emptied cache and print an em dash.
    const toteAtClose    = resolveSourceTote();
    // v3.7.0 — same reason as the five above. The error log needs company,
    // address, carrier and container dimensions, none of which survive to the
    // failure handler.
    const stateAtClose   = _captureErrorState(toteAtClose);
    if (remainingBeforeClose === 0) FIN.begin('close'); // NETLOG nl.9

    // NETLOG nl.4: SIBP print-first. Label first, close queued in the background.
    if (remainingBeforeClose === 0 && PF.eligible()) {
      const handled = await PF.closeInBackground({ t0, genAtClose, shipNoAtClose, shipIdAtClose, jobIdAtClose,
        contNoAtClose, deskAtClose, toteAtClose, stateAtClose });
      if (handled) return;
    }

    Session.phase = 'CLOSING';
    try {
      const ct = Session.confirmedCartonType || Session.containerType;

      // Calculate weight using ONLY items scanned in this container.
      // We can't rely on flags set after close (chicken-and-egg), so instead
      // we capture the current-piece weight directly: sum scanned items that
      // are done and confirmed (_apiOk) in this piece, excluding anything
      // marked _closedInPreviousPiece from a prior piece close.
      const calcedWeight = Workflow.calcPackedWeight();
      const weight = Math.max(
        calcedWeight || ct?.container_weight || 0,
        0.1
      );
      const length = Math.max(parseFloat(R.lIn?.value)  || ct?.container_length  || 0, 1);
      const width  = Math.max(parseFloat(R.wdIn?.value) || ct?.container_width   || 0, 1);
      const height = Math.max(parseFloat(R.htIn?.value) || ct?.container_height  || 0, 1);

      setFinalising(true, 'Finalising container…');
      setStatus('Closing container…', 'loading');
      const closeResp = await closeContainer(weight, length, width, height);
      perfMark('all scanned to close response', t0);

      if (closeResp._softError) {
        console.warn('[MalpaPack] close-to-container soft error:', closeResp._softError);
        setStatus(`⚠ Close warning: ${closeResp._softError} — proceeding to consign.`, 'warn');
      }

      // Consignment ID: prefer from close response, fall back to cached header.
      const consId = closeResp?.consignment_id
        || closeResp?.shipmentHeader?.consignment_id
        || ShipmentCache.shipmentHeader?.consignment_id;

      // Capture the shipment number NOW, while ShipmentCache is still populated.
      // The consign-error catch below fires asynchronously — often AFTER
      // resetForNextTote() has cleared the cache (especially on MIBP, where the
      // retained-tote auto-load races the label calls). Reading the cache inside
      // the catch returned undefined and fell back to consId — which is how the
      // consignment ID ended up in the shipment badge. Never fall back to consId.
      const shipNoForBadge = ShipmentCache.shipmentHeader?.shipment_number || null;

      // Start post-close work only after close-to-container has completed so C7 has
      // committed final weight/dimensions. For SIBP, move back to the item-scan
      // screen immediately but keep scanning locked until this promise settles.
      if (consId) {
        _lastConsignmentId = consId;
        if (R.reprintBtn) {
          R.reprintBtn.disabled = false;
          R.reprintBtn.title = `Reprint label for consignment ${consId}`;
        }
      }
      EventLog.ok(`Container ${Session.outboundContainer?.container_no || ''} closed.`);
      Session.phase = 'COMPLETE';

      if (remainingBeforeClose > 0 && ShipmentCache.pendingItems.length > 0) {
        // Mid-shipment close — items still remain for the next container.
        // Mark scanned items as belonging to the just-closed piece so
        // calcPackedWeight excludes them from future piece weight calculations.
        for (const track of ShipmentCache.allItems) {
          // Snapshot the committed unit count — the floor below which UNDO is
          // locked, and the baseline for the next piece's weight delta.
          if ((track.scanned || 0) > 0) track._scannedAtPieceStart = track.scanned;
          if (track.done && track._apiOk) {
            track._closedInPreviousPiece = true;
            track._closedContainerNo = Session.outboundContainer?.container_no || null;
          }
        }
        setFinalising(false);
        unlockScanAfterFinalising();
        setStatus('Container closed — creating next piece…', 'ok');
        // Only make the next piece pay for an open-container read if this close
        // was anything less than a clean 200.
        await onNewContainer({ verifyOpen: !!(closeResp._softError || closeResp._unverified) });
      } else {
        // Final close — all items packed. Now consign and print label.
        setFinalising(true, 'All items packed — printing label…');
        // v3.3.80: consign chain goes through the FIFO queue so it can never
        // run concurrently with (or print ahead of) another shipment's chain.
        const postCloseCallsReady = _enqueueConsign(() => startPostCloseConsigning(consId, closeResp));
        EventLog.ok('All items packed — label printing.');
        postCloseCallsReady.catch(err => FIN.failFromScript('consign', err, shipIdAtClose)); // NETLOG nl.9
        postCloseCallsReady.catch(err =>
          _onConsignFailure(err, {
            shipNo: shipNoForBadge || '—', consId, genAtClose,
            shipmentHeaderId: shipIdAtClose, jobId: jobIdAtClose,
            packDesk: deskAtClose, containerNo: contNoAtClose,
            sourceTote: toteAtClose,
            state: stateAtClose,   // v3.7.0 — error log
          }));
        resetForNextTote(postCloseCallsReady, t0);
      }
    } catch (err) {
      // Hard errors only reach here (auth failure, network down, unexpected server error).
      FIN.failFromScript('close', err, shipIdAtClose); // NETLOG nl.9
      // "No Print Route" is caught in the inner try blocks above and never reaches here.
      setFinalising(false);
      unlockScanAfterFinalising();

      if (err._closeDidNotHappen) {
        // v3.4.0 — C7 rejected the close itself. The container is STILL OPEN
        // and the stock never moved, so we keep packing into the very same
        // container. Creating a new one here is what produced 40-piece
        // shipments. Session.outboundContainer is deliberately untouched.
        const contNo = err._containerNo || Session.outboundContainer?.container_no || '';
        setStatus(
          `⛔ Canary7 refused to close ${contNo} — nothing moved and the container is still open. ` +
          `Do NOT rescan into a new box. Press Close again; if it fails twice, raise it and leave the tote.`,
          'err'
        );
        EventLog.err(`Close REJECTED by Canary7 for ${contNo}: ${err.message}`);
        EventLog.err('Container left open on purpose — no new piece created.');
        beep('err');
        Session.phase = 'PACKING';
        // The last item un-verifies server-side on this failure, so pull the
        // truth back from C7 rather than trusting local scan state.
        _refreshGPCAfterStaleChild(null).catch(() => {});

        // v3.5.0 — every profile. MIBP/SIBP auto-load the same broken shipment
        // straight back, which is what made this urgent, but a cluster operator
        // still cannot pack it and still needs it off their station and in
        // someone's queue.
        handOffErroredShipment({
          reason: err.message,
          stage: 'close-to-container',
          shipmentNo: shipNoAtClose,
          shipmentHeaderId: shipIdAtClose,
          jobId: jobIdAtClose,
          packDesk: deskAtClose,
          containerNo: contNoAtClose,
          sourceTote: toteAtClose,
          // v3.7.0 — consignmentId is deliberately null here, not consId.
          // Two reasons: `const consId` is scoped to the try block above and
          // is not visible in this catch, and semantically the close is what
          // CREATES the consignment — if the close was rejected there is no
          // consignment to name.
          error: err, consignmentId: null, state: stateAtClose,
        }).then(() => resetForNextTote()).catch(() => {});
      } else {
        setStatus(`Close error: ${err.message}`, 'err');
        EventLog.err(`Close container failed: ${err.message}`);
        beep('err');
        Session.phase = 'PACKING';
      }
    }
    if (Session.phase === 'PACKING') R.btnClose.disabled = false;
  }

  /**
   * The consign/label chain for a CLOSED shipment failed.
   *
   * This runs asynchronously and, on SIBP/MIBP, usually lands AFTER the next
   * shipment has already auto-loaded. Anything that describes "the shipment on
   * screen" must therefore be gated on the shipment generation; only things
   * that describe "a shipment that failed" may fire unconditionally.
   *
   * v3.4.0 — the shipment badge moved behind that gate. It was repainting the
   * newly loaded shipment's badge with the FAILED shipment's number (in red),
   * so operators could not tell what they were packing. The failed number is
   * already in the event log and in the status line, which is where it belongs.
   */
  function _onConsignFailure(err, {
    shipNo = '—', consId = null, genAtClose = null,
    shipmentHeaderId = null, jobId = null, packDesk = null, containerNo = null,
    sourceTote = null,
    state = null,   // v3.7.0 — error log, captured at close time
  } = {}) {
    const msg = err?.message || 'Unknown error';

    // Unconditional — these name the failed shipment explicitly and never
    // claim to describe what is currently loaded.
    setStatus(`⚠ Label failed for ${shipNo}: ${msg}. Fix the shipment in C7 then use ⟳ Reprint.`, 'err');
    EventLog.err(`Consign failed for ${shipNo}: ${msg}`);
    beep('err');
    if (R.reprintBtn && consId) { R.reprintBtn.disabled = false; }

    // v3.5.0 — the shipment is closed but its label is broken. Hand the job to
    // Jamieson rather than leaving a consigned-but-unlabelled shipment with no
    // owner. Fires regardless of the generation gate below: the shipment
    // errored either way, and every profile needs it owned by someone.
    handOffErroredShipment({
      reason: msg, stage: 'consign/label',
      shipmentNo: shipNo, shipmentHeaderId, jobId, packDesk, containerNo,
      sourceTote,
      error: err, consignmentId: consId, state,   // v3.7.0 — error log
    }).catch(() => {});

    // Gated — only if no newer shipment has loaded, or these clobber the
    // shipment the operator is now packing.
    if (genAtClose !== null && _shipmentGen !== genAtClose) {
      EventLog.err(`(${shipNo} badge not shown — a newer shipment is loaded.)`);
      return;
    }
    updateShipBadge(shipNo, true);
    setFinalising(false);
    unlockScanAfterFinalising();
    Session.phase = 'COMPLETE';
    if (R.btnClose) { R.btnClose.disabled = true; R.btnClose.style.opacity = '.55'; }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 17.  NEW CONTAINER (same shipment, remaining items continue)
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * v3.4.0 — a real shipment almost never needs more than a handful of pieces.
   * If we get past this the script is looping, not packing: stop and make a
   * human look, rather than minting containers until someone notices.
   */
  const MAX_PIECES_PER_SHIPMENT = 12;

  /**
   * Outbound pieces created per shipment — keyed on shipment_header_id and
   * persisted to localStorage.
   *
   * v3.6.0 — this was a single counter on Session, reset to 1 on every GPC
   * load. On SIBP every ITEM SCAN is a GPC load, so it reset continuously and
   * MAX_PIECES_PER_SHIPMENT never accumulated past 2 — on precisely the profile
   * where the runaway happened (shipment 256682##1, header 737674, 31 Aug,
   * 08:44–11:50, 2,311 containers). The guard was never broken and its
   * arithmetic was never wrong. It was simply never allowed to count.
   *
   * Keyed on the shipment so a tote rescan, an auto-reload or a hundred item
   * scans cannot reset it. Persisted so that a page refresh part-way through a
   * runaway does not hand the loop a fresh allowance of 12 — which is the
   * failure mode an in-memory fix would still have.
   *
   * Pruned by age and count: this must not grow without bound in an operator's
   * browser, and a shipment nobody has touched in a day is not the one looping.
   */
  const PIECE_COUNT_KEY      = 'malpaPack.pieceCounts.v1';
  const PIECE_COUNT_MAX_AGE  = 24 * 60 * 60 * 1000; // one shift, generously
  const PIECE_COUNT_MAX_KEYS = 50;

  const PieceCounts = {
    _read() {
      try {
        const raw = localStorage.getItem(PIECE_COUNT_KEY);
        const obj = raw ? JSON.parse(raw) : {};
        return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
      } catch (_) { return {}; }
    },
    _write(map) {
      try { localStorage.setItem(PIECE_COUNT_KEY, JSON.stringify(map)); } catch (_) {}
    },
    _prune(map) {
      const cutoff = Date.now() - PIECE_COUNT_MAX_AGE;
      for (const k of Object.keys(map)) {
        if (!map[k] || Number(map[k].at || 0) < cutoff) delete map[k];
      }
      const keys = Object.keys(map);
      if (keys.length > PIECE_COUNT_MAX_KEYS) {
        keys.sort((a, b) => Number(map[a].at || 0) - Number(map[b].at || 0))
            .slice(0, keys.length - PIECE_COUNT_MAX_KEYS)
            .forEach(k => delete map[k]);
      }
      return map;
    },
    get(shipmentHeaderId) {
      if (!shipmentHeaderId) return null;
      const e = this._prune(this._read())[String(shipmentHeaderId)];
      return e ? (Number(e.n) || 1) : 1;
    },
    set(shipmentHeaderId, n) {
      if (!shipmentHeaderId) return null;
      const map = this._prune(this._read());
      map[String(shipmentHeaderId)] = { n: Number(n) || 1, at: Date.now() };
      this._write(map);
      return Number(n) || 1;
    },
    clear() { try { localStorage.removeItem(PIECE_COUNT_KEY); } catch (_) {} },
  };

  /**
   * Pieces created so far for the loaded shipment.
   *
   * The keyed store is the authority whenever we know which shipment we are
   * on. `Session._piecesThisShipment` survives only as the fallback for the
   * case where we do not — losing the guard entirely there would be worse than
   * a counter that can be reset.
   */
  function piecesForCurrentShipment() {
    const shId = ShipmentCache.shipmentHeader?.id || null;
    return shId ? PieceCounts.get(shId) : (Session._piecesThisShipment || 1);
  }

  function setPiecesForCurrentShipment(n) {
    const shId = ShipmentCache.shipmentHeader?.id || null;
    Session._piecesThisShipment = n; // keep the fallback in step
    if (shId) PieceCounts.set(shId, n);
  }

  async function onNewContainer({ verifyOpen = false } = {}) {
    if (Session.phase !== 'COMPLETE' && Session.phase !== 'PACKING') return;
    if (!(await EP.waitForContainer('new container'))) return; // NETLOG nl.7

    // ── Runaway guard ────────────────────────────────────────────────────────
    const pieceNo = (piecesForCurrentShipment() || 1) + 1;
    if (pieceNo > MAX_PIECES_PER_SHIPMENT) {
      Session.phase = 'PACKING';
      setStatus(
        `⛔ ${MAX_PIECES_PER_SHIPMENT} pieces already created for this shipment — refusing to create another. ` +
        `Something is wrong with the close. Stop and check the shipment's containers in Canary7.`,
        'err'
      );
      EventLog.err(`Refused to create piece #${pieceNo} — piece cap (${MAX_PIECES_PER_SHIPMENT}) reached.`);
      beep('err');
      if (R.btnClose) R.btnClose.disabled = false;
      return;
    }

    // Reset only the outbound container session; shipment cache persists
    Session.containerType     = null;
    Session.confirmedCartonType = null;
    Session.outboundContainer = null;
    Session._currentPieceScannedQty = 0; // reset per-piece scan counter for weight calc
    _selBoxEl = null;
    if (R.newContCard)   R.newContCard.style.display   = 'none';
    if (R.dimsSection)   R.dimsSection.style.display   = 'none';
    if (R.scanSection)   R.scanSection.style.display   = 'none';
    if (R.progWrap)      R.progWrap.style.display      = 'none';
    if (R.actSection)    R.actSection.style.display    = 'none';
    if (R.rollbackBanner) R.rollbackBanner.style.display = 'none';
    Session.phase = 'CHOOSE_BOX';
    setStatus('Creating next outbound container…', 'idle');

    // v3.4.0 — reuse an already-open container rather than minting a duplicate.
    // Previously this called initiateContainerCreation() with no argument, so
    // the reuse branch could never fire and every trip through here created a
    // fresh container — including after a close that never actually happened.
    //
    // PERF — this read costs ~750ms, so it is NOT paid on the happy path. After
    // a clean HTTP 200 close we know the previous container is gone, and the
    // page-refresh case is already covered by the open-container check at tote
    // load. We only pay it when the close was doubtful (soft-500 / unverified)
    // or when this shipment has already run to several pieces.
    let openContainers = [];
    const mustVerify = verifyOpen || (piecesForCurrentShipment() || 1) >= 3;
    if (mustVerify) {
      try {
        const shId = ShipmentCache.shipmentHeader?.id;
        if (shId) openContainers = await fetchOpenOutboundContainersForShipment(shId);
      } catch (_) { openContainers = []; }
    }

    if (openContainers.length) {
      EventLog.ok(`Reusing already-open container ${openContainers[0].container_no} instead of creating a new piece.`);
    } else {
      setPiecesForCurrentShipment(pieceNo);
    }

    await initiateContainerCreation(openContainers);
  }

  // Pack short is now integrated into onCloseContainer — no standalone function needed.

  // ─────────────────────────────────────────────────────────────────────────────
  // 19.  PRINT LABEL
  // ─────────────────────────────────────────────────────────────────────────────

  // Print Label removed — consigning is handled automatically on Close Container.

  // ─────────────────────────────────────────────────────────────────────────────
  // 20.  FULL RESET
  // ─────────────────────────────────────────────────────────────────────────────

  function onFullReset() {
    if (typeof SG !== 'undefined' && SG && SG.refuse('reset')) return;   // v5.0.0
    // If an outbound container was created but never closed, delete it from C7
    // so it doesn't appear as an empty orphan at consigning time.
    maybeDeleteAbandonedContainer();

    Session.resetAll();
    ShipmentCache.clear();
    SourceToteCache.clear();
    EventLog.clear();
    _selBoxEl = null;
    if (!R.toteIn) return;

    clearRetainedToteNumber();
    R.toteIn.value  = '';
    R.scanIn.value  = '';
    R.contNoIn.value = '';

    const hide = [
      R.toteSection, R.shipCard, R.boxSection, R.contNoSection,
      R.newContCard, R.dimsSection, R.scanSection, R.progWrap, R.rollbackBanner,
    ];
    hide.forEach(el => { if (el) el.style.display = 'none'; });
    if (R.actSection) { R.actSection.style.display = 'none'; R.actSection.style.flexDirection = ''; }
    if (R.progBar)    R.progBar.style.width = '0%';
    if (R.btnClose)   { R.btnClose.disabled = false; R.btnClose.style.opacity = ''; R.btnClose.title = ''; }
    if (R.boxList)    R.boxList.innerHTML = '';
    if (R.dcPanel)    R.dcPanel.style.display = 'none';
    _containerEmptyShown = false;
    _currentJobId = null;
    if (R.unassignBtn) {
      R.unassignBtn.disabled = true;
      R.unassignBtn.classList.remove('mp-unassign-alert');
      R.unassignBtn.title = 'No job loaded — scan a tote first';
      R.unassignBtn.textContent = '⛔ Unassign Job';
    }

    // Clear picker badge on full reset
    updatePickerBadge(null);

    renderItems('');
    setStatus('Select profile and scan a tote to begin', 'idle');
    ['mp-f-prof','mp-f-cont','mp-f-ship'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.textContent = '—';
    });
    try { DC.paint(document.getElementById('mp-f-ship'), null); } catch (_) {}   // 5.3.0

    // Re-enable profile + location selectors
    if (R.profSel) R.profSel.disabled = false;
    if (R.locBtn)  R.locBtn.disabled  = false;
    if (R.locIn)   R.locIn.disabled   = false;
    // Re-reveal tote scan if profile & location still set
    if (Session.profile && Session.packLocationId) revealToteScan();
  }

  /**
   * resetForNextTote — called automatically after a successful close.
   * Clears shipment data and container state but RETAINS:
   *   - packing profile
   *   - pack-to location
   *   - container types cache
   * Returns the UI to the tote scan step, ready for the next shipment.
   */
  function resetForNextTote(postCloseCallsReady = Promise.resolve(), closeStartedAt = null) {
    // Preserve the shipment number across consign — only overwrite when a new
    // shipment loads. Store before clearing so the badge stays correct.
    const _lastShipmentNo = ShipmentCache.shipmentHeader?.shipment_number || null;

    // v5.2.0 (JT) — a tote holding a job type this profile can't pack: once its
    // last packable order is closed, tell the operator what to do with it.
    try { JT.afterShipment(ShipmentCache.sourceContainerNo, _currentJobId, postCloseCallsReady); } catch (_) {}

    // Preserve profile + location — only clear shipment/container state
    Session.containerType     = null;
    Session.confirmedCartonType = null;
    // OPT3: containerTypes intentionally kept — warehouse config doesn't change mid-shift.
    // Saves ~350ms off every tote load after the first.
    Session.outboundContainer = null;
    Session.phase             = Workflow.usesItemInitiatedFlow() ? 'SIBP_ITEM_SCAN' : 'SCAN_TOTE';
    ShipmentCache.clear();
    // EventLog intentionally NOT cleared here — log persists after consign so
    // operators can review what happened if errors are detected post-shipment.
    // Log is cleared only when a new tote is scanned (see loadTote).
    _selBoxEl = null;
    _containerEmptyShown = false;
    _currentJobId = null;
    if (R.unassignBtn) {
      R.unassignBtn.disabled = true;
      R.unassignBtn.classList.remove('mp-unassign-alert');
      R.unassignBtn.title = 'No job loaded — scan a tote first';
      R.unassignBtn.textContent = '⛔ Unassign Job';
    }

    // Restore shipment number badge — keep showing the last shipment number
    // until a new shipment loads. Prevents the consignment ID overwriting it.
    if (_lastShipmentNo) updateShipBadge(_lastShipmentNo);

    // Picker badge intentionally kept after consign — operators need to see
    // who picked the job even after the shipment is closed, since errors are
    // often detected after consigning. Badge only clears when a new tote loads.
    // updatePickerBadge(null); ← removed

    if (!R.toteIn) return;

    if (!Workflow.usesItemInitiatedFlow()) {
      setFinalising(false);
      unlockScanAfterFinalising();
    }

    // MIBP uses one physical source tote for multiple shipments; keep the tote number
    // only while the tote-wide detail counter still has work remaining.
    const detailsRemaining = getDetailsRemaining();
    const shouldRetain = R.retainChk && (R.retainChk.checked || Workflow.usesRetainedSourceFlow());

    // For MIBP: only retain if the tote still has items remaining across shipments.
    // For standard profiles with retain checkbox: always retain if checked —
    // detailsRemaining is 0 here because ShipmentCache was just cleared.
    //
    // v3.4.0 — MIBP no longer drops the tote on a zero count it cannot vouch for.
    // SourceToteCache is only trustworthy once a tote-wide inventory read has
    // landed (hasInventoryRows()). Without one, a zero just means "the shipment
    // we happened to load is finished", which is exactly the false negative that
    // sent operators back to the tote-scan screen after every shipment.
    const doRetain = shouldRetain && (
      Workflow.usesRetainedSourceFlow()
        ? (!SourceToteCache.hasInventoryRows() || detailsRemaining > 0)
        : true
    );
    if (Workflow.usesRetainedSourceFlow() && R.retainChk) {
      R.retainChk.checked = true;
      localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, '1');
    }
    if (Workflow.usesItemInitiatedFlow()) {
      const retainedSource = Session.sibpSourceContainerNo || R.toteIn.value;
      Session.sibpSourceContainerNo = retainedSource;
      Session.sibpProcessing = true;
      R.toteIn.value = retainedSource;
      R.scanIn.value = '';
      R.contNoIn.value = '';
      _autoReloadAfterClose = false;
      const hide = [
        R.shipCard, R.boxSection, R.contNoSection,
        R.newContCard, R.dimsSection, R.progWrap, R.rollbackBanner,
      ];
      hide.forEach(el => { if (el) el.style.display = 'none'; });
      if (R.actSection) R.actSection.style.display = 'none';
      if (R.scanSection) R.scanSection.style.display = '';
      renderItems('');
      updateDetailCounter();
      updateFooter();
      setSibpItemScanEnabled(false);
      setStatus('✓ Shipment complete — processing container. Wait before scanning next item…', 'loading');
      Promise.resolve(postCloseCallsReady)
        .finally(() => {
          setFinalising(false);
          unlockScanAfterFinalising();
          Session.sibpProcessing = false;
          // v4.0.0 (F2) — profile changed away from SIBP while this closed:
          // onProfileChange already reset the screen; leave it alone.
          if (!Workflow.usesItemInitiatedFlow()) return;
          const remainingAfterClose = getDetailsRemaining();
          if (remainingAfterClose <= 0) {
            Session.phase = 'SCAN_TOTE';
            Session.sibpSourceContainerNo = null;
            SourceToteCache.clear();
            clearRetainedToteNumber();
            if (R.retainChk) {
              R.retainChk.checked = false;
              localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, '0');
            }
            if (R.toteIn) R.toteIn.value = '';
            if (R.scanIn) R.scanIn.value = '';
            if (R.scanSection) R.scanSection.style.display = 'none';
            if (R.toteSection) R.toteSection.style.display = '';
            if (R.dcPanel) R.dcPanel.style.display = 'none';
            updateFooter();
            perfMark('SIBP close to source tote complete', closeStartedAt);
            setStatus('✓ Source tote complete — scan next source container.', 'ok');
            setTimeout(() => R.toteIn && R.toteIn.focus(), 80);
            return;
          }
          Session.phase = 'SIBP_ITEM_SCAN';
          setSibpItemScanEnabled(true);
          // Refresh the inventory counter — items were just consumed from the tote
          // NETLOG nl.4: with print-first this refresh runs after the background close commits.
          if (!PF.eligible()) loadToteInventoryDetailsInBackground(Session.sibpSourceContainerNo, { label: 'SIBP post-close refresh' });
          updateDetailCounter();
          perfMark('SIBP close to next item unlocked', closeStartedAt);
          setStatus('✓ Container finished — scan any item from the same SIBP cart.', 'ok');
        });
      return;
    }
    const retained = doRetain ? R.toteIn.value : '';
    if (retained) rememberRetainedTote(retained);
    else clearRetainedToteNumber();
    _autoReloadAfterClose = !!retained;
    R.toteIn.value   = retained;
    R.scanIn.value   = '';
    R.contNoIn.value = '';

    // Hide all shipment/container/packing sections
    const hide = [
      R.shipCard, R.boxSection, R.contNoSection,
      R.newContCard, R.dimsSection, R.scanSection,
      R.progWrap, R.rollbackBanner,
    ];
    hide.forEach(el => { if (el) el.style.display = 'none'; });
    if (R.actSection) R.actSection.style.display = 'none';
    if (R.progBar)    R.progBar.style.width = '0%';
    if (R.btnClose)   R.btnClose.disabled = false;
    if (R.boxList)    R.boxList.innerHTML = '';
    renderItems('');
    if (R.dcPanel) {
      if (Workflow.usesRetainedSourceFlow() && SourceToteCache.allItems.length) updateDetailCounter();
      else R.dcPanel.style.display = 'none';
    }
    updateFooter();

    // Re-enable tote input and focus it for next scan
    R.toteBtn.disabled = false;
    if (R.profSel) R.profSel.disabled = false;
    if (R.locBtn)  R.locBtn.disabled  = false;
    if (R.locIn)   R.locIn.disabled   = false;

    // Tote section stays visible (profile + location are still set)
    R.toteSection.style.display = '';
    setTimeout(() => {
      if (!R.toteIn) return;
      R.toteIn.focus();
      if (_autoReloadAfterClose && retained) {
        _autoReloadAfterClose = false;
        // v3.3.80: OVERLAP — load the next shipment immediately instead of
        // waiting ~8s for the previous shipment's consign/label chain. The
        // chain runs behind the operator; the consign FIFO guarantees chains
        // never run concurrently or print out of order, and a label failure
        // is surfaced by the onCloseContainer handler (badge + log + beep +
        // ⟳ Reprint) even while the next shipment is being packed.
        setStatus('✓ Shipment complete — label printing in background, loading next shipment…', 'ok');
        Promise.resolve(postCloseCallsReady).catch(() => {}); // surfaced upstream
        maybeAutoLoadRetainedTote('after-close');
      } else if (shouldRetain && retained) {
        // If retaining but not auto-loading, select all text so operator can overwrite or press Load
        R.toteIn.select();
        R.toteIn.style.transition = 'border-color 0.1s';
        R.toteIn.style.borderColor = 'var(--c7-teal)';
        setTimeout(() => { if (R.toteIn) R.toteIn.style.borderColor = ''; }, 800);
      } else {
        // Brief amber pulse to draw the operator's eye
        R.toteIn.style.transition = 'border-color 0.1s';
        R.toteIn.style.borderColor = 'var(--mp-amber)';
        setTimeout(() => { if (R.toteIn) R.toteIn.style.borderColor = ''; }, 800);
      }
    }, 150);

    // v5.0.0 — after a hand-off this said "Shipment complete" (SBDC#71921).
    if (_handoffBannerNodes && !_handoffBannerNodes[1].isConnected) _handoffBannerNodes = null;   // 5.1.0-test.6: view was closed
    if (_handoffBannerNodes) {
      setStatus('⛔ Last order NOT finished — it has gone to Exceptions. Follow the red popup, then scan the next tote.', 'err');
      return;
    }
    setStatus(retained
      ? '✓ Shipment complete — retained tote queued. Waiting for close/consigning calls…'
      : '✓ Shipment complete — scan next tote to begin.', 'ok');
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 21.  RENDER FUNCTIONS
  // ─────────────────────────────────────────────────────────────────────────────

  function renderShipCard() {
    const sh = ShipmentCache.shipmentHeader;
    if (!sh || !R.shipCard) return;
    R.shipCard.innerHTML = '';
    R.shipCard.style.display = '';

    const rows = [
      ['Order #',   sh.shipment_number, 'hi order'],
      ['Customer',  sh.address?.ship_to_name || sh.customer_code || '—', ''],
      ['Company',   ShipmentCache.company?.company_code || '—', ''],
      ['Carrier',   sh.carrier?.name || '—', 'blue'],
      ['Service',   sh.carrierService?.name || '—', ''],
      ['Total Qty', String(sh.total_quantity || ShipmentCache.allItems.length), 'green'],
    ];
    // 5.1.6 — still the expandable Shipment Information, now a small toggle in the
    // title bar with its rows dropping down underneath.
    const toggle = h('button', { cls: 'mp-ship-mini-btn', type: 'button', title: 'Shipment information' });
    toggle.append(h('span', {}, 'Shipment Information'), h('span', { cls: 'arr' }, '▾'));
    const body = h('div', { cls: 'mp-ship-mini-body' });
    for (const [k, v, cls] of rows) {
      const r = h('div', { cls: 'mp-crow' });
      r.append(h('span', { cls: 'mp-ck' }, k), h('span', { cls: `mp-cv${cls ? ' ' + cls : ''}` }, String(v)));
      body.append(r);
    }
    toggle.addEventListener('click', (e) => { e.stopPropagation(); R.shipCard.classList.toggle('open'); });
    body.addEventListener('click', (e) => e.stopPropagation());
    if (!R.shipCard._outside) {
      R.shipCard._outside = true;
      document.addEventListener('click', () => { try { R.shipCard.classList.remove('open'); } catch (_) {} });
    }
    R.shipCard.classList.remove('open');
    R.shipCard.append(toggle, body);
    updateFooter();
  }

  function renderNewContCard() {
    if (!R.newContCard) return;
    R.newContCard.innerHTML = '';
    R.newContCard.style.display = 'none';
  }

  /**
   * Efficient item list renderer.
   * Uses per-row update instead of full innerHTML wipe when possible.
   */
  /**
   * renderItems — full stateless redraw on every call.
   * Simpler and bug-free compared to surgical patching;
   * performance is more than adequate for typical shipment sizes (<200 lines).
   */
  /**
   * renderLoadingItems — v3.3.82 perceived-speed skeleton.
   * Shown the instant a tote/item is scanned, replaced by renderItems() when
   * GPC returns. Purely visual — the operator sees immediate feedback instead
   * of a dead panel during the ~1-2s GPC round-trip.
   */
  function renderLoadingItems(label = '') {
    if (!R.list) return;
    R.list.innerHTML = '';
    const note = h('div', { cls: 'mp-skel-loading-note' },
      `Loading shipment${label ? ` for ${label}` : ''}…`);
    R.list.append(note);
    for (let i = 0; i < 4; i++) {
      const row  = h('div', { cls: 'mp-skel-row' });
      const info = h('div', { cls: 'mp-skel-info' });
      const name = h('div', { cls: 'mp-skel' });
      name.style.cssText = `height:16px;width:${55 + (i * 7) % 25}%`;
      const sku  = h('div', { cls: 'mp-skel' });
      sku.style.cssText = `height:12px;width:${22 + (i * 5) % 14}%`;
      info.append(name, sku);
      const qty = h('div', { cls: 'mp-skel' });
      qty.style.cssText = 'height:28px;width:64px;flex-shrink:0';
      row.append(info, qty);
      R.list.append(row);
    }
    if (R.rhCnt) R.rhCnt.textContent = '…';
  }

  function renderItems(filter = '') {
    if (!R.list) return;
    const fl     = (filter || '').toLowerCase();
    const tracks = LV.order(ShipmentCache.allItems); // NETLOG nl.7: lines to scan first

    R.list.innerHTML = '';

    if (!tracks.length) {
      const e = h('div', { cls: 'mp-empty' });
      e.innerHTML = Workflow.usesItemInitiatedFlow() && Session.phase === 'SIBP_ITEM_SCAN'
        ? `<div class="ico">📦</div>
        <div class="t">SIBP Source Loaded</div>
        <div class="s">Scan any item from this cart to load and consign its shipment</div>`
        : `<div class="ico">📦</div>
        <div class="t">No Container Loaded</div>
        <div class="s">Select a packing profile and scan a tote to begin</div>`;
      R.list.append(e);
      if (R.rhCnt) R.rhCnt.textContent = '—';
      return;
    }

    let shown = 0;

    for (const track of tracks) {
      const child  = track.child;
      const detail = child.shipmentDetail;
      const item   = detail?.item;
      const name   = item?.description || item?.long_description || item?.item_code || '—';
      const sku    = item?.item_code || '—';
      const sourceContainerNo = String(track.sourceContainerNo || '—');

      if (fl && !name.toLowerCase().includes(fl) && !sku.toLowerCase().includes(fl) && !sourceContainerNo.toLowerCase().includes(fl)) continue;

      const st     = track.done ? 'done' : track.scanned > 0 ? 'partial' : 'pending';

      const row = h('div', {
        cls: 'mp-item ' + st,
        id:  'mp-item-' + child.id,
        'data-child-id': String(child.id),
      });

      // Click behaviour — undo if has scans, focus scan input if pending
      row.addEventListener('click', (e) => {
        if (e.target.classList.contains('mp-undo')) return;
        const canUndo = (track.scanned || 0) > (track._scannedAtPieceStart || 0);
        if (canUndo && (track.done || track.scanned > 0)) {
          unverifyItem(track);
        } else {
          R.scanIn && R.scanIn.focus();
        }
      });

      // ── Item info column ───────────────────────────────────────────────
      const infoCol = h('div', { cls: 'mp-item-info' });
      infoCol.append(
        h('div', { cls: 'mp-iname' }, name),
        h('div', { cls: 'mp-isku'  }, sku),
      );
      if (track.sourceContainerNo) {
        const _tb = h('div', { cls: 'mp-icontainer', title: 'Source container / tote' }, `Tote ${track.sourceContainerNo}`);
        // 5.1.10 — tote numbers start with their colour: B blue, G green, O orange,
        // P purple, R red, W white (R988 is a red tote, W988 a white one).
        const _tcol = { B: 'blue', G: 'green', O: 'orange', P: 'purple', R: 'red', W: 'white' }[String(track.sourceContainerNo || '').trim().charAt(0).toUpperCase()];
        if (_tcol && /^[A-Z][0-9]+$/i.test(String(track.sourceContainerNo || '').trim())) _tb.dataset.tote = _tcol;
        infoCol.append(_tb);
      }

      // ── Quantity column ────────────────────────────────────────────────
      const qtyCol  = h('div', { cls: 'mp-item-qty' });
      const qtyMain = h('div', { cls: 'mp-iqty-main' }, String(track.scanned));
      const qtySep  = h('div', { cls: 'mp-iqty-sep' }, '/');
      const qtyOf   = h('div', { cls: 'mp-iqty-of'  }, String(track.required));
      qtyCol.append(qtyMain, qtySep, qtyOf);

      const _floor = track._scannedAtPieceStart || 0;
      const _undoable = (track.scanned || 0) > _floor;
      if (!_undoable && (track.scanned || 0) > 0) {
        // Everything scanned on this line is committed to a closed container.
        const locked = h('span', {
          cls: 'mp-locked-label',
          title: track._closedContainerNo
            ? `Packed in closed container ${track._closedContainerNo} — cannot be unverified`
            : 'Committed to a closed container — cannot be unverified',
        }, track._closedContainerNo ? `🔒 ${track._closedContainerNo}` : '🔒 CLOSED');
        qtyCol.append(locked);
      } else if (track.scanned > 0 || track.done) {
        const undo = h('button', { cls: 'mp-undo' }, 'UNDO');
        undo.addEventListener('click', e => { e.stopPropagation(); unverifyItem(track, 'undo'); });
        qtyCol.append(undo);
      }

      // ── Verified badge (shows on done rows) ───────────────────────────
      const badge = h('span', { cls: 'mp-verified-label' }, '✓ VERIFIED');
      row.append(infoCol, qtyCol, badge);
      R.list.append(row);
      shown++;
    }

    // NETLOG nl.7: units left, not rows on screen.
    if (R.rhCnt) {
      const totU = ShipmentCache.total, leftU = EP.unitsLeft(tracks);
      const leftL = tracks.filter(t => !t.done).length;
      R.rhCnt.textContent = fl ? `${shown} shown` : `${leftU}/${totU} unit${totU === 1 ? '' : 's'} left · ${leftL} line${leftL === 1 ? '' : 's'}`;
      R.rhCnt.title = `${tracks.length} line(s), ${totU} unit(s) in this shipment`;
    }
    LV.decorate(tracks); // NETLOG nl.7
  }


  // NETLOG nl.9: ask before removing a unit (row click or UNDO).
  function unverifyItem(track, via) { return CF.unverify(track, via || 'row'); }

  function _unverifyItemNow(track) {
    // Units committed by a previous container close are locked — they are
    // physically inside a sealed, weighed box and C7 has no reverse move.
    // Only units scanned in the CURRENT piece can be undone.
    const committedFloor = track._scannedAtPieceStart || 0;
    if ((track.scanned || 0) <= committedFloor) {
      setStatus(
        track._closedContainerNo
          ? `⚠ Already packed in closed container ${track._closedContainerNo} — cannot be unverified.`
          : '⚠ Already committed to a closed container — cannot be unverified.',
        'err'
      );
      beep('err');
      return;
    }
    track.scanned--;
    if (Session._currentPieceScannedQty > 0) Session._currentPieceScannedQty--;
    if (track.scanned < track.required) track.done = false;

    // If the operator undoes a line after the carton dimensions prompt appears,
    // return them to item scanning. Otherwise they are stuck in dimensions mode
    // with no visible way to re-verify the item.
    if (Session.phase === 'PACKING' && !ShipmentCache.allDone) {
      if (R.dimsSection) R.dimsSection.style.display = 'none';
      if (R.scanSection) R.scanSection.style.display = '';
      if (R.btnClose) {
        R.btnClose.disabled = false;
        R.btnClose.style.opacity = '';
        R.btnClose.title = 'Close this container and continue remaining items in another piece';
      }
      setTimeout(() => R.scanIn && R.scanIn.focus(), 80);
    }

    setStatus('Item de-scanned — rescan to re-pack.', 'idle');
    updateProgress();
    updateDetailCounter();
    renderItems(R.rhFil?.value || '');
  }

  function updateProgress() {
    if (!R.progBar) return;
    const pct = ShipmentCache.pct;
    R.progBar.style.width = pct + '%';
    R.progBar.className   = 'mp-progb' + (pct >= 100 ? ' full' : '');
  }

  let _containerEmptyShown = false;

  /**
   * updateDetailCounter — updates the titlebar pill and its popover rows.
   * Shows per-SKU remaining qty, ticks down as items are scanned.
   * When all reach 0, fires the completion sound + popup (once per container session).
   */
  function updateDetailCounter() {
    if (!R.dcPanel || !R.dcTotal || !R.dcBody) return;
    const tracks = (Workflow.usesRetainedSourceFlow() || Workflow.usesItemInitiatedFlow()) && SourceToteCache.allItems.length
      ? SourceToteCache.allItems
      : ShipmentCache.allItems;
    if (!tracks.length) {
      R.dcPanel.style.display = 'none';
      if (R.dcPopover) R.dcPopover.style.display = 'none';
      _containerEmptyShown = false;
      return;
    }

    R.dcPanel.style.display = 'inline-flex'; // pill is inline-flex

    // Build popover rows — one per SKU line, showing remaining qty
    R.dcBody.innerHTML = '';
    let totalRemaining = 0;

    for (const track of tracks) {
      const remaining = track.required - track.scanned;
      totalRemaining += Math.max(0, remaining);
      const allDone = remaining <= 0;

      const row = h('div', { cls: 'mp-dc-row' + (allDone ? ' all-done' : '') });
      const skuEl = h('div', { cls: 'mp-dc-row-sku' }, track.sku);
      skuEl.title = track.name; // full name on hover
      const qtyEl = h('div', { cls: 'mp-dc-row-qty' + (allDone ? ' done' : '') },
        allDone ? '✓' : String(remaining)
      );
      row.append(skuEl, qtyEl);
      R.dcBody.append(row);
    }

    // Update pill total
    R.dcTotal.textContent = String(totalRemaining);
    R.dcTotal.className   = 'mp-dc-pill-total' + (totalRemaining === 0 ? ' zero' : '');

    // For retained-source MIBP, zero here can mean current loaded shipment is complete, not the whole tote.
    // Keep retain active and avoid claiming the physical source tote is empty without a
    // verified tote-wide API response.
    if (Workflow.usesRetainedSourceFlow()) return;

    // Fire completion when container hits zero — only once per container load
    if (totalRemaining === 0 && !_containerEmptyShown && Session.phase === 'PACKING') {
      _containerEmptyShown = true;
      showContainerEmptyPopup();
    }
  }

  function showContainerEmptyPopup() {
    // Overlay
    const overlay = h('div', { cls: 'mp-popup-overlay' });
    // Popup
    const popup = h('div', { cls: 'mp-empty-popup' });
    popup.innerHTML = `
      <div class="mp-empty-popup-icon">🎉</div>
      <div class="mp-empty-popup-title">Container Empty!</div>
      <div class="mp-empty-popup-sub">All items in this container have been packed.</div>`;
    const dismissBtn = h('button', { cls: 'mp-empty-popup-dismiss' }, 'Continue →');

    dismissBtn.addEventListener('click', () => {
      overlay.remove();
      popup.remove();
      // Only non-retained-source flows can safely treat this as the physical source tote being empty.
      if (R.retainChk && !Workflow.usesRetainedSourceFlow()) {
        R.retainChk.checked = false;
        localStorage.setItem(RETAIN_TOTE_ENABLED_KEY, '0');
        clearRetainedToteNumber();
      }
    });

    popup.append(dismissBtn);
    document.body.append(overlay, popup);

    // Brief confirmation only — do not block the next scan/dimensions action.
    setTimeout(() => { overlay.remove(); popup.remove(); }, 1000);
  }

  function updateFooter() {
    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val || '—';
    };
    set('mp-f-prof', Session.profile?.name);
    set('mp-f-cont', Session.outboundContainer?.container_no);
    set('mp-f-ship', ShipmentCache.shipmentHeader?.shipment_number);
    try { DC.paint(document.getElementById('mp-f-ship'), ShipmentCache.shipmentHeader?.shipment_number); } catch (_) {}   // 5.3.0
  }

  function flashRow(childId, cls) {
    const el = document.getElementById(`mp-item-${childId}`);
    if (!el) return;
    el.classList.remove('fG', 'fA', 'rollback');
    void el.offsetWidth;
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), 500);
  }

  function scrollIntoView(childId) {
    const el = document.getElementById(`mp-item-${childId}`);
    el && el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function shakeStatus() {
    if (!R.statusEl) return;
    R.statusEl.style.transition = 'none';
    R.statusEl.style.transform  = 'translateX(-5px)';
    setTimeout(() => { R.statusEl.style.transition = ''; R.statusEl.style.transform = ''; }, 80);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 22.  KEYBOARD
  // ─────────────────────────────────────────────────────────────────────────────

  function onGlobalKey(e) {
    if (!R.overlay) return;
    if (document.querySelector('.mp-uc-overlay')) return;   // 5.1.0 — consignment panel owns the keys
    if (typeof MP !== 'undefined' && MP && MP.isOpen) return; // 5.3.0 — Mispick panel / lock owns the keys
    if (e.key === 'Escape') { closeUI(); return; }
    if (e.key === 'F2')  { e.preventDefault(); R.scanIn && R.scanIn.focus(); }
    if (e.key === 'F3')  { e.preventDefault(); R.toteIn && R.toteIn.focus(); }
    // v3.9.2 — F4 used to fire close unconditionally: no phase check, no
    // button-state check, nothing. It is the one door that could close a
    // container the operator had not finished packing. Hold it to the same
    // bar as Enter below.
    if (e.key === 'F4') {
      e.preventDefault();
      if (Session.phase === 'PACKING' && R.btnClose && !R.btnClose.disabled) CF.requestClose('F4'); // NETLOG nl.9
    }
    // Enter fires Close Container only when it's enabled (all items verified)
    if (e.key === 'Enter' && Session.phase === 'PACKING') {
      const active = document.activeElement;
      // Don't intercept Enter when operator is typing in an input field
      const isInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
      if (!isInput && R.btnClose && !R.btnClose.disabled) {
        e.preventDefault();
        CF.requestClose('Enter'); // NETLOG nl.9
      }
    }
  }

  function closeUI() {
    if (typeof SG !== 'undefined' && SG && SG.refuse('close')) return;   // v5.0.0
    if (typeof MP !== 'undefined' && MP && MP.locked) return;              // 5.3.0 — mispick lock: a supervisor must clear it
    // Clean up any open outbound container that was never closed
    maybeDeleteAbandonedContainer();
    resetRetainedToteState();

    document.removeEventListener('keydown', onGlobalKey);
    if (window._mpTabPoll) { clearInterval(window._mpTabPoll); window._mpTabPoll = null; }
    if (window._mpTabObserver) { window._mpTabObserver.disconnect(); window._mpTabObserver = null; }
    clearInterval(_queuePollInterval);
    R.overlay && R.overlay.remove();
    document.getElementById('mp-tab-li')?.remove();
    // Reactivate the last C7 tab
    const tabBar = document.querySelector('ul.nav.nav-tabs[role="tablist"]');
    if (tabBar) {
      const lastLi = tabBar.querySelector('li.nav-item:last-child');
      if (lastLi) {
        lastLi.classList.add('active');
        const a = lastLi.querySelector('a.nav-link');
        if (a) { a.classList.add('active'); a.setAttribute('aria-selected','true'); }
      }
    }
    // Reactivate the last content tab
    const tabContent = document.querySelector('div.tab-content');
    if (tabContent) {
      const panels = tabContent.querySelectorAll(':scope > tab, :scope > .tab-pane');
      if (panels.length) {
        const last = panels[panels.length - 1];
        last.classList.add('active');
        last.style.display = '';
      }
    }
    R = {};
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 23.  NAV INJECTION
  // ─────────────────────────────────────────────────────────────────────────────

  // Single document-level capture listener — survives Angular re-rendering
  // the nav, because the document itself is never re-rendered.
  let _navClickAttached = false;
  function _attachNavClickListener() {
    if (_navClickAttached) return;
    _navClickAttached = true;
    document.addEventListener('click', (e) => {
      // Check if click was on or inside our nav element
      const nav = document.getElementById('mp-nav');
      if (!nav) return;
      if (nav === e.target || nav.contains(e.target)) {
            openPack();
      }
    }, true); // capture phase — fires before Angular
  }

  function injectNav() {
    // Attach the document-level click listener once (survives Angular re-renders)
    _attachNavClickListener();

    if (document.getElementById('mp-nav')) return;
    const ul = document.querySelector('div.sidebar nav ul.nav');
    if (!ul) return;

    const li = document.createElement('li');
    li.id        = 'mp-nav-li';
    li.className = 'nav-item ng-star-inserted';

    const a = document.createElement('a');
    a.id        = 'mp-nav';
    a.className = 'nav-link ng-star-inserted';
    a.setAttribute('href', 'javascript:void(0)');
    a.innerHTML = `
      <span class="mp-nav-icon"><img src="data:image/png;base64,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" onerror="this.style.display='none'" style="width:20px;height:20px;border-radius:4px;object-fit:contain"/></span>
      <span class="mp-nav-label">Malpa Pack</span>`;

    li.append(a);
    ul.insertBefore(li, ul.firstChild);
  }

  function openPack() {
    if (document.getElementById('mp-tab-view') || document.getElementById('mp-tab-li')) return;
    try {
      injectCSS();
      buildUI();
    } catch(err) {
      console.error('[MalpaPack] openPack error:', err);
      // Show a visible alert so the error surfaces even without DevTools open
      const errDiv = document.createElement('div');
      errDiv.style.cssText = 'position:fixed;top:80px;left:210px;right:20px;z-index:99999;background:#7f1d1d;color:#fff;padding:16px 20px;border-radius:6px;font-family:monospace;font-size:13px;white-space:pre-wrap;';
      errDiv.textContent = '[MalpaPack Error] ' + err.message + '\n\n' + err.stack;
      const cls = document.createElement('button');
      cls.textContent = '×'; cls.style.cssText = 'float:right;background:none;border:none;color:#fff;font-size:20px;cursor:pointer;margin:-4px -4px 0 0;';
      cls.onclick = () => errDiv.remove();
      errDiv.prepend(cls);
      document.body.append(errDiv);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // 24.  BOOT
  // ─────────────────────────────────────────────────────────────────────────────

  window.addEventListener('beforeunload', resetRetainedToteState);

  let _attempts = 0;
  function tryInject() {
    if (document.querySelector('div.sidebar nav li.nav-item')) {
      injectCSS();
      injectNav();
      return;
    }
    if (++_attempts < 80) setTimeout(tryInject, 500);
  }

  new MutationObserver(() => {
    if (!document.getElementById('mp-nav') && document.querySelector('div.sidebar nav li.nav-item')) {
      injectNav();
    }
  }).observe(document.body, { childList: true, subtree: true });

  // OPT5: Patch XHR at boot time.
  captureSessionId();

  // Pre-resolve pack-to location in the background before the tab is opened.
  // Waits for _sessionId to be captured first (via XHR intercept) so API calls
  // don't stall in waitForSession() — avoids up to 1s unnecessary delay.
  let _preloadedLocation = null;
  let _preloadedLocationId = null;

  (function _bootLocationResolve() {
    // If session already captured, resolve immediately
    if (_sessionId) {
      _doResolveLocation();
      return;
    }
    // Otherwise wait up to 5s for the first Angular XHR to be intercepted
    let _tries = 0;
    const _poll = setInterval(() => {
      if (_sessionId || ++_tries > 50) {
        clearInterval(_poll);
        _doResolveLocation();
      }
    }, 100);
  })();

  function _doResolveLocation() {
    autoDetectLocation()
      .then(code => {
        if (!code) return;
        _preloadedLocation = code;
        return fetchLocationByCode(code);
      })
      .then(loc => {
        if (!loc) return;
        _preloadedLocationId = loc.id;
        _preloadedLocation   = loc.location_code;
          })
      .catch(() => {});
  }

  // ═════════════════════════════════════════════════════════════════════════════
  //  SIBP PRINT-FIRST: NETLOG TEST BUILD nl.4 (night test 10 Nov 2026)
  //
  //  Today's timings: the SIBP close takes ~8.8 s because C7 runs its dispatch
  //  routine (order -> status 9) inside close-to-container and only sends the
  //  stored label to PrintNode at the very end. Cluster runs the same routine
  //  (set-carrier-piece-no) AFTER its label has printed.
  //
  //  With the SIBP packing profile set to NOT print the consignment piece label
  //  (print_consignment_piece_label = 0), this mode:
  //    1. reprints the stored label first (shipment/consignment/reprint),
  //    2. queues close-to-container in the background (one at a time, FIFO),
  //    3. frees the packer straight away.
  //
  //  Safety:
  //    - Only active when the selected profile is SIBP AND does not print on
  //      close. If the profile still prints, the normal flow runs unchanged
  //      (no double label).
  //    - At most MAX_PENDING closes queued/running; the next item scan waits.
  //    - A failed background close (after one retry) prints the error sheet,
  //      hands the job off and raises a blocking alert.
  //    - Overlap checks: any C7 error while a background close is running, or
  //      C7 offering a shipment that is closing / just closed, raises a
  //      blocking alert. Every overlapping call is logged.
  //    - Pending closes are kept in localStorage; leftovers after a reload are
  //      raised on the next page load. Leaving the page with closes pending
  //      triggers the browser's "leave page?" prompt.
  // ═════════════════════════════════════════════════════════════════════════════
  const PF = (() => {
    const ENABLED              = true;
    const MAX_PENDING          = 2;
    const CLOSE_RETRY_DELAY_MS = 3000;
    const SLOW_CLOSE_ALERT_MS  = 30000;
    const RECENT_MS            = 10 * 60 * 1000;
    const STORE_KEY            = 'malpaPack.pf.pending.v1';

    const NL  = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (event, data) => { try { if (NL) NL.event(event, data); } catch (_) {} };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const secs  = ms => (ms / 1000).toFixed(1) + ' s';

    let chain = Promise.resolve();
    const inflight = new Map();   // containerId -> ctx (queued or running)
    const recent   = new Map();   // shipmentHeaderId -> { at, containerNo, outcome }
    let waiters = [];
    let alertEl = null, alertList = null;
    let selfCalls = 0;   // PF's own C7 reads (close verification) are not "overlap"

    async function verifyClosed(ctx) {
      selfCalls++;
      try { return await verifyContainerClosed(ctx.containerId, ctx.shipmentHeaderId); }
      finally { selfCalls--; }
    }

    function eligible() {
      try {
        return ENABLED && Workflow.isSIBP() && Number(Session.profile?.print_consignment_piece_label) === 0;
      } catch (_) { return false; }
    }

    function pending() { return inflight.size; }

    function note() {
      try {
        if (!NL) return;
        let t = '';
        const testProf = /testing\W*do\W*not\W*use/i.test(String(Session.profile?.name || ''));
        if (eligible()) t = `print-first ON${testProf ? ' · TEST profile' : ''} · ${inflight.size} closing`;
        else if (Workflow.isSIBP()) t = 'print-first OFF (profile prints on close)';
        NL.setNote(t);
      } catch (_) {}
    }
    setInterval(note, 3000);

    // ── persistence of pending closes ──
    // nl.7: until the leftovers alert has run, keep the previous page's entries
    // in the store as well, so a second quick reload doesn't lose them.
    let carry = (() => { try { return JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (_) { return {}; } })();
    function persist() {
      try {
        const o = Object.assign({}, carry);
        inflight.forEach((c, id) => { o[id] = { containerNo: c.containerNo, shipmentNo: c.shipmentNo, shipmentHeaderId: c.shipmentHeaderId, at: c.queuedTs }; });
        if (Object.keys(o).length) localStorage.setItem(STORE_KEY, JSON.stringify(o));
        else localStorage.removeItem(STORE_KEY);
      } catch (_) {}
    }
    function leftovers() {
      try { const o = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); return Object.values(o || {}); } catch (_) { return []; }
    }
    window.addEventListener('beforeunload', e => {
      if (inflight.size > 0) { e.preventDefault(); e.returnValue = ''; return ''; }
    });

    // ── blocking alert ──
    function alertStop(title, lines = [], data = {}) {
      log('pf_alert', Object.assign({ title, lines }, data));
      EventLog.err(`⛔ PRINT-FIRST TEST ALERT: ${title}`);
      try { beep('err'); setTimeout(() => beep('err'), 350); setTimeout(() => beep('err'), 700); } catch (_) {}
      try {
        if (!alertEl) {
          alertEl = document.createElement('div');
          const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
          S(alertEl, { position: 'fixed', inset: '0', 'z-index': '2147483647', background: 'rgba(120,0,0,.55)', display: 'flex',
            'align-items': 'center', 'justify-content': 'center', font: '15px/1.4 system-ui,sans-serif' });
          const box = document.createElement('div');
          S(box, { background: '#fff', color: '#111', 'max-width': '720px', width: '90vw', 'max-height': '80vh', overflow: 'auto',
            'border-radius': '8px', padding: '18px 20px', border: '6px solid #c00', 'box-shadow': '0 6px 30px rgba(0,0,0,.5)' });
          const h = document.createElement('div');
          h.textContent = '⛔ PRINT-FIRST TEST: STOP AND CHECK';
          S(h, { 'font-size': '20px', 'font-weight': '700', color: '#c00', 'margin-bottom': '8px' });
          alertList = document.createElement('div');
          const btn = document.createElement('button');
          btn.textContent = "I've checked — continue testing";
          S(btn, { 'margin-top': '14px', padding: '10px 16px', 'font-size': '15px', background: '#c00', color: '#fff', border: '0', 'border-radius': '5px', cursor: 'pointer' });
          // Mouse only: a scanner's Enter must never dismiss this.
          btn.addEventListener('keydown', ev => { ev.preventDefault(); ev.stopPropagation(); }, true);
          btn.addEventListener('click', () => {
            log('pf_alert_ack', { count: alertList.childElementCount });
            alertEl.remove(); alertEl = null; alertList = null;
            if (Session.phase === 'SIBP_ITEM_SCAN' && !Session.sibpProcessing) setSibpItemScanEnabled(true);
          });
          box.append(h, alertList, btn);
          alertEl.append(box);
          document.body.appendChild(alertEl);
        }
        const item = document.createElement('div');
        item.style.cssText = 'border-top:1px solid #ddd;padding:8px 0;white-space:pre-wrap';
        item.textContent = `${new Date().toLocaleTimeString()} — ${title}\n${lines.filter(Boolean).join('\n')}`;
        alertList.appendChild(item);
        if (R.scanIn) R.scanIn.disabled = true;
      } catch (_) {}
    }
    function alertOpen() { return !!alertEl; }

    // ── backlog cap ──
    async function waitForCapacity() {
      if (!eligible()) return true;
      if (alertOpen()) {
        setStatus('Print-first test alert is open — read it and press continue first.', 'err');
        beep('err');
        return false;
      }
      if (inflight.size < MAX_PENDING) return true;
      const t = perfNow();
      Session.sibpProcessing = true;
      setSibpItemScanEnabled(false);
      setStatus(`Waiting for ${inflight.size} container(s) to finish closing…`, 'loading');
      log('pf_held', { pending: inflight.size });
      await new Promise(res => waiters.push(res));
      Session.sibpProcessing = false;
      setSibpItemScanEnabled(true);
      log('pf_released', { waited_ms: Math.round(perfNow() - t), pending: inflight.size });
      perfMark('PF held for close backlog', t);
      return !alertOpen();
    }
    function wakeWaiters() {
      if (inflight.size >= MAX_PENDING) return;
      const w = waiters; waiters = [];
      w.forEach(fn => { try { fn(); } catch (_) {} });
    }

    // ── overlap checks on every recorded call ──
    if (NL && NL.onCall) NL.onCall(rec => {
      if (!inflight.size) return;
      if (!/canary7\.com$/.test(rec.host || '')) return;
      const route = rec.route || rec.path || '';
      const cid = rec.params && rec.params.container_id;
      if (/close-to-container$/.test(route) && cid && inflight.has(Number(cid))) return;   // the background close itself
      if (selfCalls > 0 && route === 'shipment/shipment-container') return;                 // PF's own verification read
      const others = [...inflight.values()].map(c => ({ shipmentNo: c.shipmentNo, containerNo: c.containerNo, running: !!c.startedAt }));
      inflight.forEach(c => { c.overlaps = (c.overlaps || 0) + 1; });
      log('pf_overlap', { route, status: rec.status, dur_ms: rec.dur_ms, inflight: others });
      if (rec.status !== 200) {
        // nl.7: "Job does not exist for this container" from get-pack-container is
        // C7's end-of-tote answer. Scanned while the tote's last close is still
        // running it is not an overlap problem. Wait for the closes, then check the
        // tote's stock once (read-only); alert only if units are still allocated.
        if (/get-pack-container$/.test(route)
            && /job does not exist for this container/i.test(String(rec.res_body || rec.error || ''))) {
          log('pf_eot_deferred', { route, status: rec.status, inflight: others });
          eotRecheck(rec);
          return;
        }
        alertStop('C7 returned an error while a background close was running', [
          `Call: ${route} → HTTP ${rec.status}`,
          `Message: ${String(rec.res_body || rec.error || '').slice(0, 300)}`,
          `Closing in background: ${others.map(o => `${o.shipmentNo} (${o.containerNo})`).join(', ')}`,
        ], { route, status: rec.status });
        return;
      }
      if (/get-pack-container$/.test(route)) {
        try {
          const b = JSON.parse(rec.res_body || 'null');
          const arr = Array.isArray(b) ? b : (b ? [b] : []);
          for (const c of arr) {
            const sid = Number(c && (c.shipment_header_id || c.shipmentHeader?.id));
            if (!sid) continue;
            const closing = [...inflight.values()].find(x => Number(x.shipmentHeaderId) === sid);
            const rc = recent.get(sid);
            if (closing || (rc && Date.now() - rc.at < RECENT_MS)) {
              alertStop('C7 offered a shipment that is closing or was just closed', [
                `Shipment header ${sid} (${closing ? closing.shipmentNo + ' — close still running' : 'closed ' + Math.round((Date.now() - rc.at) / 1000) + ' s ago, ' + rc.outcome})`,
                'Do NOT pack it again. Set the item aside and check the shipment in C7.',
              ], { shipment_header_id: sid });
            }
          }
        } catch (_) {}
      }
    });

    // nl.7: end-of-tote recheck (see the overlap watcher above).
    let eotBusy = false;
    async function eotRecheck(rec) {
      if (eotBusy) return;
      eotBusy = true;
      const t = perfNow();
      const tote = String((rec.params && rec.params.container_no) || Session.sibpSourceContainerNo || '').trim();
      try {
        while (inflight.size) await sleep(250);
        await sleep(500);
        if (!tote) { log('pf_eot_skip', { reason: 'no tote' }); return; }
        let rows;
        try {
          const data = await apiGet(`inventory/inventory&license_plate_no=${encodeURIComponent(tote)}&expand=item&per-page=200&page=1`);
          rows = Array.isArray(data) ? data : (data?.items || []);
        } catch (err) {
          log('pf_eot_recheck_error', { tote, error: err.message });
          alertStop('C7 said "Job does not exist" during a background close, and the tote could not be rechecked', [
            `Tote ${tote}: ${err.message}`,
            'Check the tote in C7 before packing anything else from it.',
          ], { tote });
          return;
        }
        const allocated = rows.reduce((s, r) => s + (Number(r.allocated_quantity ?? r.allocatedUnits ?? 0) || 0), 0);
        const onHand = rows.reduce((s, r) => s + (Number(r.quantity ?? r.on_hand_quantity ?? 0) || 0), 0);
        log('pf_eot_recheck', { tote, allocated, on_hand: onHand, waited_ms: Math.round(perfNow() - t) });
        if (allocated > 0) {
          alertStop('C7 said "Job does not exist" during a background close, but the tote still has allocated stock', [
            `Tote ${tote}: ${allocated} unit(s) still allocated to orders (${onHand} on hand).`,
            'Scan the item again. If C7 still says "Job does not exist", set the tote aside and check it in C7.',
          ], { tote, allocated });
        }
      } finally {
        eotBusy = false;
      }
    }

    function computeDims() {
      const ct = Session.confirmedCartonType || Session.containerType;
      const calcedWeight = Workflow.calcPackedWeight();
      return {
        weight: Math.max(calcedWeight || ct?.container_weight || 0, 0.1),
        length: Math.max(parseFloat(R.lIn?.value)  || ct?.container_length  || 0, 1),
        width:  Math.max(parseFloat(R.wdIn?.value) || ct?.container_width   || 0, 1),
        height: Math.max(parseFloat(R.htIn?.value) || ct?.container_height  || 0, 1),
      };
    }

    // ── 1+2+3: print first, queue the close, free the packer ──
    // Returns true when handled; false = caller runs the normal (synchronous) close.
    async function closeInBackground(cap) {
      const sh = ShipmentCache.shipmentHeader || {};
      const consId = sh.consignment_id || null;
      const container = Session.outboundContainer;
      if (!consId || !container?.id) {
        const why = !consId ? 'shipment has no consignment id' : 'no open container';
        log('pf_fallback', { reason: why, shipmentNo: cap.shipNoAtClose });
        EventLog.err(`Print-first skipped for ${cap.shipNoAtClose}: ${why} — normal close, then reprint.`);
        return false;
      }
      const dims = computeDims();
      Session.phase = 'CLOSING';
      lockScanForFinalising('Printing label…');
      const tR = perfNow();
      let resp;
      try {
        resp = await reprintLabel(consId);
      } catch (err) {
        log('pf_reprint_failed', { consId, shipmentNo: cap.shipNoAtClose, error: err.message });
        alertStop('Label reprint FAILED before the close', [
          `Shipment ${cap.shipNoAtClose}, consignment ${consId}`,
          `Error: ${err.message}`,
          'Falling back to a normal close, then one more reprint. Watch the printer.',
        ]);
        return false;
      }
      const reprintMs = Math.round(perfNow() - tR);
      if (resp && resp.id != null && Number(resp.id) !== Number(consId)) {
        alertStop('Reprint answered for a different consignment', [`Asked for ${consId}, C7 answered ${resp.id}`, `Shipment ${cap.shipNoAtClose}`]);
      }
      perfMark('PF item verified to label sent', cap.t0, `consignment ${consId}`);

      _lastConsignmentId = consId;
      if (R.reprintBtn) { R.reprintBtn.disabled = false; R.reprintBtn.title = `Reprint label for consignment ${consId}`; }

      const ctx = {
        containerId: Number(container.id), containerNo: container.container_no,
        profileId: Session.profileId, closeLocId: Workflow.closeLocationId(), dims, consId,
        shipmentHeaderId: cap.shipIdAtClose, shipmentNo: cap.shipNoAtClose, jobId: cap.jobIdAtClose,
        desk: cap.deskAtClose, tote: cap.toteAtClose, state: cap.stateAtClose,
        reprintMs, queuedAt: perfNow(), queuedTs: Date.now(), overlaps: 0,
      };
      enqueue(ctx);
      EventLog.ok(`Label sent for ${ctx.shipmentNo}; closing ${ctx.containerNo} in the background.`);
      Session.phase = 'COMPLETE';
      resetForNextTote(Promise.resolve(), cap.t0);
      return true;
    }

    function enqueue(ctx) {
      inflight.set(ctx.containerId, ctx);
      persist(); note();
      log('pf_queued', { shipmentNo: ctx.shipmentNo, containerNo: ctx.containerNo, consId: ctx.consId, reprint_ms: ctx.reprintMs, pending: inflight.size });
      // Any unexpected error inside runClose must still release the slot and say so,
      // or the backlog cap would hold the packer forever.
      const run = chain.then(() => runClose(ctx)).catch(err => {
        log('pf_internal_error', { shipmentNo: ctx.shipmentNo, containerNo: ctx.containerNo, error: String(err && err.message || err) });
        alertStop('Print-first internal error — check this container in C7', [
          `Shipment ${ctx.shipmentNo}, container ${ctx.containerNo}`, String(err && err.message || err),
        ]);
        inflight.delete(ctx.containerId);
        persist(); note(); wakeWaiters();
      });
      chain = run.catch(() => {});
      return run;
    }

    async function bgCloseCall(ctx) {
      const d = ctx.dims;
      const url = API_BASE +
        `shipment/shipment-container/close-to-container` +
        `&close_to_location_id=${ctx.closeLocId}` +
        `&container_id=${ctx.containerId}` +
        `&profile_id=${ctx.profileId}` +
        `&weight=${d.weight}&length=${d.length}&width=${d.width}&height=${d.height}` +
        `&expand=shipmentHeader`;
      await waitForSession();
      const res = await fetch(url, { method: 'GET', headers: mkHeaders() });
      const body = await res.json().catch(() => ({}));
      if (res.status === 401) { const e = new Error('Session expired — log in again.'); e._sessionExpired = true; throw e; }
      if (!res.ok) {
        const msg = body.message || `Server error ${res.status}`;
        if (res.status === 500) {
          const closed = await verifyClosed(ctx);
          if (closed === false || (closed === null && looksLikeHardCloseFailure(msg))) {
            const e = new Error(msg); e._closeDidNotHappen = true; throw e;
          }
          return { id: ctx.containerId, container_no: ctx.containerNo, _softError: msg, _unverified: closed === null };
        }
        throw new Error(msg);
      }
      return body;
    }

    async function runClose(ctx) {
      ctx.startedAt = perfNow();
      const queueWaitMs = Math.round(ctx.startedAt - ctx.queuedAt);
      let attempt = 0, lastErr = null, resp = null;
      while (attempt < 2) {
        attempt++;
        try { resp = await bgCloseCall(ctx); lastErr = null; break; }
        catch (err) {
          lastErr = err;
          log('pf_close_error', { shipmentNo: ctx.shipmentNo, containerNo: ctx.containerNo, attempt, error: err.message, hard: !!err._closeDidNotHappen });
          if (err._sessionExpired) break;
          if (attempt < 2) await sleep(CLOSE_RETRY_DELAY_MS);
        }
      }
      const closeMs = Math.round(perfNow() - ctx.startedAt);
      const problems = [];
      let outcome = 'ok';

      if (lastErr) {
        // Before calling it a failure, ask C7 whether the container did close.
        const closed = await verifyClosed(ctx);
        if (closed === true) {
          problems.push(`close call errored (${lastErr.message}) but C7 shows the container CLOSED — check the shipment reached status 9`);
          outcome = 'errored-but-closed';
        } else {
          outcome = 'failed';
          await fail(ctx, lastErr, closed);
        }
      } else {
        if (resp && !resp._softError) {
          if (resp.id != null && Number(resp.id) !== Number(ctx.containerId)) problems.push(`C7 replied for container ${resp.id}, expected ${ctx.containerId}`);
          if (resp.shipment_header_id != null && ctx.shipmentHeaderId && Number(resp.shipment_header_id) !== Number(ctx.shipmentHeaderId)) problems.push(`C7 replied for shipment ${resp.shipment_header_id}, expected ${ctx.shipmentHeaderId}`);
        }
        if (resp && resp._softError) problems.push(`close returned a server error but the container looks closed: ${resp._softError}`);
        const verified = await verifyClosed(ctx);
        if (verified === false) problems.push('container is still OPEN in C7 after the close returned');
        if (closeMs > SLOW_CLOSE_ALERT_MS) problems.push(`close took ${secs(closeMs)}`);
        if (problems.length) outcome = 'problem';
      }

      log('pf_order', {
        shipmentNo: ctx.shipmentNo, containerNo: ctx.containerNo, consId: ctx.consId, shipment_header_id: ctx.shipmentHeaderId,
        reprint_ms: ctx.reprintMs, queue_wait_ms: queueWaitMs, close_ms: closeMs, attempts: attempt,
        overlapping_calls: ctx.overlaps, outcome, problems,
      });
      perfMark('PF background close', ctx.startedAt, `${ctx.containerNo} ${outcome}`);
      if (problems.length) {
        alertStop('Background close finished with a problem', [`Shipment ${ctx.shipmentNo}, container ${ctx.containerNo}`, ...problems]);
      }

      recent.set(Number(ctx.shipmentHeaderId), { at: Date.now(), containerNo: ctx.containerNo, outcome });
      for (const [k, v] of recent) if (Date.now() - v.at > RECENT_MS) recent.delete(k);
      inflight.delete(ctx.containerId);
      persist(); note(); wakeWaiters();

      // The cart counter refresh used to run when the packer was unlocked; with the
      // close in the background it runs once the close has committed.
      if (Session.sibpSourceContainerNo) {
        try { loadToteInventoryDetailsInBackground(Session.sibpSourceContainerNo, { label: 'SIBP post-close refresh (print-first)' }); } catch (_) {}
      }
    }

    // Failed background close: label is already on the parcel. Error sheet + handoff + alert.
    async function fail(ctx, err, closedCheck = null) {
      log('pf_close_failed', { shipmentNo: ctx.shipmentNo, containerNo: ctx.containerNo, error: err.message, closed_check: closedCheck });
      alertStop('BACKGROUND CLOSE FAILED — pull this parcel', [
        `Shipment ${ctx.shipmentNo}`, `Container ${ctx.containerNo}`, `Error: ${err.message}`,
        closedCheck === false ? 'C7 shows the container still OPEN.' : 'Could not confirm the container state in C7.',
        'Its carrier label has ALREADY printed. An error sheet is printing now: put it with that parcel and keep it off the despatch pile.',
      ]);
      const savedJob = _currentJobId;
      try {
        await handOffErroredShipment({
          reason: `Background close failed (print-first test): ${err.message}`,
          stage: 'close-to-container (print-first)',
          shipmentNo: ctx.shipmentNo, shipmentHeaderId: ctx.shipmentHeaderId, jobId: ctx.jobId,
          packDesk: ctx.desk, containerNo: ctx.containerNo, sourceTote: ctx.tote,
          error: err, consignmentId: ctx.consId, state: ctx.state,
        });
      } catch (_) {}
      if (_currentJobId === null && savedJob) _currentJobId = savedJob;   // the handoff clears the CURRENT order's job id
      const row = ErroredShipments.find(ctx.shipmentHeaderId) || {
        shipmentNo: ctx.shipmentNo, shipmentHeaderId: ctx.shipmentHeaderId,
        packDesk: ctx.desk || Session.packLocationCode, containerNo: ctx.containerNo, sourceTote: ctx.tote,
        reason: `Background close failed (print-first test): ${err.message}`, stage: 'close-to-container (print-first)',
        at: Date.now(), companyCode: ctx.state?.company_code || null, userName: currentOperatorName(),
      };
      try {
        await printErrorSheet(row);
        const after = ErroredShipments.find(ctx.shipmentHeaderId);
        log('pf_error_sheet', { shipmentNo: ctx.shipmentNo, printed: after ? after.printed : 'unknown' });
      } catch (e) {
        log('pf_error_sheet', { shipmentNo: ctx.shipmentNo, printed: 'failed', error: e.message });
        alertStop('Error sheet did NOT print', [`Shipment ${ctx.shipmentNo}: write it on the parcel by hand.`, e.message]);
      }
    }

    // Fallback path (reprint failed before close, or no consignment id): the
    // normal synchronous close ran; the profile no longer prints, so reprint now.
    async function classicReprint(consId, closeResp = {}) {
      const shipNo = closeResp?.shipmentHeader?.shipment_number || ShipmentCache.shipmentHeader?.shipment_number || '—';
      try {
        await reprintLabel(consId);
        log('pf_classic_reprint_ok', { consId, shipmentNo: shipNo });
      } catch (err) {
        log('pf_classic_reprint_failed', { consId, shipmentNo: shipNo, error: err.message });
        await fail({
          shipmentNo: shipNo, shipmentHeaderId: closeResp?.shipment_header_id || ShipmentCache.shipmentHeader?.id || null,
          containerNo: closeResp?.container_no || '', consId, desk: Session.packLocationCode, tote: null, state: null, jobId: null,
        }, new Error(`label reprint after close failed: ${err.message}`));
      }
    }

    // Leftovers from a reload / closed tab
    // nl.7: read the leftovers at script load, not 5 s later — by then closes
    // queued in THIS page (a packer who starts within 5 s of a reload) were
    // being reported as leftovers.
    const bootLeftovers = leftovers();
    setTimeout(() => {
      const left = bootLeftovers;
      carry = {};
      persist();   // the store now holds only this page's pending closes
      if (!left.length) return;
      log('pf_leftovers', { items: left });
      alertStop('Closes were still pending when this page was last closed or reloaded', [
        ...left.map(l => `Shipment ${l.shipmentNo}, container ${l.containerNo} (queued ${new Date(l.at).toLocaleTimeString()})`),
        'Check each container in C7. If it is still open, close it there.',
      ]);
    }, 5000);

    return { eligible, pending, waitForCapacity, closeInBackground, classicReprint, alertOpen, alertStop, MAX_PENDING };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  NETLOG TEST BUILD nl.7 (13 Nov 2026)
  //
  //  EP — early packing for tote-flow profiles (Cluster, MIBP; never SIBP) that
  //  auto-create their outbound box (auto_generate_container_check + a default
  //  container type).
  //
  //  Live 3.9.2: tote scan → GPC (~0.8 s) → "Loaded" + beep → open-box check
  //  (~0.75 s) → create box (~0.7 s) → item box shown + focused. An item scanned
  //  in that ~1.5 s gap landed in the TOTE field and was refused ("Close the
  //  current container before scanning a new tote"); one scanned before GPC
  //  returned started a second, bogus tote load.
  //
  //  nl.7:
  //    1. On tote Enter the item box is shown and focused at once. Scans made
  //       while the tote is still loading are held and applied when it loads.
  //    2. As soon as GPC returns the packer can scan. The open-box check and the
  //       box create run in the background.
  //    3. Item matching is local, so nothing changes there. A move for a fully
  //       scanned line waits for the box. Close and New Container wait for it.
  //    4. Create fails → re-check for an open box, retry once, then go back to
  //       tote scan behind a red PACKING FAILED popup (mouse-only OK) telling the
  //       packer to rescan the tote and EVERY item. Nothing has been moved, so
  //       nothing to undo in C7.
  //    5. Session abandoned while the box is being created (profile switch,
  //       reset, tab closed) → the empty box is deleted when it arrives.
  //    6. Backstop: an item barcode that still lands in the tote field is routed
  //       to the item scan instead of being refused.
  //
  //  FK — focus keeper. After any click in the Malpa Pack view, and whenever
  //  focus falls to nothing (a button, a disabled box, the page), the cursor
  //  goes back to the next scan point for the phase: carton prompt → item box →
  //  container no. → tote. Never takes focus from a text box, the profile list,
  //  a popup or anything outside the view.
  // ═════════════════════════════════════════════════════════════════════════════
  const EP = (() => {
    const NL  = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (event, data) => { try { if (NL) NL.event(event, data); } catch (_) {} };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const LIVE_PHASES = ['CHOOSE_BOX', 'PACKING'];

    const st = {
      seq: 0,            // tote loads begun
      loading: false,    // a tote load is between Enter and scan-ready
      active: false,     // this load uses early packing
      toteNo: null,
      buffer: [],        // scans held while the tote loads: { v, qty }
      placeholder: null,
      token: 0,          // background-create generation
      pending: null,     // Promise<boolean>: box ready (true) or not (false)
      settled: true,
    };

    function eligible() {
      try {
        return !Workflow.usesItemInitiatedFlow()
          && Workflow.autoGenerateContainer()
          && !!Workflow.defaultContainerTypeId();
      } catch (_) { return false; }
    }

    function unitsLeft(tracks) {
      return (tracks || []).reduce((s, t) => s + Math.max(0, (Number(t.required) || 0) - (Number(t.scanned) || 0)), 0);
    }
    function unitsText() {
      const tracks = ShipmentCache.allItems;
      const u = unitsLeft(tracks);
      return `${u} unit${u === 1 ? '' : 's'} on ${tracks.length} line${tracks.length === 1 ? '' : 's'}`;
    }

    // ── 1. tote Enter → item box live straight away ──────────────────────────
    function seq() { return st.seq; }

    function beginLoad(toteNo) {
      st.seq++;
      st.loading = true;
      st.toteNo = String(toteNo || '').trim();
      st.buffer = [];
      st.active = eligible();
      log('nl7_load_begin', { tote: st.toteNo, early: st.active });
      if (!st.active) return;
      if (R.scanSection) {
        R.scanSection.style.display = '';
        const lbl = R.scanSection.querySelector('.mp-lbl');
        if (lbl) lbl.textContent = 'Scan items';
      }
      if (R.scanIn) {
        if (st.placeholder == null) st.placeholder = R.scanIn.placeholder;
        R.scanIn.disabled = false;
        R.scanIn.value = '';
        R.scanIn.placeholder = `Loading ${st.toteNo}… scan items now`;
        R.scanIn.focus();
      }
    }

    function activeLoad() { return st.loading && st.active; }

    function capture(raw) {
      if (!activeLoad() || Session.phase === 'PACKING') return false;
      const v = String(raw || '').trim();
      if (R.scanIn) R.scanIn.value = '';
      if (!v) return true;
      const qty = R.qtyIn ? (R.qtyIn.value || '1') : '1';
      if (R.qtyIn) R.qtyIn.value = '1';
      st.buffer.push({ v, qty });
      beep('scan_partial');
      setStatus(`Got ${v} — checking it as soon as ${st.toteNo} loads (${st.buffer.length} held).`, 'loading');
      log('nl7_scan_held', { scan: v, held: st.buffer.length });
      return true;
    }

    function flush() {
      const items = st.buffer;
      st.buffer = [];
      if (!items.length) return;
      log('nl7_scan_replay', { n: items.length });
      for (const it of items) {
        if (Session.phase !== 'PACKING') {
          EventLog.err(`Held scan ${it.v} not applied — the shipment moved on. Scan it again if it belongs here.`);
          continue;
        }
        if (R.qtyIn) R.qtyIn.value = it.qty || '1';
        onScan(it.v);
      }
    }

    // Wrapper `finally`: tidy up a load that never reached early packing.
    function endLoad(seqBefore) {
      if (st.seq !== seqBefore + 1 || !st.loading) return;
      st.loading = false;
      const held = st.buffer.length;
      st.buffer = [];
      if (st.active) {
        if (R.scanIn && st.placeholder != null) R.scanIn.placeholder = st.placeholder;
        if (Session.phase !== 'PACKING' && Session.phase !== 'CHOOSE_BOX' && R.scanSection) R.scanSection.style.display = 'none';
        if (held) {
          EventLog.err(`${held} scan(s) made while ${st.toteNo} was loading were not used — scan them again once a shipment loads.`);
          log('nl7_scan_dropped', { held, tote: st.toteNo, phase: Session.phase });
        }
      }
      st.active = false;
    }

    // ── 2. scan-ready at GPC, box made in the background ─────────────────────
    function startBackground(openContainersPromise, t0) {
      const token = ++st.token;
      const toteNo = st.toteNo || ShipmentCache.sourceContainerNo || '';
      const shId = ShipmentCache.shipmentHeader?.id;
      const defId = Workflow.defaultContainerTypeId();
      const types = Session.containerTypes || [];
      const ct0 = types.find(t => t.id === defId) || { id: defId };
      const preNo = Session._nextContainerNo || null;
      Session._nextContainerNo = null;   // consumed here; reveal prefetches the next one
      Session.containerType = ct0;
      Session.outboundContainer = null;
      const win = R.win;

      const isStale = () => token !== st.token
        || !win || !win.isConnected || R.win !== win
        || !ShipmentCache.shipmentHeader || ShipmentCache.shipmentHeader.id !== shId
        || !LIVE_PHASES.includes(Session.phase);

      const typeFor = c => (Session.containerTypes || []).find(t => t.id === c.container_type_id)
        || c.containerType || { id: c.container_type_id };
      const pickOpen = list => (Array.isArray(list) ? list : []).find(c =>
        Number(c.shipment_header_id) === Number(shId) && Number(c.status_id) === 5 && Number(c.to_container) === 1);

      async function make() {
        const open = await Promise.resolve(openContainersPromise).catch(() => []);
        if (isStale()) return { stale: true };
        let existing = pickOpen(open);
        if (existing) return { ok: true, container: existing, ct: typeFor(existing), reused: true };
        const needsDims = Workflow.requiresDimsConfirm() || Workflow.requiresWeightConfirm();
        const cached = (Session.containerTypes || []).find(t => t.id === defId);
        let lastErr = null;
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            if (attempt === 2) {
              await sleep(1000);
              if (isStale()) return { stale: true };
              existing = pickOpen(await fetchOpenOutboundContainersForShipment(shId));
              if (existing) return { ok: true, container: existing, ct: typeFor(existing), reused: true };
            }
            const [no, ct] = await Promise.all([
              (attempt === 1 && preNo) ? preNo : autoGenerateContainerNumber(),
              (needsDims && !cached) ? fetchContainerTypeById(defId) : Promise.resolve(cached || { id: defId }),
            ]);
            if (isStale()) return { stale: true };
            const created = await createShipmentContainer(no, defId);
            if (!created || !created.id) throw new Error('C7 returned no container id');
            if (isStale()) {
              log('nl7_orphan_deleted', { container: created.container_no, id: created.id });
              deleteAbandonedContainer(created.id);
              return { stale: true };
            }
            return { ok: true, container: created, ct: ct || cached || { id: defId }, attempt };
          } catch (err) {
            lastErr = err;
            log('nl7_create_error', { attempt, error: err.message });
          }
        }
        return { ok: false, error: lastErr || new Error('unknown error') };
      }

      st.settled = false;
      const p = make().then(res => {
        if (res.ok && !isStale()) {
          Session.outboundContainer = res.container;
          Session.containerType = res.ct || ct0;
          try { _prefillDims(Session.containerType); } catch (_) {}
          const no = res.container.container_no;
          EventLog.ok(res.reused
            ? `Reusing open container ${no} (refreshed session).`
            : `Outbound container ${no} created${res.attempt === 2 ? ' on retry' : ''} — background.`);
          perfMark('NL7 box ready (background)', t0, no);
          log('nl7_box_ready', { container: no, reused: !!res.reused, attempt: res.attempt || 0, ms: Math.round(perfNow() - t0) });
          updateCloseButtonReady();
          return true;
        }
        if (res.ok) {   // went stale between the create and here
          if (!res.reused) deleteAbandonedContainer(res.container.id);
          log('nl7_orphan_deleted', { container: res.container.container_no });
          return false;
        }
        if (res.stale) { log('nl7_create_abandoned', { tote: toteNo }); return false; }
        fail(res.error, toteNo, token);
        return false;
      }).catch(err => {
        try { fail(err, toteNo, token); } catch (_) {}
        return false;
      }).finally(() => { if (token === st.token) st.settled = true; });
      st.pending = p;

      // Item box live now.
      _revealPackingUI({ container_no: preNo || 'new box', id: null, _nl7Placeholder: true }, ct0);
      if (R.scanIn && st.placeholder != null) R.scanIn.placeholder = st.placeholder;
      setStatus(`Loaded ${toteNo} — ${unitsText()}. Scan items.`, 'ok');
      st.loading = false;
      st.active = false;
      perfMark('NL7 tote scan to item-ready', t0, toteNo);
      log('nl7_item_ready', { tote: toteNo, ms: Math.round(perfNow() - t0), held: st.buffer.length });
      flush();
    }

    function fail(err, toteNo, token) {
      if (token !== st.token) return;
      st.token++;   // cancels deferred moves
      const msg = (err && err.message) || String(err);
      const scannedUnits = ShipmentCache.allItems.reduce((s, t) => s + (Number(t.scanned) || 0), 0)
        + st.buffer.length;
      log('nl7_create_failed', { tote: toteNo, error: msg, scanned_units: scannedUnits });
      st.buffer = [];
      ShipmentCache.clear();
      Session.outboundContainer = null;
      Session.phase = 'SCAN_TOTE';
      try { setFinalising(false); } catch (_) {}
      unlockScanAfterFinalising();
      [R.scanSection, R.actSection, R.shipCard, R.dimsSection, R.progWrap, R.boxSection, R.contNoSection]
        .forEach(el => { if (el) el.style.display = 'none'; });
      renderItems('');
      try { updateDetailCounter(); updateFooter(); } catch (_) {}
      if (R.toteBtn) R.toteBtn.disabled = false;
      if (R.profSel) R.profSel.disabled = false;
      if (R.locBtn) R.locBtn.disabled = false;
      if (R.locIn) R.locIn.disabled = false;
      if (R.toteSection) R.toteSection.style.display = '';
      if (R.toteIn) R.toteIn.value = toteNo;
      setStatus(`⚠ PACKING FAILED for ${toteNo}: C7 could not create the box (${msg}). Rescan the tote and every item.`, 'err');
      EventLog.err(`PACKING FAILED for tote ${toteNo} — nothing was saved. Rescan the tote, then rescan EVERY item (${scannedUnits} already scanned must be scanned again). C7: ${msg}`);
      showFailPopup(toteNo, scannedUnits, msg);
    }

    // Red popup the packer must click. setStatus() only reaches the console, and a
    // log line is easy to miss, so a failed pack needs something that stops them.
    // Mouse only: a scanner's Enter can't dismiss it, and scans can't go anywhere
    // while it is up.
    function showFailPopup(toteNo, scannedUnits, msg) {
      try {
        document.querySelectorAll('.mp-nl7-fail-overlay').forEach(el => el.remove());
        if (R.toteIn) R.toteIn.disabled = true;
        if (R.scanIn) R.scanIn.disabled = true;
        const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
        const ov = document.createElement('div');
        ov.className = 'mp-nl7-fail-overlay';
        S(ov, { position: 'fixed', inset: '0', 'z-index': '2147483646', background: 'rgba(120,0,0,.6)', display: 'flex',
          'align-items': 'center', 'justify-content': 'center', font: '18px/1.45 system-ui,sans-serif' });
        const box = document.createElement('div');
        S(box, { background: '#fff', color: '#111', 'max-width': '760px', width: '92vw', 'border-radius': '8px',
          padding: '22px 26px', border: '8px solid #c00', 'box-shadow': '0 6px 30px rgba(0,0,0,.5)' });
        const h = document.createElement('div');
        h.textContent = `⛔ PACKING FAILED — tote ${toteNo}`;
        S(h, { 'font-size': '28px', 'font-weight': '800', color: '#c00', 'margin-bottom': '10px' });
        const lead = document.createElement('div');
        lead.textContent = 'C7 could not create the box for this order, so NOTHING you scanned was saved.';
        S(lead, { 'font-weight': '700', 'margin-bottom': '12px' });
        const steps = document.createElement('ol');
        S(steps, { margin: '0 0 12px 22px', padding: '0' });
        [
          'Keep every item from this order together. Do not seal, label or send anything.',
          `Scan tote ${toteNo} again.`,
          scannedUnits > 0
            ? `Scan EVERY item again — including the ${scannedUnits} you already scanned.`
            : 'Scan EVERY item again.',
        ].forEach(t => { const li = document.createElement('li'); li.textContent = t; S(li, { 'margin-bottom': '6px' }); steps.appendChild(li); });
        const detail = document.createElement('div');
        detail.textContent = `If it fails again, set the tote aside and tell your supervisor. C7 said: ${msg}`;
        S(detail, { 'font-size': '14px', color: '#555', 'margin-bottom': '14px' });
        const btn = document.createElement('button');
        btn.textContent = "OK — I'll rescan the tote and every item";
        S(btn, { padding: '12px 18px', 'font-size': '18px', background: '#c00', color: '#fff', border: '0',
          'border-radius': '6px', cursor: 'pointer', 'font-weight': '700' });
        btn.addEventListener('keydown', ev => { ev.preventDefault(); ev.stopPropagation(); }, true);
        btn.addEventListener('click', () => {
          log('nl7_fail_ack', { tote: toteNo });
          ov.remove();
          if (R.toteIn) { R.toteIn.disabled = false; R.toteIn.focus(); try { R.toteIn.select(); } catch (_) {} }
        });
        box.append(h, lead, steps, detail, btn);
        ov.appendChild(box);
        document.body.appendChild(ov);
        btn.focus();
        beep('err'); setTimeout(() => beep('err'), 350); setTimeout(() => beep('err'), 700);
        log('nl7_fail_popup', { tote: toteNo, scanned_units: scannedUnits });
      } catch (_) {
        if (R.toteIn) { R.toteIn.disabled = false; R.toteIn.focus(); }
      }
    }

    // ── 3. moves, close and new box wait for the box ─────────────────────────
    function deferMove(track, onFailure) {
      if (Session.outboundContainer || st.settled || !st.pending) return false;
      const token = st.token;
      track._moveQueued = true;
      track._apiOk = false;
      updateCloseButtonReady();
      log('nl7_move_deferred', { child: track.child?.id, sku: track.sku });
      st.pending.then(ok => {
        track._moveQueued = false;
        if (!ok || token !== st.token || !Session.outboundContainer) return;
        enqueueMoveIntoContainer(track, onFailure);
      });
      return true;
    }

    async function waitForContainer(why = 'close') {
      if (st.settled || !st.pending) return true;
      const t = perfNow();
      setStatus('Finishing the outbound box in C7…', 'loading');
      const ok = await st.pending;
      log('nl7_wait_box', { why, ok, ms: Math.round(perfNow() - t) });
      return ok;
    }

    // ── 6. item barcode landed in the tote field ─────────────────────────────
    function routeToteEnter(inp) {
      try {
        if (Workflow.usesItemInitiatedFlow()) return false;
        const v = String(inp.value || '').trim();
        if (!v) return false;
        const ph = Session.phase;
        const base = st.loading ? st.toteNo
          : (LIVE_PHASES.includes(ph) ? (ShipmentCache.sourceContainerNo || st.toteNo) : null);
        if (!base) return false;
        if (v.toUpperCase() === String(base).toUpperCase()) {
          if (st.loading) { setStatus(`${base} is still loading…`, 'loading'); return true; }
          return false;
        }
        let item = null;
        if (v.toUpperCase().startsWith(String(base).toUpperCase())) item = v.slice(String(base).length).trim();
        else if (activeLoad()) item = v;
        else if (ph === 'PACKING' && ShipmentCache.allItems.some(t => t.matches(v))) item = v;
        if (!item) return false;
        inp.value = base;
        log('nl7_tote_field_rescue', { item, phase: ph, loading: st.loading });
        if (st.loading && !st.active) {
          setStatus(`${base} is still loading — scan ${item} again when the item box appears.`, 'err');
          beep('err');
          return true;
        }
        onScan(item);
        setTimeout(() => { if (R.scanIn && !R.scanIn.disabled) R.scanIn.focus(); }, 0);
        return true;
      } catch (_) { return false; }
    }

    return {
      eligible, seq, beginLoad, activeLoad, capture, endLoad, startBackground,
      deferMove, waitForContainer, routeToteEnter, unitsText, unitsLeft,
      get loading() { return st.loading; },
      get settled() { return st.settled; },
      _st: st,
    };
  })();

  const FK = (() => {
    const NL  = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (event, data) => { try { if (NL) NL.event(event, data); } catch (_) {} };
    const NON_TEXT_INPUT = /^(checkbox|radio|button|submit|reset|range|color|file|image|hidden)$/i;
    let attachedTo = null;
    let restores = 0;

    const isTextEntry = el => !!el && (
      el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
      || (el.tagName === 'INPUT' && !NON_TEXT_INPUT.test(el.type || 'text')));
    const shown = el => !!el && el.isConnected && !el.disabled && el.getClientRects().length > 0;
    const nameOf = el => el === R.scanIn ? 'item' : el === R.toteIn ? 'tote' : el === R.contNoIn ? 'container'
      : el === R.cartonScanIn ? 'carton' : (el && el.tagName) || 'none';

    function viewUp() {
      return !!(R.win && R.win.isConnected && R.win.style.display !== 'none' && R.win.getClientRects().length);
    }

    function blocked() {
      if (!viewUp()) return 'view';
      if (document.querySelector('.mp-popup-overlay, .mp-multitote-overlay, .mp-nl7-fail-overlay, .mp-nl8-tote-overlay, .mp-nl8-abort-overlay, .mp-nl9-confirm-overlay, .mp-uc-overlay, .mp-jt-overlay')) return 'popup';
      try { if (typeof PF !== 'undefined' && PF.alertOpen()) return 'pf-alert'; } catch (_) {}
      const list = R.profSel && R.profSel._list;
      if (list && list.style.display !== 'none') return 'profile-list';
      for (const m of document.querySelectorAll('.modal.show, .cdk-overlay-pane, [role="dialog"]')) {
        if (!R.win.contains(m) && m.getClientRects().length) return 'c7-dialog';
      }
      return null;
    }

    function target() {
      const ph = Session.phase;
      if (R.dimsSection && R.dimsSection.style.display !== 'none' && shown(R.cartonScanIn)) return R.cartonScanIn;
      if (ph === 'PACKING' || ph === 'SIBP_ITEM_SCAN') return shown(R.scanIn) ? R.scanIn : null;
      if (ph === 'CHOOSE_BOX') {
        if (shown(R.contNoIn)) return R.contNoIn;
        return (EP.activeLoad() && shown(R.scanIn)) ? R.scanIn : null;
      }
      if (ph === 'SCAN_TOTE' || ph === 'COMPLETE') {
        if (EP.activeLoad() && shown(R.scanIn)) return R.scanIn;
        return shown(R.toteIn) ? R.toteIn : null;
      }
      return null;
    }

    function restore(reason) {
      try {
        if (blocked()) return false;
        const a = document.activeElement;
        const onPage = !a || a === document.body || a === document.documentElement;
        if (!onPage) {
          if (!R.win.contains(a)) return false;          // C7's own UI, the NetLog menu, etc.
          if (isTextEntry(a) && !a.disabled) return false; // operator is in a text box
        }
        const t = target();
        if (!t || t === a) return false;
        t.focus({ preventScroll: true });
        if (t === R.toteIn) { try { t.select(); } catch (_) {} }
        restores++;
        log('nl7_focus', { reason, to: nameOf(t), from: onPage ? 'page' : (a.tagName + (a.disabled ? ':disabled' : '')), phase: Session.phase });
        return true;
      } catch (_) { return false; }
    }

    function onClick(e) {
      const t = e.target;
      if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) {
        if (!(t.tagName === 'INPUT' && NON_TEXT_INPUT.test(t.type || ''))) return;
      }
      // Profile list: blocked() holds off while it is open; once a click closes it
      // the cursor goes straight back to the scan box.
      setTimeout(() => restore('click'), 0);
    }

    setInterval(() => {
      try {
        if (!R || !R.win) return;
        if (attachedTo !== R.win) { attachedTo = R.win; R.win.addEventListener('click', onClick); }
        if (!document.hasFocus()) return;
        const a = document.activeElement;
        const onPage = !a || a === document.body || a === document.documentElement;
        const stuck = !onPage && R.win.contains(a) && (!isTextEntry(a) || a.disabled);
        if (onPage || stuck) restore('idle');
      } catch (_) {}
    }, 400);

    return { restore, target, get restores() { return restores; } };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  LV — item list for long orders (nl.7, 13 Nov 2026)
  //
  //  Live 3.9.2 keeps every line in C7's order at ≥100 px, so on a bench screen
  //  only ~6–7 lines fit. Finished lines stay where they are and the list only
  //  scrolls to the line just scanned, so packers reach for the mouse to find
  //  what's left (20% of 642 Cluster orders on 10–12 Nov had > 4 lines).
  //
  //    1. Lines still to scan come first, in their original order. A line that
  //       is finished flashes green in place for FLASH_MS, then drops into a
  //       "✓ Done (n)" group at the bottom.
  //    2. Done lines shrink to one 34 px row (name, qty, undo still there).
  //    3. More than DENSE_OVER lines left → lines not yet started get shorter
  //       rows; a part-scanned line stays full size.
  //    4. After a scan the list scrolls to the top (next line to scan), or to
  //       the scanned line while it is still part-scanned.
  //  Display only: matching, moves and close are unchanged.
  // ═════════════════════════════════════════════════════════════════════════════
  const LV = (() => {
    const FLASH_MS = 600;
    const DENSE_OVER = 5;
    let shipKey = null;
    let prevDone = new Map();     // childId → done at last render
    const justDone = new Map();   // childId → time it became done
    let timer = null;
    let styled = false;

    function css() {
      if (styled) return;
      styled = true;
      const st = document.createElement('style');
      st.id = 'mp-nl7-lv-css';
      st.textContent = `
#mp-tab-view .mp-item.mp-nl7-compact { min-height: 34px; border-bottom-width: 1px; }
#mp-tab-view .mp-item.mp-nl7-compact::before, #mp-tab-view .mp-item.mp-nl7-compact::after { height: 0; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-item-info { padding: 3px 12px 3px 16px; flex-direction: row; justify-content: flex-start; align-items: baseline; gap: 12px; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-iname { font-size: 16px; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-isku { font-size: 14px; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-icontainer, #mp-tab-view .mp-item.mp-nl7-compact .mp-verified-label, #mp-tab-view .mp-item.mp-nl7-compact .mp-iqty-sep { display: none; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-item-qty { padding: 2px 16px 2px 0; gap: 6px; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-iqty-main, #mp-tab-view .mp-item.mp-nl7-compact .mp-iqty-of { font-size: 16px; min-width: 30px; padding: 2px 6px; border-width: 1px; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-iqty-main::after { content: ' ✓'; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-iqty-of { display: none; }
#mp-tab-view .mp-item.mp-nl7-compact .mp-undo, #mp-tab-view .mp-item.mp-nl7-compact .mp-locked-label { font-size: 12px; padding: 2px 6px; }
#mp-tab-view .mp-item.mp-nl7-dense { min-height: 64px; }
#mp-tab-view .mp-item.mp-nl7-dense .mp-item-info { padding: 7px 12px 7px 20px; flex-direction: row; flex-wrap: wrap; justify-content: flex-start; align-items: baseline; column-gap: 14px; row-gap: 2px; }
#mp-tab-view .mp-item.mp-nl7-dense .mp-iname { font-size: 21px; flex-basis: 100%; }
#mp-tab-view .mp-item.mp-nl7-dense .mp-isku { font-size: 16px; }
#mp-tab-view .mp-item.mp-nl7-dense .mp-icontainer { font-size: 14px; padding: 1px 7px; margin-top: 0; }
#mp-tab-view .mp-item.mp-nl7-dense .mp-item-qty { padding: 8px 20px 8px 0; }
#mp-tab-view .mp-item.mp-nl7-dense .mp-iqty-main, #mp-tab-view .mp-item.mp-nl7-dense .mp-iqty-of { font-size: 32px; padding: 5px 8px; min-width: 52px; }
#mp-tab-view .mp-item.mp-nl7-dense .mp-iqty-sep { font-size: 28px; }
#mp-tab-view .mp-nl7-done-hdr { padding: 6px 20px; font-size: 15px; font-weight: 800; letter-spacing: .5px; text-transform: uppercase;
  color: #4f9c2f; background: rgba(121,196,71,.12); border-top: 2px solid #79c447; border-bottom: 1px solid rgba(121,196,71,.35); }`;
      document.head.appendChild(st);
    }

    const idOf = t => String(t.child && t.child.id);
    const isMoving = (t, now) => t.done && justDone.has(idOf(t)) && now - justDone.get(idOf(t)) < FLASH_MS;

    // Called from renderItems: returns the tracks in display order.
    function order(tracks) {
      const now = Date.now();
      const key = ShipmentCache.shipmentHeaderId || null;
      if (key !== shipKey) {               // new shipment: no flash for lines already done
        shipKey = key;
        prevDone = new Map(tracks.map(t => [idOf(t), !!t.done]));
        justDone.clear();
      }
      let schedule = false;
      for (const t of tracks) {
        const id = idOf(t);
        if (t.done && prevDone.get(id) === false) { justDone.set(id, now); schedule = true; }
        if (!t.done) justDone.delete(id);
        prevDone.set(id, !!t.done);
      }
      if (schedule) {
        clearTimeout(timer);
        timer = setTimeout(() => { try { renderItems(R.rhFil?.value || ''); } catch (_) {} }, FLASH_MS + 30);
      }
      const todo = [], done = [];
      for (const t of tracks) (t.done && !isMoving(t, now) ? done : todo).push(t);
      return todo.concat(done);
    }

    // Called at the end of renderItems: shrink, densify, add the Done header.
    function decorate(tracks) {
      try {
        if (!R.list) return;
        css();
        const now = Date.now();
        const byId = new Map(tracks.map(t => [idOf(t), t]));
        const rows = [...R.list.querySelectorAll('.mp-item[data-child-id]')];
        const left = tracks.filter(t => !t.done).length;
        let firstDone = null, nDone = 0;
        for (const row of rows) {
          const t = byId.get(row.getAttribute('data-child-id'));
          if (!t) continue;
          const compact = t.done && !isMoving(t, now);
          row.classList.toggle('mp-nl7-compact', compact);
          row.classList.toggle('mp-nl7-dense', !t.done && left > DENSE_OVER && !(t.scanned > 0));
          if (compact) { nDone++; if (!firstDone) firstDone = row; }
        }
        R.list.querySelectorAll('.mp-nl7-done-hdr').forEach(el => el.remove());
        if (firstDone) {
          const hdr = document.createElement('div');
          hdr.className = 'mp-nl7-done-hdr';
          hdr.textContent = `✓ Done (${nDone})`;
          firstDone.parentNode.insertBefore(hdr, firstDone);
        }
      } catch (_) {}
    }

    // Replaces onScan's scrollIntoView(matched): show the next line to scan.
    function afterScan(track) {
      try {
        if (track && !track.done && track.child) {
          const el = document.getElementById(`mp-item-${track.child.id}`);
          if (el) { el.scrollIntoView({ block: 'nearest' }); return; }
        }
        if (R.list) R.list.scrollTop = 0;
      } catch (_) {}
    }

    return { order, decorate, afterScan, FLASH_MS, DENSE_OVER };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  NETLOG TEST BUILD nl.8 (14 Nov 2026)
  //
  //  TG — unfinished-tote guard (SIBP and MIBP: one source tote, many orders).
  //       Scanning a different tote while the current one still has allocated
  //       stock, after at least one order has been packed from it, stops with
  //       a mouse-only prompt:
  //         · Go back and finish <tote>
  //         · Print an error label for <tote> and switch to the new tote
  //       Cluster is not guarded: one order per tote, and the existing
  //       mid-pack guard already covers a half-packed order.
  //
  //  SL — SIBP "orders left in this cart" panel on the pack screen. SIBP orders
  //       are one line, one unit (858/858 in the 10–12 Nov NetLogs), so the
  //       tote's allocated units = orders left. Same source as the counter pill.
  //
  //  AB — Abort button under Close (tote-flow profiles). Popup with a reason
  //       box; Abort hands the job to the error handler (same as a consign or
  //       close failure) and prints the error label straight away. If nothing
  //       was moved into the outbound box it is deleted; if units were moved
  //       the box is left OPEN in C7 and the label says so.
  // ═════════════════════════════════════════════════════════════════════════════
  const NL8 = (() => {
    const NL  = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (event, data) => { try { if (NL) NL.event(event, data); } catch (_) {} };
    const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
    const norm = v => String(v || '').trim().toUpperCase();
    const TOTE_RE = /^[A-Z]\d{3}$/i;   // R094, B087, W122, G504 …
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    return { log, S, norm, TOTE_RE, plural };
  })();

  // ── TG: unfinished-tote guard ─────────────────────────────────────────────────
  const TG = (() => {
    const { log, S, norm, TOTE_RE, plural } = NL8;
    const packed = new Map();   // tote → orders loaded from it this session
    let promptOpen = false;

    function guarded() {
      try { return Workflow.usesItemInitiatedFlow() || Workflow.usesRetainedSourceFlow(); } catch (_) { return false; }
    }
    function currentTote() {
      if (Workflow.usesItemInitiatedFlow()) return Session.sibpSourceContainerNo || null;
      return SourceToteCache.sourceContainerNo || ShipmentCache.sourceContainerNo || null;
    }
    function noteLoad(tote) {
      const k = norm(tote);
      if (!k) return;
      packed.set(k, (packed.get(k) || 0) + 1);
    }

    // Units still allocated in the tote: the cached tote-wide read if it is for
    // this tote, otherwise one fresh read (read-only, 4 s cap).
    // Always a fresh read: the cache can be stale (see the ingest fix below), and
    // this runs only on a tote change after something was packed.
    async function remaining(tote) {
      try {
        const data = await Promise.race([
          apiGet(`inventory/inventory&license_plate_no=${encodeURIComponent(tote)}&expand=item&per-page=200&page=1`),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
        ]);
        const rows = Array.isArray(data) ? data : (data?.items || []);
        return { units: rows.reduce((s, r) => s + (Number(r.allocated_quantity ?? 0) || 0), 0), source: 'read' };
      } catch (err) {
        log('nl8_tote_check_error', { tote, error: err.message });
        if (norm(SourceToteCache.sourceContainerNo) === norm(tote) && SourceToteCache.hasInventoryRows()) {
          return { units: SourceToteCache.remainingQty, source: 'cache' };
        }
        return null;
      }
    }

    // Called by the onLoadTote wrapper. Resolves { proceed, target }.
    async function beforeLoad(containerNo, opts = {}) {
      let target = String(containerNo || '').trim();
      if (opts.auto || opts.nl8Bypass || !guarded()) return { proceed: true, target };
      const cur = currentTote();
      if (!cur) return { proceed: true, target };
      // A tote scanned on top of the retained number arrives as "B087B088".
      if (norm(target).startsWith(norm(cur)) && target.length > cur.length) target = target.slice(cur.length).trim();
      if (!target || norm(target) === norm(cur)) return { proceed: true, target: target || cur };
      if (['CHOOSE_BOX', 'PACKING', 'CLOSING'].includes(Session.phase)) return { proceed: true, target }; // mid-pack guard handles it
      const done = packed.get(norm(cur)) || 0;
      if (done < 1) return { proceed: true, target };
      if (promptOpen) return { proceed: false, target };
      const rem = await remaining(cur);
      log('nl8_tote_switch', { from: cur, to: target, packed: done, remaining: rem && rem.units, source: rem && rem.source });
      if (!rem || rem.units <= 0) return { proceed: true, target };
      const choice = await prompt(cur, target, done, rem.units);
      if (choice === 'back') {
        if (R.toteIn) R.toteIn.value = cur;
        setTimeout(() => { const t = Workflow.usesItemInitiatedFlow() ? R.scanIn : R.toteIn; if (t && !t.disabled) t.focus(); }, 50);
        return { proceed: false, target };
      }
      printToteLabel(cur, target, done, rem.units);
      // Let go of the unfinished tote before loading the new one.
      if (Workflow.usesItemInitiatedFlow()) Session.sibpSourceContainerNo = null;
      SourceToteCache.clear();
      clearRetainedToteNumber();
      return { proceed: true, target };
    }

    function prompt(cur, target, done, units) {
      promptOpen = true;
      const sibp = Workflow.usesItemInitiatedFlow();
      const left = sibp ? plural(units, 'order') : `${plural(units, 'unit')} still allocated to orders`;
      return new Promise(resolve => {
        const lockIn = [R.toteIn, R.scanIn].filter(Boolean);
        lockIn.forEach(el => { el.disabled = true; });
        const ov = document.createElement('div');
        ov.className = 'mp-nl8-tote-overlay';
        S(ov, { position: 'fixed', inset: '0', 'z-index': '2147483646', background: 'rgba(120,70,0,.55)', display: 'flex',
          'align-items': 'center', 'justify-content': 'center', font: '18px/1.45 system-ui,sans-serif' });
        const box = document.createElement('div');
        S(box, { background: '#fff', color: '#111', 'max-width': '760px', width: '92vw', 'border-radius': '8px',
          padding: '22px 26px', border: '8px solid #d97706', 'box-shadow': '0 6px 30px rgba(0,0,0,.5)' });
        const h1 = document.createElement('div');
        h1.textContent = `⚠ Tote ${cur} isn't finished`;
        S(h1, { 'font-size': '28px', 'font-weight': '800', color: '#b45309', 'margin-bottom': '10px' });
        const p = document.createElement('div');
        p.textContent = `You've packed ${plural(done, 'order')} from ${cur}, but it still has ${left}. ` +
          `Finish ${cur} before starting ${target}, or print an error label for ${cur} and hand it to your supervisor.`;
        S(p, { 'margin-bottom': '18px' });
        const row = document.createElement('div');
        S(row, { display: 'flex', gap: '14px', 'flex-wrap': 'wrap' });
        const mk = (text, bg, fg, border) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = text;
          S(b, { padding: '14px 18px', 'font-size': '18px', 'font-weight': '700', 'border-radius': '6px', cursor: 'pointer',
            background: bg, color: fg, border: `2px solid ${border}` });
          b.addEventListener('keydown', ev => { ev.preventDefault(); ev.stopPropagation(); }, true);   // mouse only
          return b;
        };
        const back  = mk(`← Go back and finish ${cur}`, '#16a34a', '#fff', '#16a34a');
        const label = mk(`🖨 Print error label for ${cur} and switch to ${target}`, '#fff', '#b91c1c', '#b91c1c');
        const done_ = choice => {
          ov.remove();
          lockIn.forEach(el => { el.disabled = false; });
          promptOpen = false;
          log('nl8_tote_choice', { from: cur, to: target, choice });
          resolve(choice);
        };
        back.addEventListener('click', () => done_('back'));
        label.addEventListener('click', () => done_('label'));
        row.append(back, label);
        box.append(h1, p, row);
        ov.appendChild(box);
        document.body.appendChild(ov);
        beep('err');
      });
    }

    function printToteLabel(cur, target, done, units) {
      try {
        const sibp = Workflow.usesItemInitiatedFlow();
        const row = ErroredShipments.record({
          shipmentNo: `TOTE ${cur}`,
          shipmentHeaderId: `tote:${cur}:${Date.now()}`,
          jobId: null,
          reason: `Tote ${cur} not finished — ${sibp ? plural(units, 'order') : plural(units, 'unit')} still in it ` +
            `(${plural(done, 'order')} packed here). Packer moved to ${target}. Hand the tote to a supervisor.`,
          stage: 'tote-unfinished',
          profile: Session.profile?.name || null,
          packDesk: Session.packLocationCode || null,
          containerNo: '',
          sourceTote: cur,
          userName: currentOperatorName(),
          companyCode: null,
        });
        EventLog.err(`⛔ Tote ${cur} left unfinished (${sibp ? plural(units, 'order') : plural(units, 'unit')} left) — error label sent to ${row.packDesk || 'the printer'}.`);
        printErrorSheet(row).catch(() => null).then(() => {
          const after = ErroredShipments.find(row.shipmentHeaderId);
          if (!after || after.printed !== 'done') {
            EventLog.err(`Error label for tote ${cur} did not confirm — check ${row.packDesk || 'the printer'}, or write "${cur} NOT FINISHED" on a label.`);
            beep('err');
          }
          const b = document.getElementById('mp-log-body');
          if (b) EventLog._renderInto(b);
        });
        log('nl8_tote_label', { tote: cur, units, packed: done, to: target });
      } catch (_) {}
    }

    // SIBP: a tote barcode scanned into the item box. GPC has already failed on
    // it; treat it as a tote change (guarded) instead of an item error.
    function itemBoxTote(value) {
      try {
        if (!Workflow.usesItemInitiatedFlow()) return false;
        const v = String(value || '').trim();
        if (!TOTE_RE.test(v) || norm(v) === norm(Session.sibpSourceContainerNo)) return false;
        log('nl8_item_box_tote', { value: v });
        setTimeout(() => { onLoadTote(v); }, 0);
        return true;
      } catch (_) { return false; }
    }

    return { beforeLoad, noteLoad, itemBoxTote, remaining, get promptOpen() { return promptOpen; }, _packed: packed };
  })();

  // Live 3.9.2: when a tote-wide read comes back with nothing allocated,
  // ingestFromInventory returns early and keeps the previous counts, so the
  // counter (and any "orders left" figure) sticks at the last non-zero value.
  // nl.8: an empty read for the same tote zeroes the remaining counts instead.
  (() => {
    try {
      const orig = SourceToteCache.ingestFromInventory;
      SourceToteCache.ingestFromInventory = function (containerNo, rows) {
        const allocated = (rows || []).reduce((s, r) => s + (Number(r.allocated_quantity ?? r.allocatedUnits ?? 0) || 0), 0);
        const same = String(this.sourceContainerNo || '').trim().toUpperCase() === String(containerNo || '').trim().toUpperCase();
        orig.call(this, containerNo, rows);
        if (allocated <= 0 && same) {
          for (const row of Object.values(this.items || {})) {
            if (row && row.source === 'inventory') { row.required = Number(row.scanned) || 0; row.done = true; }
          }
        }
      };
    } catch (_) {}
  })();

  // ── SL: SIBP orders left in this cart ─────────────────────────────────────────
  const SL = (() => {
    const { S, plural } = NL8;
    let el = null, num = null, sub = null;
    function ensure() {
      if (el && el.isConnected) return el;
      if (!R.scanSection || !R.scanSection.parentNode) return null;
      el = document.createElement('div');
      el.className = 'mp-nl8-sibp-left';
      S(el, { margin: '0 16px 10px', padding: '10px 14px', 'border-radius': '8px', background: '#eef6ff',
        border: '2px solid #93c5fd', display: 'none', 'align-items': 'baseline', gap: '12px', 'font-family': 'system-ui,sans-serif' });
      num = document.createElement('span');
      S(num, { 'font-size': '40px', 'font-weight': '800', color: '#1e3a8a', 'line-height': '1' });
      sub = document.createElement('span');
      S(sub, { 'font-size': '18px', 'font-weight': '600', color: '#1e40af' });
      el.append(num, sub);
      R.scanSection.parentNode.insertBefore(el, R.scanSection);
      return el;
    }
    function render() {
      try {
        const sibp = Workflow.usesItemInitiatedFlow();
        const tote = Session.sibpSourceContainerNo;
        const box = ensure();
        if (!box) return;
        if (!sibp || !tote) { box.style.setProperty('display', 'none', 'important'); return; }
        box.style.setProperty('display', 'flex', 'important');
        if (SourceToteCache.hasInventoryRows() && String(SourceToteCache.sourceContainerNo || '').toUpperCase() === String(tote).toUpperCase()) {
          const n = SourceToteCache.remainingQty;
          num.textContent = String(n);
          sub.textContent = `${n === 1 ? 'order' : 'orders'} left in ${tote}`;
          box.style.setProperty('background', n === 0 ? '#ecfdf5' : '#eef6ff', 'important');
          box.style.setProperty('border-color', n === 0 ? '#6ee7b7' : '#93c5fd', 'important');
        } else {
          num.textContent = '…';
          sub.textContent = `counting orders in ${tote}`;
        }
      } catch (_) {}
    }
    setInterval(render, 400);
    return { render };
  })();

  // ── AB: Abort order ───────────────────────────────────────────────────────────
  const AB = (() => {
    const { log, S, plural } = NL8;
    let btn = null;
    let busy = false;

    function ensureButton() {
      // 5.1.4 — in the Tools menu, right after Unassign Job.
      const menu = document.getElementById('mp-tools-menu');
      if (!menu) return;
      if (btn && btn.isConnected && menu.contains(btn)) return;
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mp-nl8-abort mp-tool-abort';
      btn.textContent = '⛔ Abort order…';
      btn.title = 'Stop the open order: say why, it goes to the error handler and an error label prints';
      btn.addEventListener('click', () => open());
      const after = R.unassignBtn && menu.contains(R.unassignBtn) ? R.unassignBtn.nextSibling : menu.firstChild;
      menu.insertBefore(btn, after);
    }
    // 5.1.0 — Abort order is back as its own button (the packer's comment goes
    // to the error handler). Unassign Job opens the same popup with after().
    setInterval(() => {
      try {
        ensureButton();
        if (btn) btn.disabled = busy || !['PACKING', 'CHOOSE_BOX'].includes(Session.phase) || !ShipmentCache.shipmentHeader || Workflow.usesItemInitiatedFlow();
      } catch (_) {}
    }, 400);

    let _after = null, _mode = 'abort';
    function open(opts = {}) {
      if (busy || !['PACKING', 'CHOOSE_BOX'].includes(Session.phase) || !ShipmentCache.shipmentHeader) return;
      if (document.querySelector('.mp-nl8-abort-overlay')) return;
      _after = opts && typeof opts.after === 'function' ? opts.after : null;
      _mode = _after ? 'unassign' : 'abort';
      const shipNo = ShipmentCache.shipmentHeader?.shipment_number || '—';
      const ov = document.createElement('div');
      ov.className = 'mp-nl8-abort-overlay';
      S(ov, { position: 'fixed', inset: '0', 'z-index': '2147483646', background: 'rgba(60,0,0,.55)', display: 'flex',
        'align-items': 'center', 'justify-content': 'center', font: '18px/1.45 system-ui,sans-serif' });
      const box = document.createElement('div');
      S(box, { background: '#fff', color: '#111', 'max-width': '720px', width: '92vw', 'border-radius': '8px',
        padding: '22px 26px', border: '8px solid #b91c1c', 'box-shadow': '0 6px 30px rgba(0,0,0,.5)' });
      const h1 = document.createElement('div');
      h1.textContent = _mode === 'unassign' ? `⛔ Unassign Job: stop order ${shipNo}?` : `⛔ Abort order ${shipNo}?`;
      S(h1, { 'font-size': '26px', 'font-weight': '800', color: '#b91c1c', 'margin-bottom': '8px' });
      const p = document.createElement('div');
      p.textContent = _mode === 'unassign'
        ? 'The order goes to the error handler, an error label prints at your desk, and the job is unassigned. Type why you are stopping it:'
        : 'The order goes to the error handler and an error label prints at your desk. Type why you are aborting:';
      S(p, { 'margin-bottom': '10px' });
      const ta = document.createElement('textarea');
      ta.className = 'mp-nl8-abort-reason';
      ta.rows = 3;
      ta.placeholder = 'e.g. item damaged, wrong item in tote, short 1 unit…';
      S(ta, { width: '100%', 'box-sizing': 'border-box', 'font-size': '18px', padding: '10px', border: '2px solid #999', 'border-radius': '6px' });
      const row = document.createElement('div');
      S(row, { display: 'flex', gap: '14px', 'margin-top': '16px', 'flex-wrap': 'wrap' });
      const mk = (text, bg, fg, border) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = text;
        S(b, { padding: '12px 18px', 'font-size': '18px', 'font-weight': '700', 'border-radius': '6px', cursor: 'pointer',
          background: bg, color: fg, border: `2px solid ${border}` });
        b.addEventListener('keydown', ev => { ev.preventDefault(); ev.stopPropagation(); }, true);   // mouse only
        return b;
      };
      const go = mk(_mode === 'unassign' ? '⛔ Unassign and print error label' : '⛔ Abort and print error label', '#b91c1c', '#fff', '#b91c1c');
      const cancel = mk('← Keep packing', '#fff', '#166534', '#16a34a');
      go.disabled = true;
      S(go, { opacity: '.5' });
      ta.addEventListener('input', () => {
        const ok = ta.value.trim().length >= 3;
        go.disabled = !ok;
        go.style.setProperty('opacity', ok ? '1' : '.5', 'important');
      });
      const close = () => { ov.remove(); setTimeout(() => { if (R.scanIn && !R.scanIn.disabled) R.scanIn.focus(); }, 50); };
      cancel.addEventListener('click', () => { _after = null; log('nl8_abort_cancel', { shipmentNo: shipNo }); close(); });
      go.addEventListener('click', () => {
        const why = ta.value.trim();
        if (why.length < 3) return;
        close();
        const after = _after; _after = null;
        run(why).then(ok => { if (ok && after) return after(); }).catch(() => {});
      });
      row.append(go, cancel);
      box.append(h1, p, ta, row);
      ov.appendChild(box);
      document.body.appendChild(ov);
      setTimeout(() => ta.focus(), 30);
      log('nl8_abort_open', { shipmentNo: shipNo });
    }

    async function run(why) {
      if (busy) return false;
      busy = true;
      try {
        lockScanForFinalising('Stopping order…');
        if (!(await EP.waitForContainer('abort'))) return false;   // box create failed: that path already reset the bench
        await Q.drain();

        const sh = ShipmentCache.shipmentHeader || {};
        const shipNo = sh.shipment_number || '—';
        const shipId = sh.id || ShipmentCache.shipmentHeaderId || null;
        const jobId = _currentJobId || null;
        const desk = Session.packLocationCode || null;
        const box = Session.outboundContainer;
        const contNo = box?.container_no || '';
        const tote = resolveSourceTote();
        const state = _captureErrorState(tote);
        const moved = ShipmentCache.allItems.reduce((s, t) => {
          if (t.child?._localOnly || !t.done || !t._apiOk) return s;
          return s + Math.max(0, (Number(t.scanned) || 0) - (Number(t._scannedAtPieceStart) || 0));
        }, 0);
        let boxNote = 'no outbound box';
        if (box && box.id) {
          if (moved === 0) {
            deleteAbandonedContainer(box.id);
            boxNote = `empty box ${contNo} deleted`;
          } else {
            boxNote = `${plural(moved, 'unit')} already in ${contNo} — box left OPEN in C7`;
          }
        }
        Session.outboundContainer = null;   // never auto-delete a box holding stock
        const reason = `${_mode === 'unassign' ? 'UNASSIGNED' : 'ABORTED'} by packer: ${why} · ${boxNote}`;
        log('nl8_abort', { shipmentNo: shipNo, reason: why, moved_units: moved, container: contNo, box_deleted: !!(box && box.id && moved === 0) });
        EventLog.err(`⛔ ${shipNo} ${_mode === 'unassign' ? 'stopped (Unassign Job)' : 'aborted'}: ${why} (${boxNote}).`);

        const row = await handOffErroredShipment({
          reason, stage: 'aborted',
          shipmentNo: shipNo, shipmentHeaderId: shipId, jobId,
          packDesk: desk, containerNo: contNo, sourceTote: tote,
          error: null, consignmentId: null, state,
        });
        resetForNextTote();
        if (row && (!row.printed || row.printed === 'pending')) {
          // The packer already chose to abort and print: no second decision.
          if (_handoffBannerNodes) { _handoffBannerNodes.forEach(n => { try { n.remove(); } catch (_) {} }); _handoffBannerNodes = null; }
          await printErrorSheet(row).catch(() => null);
          showHandoffBanner(ErroredShipments.find(row.shipmentHeaderId) || row);
        }
        return true;
      } catch (err) {
        EventLog.err(`Stopping the order failed: ${err.message} — tell a supervisor. The job was NOT unassigned.`);
        try { unlockScanAfterFinalising(); setFinalising(false); } catch (_) {}
        return false;
      } finally {
        busy = false;
      }
    }

    return { open, run, get busy() { return busy; } };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  NETLOG TEST BUILD nl.9 (17 Nov 2026)
  //
  //  CF — "are you sure?" before the two manual actions that change what ships:
  //
  //   1. De-scanning a unit (clicking an item row, or its UNDO button).
  //      A row click used to remove a unit with no warning.
  //   2. Closing a container by hand (Close button, F4, or Enter on the page).
  //      On Cluster/MIBP an early close splits the order: the rest goes in a
  //      new box with its OWN label. That is how Bello Bliss #60952 got two
  //      labels on 17 Nov (WPD-10: 3 × de-scan, then a manual close).
  //
  //  Not prompted: the automatic close after the last unit is scanned, and the
  //  carton-reference scan on dims/weight profiles. Both are scans, not a
  //  decision to stop early.
  //
  //   3. Wrong item scanned (not on the order, or one more than the order
  //      needs). Red full-screen popup, "DO NOT PACK", one button, mouse only:
  //      no Esc, no scan, no Enter. Live 3.9.2 only showed a status line and
  //      beeped, and called an extra unit "not found in this shipment".
  //
  //  The popup is mouse only. A scan can't answer it: every key is swallowed
  //  while it is open (so a scan gun's Enter can't reach the page-level Enter
  //  → Close path either) and the packer is told to click Yes or No. Esc = No.
  //  Yes is ignored for the first 400 ms, so a double click on a row can't
  //  land on it.
  // ═════════════════════════════════════════════════════════════════════════════
  const CF = (() => {
    const NL  = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (event, data) => { try { if (NL) NL.event(event, data); } catch (_) {} };
    const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    const ARM_MS = 400;
    let openNow = false;

    function ask({ kind, title, lines, yes, no, tone, data, escCancels = true, hintText, sound }) {
      const noise = () => { try { (sound || (() => beep('err')))(); } catch (_) {} };
      if (openNow) return Promise.resolve(false);
      openNow = true;
      const t0 = Date.now();
      const colours = tone === 'red'
        ? { border: '#b91c1c', head: '#b91c1c', yesBg: '#b91c1c', shade: 'rgba(60,0,0,.55)' }
        : { border: '#d97706', head: '#b45309', yesBg: '#d97706', shade: 'rgba(120,70,0,.55)' };
      log('nl9_confirm_open', Object.assign({ confirm: kind }, data || {}));

      return new Promise(resolve => {
        const locked = [R.scanIn, R.toteIn, R.cartonScanIn, R.btnClose].filter(el => el && !el.disabled);
        locked.forEach(el => { el.disabled = true; });

        const ov = document.createElement('div');
        ov.className = 'mp-nl9-confirm-overlay';
        ov.setAttribute('role', 'dialog');
        ov.dataset.kind = kind;
        S(ov, { position: 'fixed', inset: '0', 'z-index': '2147483646', background: colours.shade, display: 'flex',
          'align-items': 'center', 'justify-content': 'center', font: '18px/1.45 system-ui,sans-serif' });
        const box = document.createElement('div');
        S(box, { background: '#fff', color: '#111', 'max-width': '720px', width: '92vw', 'border-radius': '8px',
          padding: '22px 26px', border: `8px solid ${colours.border}`, 'box-shadow': '0 6px 30px rgba(0,0,0,.5)' });
        const h1 = document.createElement('div');
        h1.className = 'mp-nl9-confirm-title';
        h1.textContent = title;
        S(h1, { 'font-size': '26px', 'font-weight': '800', color: colours.head, 'margin-bottom': '10px' });
        box.appendChild(h1);
        for (const ln of lines) {
          const p = document.createElement('div');
          p.textContent = ln;
          S(p, { 'margin-bottom': '8px' });
          box.appendChild(p);
        }
        const hint = document.createElement('div');
        hint.className = 'mp-nl9-confirm-hint';
        hint.textContent = hintText || 'Click Yes or No. Scanning won\'t answer this.';
        S(hint, { 'font-size': '15px', color: '#555', margin: '6px 0 14px' });
        box.appendChild(hint);

        const row = document.createElement('div');
        S(row, { display: 'flex', gap: '14px', 'flex-wrap': 'wrap' });
        const mk = (text, bg, fg, border, cls) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = cls;
          b.textContent = text;
          S(b, { padding: '14px 18px', 'font-size': '18px', 'font-weight': '700', 'border-radius': '6px', cursor: 'pointer',
            background: bg, color: fg, border: `2px solid ${border}` });
          b.addEventListener('keydown', ev => { ev.preventDefault(); ev.stopPropagation(); }, true);   // mouse only
          return b;
        };
        const noBtn  = no ? mk(no, '#16a34a', '#fff', '#16a34a', 'mp-nl9-no') : null;
        const yesBtn = no ? mk(yes, '#fff', colours.yesBg, colours.yesBg, 'mp-nl9-yes')
                          : mk(yes, colours.yesBg, '#fff', colours.yesBg, 'mp-nl9-yes');   // single button: filled
        if (noBtn) row.append(noBtn);
        row.append(yesBtn);
        box.appendChild(row);
        ov.appendChild(box);

        let scanKeys = 0;
        const onKey = ev => {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          if (ev.type !== 'keydown') return;
          if (ev.key === 'Escape') { if (escCancels) finish('no', 'esc'); return; }
          if (ev.key === 'Enter') {
            if (scanKeys > 0) log('nl9_confirm_scan_blocked', { confirm: kind, keys: scanKeys });
            scanKeys = 0;
            hint.textContent = no ? '⚠ Scan ignored. Click Yes or No first, then scan again.'
                                  : `⚠ Scan ignored. Click "${yes}" first, then scan again.`;
            S(hint, { color: '#b91c1c', 'font-weight': '700' });
            noise();
            return;
          }
          if (ev.key && ev.key.length === 1) scanKeys++;
        };
        const evs = ['keydown', 'keypress', 'keyup'];
        evs.forEach(t => window.addEventListener(t, onKey, true));

        const finish = (answer, via) => {
          if (!openNow) return;
          openNow = false;
          evs.forEach(t => window.removeEventListener(t, onKey, true));
          ov.remove();
          locked.forEach(el => { el.disabled = false; });
          log('nl9_confirm_answer', Object.assign({ confirm: kind, answer, via, ms: Date.now() - t0 }, data || {}));
          resolve(answer === 'yes');
        };
        if (noBtn) noBtn.addEventListener('click', () => finish('no', 'click'));
        yesBtn.addEventListener('click', () => {
          if (Date.now() - t0 < ARM_MS) { log('nl9_confirm_early_click', { confirm: kind, ms: Date.now() - t0 }); return; }
          finish('yes', 'click');
        });

        document.body.appendChild(ov);
        try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (_) {}
        noise();
      });
    }

    const refocus = () => setTimeout(() => {
      if (Session.phase !== 'PACKING') return;
      const t = (R.dimsSection && R.dimsSection.style.display !== 'none' && R.cartonScanIn) || R.scanIn;
      if (t && !t.disabled) t.focus();
    }, 60);

    // ── 1. De-scan ──────────────────────────────────────────────────────────
    async function unverify(track, via) {
      if (!track) return;
      // Units already in a closed box can't be undone: let the original say so, no prompt.
      if ((track.scanned || 0) <= (track._scannedAtPieceStart || 0)) { _unverifyItemNow(track); return; }
      const gen = _shipmentGen;
      const box = Session.outboundContainer?.container_no || 'this box';
      const name = track.name && track.name !== track.sku ? ` (${track.name})` : '';
      const ok = await ask({
        kind: 'descan', tone: 'red',
        title: `Remove 1 × ${track.sku} from ${box}?`,
        lines: [
          `${track.sku}${name}: ${track.scanned} of ${track.required} scanned. After this: ${track.scanned - 1} of ${track.required}.`,
          'Only do this if that unit is coming OUT of the box.',
        ],
        yes: '− Yes, remove 1', no: '← No, keep it',
        data: { via, sku: track.sku, scanned: track.scanned, required: track.required,
          shipmentNo: ShipmentCache.shipmentHeader?.shipment_number || null },
      });
      if (ok && gen === _shipmentGen && Session.phase === 'PACKING'
          && (track.scanned || 0) > (track._scannedAtPieceStart || 0)) {
        _unverifyItemNow(track);
      } else if (ok) {
        setStatus('Not removed: the order changed while the question was open.', 'err');
      } else {
        setStatus('Kept: nothing removed.', 'idle');
      }
      refocus();
    }

    // ── 2. Manual close ─────────────────────────────────────────────────────
    async function requestClose(via) {
      if (Session.phase !== 'PACKING' || !R.btnClose) return;
      if (refuseEmptyBoxClose(via)) return;   // 5.1.0 — before any question about it
      if (R.btnClose.disabled) return;
      // Already closing, or the dims prompt is still to come: no question, the
      // close handler deals with both (duplicate guard / shows the carton prompt).
      if (_closeInFlight || (_requiresClosePrompt() && !_dimsReady())) { onCloseContainer(); return; }

      const gen = _shipmentGen;
      const contId = Session.outboundContainer?.id || null;
      const box = Session.outboundContainer?.container_no || 'this box';
      const shipNo = ShipmentCache.shipmentHeader?.shipment_number || '';
      const total = ShipmentCache.total;
      const left = Math.max(0, total - ShipmentCache.packed);
      const inBox = ShipmentCache.allItems.reduce((s, t) => s + Math.max(0, (t.scanned || 0) - (t._scannedAtPieceStart || 0)), 0);
      const piece = Session._piecesThisShipment || 1;
      const early = !ShipmentCache.allDone;

      const ok = await ask(early ? {
        kind: 'close_early', tone: 'amber',
        title: `Close ${box} early?`,
        lines: [
          `${plural(inBox, 'unit')} in this box. ${plural(left, 'unit')} of ${total} still to pack for ${shipNo || 'this order'}.`,
          `If you close now, the rest go in a NEW box with its OWN label. This order will ship as ${piece + 1} or more parcels.`,
          'Only do this if the box is full.',
        ],
        yes: 'Yes, close and start a new box', no: '← No, keep packing',
        data: { via, early: true, inBox, left, total, piece, shipmentNo: shipNo },
      } : {
        kind: 'close', tone: 'amber',
        title: `Close ${box} and print the label?`,
        lines: [`All ${plural(total, 'unit')} packed for ${shipNo || 'this order'}.`],
        yes: 'Yes, close and print', no: '← No, go back',
        data: { via, early: false, inBox, left, total, piece, shipmentNo: shipNo },
      });

      if (!ok) { setStatus('Not closed. Keep packing.', 'idle'); refocus(); return; }
      if (gen !== _shipmentGen || Session.phase !== 'PACKING' || (Session.outboundContainer?.id || null) !== contId) {
        setStatus('Not closed: the order changed while the question was open.', 'err');
        refocus();
        return;
      }
      return onCloseContainer();
    }

    // ── 3. Wrong item ───────────────────────────────────────────────────────
    // Alarm: 3 harsh two-tone pulses (square wave, 880 → 440 Hz), ~1.1 s, louder
    // than the normal error beep and unlike any of the 'good' sounds.
    function alarm() {
      try {
        const ctx = ac();
        const now = ctx.currentTime;
        for (let i = 0; i < 3; i++) {
          [[880, 0], [440, 0.16]].forEach(([freq, off]) => {
            const o = ctx.createOscillator(), g = ctx.createGain();
            o.connect(g); g.connect(ctx.destination);
            o.type = 'square';
            o.frequency.value = freq;
            const t = now + i * 0.38 + off;
            g.gain.setValueAtTime(0, t);
            g.gain.linearRampToValueAtTime(0.45, t + 0.01);
            g.gain.setValueAtTime(0.45, t + 0.13);
            g.gain.linearRampToValueAtTime(0.001, t + 0.15);
            o.start(t); o.stop(t + 0.16);
          });
        }
      } catch (_) { try { beep('err'); } catch (_) {} }
    }
    const TOTE_RE = /^[A-Z]\d{3}$/i;
    async function wrongItem(raw) {
      const code = String(raw || '').trim();
      const shipNo = ShipmentCache.shipmentHeader?.shipment_number || 'this order';
      const extra = ShipmentCache.allItems.find(t => t.done && !t.child?._localOnly && t.matches(code));
      const isTote = !extra && TOTE_RE.test(code);
      const left = ShipmentCache.allItems.filter(t => !t.done);
      const leftTxt = left.slice(0, 5).map(t => `${t.sku} ×${t.required - (t.scanned || 0)}`).join(', ')
        + (left.length > 5 ? `, +${left.length - 5} more` : '');
      const reason = extra ? 'extra_unit' : isTote ? 'tote' : 'not_on_order';
      const title = extra ? `⛔ EXTRA UNIT: ${extra.sku}. DO NOT PACK`
        : isTote ? `⛔ ${code} is a tote, not an item`
        : '⛔ WRONG ITEM. DO NOT PACK';
      const lines = extra
        ? [`${shipNo} needs ${extra.required} × ${extra.sku}, and all ${extra.required} are already scanned.`,
           'Take this unit out and put it aside.']
        : isTote
          ? [`You're still packing ${shipNo}. Finish this order before scanning the next tote.`]
          : [`You scanned ${code}. It is not on ${shipNo}.`,
             'Take it out and put it aside. Do not put it in the box.'];
      if (left.length) lines.push(`Still to pack: ${leftTxt}.`);
      setStatus(extra ? `Extra unit of ${extra.sku}: not packed.` : isTote ? `Tote ${code} scanned into the item box.` : `"${code}" is not on this order: not packed.`, 'err');
      const ack = extra || isTote ? '✓ OK' : '✓ OK, it\'s out of the box';
      await ask({
        kind: 'wrong_item', tone: 'red', title, lines, yes: ack, no: null, escCancels: false, sound: alarm,
        hintText: `Click "${ack}" to carry on. Scanning won't close this.`,
        data: { code, reason, sku: extra?.sku || null, shipmentNo: ShipmentCache.shipmentHeader?.shipment_number || null },
      });
      refocus();
    }

    // Quantity box bigger than what is left on the line: nothing counted, red popup.
    async function tooMany(track, qty) {
      const shipNo = ShipmentCache.shipmentHeader?.shipment_number || 'this order';
      const left = track.required - (track.scanned || 0);
      setStatus(`Too many: ${qty} × ${track.sku} entered, only ${left} left. Nothing counted.`, 'err');
      await ask({
        kind: 'wrong_item', tone: 'red', title: `⛔ TOO MANY: ${track.sku}`,
        lines: [`You entered quantity ${qty}. ${shipNo} needs ${track.required} × ${track.sku}, ${track.scanned || 0} already scanned, so only ${left} more.`,
                'Nothing was counted. Check what is in the box, then scan again with the right quantity.'],
        yes: '✓ OK', no: null, escCancels: false, sound: alarm,
        hintText: 'Click "✓ OK" to carry on. Scanning won\'t close this.',
        data: { reason: 'too_many', sku: track.sku, qty, left, shipmentNo: ShipmentCache.shipmentHeader?.shipment_number || null },
      });
      refocus();
    }

    return { ask, unverify, requestClose, wrongItem, tooMany, get open() { return openNow; } };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  5.3.0 — BO: between-orders guard (every profile except SIBP)
  //
  //  On 2 Dec a packer scanned 4 units for a 3-unit order. The 4th was not an
  //  error to the script: on MIBP the next order loads straight after the last
  //  unit, EP holds scans made while it loads and replays them into the NEW
  //  order. Order A left one unit over, order B one short, nothing said.
  //
  //  Armed when order A's last unit is scanned (FIN.begin). While armed, the
  //  first scans on order B that match a line of order A are not counted. A red
  //  mouse-only popup asks: is this for the NEXT order, or an extra one from A?
  //  A scan that does not match A passes straight through (no friction).
  //  Disarmed by the first unit counted to B, or WINDOW_MS after B loaded.
  //  EP's replay goes through onScan, so held scans are checked too.
  //
  //  5.3.2 — only when B loaded BY ITSELF (the retained tote's next order). A
  //  packer who scans the next tote has moved on on purpose, and B's first
  //  item was popping the "extra item" question whenever B shared a SKU with
  //  A. A tote the packer loads disarms the guard. The window after an
  //  automatic load is 3 s (was 8 s): long enough for the unit scanned in the
  //  same breath as A's last, short enough not to catch B's own first item.
  // ═════════════════════════════════════════════════════════════════════════════
  var BO = (() => {
    const log = (e, d) => { try { if (typeof __NL !== 'undefined' && __NL) __NL.event(e, d); } catch (_) {} };
    const WINDOW_MS = 3000;              // after order B is on screen (5.3.2: was 8000)
    const STALE_MS = 15 * 60 * 1000;     // A finished this long ago: forget it
    let armed = null;                    // { shipNo, tracks, t, bShip, bAt, done }
    let asking = false;
    const now = () => Date.now();
    const curShip = () => { try { return ShipmentCache.shipmentHeader?.shipment_number || null; } catch (_) { return null; } };

    function arm() {
      try { if (Workflow.usesItemInitiatedFlow()) return; } catch (_) {}
      const shipNo = curShip();
      if (!shipNo) return;
      if (armed && armed.shipNo === shipNo) return;     // FIN.begin runs more than once per order
      armed = { shipNo, tracks: ShipmentCache.allItems.slice(), t: now(), bShip: null, bAt: null, done: false };
      log('bo_arm', { shipmentNo: shipNo, lines: armed.tracks.length });
    }
    /** Called when a tote load puts a shipment on screen. auto = the retained
     *  tote's next order loaded by itself; anything else the packer loaded. */
    function noteLoaded(auto) {
      const s = curShip();
      if (!armed || armed.done || !s || s === armed.shipNo) return;
      if (!auto) { armed.done = true; log('bo_disarm_manual_load', { a: armed.shipNo, b: s }); return; }
      if (armed.bShip !== s) { armed.bShip = s; armed.bAt = now(); }
    }
    function active() {
      if (!armed || armed.done) return false;
      if (now() - armed.t > STALE_MS) { armed = null; return false; }
      const s = curShip();
      if (!s || s === armed.shipNo) return false;        // still on A (or nothing loaded)
      if (armed.bShip !== s) { armed.bShip = s; armed.bAt = now(); }
      if (now() - armed.bAt > WINDOW_MS) { armed.done = true; log('bo_window_closed', { a: armed.shipNo, b: s }); return false; }
      return true;
    }
    function accepted() {
      const s = curShip();
      if (armed && !armed.done && s && s !== armed.shipNo) { armed.done = true; log('bo_disarm_accepted', { a: armed.shipNo, b: s }); }
    }
    const queue = [];                    // intercepted scans waiting for their answer, in order
    const waitCF = () => new Promise(r => { const tick = () => (CF.open ? setTimeout(tick, 150) : r()); tick(); });

    /** true = this scan is taken over (popup); the caller must not count it.
     *  Several held scans replayed by EP at once are asked about one by one. */
    function intercept(scan) {
      // While a popup is up the window is held open (the 8 s must not run out
      // behind it); once A has been answered for, nothing more is intercepted.
      const a = armed;
      if (!a || a.done) return false;
      if (!asking && !active()) return false;
      const hit = a.tracks.find(t => { try { return t.matches(scan); } catch (_) { return false; } });
      if (!hit) return false;
      const qty = R.qtyIn ? (R.qtyIn.value || '1') : '1';
      if (R.qtyIn) R.qtyIn.value = '1';
      log('bo_intercept', { a: a.shipNo, b: curShip(), scan, sku: hit.sku, qty, queued: queue.length });
      queue.push({ a, scan, hit, qty });
      if (!asking) drain();
      return true;
    }

    async function drain() {
      asking = true;
      try {
        while (queue.length) {
          await waitCF();                                // CF allows one popup at a time
          await askOne(queue.shift());
        }
      } finally { asking = false; }
    }

    function askOne({ a, scan, hit, qty }) {
      const b = curShip();
      const unitsA = a.tracks.reduce((s, t) => s + (Number(t.required) || 0), 0);
      return CF.ask({
        kind: 'between_orders', tone: 'red',
        title: `⛔ ORDER ${a.shipNo} IS COMPLETE (${unitsA} of ${unitsA} scanned)`,
        lines: [`You scanned another ${hit.sku}. Order ${a.shipNo} already has every unit it needs.`,
                `The next order (${b}) is now on screen.`,
                `Is this unit for ${b}, or is it an extra one left over from ${a.shipNo}?`],
        yes: `This item is for the NEXT order (${b})`,
        no: 'Extra item — put it aside',
        escCancels: false,
        hintText: 'Click one. Scanning won\'t answer this.',
        data: { a: a.shipNo, b, scan, sku: hit.sku },
      }).then(forNext => {
        a.done = true;
        if (forNext) {
          log('bo_for_next', { a: a.shipNo, b, sku: hit.sku });
          if (R.qtyIn) R.qtyIn.value = qty;
          onScan(scan, true);
        } else {
          log('bo_extra_after_complete', { a: a.shipNo, b, sku: hit.sku });
          EventLog.err(`Extra ${hit.sku} after ${a.shipNo} was complete — put aside, not counted.`);
          flashNote(`Extra ${hit.sku} put aside, not counted. If ${a.shipNo} may have been packed wrong, call a supervisor.`, 'crit', 12000);
        }
        try { if (R.scanIn && !R.scanIn.disabled) R.scanIn.focus(); } catch (_) {}
      }).catch(e => { log('bo_ask_err', { error: e && e.message }); });
    }
    return { arm, noteLoaded, active, accepted, intercept, WINDOW_MS,
      get armed() { return armed; }, get asking() { return asking; },
      _reset() { armed = null; asking = false; queue.length = 0; } };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  5.3.0 — MP: Mispick (Tools → ⚠ Mispick…)
  //
  //  The packer thinks the tote holds too many or too few of an item. MP shows
  //  the cart positions, the totes and what is in them, then asks: carry on
  //  packing, or call a supervisor?
  //
  //  Call supervisor → LOCK. A full-screen overlay nobody can click or type past.
  //  Every key goes into a scan buffer that only accepts a supervisor code. The
  //  lock is saved in localStorage (mp_mispick_lock_v1), so a refresh brings it
  //  straight back. A supervisor code opens the same positions screen with
  //  Correct error (a real mispick: the order goes to Exceptions through the
  //  existing Abort order flow, AB.run) or False error (unlock, carry on).
  //
  //  SUPERVISOR CODES: SHA-256 of the upper-cased barcode text. The script is
  //  served from a public URL, so a plaintext code would be public; a hash only
  //  stops packers overriding themselves. It is a deterrent, NOT security.
  //  Make a hash on any desk: __malpaPack.mispickHash('MPSUP-NAME-XXXXXXXX').
  //
  //  Data sources, confirmed read-only against warehouse 10 on 3 Dec 2026:
  //   - job/job&reference_number=<shipment>&expand=job_type → the PICK job
  //     (job_type.job_class_id 2, e.g. "Group 1 Cluster") as well as the pack
  //     (4) and consigning (6) jobs. job_no on the pick job is null.
  //   - job/job-instruction&job_id=<pick job>&expand=item&fields=id,
  //     reference_number,quantity,status_id,cluster_position_id,item.item_code,
  //     item.description → one row per pick: cart position, shipment, SKU, qty.
  //     container_number is null (pick sends an empty container_no). 6–8 s.
  //   - shipment/shipment-header&shipment_number=X&warehouse_id= → OPEN
  //     shipments only, gives the header id.
  //   - shipment/shipment-container&shipment_header_id=H → the source tote
  //     (to_container null, e.g. O085) and any outbound box (to_container 1).
  //     (&shipment_number= on this route returned only the outbound row: unused.)
  //   - inventory/inventory&license_plate_no=T&expand=item → what is in tote T
  //     now (already used by the MIBP/SIBP tote counter).
  //  Totes per position are filled in one shipment at a time in the background
  //  (concurrent calls from one login 502, per canary7-config measured facts).
  // ═════════════════════════════════════════════════════════════════════════════
  var MP = (() => {
    const log = (e, d) => { try { if (typeof __NL !== 'undefined' && __NL) __NL.event(e, d); } catch (_) {} };
    const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
    const LOCK_KEY = 'mp_mispick_lock_v1';
    const MAX_SHIPMENTS = 25;
    // ── SUPERVISOR CODES (D2) ── one entry per supervisor: { name, sha256 }.
    // The starter code was handed to Zaynne with the 5.3.0 PR (not in the repo).
    const SUPERVISOR_CODES = Object.freeze([
      { name: 'Supervisor', sha256: '94a3699c6ecf3d6217454eeddbaa872df30a4810099aa287d60e256cdad6addf' },
    ]);
    const asArr = d => (Array.isArray(d) ? d : (d && Array.isArray(d.items) ? d.items : []));
    let btn = null, ov = null, keyH = null, buf = '', mode = null, data = null, gen = 0;

    // ── lock persistence ─────────────────────────────────────────────────────
    function readLock() {
      try { const o = JSON.parse(localStorage.getItem(LOCK_KEY) || 'null'); return o && o.shipNo ? o : null; } catch (_) { return null; }
    }
    function writeLock(o) { try { localStorage.setItem(LOCK_KEY, JSON.stringify(o)); } catch (_) {} }
    function clearLock() { try { localStorage.removeItem(LOCK_KEY); } catch (_) {} }

    async function sha256(text) {
      const bytes = new TextEncoder().encode(String(text || '').trim().toUpperCase());
      const h = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
    async function supervisorFor(code) {
      const c = String(code || '').trim();
      if (c.length < 6) return null;
      try {
        const h = await sha256(c);
        const hit = SUPERVISOR_CODES.find(s => s.sha256 === h);
        return hit ? hit.name : null;
      } catch (_) { return null; }
    }

    // ── data ─────────────────────────────────────────────────────────────────
    function orderLines() {
      return ShipmentCache.allItems.filter(t => !t.child?._localOnly).map(t => ({
        sku: t.sku, name: t.name, required: Number(t.required) || 0, scanned: Number(t.scanned) || 0,
        tote: t.sourceContainerNo || null,
      }));
    }
    /** Pure: instruction rows → [{ pos, shipNo, items: [{ sku, name, qty }] }] sorted by position. */
    function groupPositions(rows) {
      const m = new Map();
      for (const r of rows || []) {
        const pos = r.cluster_position_id == null ? null : Number(r.cluster_position_id);
        const shipNo = String(r.reference_number || '').trim() || '—';
        const key = `${pos}|${shipNo}`;
        if (!m.has(key)) m.set(key, { pos, shipNo, items: new Map() });
        const g = m.get(key);
        const sku = r.item?.item_code || `item ${r.item_id || '?'}`;
        const it = g.items.get(sku) || { sku, name: r.item?.description || '', qty: 0 };
        it.qty += Number(r.quantity) || 0;
        g.items.set(sku, it);
      }
      return [...m.values()].map(g => ({ pos: g.pos, shipNo: g.shipNo, items: [...g.items.values()] }))
        .sort((a, b) => (a.pos == null) - (b.pos == null) || (a.pos || 0) - (b.pos || 0) || String(a.shipNo).localeCompare(String(b.shipNo)));
    }
    /** Pure: shipment-container rows → the source tote numbers (not outbound boxes). */
    function sourceTotes(rows) {
      return [...new Set(asArr(rows).filter(r => Number(r.to_container) !== 1).map(r => String(r.container_no || '').trim()).filter(Boolean))];
    }

    async function loadPositions(shipNo) {
      const jobs = asArr(await apiGet(`job/job&expand=job_type&per-page=20&page=1` +
        `&fields=id,job_no,job_type_id,user_id,cluster_job_plan_id,created_at,job_type` +
        `&reference_number=${encodeURIComponent(shipNo)}`));
      const pick = jobs.filter(j => Number(j.job_type?.job_class_id) === 2)
        .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0))[0];
      if (!pick) return { pickJob: null, positions: [] };
      const rows = asArr(await apiGet(`job/job-instruction&job_id=${pick.id}&expand=item&per-page=400&page=1` +
        `&fields=${encodeURIComponent('id,reference_number,quantity,status_id,cluster_position_id,item_id,item.item_code,item.description')}`));
      // job_id is honoured on this route (probed), but guard against a widened answer.
      return { pickJob: { id: pick.id, name: pick.job_type?.name || '' }, positions: groupPositions(rows.filter(r => !r.job_id || Number(r.job_id) === Number(pick.id))) };
    }
    async function totesForShipment(shipNo) {
      const hs = asArr(await apiGet(`shipment/shipment-header&shipment_number=${encodeURIComponent(shipNo)}&warehouse_id=${WAREHOUSE_ID}&fields=id,shipment_number`));
      const h = hs.find(r => String(r.shipment_number) === String(shipNo));
      if (!h) return [];
      return sourceTotes(await apiGet(`shipment/shipment-container&shipment_header_id=${h.id}&per-page=20&page=1&fields=id,container_no,to_container,status_id`));
    }
    async function toteContents(tote) {
      const rows = asArr(await apiGet(`inventory/inventory&license_plate_no=${encodeURIComponent(tote)}&expand=item&per-page=200&page=1`));
      const m = new Map();
      for (const r of rows) {
        const sku = r.item?.item_code || `item ${r.item_id || '?'}`;
        m.set(sku, (m.get(sku) || 0) + (Number(r.quantity) || 0));
      }
      return [...m.entries()].map(([sku, qty]) => ({ sku, qty }));
    }

    /** Fill `d` in place, re-rendering as each piece arrives. */
    async function gather(d) {
      const my = ++gen;
      const alive = () => my === gen && ov && ov.isConnected;
      const totes = [...new Set((d.lines || []).map(l => l.tote).filter(Boolean))];
      if (!totes.length && d.tote) totes.push(d.tote);
      d.toteContents = {};
      for (const t of totes) {
        try { d.toteContents[t] = await toteContents(t); } catch (e) { d.toteContents[t] = null; log('mispick_tote_err', { tote: t, error: e.message }); }
        if (!alive()) return; render();
      }
      try {
        const p = await loadPositions(d.shipNo);
        d.pickJob = p.pickJob; d.positions = p.positions; d.posErr = null;
      } catch (e) { d.posErr = e.message; d.positions = []; log('mispick_positions_err', { error: e.message }); }
      if (!alive()) return; render();
      const ships = [...new Set((d.positions || []).map(p => p.shipNo).filter(s => s && s !== '—'))].slice(0, MAX_SHIPMENTS);
      d.totesByShip = d.totesByShip || {};
      for (const s of ships) {
        if (s === d.shipNo && totes.length) { d.totesByShip[s] = totes; continue; }
        try { d.totesByShip[s] = await totesForShipment(s); } catch (_) { d.totesByShip[s] = null; }
        if (!alive()) return; render();
      }
    }

    // ── UI ───────────────────────────────────────────────────────────────────
    function ensureButton() {
      const menu = document.getElementById('mp-tools-menu');
      if (!menu) return;
      if (!MISPICK_ENABLED) { if (btn) { try { btn.remove(); } catch (_) {} btn = null; } return; }   // 5.3.1 flag
      if (!(btn && btn.isConnected && menu.contains(btn))) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mp-tool-mispick';
        btn.textContent = '⚠ Mispick…';
        btn.title = 'Too many or too few of an item? Check the cart positions, or call a supervisor';
        btn.addEventListener('click', () => open());
        menu.appendChild(btn);
      }
      btn.disabled = !canOpen();
    }
    function canOpen() {
      try {
        return ['PACKING', 'CHOOSE_BOX'].includes(Session.phase) && !!ShipmentCache.shipmentHeader
          && !Workflow.usesItemInitiatedFlow() && !(typeof AB !== 'undefined' && AB.busy);
      } catch (_) { return false; }
    }

    function snapshot() {
      const sh = ShipmentCache.shipmentHeader || {};
      let tote = null;
      try { tote = resolveSourceTote(); } catch (_) {}
      return {
        shipNo: sh.shipment_number || '—', shipId: sh.id || null, tote: tote || ShipmentCache.sourceContainerNo || null,
        desk: Session.packLocationCode || null, user: (() => { try { return currentOperatorName(); } catch (_) { return null; } })(),
        lines: orderLines(), t: Date.now(),
      };
    }

    function open() {
      if (!MISPICK_ENABLED || !canOpen() || ov) return;   // 5.3.1 flag
      data = snapshot();
      log('mispick_open', { shipmentNo: data.shipNo, tote: data.tote });
      show('packer');
    }

    function show(m) {
      mode = m;
      if (!ov) {
        ov = document.createElement('div');
        ov.className = 'mp-mis-overlay';
        ov.setAttribute('role', 'dialog');
        S(ov, { position: 'fixed', inset: '0', 'z-index': '2147483647', background: m === 'packer' ? 'rgba(120,70,0,.6)' : 'rgba(60,0,0,.72)',
          display: 'flex', 'align-items': 'center', 'justify-content': 'center', font: '17px/1.4 system-ui,sans-serif' });
        document.body.appendChild(ov);
        keyH = onKey;
        ['keydown', 'keypress', 'keyup'].forEach(t => window.addEventListener(t, keyH, true));
      }
      ov.style.setProperty('background', m === 'packer' ? 'rgba(120,70,0,.6)' : 'rgba(60,0,0,.72)', 'important');
      render();
      if (m !== 'locked') gather(data).catch(() => {});
    }

    function hide() {
      gen++;
      if (keyH) ['keydown', 'keypress', 'keyup'].forEach(t => window.removeEventListener(t, keyH, true));
      keyH = null;
      try { if (ov) ov.remove(); } catch (_) {}
      ov = null; mode = null; buf = '';
      setTimeout(() => { try { if (R.scanIn && !R.scanIn.disabled) R.scanIn.focus(); } catch (_) {} }, 50);
    }

    /** Locked: every key goes to the supervisor-code buffer. Otherwise only
     *  Tab passes (the panel is mouse-driven; a scan can't answer it). */
    function onKey(ev) {
      if (!ov) return;
      if (mode === 'review' && ev.target && ev.target.classList && ev.target.classList.contains('mp-mis-note')) return;  // supervisor's note box
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (mode !== 'locked' || ev.type !== 'keydown') return;
      if (ev.key === 'Enter') { const code = buf; buf = ''; tryCode(code); return; }
      if (ev.key === 'Backspace') { buf = buf.slice(0, -1); paintBuf(); return; }
      if (ev.key && ev.key.length === 1) { buf += ev.key; if (buf.length > 80) buf = buf.slice(-80); paintBuf(); }
    }
    function paintBuf() {
      const el = ov && ov.querySelector('.mp-mis-code');
      if (el) el.textContent = buf ? '•'.repeat(Math.min(buf.length, 24)) : 'Waiting for a supervisor code…';
    }

    async function tryCode(code) {
      const name = await supervisorFor(code);
      if (!name) {
        log('mispick_bad_code', { len: String(code || '').length });
        try { beep('err'); } catch (_) {}
        const el = ov && ov.querySelector('.mp-mis-code');
        if (el) { el.textContent = '⛔ Not a supervisor code. Still locked.'; S(el, { color: '#b91c1c' }); }
        return false;
      }
      unlockAs(name);
      return true;
    }

    /** After a valid code: the review screen. Still locked (a refresh comes back
     *  here) until Correct error or False error is chosen. */
    function unlockAs(name) {
      const lock = readLock() || {};
      lock.supervisor = name; lock.unlockedAt = Date.now();
      writeLock(lock);   // still locked until an outcome is chosen: a refresh comes back to the review
      data = Object.assign({}, lock, { lines: lock.lines || [] });
      // Lines from the live order are better than the saved copy when it is still loaded.
      if (ShipmentCache.shipmentHeader?.shipment_number === lock.shipNo) data.lines = orderLines();
      log('mispick_supervisor', { shipmentNo: lock.shipNo, supervisor: name, waitedMs: Date.now() - (lock.t || Date.now()) });
      try { beep('ok'); } catch (_) {}
      show('review');
    }

    function callSupervisor() {
      // 5.3.1 — supervisor confirmation off: no desk lock, no code to wait for.
      // Straight to the outcome choice; nothing is written to storage.
      if (!SUPERVISOR_CONFIRM_ENABLED) {
        data = Object.assign({}, data, { supervisor: null, lockedAt: Date.now() });
        log('mispick_review_no_supervisor', { shipmentNo: data.shipNo, tote: data.tote, desk: data.desk, user: data.user });
        EventLog.err(`⚠ Mispick flagged on ${data.shipNo} — choose Correct error or False error.`);
        show('review');
        return;
      }
      const lock = Object.assign({}, data, { lockedAt: Date.now() });
      writeLock(lock);
      log('mispick_lock', { shipmentNo: lock.shipNo, tote: lock.tote, desk: lock.desk, user: lock.user });
      EventLog.err(`⚠ Mispick flagged on ${lock.shipNo} — locked until a supervisor scans.`);
      show('locked');
    }

    function continuePacking() {
      log('mispick_continue', { shipmentNo: data && data.shipNo });
      try { if (typeof PK !== 'undefined') PK.upsert(Object.assign({ shipNo: data.shipNo, mispick: 'checked by packer, carried on' }, data.shipId ? { shipId: data.shipId } : {})); } catch (_) {}
      hide();
    }

    function outcome(kind) {
      const lock = readLock() || data || {};
      const noteEl = ov && ov.querySelector('.mp-mis-note');
      const note = noteEl ? String(noteEl.value || '').trim() : '';
      const who = lock.supervisor || (SUPERVISOR_CONFIRM_ENABLED ? 'supervisor' : 'no supervisor scan');
      const rec = { outcome: kind, supervisor: lock.supervisor || null, shipmentNo: lock.shipNo, tote: lock.tote,
        packer: lock.user, desk: lock.desk, ms: Date.now() - (lock.lockedAt || lock.t || Date.now()), note };
      log('mispick_outcome', rec);
      try { if (typeof PK !== 'undefined') PK.upsert(Object.assign(lock.shipId ? { shipId: lock.shipId } : {}, { shipNo: lock.shipNo,
        mispick: `${kind === 'correct' ? 'CORRECT error' : 'false error'} · ${who}${note ? ` · ${note}` : ''}` })); } catch (_) {}
      clearLock();
      hide();
      if (kind === 'false') {
        EventLog.ok(`Mispick on ${lock.shipNo}: false error (${who}). Carry on packing.`);
        if (ShipmentCache.shipmentHeader?.shipment_number !== lock.shipNo) {
          flashNote(`Mispick cleared (${who}). Scan tote ${lock.tote || ''} again to carry on with ${lock.shipNo}.`, 'warn', 15000);
        }
        return;
      }
      const why = `MISPICK confirmed (${who}): ${lock.user || 'packer'} flagged ${lock.shipNo}${note ? ` (${note})` : ''}`;
      runCorrect(lock, why).catch(() => {});
    }

    /** Correct error → the order goes to Exceptions through Abort order (D3).
     *  After a refresh the order is not loaded: load the tote first. */
    async function runCorrect(lock, why) {
      const loaded = () => ShipmentCache.shipmentHeader?.shipment_number === lock.shipNo && ['PACKING', 'CHOOSE_BOX'].includes(Session.phase);
      if (!loaded() && lock.tote) {
        try { await onLoadTote(lock.tote, { nl8Bypass: true }); } catch (_) {}
      }
      if (!loaded()) {
        log('mispick_correct_manual', { shipmentNo: lock.shipNo });
        try { JT.popup({ tone: 'error', icon: '⚠', title: 'Send it to Exceptions by hand',
          html: `Order <b>${esc5(lock.shipNo)}</b> could not be loaded here to send it to Exceptions. ` +
                `Scan tote <b>${esc5(lock.tote || '')}</b>, then use <b>🛠 Tools → ⛔ Abort order…</b> with the reason: <b>${esc5(why)}</b>`,
          buttons: [{ label: '✓ OK', onClick: () => {} }] }); } catch (_) {}
        return false;
      }
      return AB.run(why);
    }

    function render() {
      if (!ov) return;
      const d = data || {};
      ov.innerHTML = '';
      const box = document.createElement('div');
      box.className = `mp-mis-card mp-mis-${mode}`;
      S(box, { background: '#fff', color: '#111', width: 'min(1100px, 96vw)', 'max-height': '92vh', overflow: 'auto', 'border-radius': '8px',
        padding: '20px 24px', border: `8px solid ${mode === 'packer' ? '#d97706' : '#b91c1c'}`, 'box-shadow': '0 6px 30px rgba(0,0,0,.5)', 'box-sizing': 'border-box' });
      const h = (tag, text, css) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (css) S(e, css); return e; };
      const title = mode === 'locked' ? '🔒 Supervisor review required'
        : mode === 'review' ? `⚠ Mispick review — ${d.shipNo || ''}` : `⚠ Mispick check — ${d.shipNo || ''}`;
      box.appendChild(h('div', title, { 'font-size': '28px', 'font-weight': '800', color: mode === 'packer' ? '#b45309' : '#b91c1c', 'margin-bottom': '6px' }));
      box.appendChild(h('div', `Order ${d.shipNo || '—'} · tote ${d.tote || '—'} · packer ${d.user || '—'} · desk ${d.desk || '—'}`, { color: '#444', 'margin-bottom': '12px' }));

      if (mode === 'locked') {
        box.appendChild(h('div', 'Do not move anything. A supervisor must scan their code to unlock this desk.', { 'font-size': '22px', 'font-weight': '700', 'margin-bottom': '14px' }));
        const code = h('div', 'Waiting for a supervisor code…', { 'font-size': '22px', 'font-family': 'monospace', padding: '14px', border: '3px dashed #b91c1c', 'border-radius': '6px', 'text-align': 'center' });
        code.className = 'mp-mis-code';
        box.appendChild(code);
        box.appendChild(h('div', 'Refreshing the page does not clear this.', { color: '#666', 'margin-top': '10px', 'font-size': '15px' }));
        ov.appendChild(box);
        paintBuf();
        return;
      }

      // This order
      box.appendChild(h('div', 'This order', { 'font-size': '19px', 'font-weight': '800', margin: '6px 0' }));
      const t1 = document.createElement('table');
      S(t1, { width: '100%', 'border-collapse': 'collapse', 'margin-bottom': '12px' });
      t1.innerHTML = '<tr><th align="left">SKU</th><th align="left">Description</th><th>Needed</th><th>Scanned</th><th align="left">Tote</th></tr>';
      for (const l of d.lines || []) {
        const tr = document.createElement('tr');
        const off = l.scanned !== l.required;
        tr.innerHTML = `<td>${esc5(l.sku)}</td><td>${esc5(l.name)}</td><td align="center">${l.required}</td>` +
          `<td align="center" style="${off ? 'color:#b91c1c;font-weight:800' : ''}">${l.scanned}</td><td>${esc5(l.tote || '')}</td>`;
        t1.appendChild(tr);
      }
      box.appendChild(t1);

      // Tote contents now
      const tc = d.toteContents || null;
      box.appendChild(h('div', 'In the tote now', { 'font-size': '19px', 'font-weight': '800', margin: '6px 0' }));
      if (!tc) box.appendChild(h('div', 'Loading…', { color: '#666' }));
      else for (const [tote, rows] of Object.entries(tc)) {
        box.appendChild(h('div', rows == null ? `${tote}: could not be read` :
          `${tote}: ${rows.length ? rows.map(r => `${r.sku} ×${r.qty}`).join(', ') : 'empty'}`, { 'margin-bottom': '4px' }));
      }

      // Cart positions
      box.appendChild(h('div', `Cart positions${d.pickJob ? ` — pick job ${d.pickJob.id}${d.pickJob.name ? ` (${d.pickJob.name})` : ''}` : ''}`, { 'font-size': '19px', 'font-weight': '800', margin: '14px 0 6px' }));
      if (d.posErr) box.appendChild(h('div', `Could not load the cart: ${d.posErr}`, { color: '#b91c1c' }));
      else if (!d.positions) box.appendChild(h('div', 'Loading the cart (this takes a few seconds)…', { color: '#666' }));
      else if (!d.positions.length) box.appendChild(h('div', 'No pick job found for this order.', { color: '#666' }));
      else {
        const t2 = document.createElement('table');
        S(t2, { width: '100%', 'border-collapse': 'collapse' });
        t2.innerHTML = '<tr><th align="left">Position</th><th align="left">Order</th><th align="left">Tote</th><th align="left">Picked</th></tr>';
        for (const p of d.positions) {
          const tr = document.createElement('tr');
          const mine = p.shipNo === d.shipNo;
          const tb = d.totesByShip && d.totesByShip[p.shipNo];
          const toteTxt = tb === undefined ? '…' : tb === null ? '?' : (tb.join(', ') || '—');
          tr.innerHTML = `<td>${p.pos == null ? '—' : p.pos}</td><td>${esc5(p.shipNo)}</td><td>${esc5(toteTxt)}</td>` +
            `<td>${esc5(p.items.map(i => `${i.sku} ×${i.qty}`).join(', '))}</td>`;
          if (mine) S(tr, { background: '#fef3c7', 'font-weight': '700' });
          t2.appendChild(tr);
        }
        box.appendChild(t2);
      }

      const row = h('div', null, { display: 'flex', gap: '14px', 'margin-top': '18px', 'flex-wrap': 'wrap', 'align-items': 'center' });
      const mk = (text, bg, fg, border, cls, fn) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = cls; b.textContent = text;
        S(b, { padding: '14px 18px', 'font-size': '19px', 'font-weight': '800', 'border-radius': '6px', cursor: 'pointer', background: bg, color: fg, border: `2px solid ${border}` });
        b.addEventListener('click', fn);
        return b;
      };
      if (mode === 'packer') {
        row.append(
          mk('▶ Continue packing', '#16a34a', '#fff', '#16a34a', 'mp-mis-continue', continuePacking),
          mk(SUPERVISOR_CONFIRM_ENABLED ? '🔒 Call a supervisor' : '⚠ Report mispick', '#fff', '#b91c1c', '#b91c1c', 'mp-mis-call', callSupervisor));
      } else {
        const note = document.createElement('input');
        note.className = 'mp-mis-note'; note.type = 'text'; note.placeholder = 'Note (optional): what was wrong';
        S(note, { flex: '1 1 260px', 'font-size': '17px', padding: '10px', border: '2px solid #999', 'border-radius': '6px' });
        row.append(note,
          mk('✓ Correct error (send to Exceptions)', '#b91c1c', '#fff', '#b91c1c', 'mp-mis-correct', () => outcome('correct')),
          mk('✗ False error (carry on packing)', '#fff', '#166534', '#16a34a', 'mp-mis-false', () => outcome('false')));
        box.appendChild(h('div', `Unlocked by ${d.supervisor || 'supervisor'}.`, { color: '#444', 'margin-top': '10px' }));
      }
      box.appendChild(row);
      ov.appendChild(box);
    }

    /** Restores the lock (or the review) after a refresh; keeps the Tools button. */
    // 5.3.1 — with Mispick switched off, a lock left in storage (bench testing, or a
    // desk that ran a build with it on) must not lock the desk: drop it and say so.
    function dropStaleLock(when) {
      const stale = readLock();
      if (!stale) return false;
      clearLock();
      log('mispick_lock_ignored', { why: !MISPICK_ENABLED ? 'MISPICK_ENABLED is false' : 'SUPERVISOR_CONFIRM_ENABLED is false', when, shipmentNo: stale.shipNo, review: !!stale.supervisor });
      return true;
    }
    if (!MISPICK_ENABLED || !SUPERVISOR_CONFIRM_ENABLED) dropStaleLock('boot');

    function tick() {
      try {
        ensureButton();
        if (!MISPICK_ENABLED || !SUPERVISOR_CONFIRM_ENABLED) { dropStaleLock('tick'); if (!MISPICK_ENABLED) return; }
        const lock = readLock();
        if (lock && !ov) {
          data = Object.assign({}, lock, { lines: lock.lines || [] });
          show(lock.supervisor ? 'review' : 'locked');
          log('mispick_lock_restored', { shipmentNo: lock.shipNo, review: !!lock.supervisor });
        }
      } catch (_) {}
    }
    setInterval(tick, 400);

    return { open, tick, readLock, clearLock, sha256, supervisorFor, groupPositions, sourceTotes, tryCode, unlockAs,
      callSupervisor, continuePacking, outcome, get mode() { return mode; }, get isOpen() { return !!ov; },
      get locked() { return !!readLock(); }, SUPERVISOR_CODES };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  5.3.0 — DC: shipment last-digit colour
  //
  //  The last character of a shipment number picks its colour (the floor sorts
  //  parcels by it). A letter or anything else: no colour. Painted on the
  //  footer Shipment value, the footer Last shipment button and the title-bar
  //  order badge. The number is always shown too: colour is never the only cue.
  //
  //  DIGIT_COLOURS (D1): 1 = orange and 2 = blue were set by Zaynne; the rest
  //  were chosen on 3 Dec 2026 to be ten clearly different colours (no white or
  //  grey, which read as "no colour" on the footer). Change here only; the
  //  footer legend is drawn from this table. null = no colour.
  // ═════════════════════════════════════════════════════════════════════════════
  const DIGIT_COLOURS = Object.freeze({
    '0': 'black', '1': 'orange', '2': 'blue',  '3': 'green', '4': 'red',
    '5': 'purple', '6': 'yellow', '7': 'pink', '8': 'teal',  '9': 'brown',
  });
  var DC = (() => {
    // Background + text pairs; every text colour is ≥ 4.5:1 on its background.
    const PALETTE = Object.freeze({
      orange: { bg: '#c2410c', fg: '#ffffff', label: 'Orange' },
      blue:   { bg: '#1d4ed8', fg: '#ffffff', label: 'Blue' },
      green:  { bg: '#15803d', fg: '#ffffff', label: 'Green' },
      purple: { bg: '#7e22ce', fg: '#ffffff', label: 'Purple' },
      red:    { bg: '#b91c1c', fg: '#ffffff', label: 'Red' },
      yellow: { bg: '#facc15', fg: '#111827', label: 'Yellow' },
      pink:   { bg: '#db2777', fg: '#ffffff', label: 'Pink' },
      brown:  { bg: '#78350f', fg: '#ffffff', label: 'Brown' },
      grey:   { bg: '#4b5563', fg: '#ffffff', label: 'Grey' },
      black:  { bg: '#111827', fg: '#ffffff', label: 'Black' },
      white:  { bg: '#ffffff', fg: '#111827', label: 'White' },
      teal:   { bg: '#0f766e', fg: '#ffffff', label: 'Teal' },
    });
    const LEGEND_KEY = 'mp_digit_legend_open';
    /** Pure: shipment number → colour name, or null. */
    function colourFor(shipNo) {
      const s = String(shipNo == null ? '' : shipNo).trim();
      if (!s) return null;
      const last = s.slice(-1);
      if (!/^\d$/.test(last)) return null;
      const name = DIGIT_COLOURS[last];
      return name && PALETTE[name] ? name : null;
    }
    function paint(el, shipNo) {
      if (!el) return;
      const name = colourFor(shipNo);
      if (!name) {
        delete el.dataset.digitColour;
        ['background', 'color', 'padding', 'border-radius', 'border'].forEach(p => el.style.removeProperty(p));
        return;
      }
      const c = PALETTE[name];
      el.dataset.digitColour = name;
      el.style.setProperty('background', c.bg, 'important');
      el.style.setProperty('color', c.fg, 'important');
      el.style.setProperty('padding', '1px 8px', 'important');
      el.style.setProperty('border-radius', '4px', 'important');
      if (name === 'white') el.style.setProperty('border', '1px solid #9ca3af', 'important');
    }
    function readOpen() { try { return localStorage.getItem(LEGEND_KEY) === '1'; } catch (_) { return false; } }
    function saveOpen(v) { try { localStorage.setItem(LEGEND_KEY, v ? '1' : '0'); } catch (_) {} }
    /** Footer: "Colours ▴" toggle + a 0–9 swatch row (collapsed by default). */
    function attach(slot) {
      if (!slot || slot.dataset.dcReady) return;
      slot.dataset.dcReady = '1';
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'mp-dc-btn'; btn.textContent = 'Colours';
      btn.title = 'What each last digit of a shipment number means';
      const row = document.createElement('span');
      row.className = 'mp-dc-row';
      for (const d of '0123456789') {
        const name = DIGIT_COLOURS[d];
        const sw = document.createElement('span');
        sw.className = 'mp-dc-sw';
        sw.textContent = d;
        sw.title = name && PALETTE[name] ? `Ends in ${d}: ${PALETTE[name].label}` : `Ends in ${d}: no colour`;
        if (name && PALETTE[name]) { sw.style.background = PALETTE[name].bg; sw.style.color = PALETTE[name].fg; }
        row.append(sw);
      }
      const set = open => { row.style.display = open ? 'inline-flex' : 'none'; btn.classList.toggle('open', open); btn.textContent = open ? 'Colours ◂' : 'Colours ▸'; };
      btn.addEventListener('click', e => { e.stopPropagation(); const v = row.style.display === 'none'; set(v); saveOpen(v); });
      slot.append(btn, row);
      set(readOpen());
    }
    return { colourFor, paint, attach, PALETTE };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  5.3.0 — LS: footer "Last shipment" (the order this desk finished last)
  //
  //  Snapshotted from ShipmentCache the moment FIN starts (last unit scanned or
  //  the box closed), before the cache is cleared for the next order. FIN then
  //  patches tracking and the outcome. One record per desk, in localStorage
  //  (mp_last_shipment_v1), so it survives a refresh. SIBP is not snapshotted
  //  (FIN does not track SIBP orders either).
  //  Not the title-bar order list (PK): that lists every order; this is the
  //  line-by-line breakdown of the last one.
  // ═════════════════════════════════════════════════════════════════════════════
  var LS = (() => {
    const KEY = 'mp_last_shipment_v1';
    const log = (e, d) => { try { if (typeof __NL !== 'undefined' && __NL) __NL.event(e, d); } catch (_) {} };
    let btn = null, pop = null;
    function get() { try { const o = JSON.parse(localStorage.getItem(KEY) || 'null'); return o && o.shipNo ? o : null; } catch (_) { return null; } }
    function save(o) { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch (_) {} paintBtn(); if (pop) render(); }

    /** Pure: the record for the order in the cache now. */
    function build(source) {
      const sh = ShipmentCache.shipmentHeader || {};
      const lines = ShipmentCache.allItems.filter(t => !t.child?._localOnly).map(t => ({
        sku: t.sku, name: t.name, required: Number(t.required) || 0, packed: Number(t.scanned) || 0,
      }));
      const box = Session.outboundContainer && !Session.outboundContainer._nl7Placeholder ? Session.outboundContainer : null;
      const carton = Session.confirmedCartonType || Session.containerType || null;
      return {
        shipNo: sh.shipment_number || null, shipId: sh.id || null,
        orderRef: sh.customer_order_reference || sh.order_number || sh.customer_code || null,
        client: sh.company?.company_code || sh.company_code || null,
        t: Date.now(), packMs: null, source: source || null,
        boxes: box ? [{ no: box.container_no || null, carton: carton ? (carton.name || carton.description || carton.code || null) : null }] : [],
        pieces: Session._piecesThisShipment || 1,
        lines, tracking: null, status: 'finishing', err: null,
      };
    }
    function snapshot(source) {
      try { if (Workflow.usesItemInitiatedFlow()) return; } catch (_) {}
      const rec = build(source);
      if (!rec.shipNo) return;
      const cur = get();
      if (cur && cur.shipNo === rec.shipNo) {            // FIN.begin runs more than once: fill gaps only
        if (!cur.boxes.length && rec.boxes.length) cur.boxes = rec.boxes;
        cur.lines = rec.lines.length ? rec.lines : cur.lines;
        save(cur); return;
      }
      log('ls_snapshot', { shipmentNo: rec.shipNo, lines: rec.lines.length });
      save(rec);
    }
    /** FIN progress: tracking, outcome, pack time. */
    function fromJob(job, status) {
      const cur = get();
      if (!job || !cur || cur.shipNo !== job.shipNo) return;
      if (job.tracking) cur.tracking = job.tracking;
      if (job.box && job.box !== '—' && !cur.boxes.some(b => b.no === job.box)) cur.boxes.push({ no: job.box, carton: null });
      if (status) cur.status = status;
      if (status === 'error') cur.err = job.err || 'error';
      if (job.ms) cur.packMs = job.ms;
      save(cur);
    }

    function attach(slot) {
      if (!slot || slot.dataset.lsReady) return;
      slot.dataset.lsReady = '1';
      btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'mp-ls-btn'; btn.id = 'mp-ls-btn';
      btn.title = 'The last shipment you packed here: what went in it';
      btn.addEventListener('click', e => { e.stopPropagation(); pop ? close() : open(); });
      slot.append(btn);
      paintBtn();
      document.addEventListener('click', e => { if (pop && !pop.contains(e.target) && e.target !== btn) close(); });
      document.addEventListener('keydown', e => { if (pop && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }, true);
    }
    function paintBtn() {
      if (!btn) return;
      const r = get();
      btn.innerHTML = '';
      btn.append(document.createTextNode('Last shipment '));
      const no = document.createElement('strong');
      no.className = 'mp-ls-no';
      no.textContent = r ? r.shipNo : '—';
      btn.append(no, document.createTextNode(pop ? ' ▾' : ' ▴'));
      try { DC.paint(no, r ? r.shipNo : null); } catch (_) {}
      btn.disabled = !r;
    }
    function open() {
      if (!get()) return;
      pop = document.createElement('div');
      pop.className = 'mp-ls-pop';
      pop.setAttribute('role', 'dialog');
      const host = (R.win || document.body);
      host.appendChild(pop);
      render();
      paintBtn();
      log('ls_open', { shipmentNo: (get() || {}).shipNo });
    }
    function close() {
      try { if (pop) pop.remove(); } catch (_) {}
      pop = null;
      paintBtn();
      setTimeout(() => { try { if (R.scanIn && !R.scanIn.disabled) R.scanIn.focus(); else if (R.toteIn && !R.toteIn.disabled) R.toteIn.focus(); } catch (_) {} }, 30);
    }
    const hhmm = t => { try { return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; } };
    const dur = ms => { if (!ms) return '—'; const s = Math.round(ms / 1000); return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`; };
    const STATUS_TXT = { finishing: 'finishing…', done: '✓ done', error: '✗ error' };
    function render() {
      if (!pop) return;
      const r = get();
      if (!r) { close(); return; }
      const units = r.lines.reduce((s, l) => s + l.packed, 0);
      pop.innerHTML =
        `<div class="mp-ls-head"><strong class="mp-ls-pno">${esc5(r.shipNo)}</strong>` +
          `<span class="mp-ls-st mp-ls-st-${esc5(r.status || '')}">${esc5(STATUS_TXT[r.status] || r.status || '')}</span>` +
          `<button type="button" class="mp-ls-x" title="Close">×</button></div>` +
        `<div class="mp-ls-meta">` +
          (r.orderRef ? `Order <b>${esc5(r.orderRef)}</b> · ` : '') +
          (r.client ? `${esc5(r.client)} · ` : '') +
          `finished ${esc5(hhmm(r.t))} · pack time ${esc5(dur(r.packMs))} · ${units} unit${units === 1 ? '' : 's'}</div>` +
        `<div class="mp-ls-meta">Box${r.boxes.length === 1 ? '' : 'es'}: ${r.boxes.length ? r.boxes.map(b => `<b>${esc5(b.no || '—')}</b>${b.carton ? ` (${esc5(b.carton)})` : ''}`).join(', ') : '—'}` +
          ` · Tracking: ${r.tracking ? `<b>${esc5(r.tracking)}</b>` : (r.status === 'error' ? '—' : 'waiting…')}</div>` +
        (r.err ? `<div class="mp-ls-err">${esc5(r.err)}</div>` : '') +
        `<table class="mp-ls-tbl"><tr><th>SKU</th><th>Description</th><th>Qty</th></tr>` +
        r.lines.map(l => `<tr><td>${esc5(l.sku)}</td><td>${esc5(l.name)}</td>` +
          `<td class="${l.packed !== l.required ? 'mp-ls-off' : ''}">${l.packed}${l.packed !== l.required ? ` of ${l.required}` : ''}</td></tr>`).join('') +
        `</table>`;
      pop.querySelector('.mp-ls-x').addEventListener('click', e => { e.stopPropagation(); close(); });
      try { DC.paint(pop.querySelector('.mp-ls-pno'), r.shipNo); } catch (_) {}
    }
    return { get, build, snapshot, fromJob, attach, open, close, paintBtn, get isOpen() { return !!pop; } };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  nl.9 FIN — "finishing order" card (every profile except SIBP).
  //
  //  Live 3.9.2 shows the blurred "Finalising…" overlay only while the moves
  //  drain and the box closes (~2.5 s). The label (create-consignment-pieces,
  //  then set-carrier-piece-no, 4–20 s) runs after that with nothing on screen,
  //  and on MIBP the next order loads straight away with 0 scanned. On 17 Nov
  //  that left Jordan unsure whether the last order's items had been scanned
  //  at all. Confusion should never be allowed.
  //
  //  From the moment the last unit is scanned until the label chain finishes,
  //  a large card at the top of the item list shows, for THAT order:
  //    ✓ all N units scanned · box closed · label created · tracking number
  //  with a spinning wheel and a running seconds counter while anything is
  //  still working. Green when done; red if a step fails (the existing error
  //  banner / hand-off still runs). It stays up, green, while the next order
  //  is packed, so "did I scan the last one?" always has an answer on screen.
  //  The blurred overlay also shows the current step and seconds.
  //
  //  18 Nov (PrintNode export vs NetLog, WPD-09): C7 hands the label to
  //  PrintNode at the END of create-consignment-pieces. So the card goes green
  //  ("label sent to printer") at that point; set-carrier-piece-no only fills
  //  in the tracking number afterwards and never holds the card amber.
  //  Ticks come from the recorded C7 replies; RED comes only from the script's
  //  own outcome (close catch / consign-chain failure), so the close "soft
  //  error" and the empty-parcel auto-retry no longer show a false red.
  // ═════════════════════════════════════════════════════════════════════════════
  const FIN = (() => {
    const NL  = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (event, data) => { try { if (NL) NL.event(event, data); } catch (_) {} };
    const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    const SLOW_MS = 20000;
    let job = null;
    let card = null;
    let timer = null;

    const STEP_TXT = {
      close: ['Closing box…', 'Box closed'],
      label: ['Creating label…', 'Label sent to printer'],
      track: ['Getting tracking number…', 'Tracking number'],
    };

    function ensureCard() {
      // 5.1.0 — never shown: kept off the page, only the overlay text uses it.
      if (card) return card;
      card = document.createElement('div');
      card.className = 'mp-nl9-fin';
      card.addEventListener('click', (e) => { if (e.target && e.target.closest && e.target.closest('.mp-nl9-fin-x')) dismiss(); });
      S(card, { margin: '8px 10px 6px', padding: '12px 16px', 'border-radius': '8px', border: '3px solid #d97706',
        background: '#fffbeb', color: '#111', font: '17px/1.4 system-ui,sans-serif', display: 'none' });
      return card;
    }

    function begin(source) {
      try { if (typeof PT !== 'undefined') PT.packed(ShipmentCache.shipmentHeader?.shipment_number || null); } catch (_) {}
      try { BO.arm(); } catch (_) {}            // 5.3.0 — between-orders guard
      try { LS.snapshot(source); } catch (_) {} // 5.3.0 — footer "Last shipment"
      try {
        if (Workflow.isSIBP()) return;
        const sh = ShipmentCache.shipmentHeader || {};
        if (job && job.shipId === sh.id && !job.done) {          // already tracking this order: fill gaps only
          if (!job.boxId && Session.outboundContainer?.id && !Session.outboundContainer._nl7Placeholder) {
            job.boxId = Session.outboundContainer.id; job.box = Session.outboundContainer.container_no || job.box;
          }
          if (!job.consId) job.consId = sh.consignment_id || Session.outboundContainer?.consignment_id || null;
          return;
        }
        const units = ShipmentCache.total;
        job = {
          shipId: sh.id || null, shipNo: sh.shipment_number || '—', units,
          box: Session.outboundContainer?.container_no || '—',
          boxId: Session.outboundContainer && !Session.outboundContainer._nl7Placeholder ? Session.outboundContainer.id || null : null,
          boxes: Session._piecesThisShipment || 1,
          consId: sh.consignment_id || Session.outboundContainer?.consignment_id || null,
          consign: !!(Workflow.continueToConsigning() && Workflow.consigningProfileId()),
          t0: Date.now(), stepT0: Date.now(), state: { close: 'run', label: 'wait', track: 'wait' },
          tracking: '', err: '', done: false, source,
        };
        if (!job.consign) { delete job.state.label; delete job.state.track; }
        log('nl9_fin_begin', { shipmentNo: job.shipNo, units, box: job.box, source });
        try { if (typeof PK !== 'undefined') PK.note(job, 'finishing'); } catch (_) {}
        if (!timer) timer = setInterval(render, 100);   // keeps running: also flips the heading to "Last order" when the next one loads
        render();
      } catch (_) {}
    }

    // 5.1.0-test.6 — the packer can clear a finished (green or red) card.
    function dismiss() {
      if (!job || !job.done) return;
      log('nl9_fin_dismiss', { shipmentNo: job.shipNo, error: Object.values(job.state).includes('err') ? job.err : null });
      job = null;
      if (card) { card.__html = ''; card.innerHTML = ''; card.style.setProperty('display', 'none', 'important'); }
      try { if (R.scanIn && !R.scanIn.disabled) R.scanIn.focus(); } catch (_) {}
    }

    function current() {
      if (!job) return null;
      for (const k of Object.keys(job.state)) if (job.state[k] === 'run') return k;
      return null;
    }

    function stepDone(k) {
      if (!job || job.state[k] === 'ok') return;
      job.state[k] = 'ok';
      const keys = Object.keys(job.state);
      const nxt = keys[keys.indexOf(k) + 1];
      if (nxt && job.state[nxt] === 'wait') { job.state[nxt] = 'run'; job.stepT0 = Date.now(); }
      const need = keys.filter(x => x !== 'track');           // tracking is bookkeeping, not the packer's wait
      if (!job.done && need.every(x => job.state[x] === 'ok')) finish();
      if (k === 'track') {
        log('nl9_fin_tracking', { shipmentNo: job.shipNo, ms: Date.now() - job.t0, tracking: job.tracking || null });
        try { if (typeof PK !== 'undefined') PK.note(job); } catch (_) {}
        try { LS.fromJob(job); } catch (_) {}   // 5.3.0
      }
      render();
    }

    function fail(k, msg) {
      if (!job) return;
      job.state[k] = 'err';
      job.err = msg || 'C7 returned an error';
      job.done = true;
      job.ms = job.ms || Date.now() - job.t0;
      log('nl9_fin_fail', { shipmentNo: job.shipNo, step: k, msg: job.err, ms: Date.now() - job.t0 });
      try { EventLog.err(`✗ ${job.shipNo}: ${STEP_TXT[k] ? STEP_TXT[k][0].replace('…', '') : k} failed: ${job.err}`); } catch (_) {}
      try { if (typeof PK !== 'undefined') PK.note(job, 'error'); } catch (_) {}
      try { LS.fromJob(job, 'error'); } catch (_) {}   // 5.3.0
      render();
    }

    function finish() {
      job.done = true;
      job.ms = Date.now() - job.t0;
      log('nl9_fin_done', { shipmentNo: job.shipNo, ms: job.ms, tracking: job.tracking || null });
      try { if (typeof PK !== 'undefined') PK.note(job, 'done'); } catch (_) {}
      try { LS.fromJob(job, 'done'); } catch (_) {}   // 5.3.0
    }

    function parse(txt) { try { return typeof txt === 'string' ? JSON.parse(txt) : txt; } catch (_) { return null; } }
    const errText = rec => {
      const b = parse(rec.res_body);
      return (b && (b.message || (b.data && b.data.message))) || `HTTP ${rec.status}`;
    };

    if (NL && NL.onCall) NL.onCall(rec => {
      if (!job || !rec || !rec.route) return;
      if (Object.values(job.state).includes('err')) return;
      const p = rec.params || {};
      const ok = rec.ok !== false && Number(rec.status) < 400;
      const recShip = (rec.ctx_start && rec.ctx_start.shipmentHeaderId) || null;
      if (rec.route === 'shipment/shipment-container/close-to-container'
          && (job.boxId ? Number(p.container_id) === Number(job.boxId) : (recShip && recShip === job.shipId))) {
        if (!ok) return;   // a refused close is reported by the script (failFromScript); a soft error carries on to the label
        const b = parse(rec.res_body);
        if (b && b.container_no) job.box = b.container_no;
        if (b && b.consignment_id && !job.consId) job.consId = b.consignment_id;
        stepDone('close');
      } else if (rec.route === 'shipment/shipment-container/create-consignment-pieces' && job.state.label
                 && (!job.consId || String(p.consignment_id) === String(job.consId))) {
        if (!ok) return;   // may be the empty-parcel case the script retries by itself; red only if the script gives up
        if (job.state.close !== 'ok') stepDone('close');
        stepDone('label');
      } else if (rec.route === 'shipment/consignment-piece/set-carrier-piece-no' && job.state.track
                 && (!job.consId || String(p.consignment_id) === String(job.consId))) {
        if (!ok) return;
        const b = parse(rec.res_body);
        const arr = Array.isArray(b) ? b : (b && Array.isArray(b.data) ? b.data : []);
        job.tracking = arr.map(x => x && (x.tracking_number || x.carrier_piece_number)).filter(Boolean).join(', ');
        stepDone('track');
      }
    });

    function render() {
      try {
        const c = ensureCard();
        if (!c || !job) return;
        const now = Date.now();
        const secs = ((job.done ? (job.ms || now - job.t0) : now - job.t0) / 1000).toFixed(1);
        const cur = current();
        const slow = !job.done && cur && now - job.stepT0 > SLOW_MS;
        const err = Object.values(job.state).includes('err');
        const tone = err ? { b: '#b91c1c', bg: '#fef2f2', h: '#b91c1c' }
          : job.done ? { b: '#16a34a', bg: '#f0fdf4', h: '#166534' }
          : { b: '#d97706', bg: '#fffbeb', h: '#92400e' };
        S(c, { display: 'block', 'border-color': tone.b, background: tone.bg });
        c.dataset.state = err ? 'error' : job.done ? 'done' : 'working';

        const curId = ShipmentCache.shipmentHeader?.id || null;
        const last = curId && curId !== job.shipId ? 'Last order ' : '';
        const head = err ? `✗ ${last}${job.shipNo}: PROBLEM. Follow the error message`
          : job.done ? `✓ ${last}${job.shipNo} DONE`
          : `${last}${job.shipNo}: finishing…`;
        const into = job.boxes > 1 ? `${job.boxes} boxes (last: ${job.box})` : job.box;
        const rows = [`<div class="mp-nl9-fin-row">✓ All ${plural(job.units, 'unit')} scanned into ${esc(into)}</div>`];
        for (const k of Object.keys(job.state)) {
          const st = job.state[k];
          const [runTxt, okTxt] = STEP_TXT[k];
          const label = k === 'track' && st === 'ok' ? `${okTxt}: ${job.tracking || 'assigned'}` : st === 'ok' ? okTxt : runTxt;
          const quiet = k === 'track' && job.done && st === 'run';   // label is out; tracking fills in by itself
          const ico = st === 'ok' ? '✓' : st === 'err' ? '✗' : quiet ? '…' : st === 'run' ? '<span class="mp-nl9-fin-wheel"></span>' : '○';
          const col = st === 'ok' ? '#166534' : st === 'err' ? '#b91c1c' : quiet ? '#6b7280' : st === 'run' ? '#111' : '#9ca3af';
          rows.push(`<div class="mp-nl9-fin-row" style="color:${col}">${ico} ${esc(label)}${st === 'err' ? `: ${esc(job.err)}` : ''}</div>`);
        }
        const wheel = !job.done ? '<span class="mp-nl9-fin-wheel big"></span>' : '';
        const html =
          `<div style="display:flex;align-items:center;gap:12px;font-size:21px;font-weight:800;color:${tone.h}">${wheel}<span class="mp-nl9-fin-head">${esc(head)}</span>` +
          `<span class="mp-nl9-fin-secs" style="margin-left:auto;font-variant-numeric:tabular-nums">${secs} s</span>` +
          (job.done ? `<button type="button" class="mp-nl9-fin-x" title="Clear this message" aria-label="Clear this message">✕</button>` : '') + `</div>` +
          `<div style="display:grid;grid-template-columns:1fr 1fr;gap:2px 18px;margin-top:6px;font-weight:600">${rows.join('')}</div>` +
          (slow ? `<div class="mp-nl9-fin-slow" style="margin-top:6px;color:#92400e;font-weight:700">C7 is slow, still working. Everything is scanned: do not rescan.</div>` : '');
        if (html === c.__html) return;   // nothing changed since the last tick
        c.__html = html;
        c.innerHTML = html;
        c.querySelectorAll('.mp-nl9-fin-wheel').forEach(w => S(w, {
          display: 'inline-block', width: w.classList.contains('big') ? '24px' : '14px', height: w.classList.contains('big') ? '24px' : '14px',
          border: '3px solid #fcd34d', 'border-top-color': '#b45309', 'border-radius': '50%', animation: 'mpSpin .75s linear infinite',
          'vertical-align': 'middle' }));

        // The blurred overlay shows the same step and seconds.
        if (R.win && R.win.classList.contains('finalising') && cur) {
          const t = R.win.querySelector('#mp-finalise-text');
          if (t) t.textContent = `✓ All ${plural(job.units, 'unit')} scanned · ${STEP_TXT[cur][0]} ${secs} s`;
        }
      } catch (_) {}
    }

    function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])); }

    // Called from the script's own failure paths, for the order that was closing.
    function failFromScript(stage, err, shipId) {
      try {
        if (!job || (shipId && job.shipId && shipId !== job.shipId)) return;
        const k = stage === 'close' ? 'close'
          : (job.state.label && job.state.label !== 'ok') ? 'label'
          : job.state.track ? 'track' : 'close';
        fail(k, String((err && (err.message || (err._body && err._body.message))) || err || 'error'));
      } catch (_) {}
    }

    return { begin, failFromScript, dismiss, get job() { return job; } };
  })();


  // ═════════════════════════════════════════════════════════════════════════════
  //  v5.0.0 (25 Nov 2026) — WPD-08 incidents SBDC#71868 and SBDC#71921
  //  `var` on purpose: apiGet/closeUI/onFullReset reference these by name and
  //  must see `undefined`, not a TDZ error, if called before this runs.
  // ═════════════════════════════════════════════════════════════════════════════

  // ── JR: take an unassigned pack job back for this packer ──────────────────────
  var JR = (() => {
    const log = (e, d) => { try { if (typeof __NL !== 'undefined' && __NL) __NL.event(e, d); } catch (_) {} };
    const RE = /already unassigned/i;
    const tries = new Map();          // shipmentNo -> attempts
    const released = new Map();       // 5.1.0: job id -> time the packer unassigned it on purpose
    const RELEASE_MS = 30 * 60 * 1000;
    let inflight = null;
    function release(jobId) { if (jobId) released.set(Number(jobId), Date.now()); }
    function wasReleased(jobId) {
      const t = released.get(Number(jobId));
      return !!t && Date.now() - t < RELEASE_MS;
    }
    function matches(path, body) {
      return /move-into-container-v2|close-to-container/.test(String(path || '')) && RE.test(String((body && body.message) || ''));
    }
    function reclaim(why) {
      if (inflight) return inflight;  // several moves fail at once: one reclaim for all of them
      const sh = ShipmentCache.shipmentHeader || {};
      const shipNo = sh.shipment_number || null;
      const me = currentOperatorWmsId();
      if (!shipNo || !me) { log('v5_reclaim_skip', { why, shipmentNo: shipNo, me: me || null }); return Promise.resolve(false); }
      const n = tries.get(shipNo) || 0;
      if (n >= 2) { log('v5_reclaim_gaveup', { why, shipmentNo: shipNo }); return Promise.resolve(false); }
      tries.set(shipNo, n + 1);
      inflight = (async () => {
        try {
          const data = await apiGet(
            `job/job&expand=job_type&per-page=50&page=1` +
            `&fields=id,job_type_id,user_id,job_no,created_at,job_type.name` +
            `&close=1&reference_number=${encodeURIComponent(shipNo)}`, true);
          const rows = (Array.isArray(data) ? data : (data?.items || []))
            .filter(j => j && jobBelongsToShipment(j, shipNo) && /pack/i.test(String(j.job_type?.name || '')));
          if (rows.some(j => Number(j.user_id) === me)) { log('v5_reclaim_mine', { why, shipmentNo: shipNo }); return true; }
          const free = rows.filter(j => j.user_id == null)
            .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0))[0];
          if (!free) { log('v5_reclaim_none', { why, shipmentNo: shipNo, owners: rows.map(j => j.user_id) }); return false; }
          if (wasReleased(free.id)) { log('v5_reclaim_released', { why, shipmentNo: shipNo, job: free.id }); return false; }
          await assignJobToUser(free.id, me);
          try { _currentJobId = free.id; } catch (_) {}
          log('v5_reclaim_ok', { why, shipmentNo: shipNo, job: free.id });
          EventLog.ok(`${shipNo}: the job had been unassigned in C7 — taken back, carrying on.`);
          return true;
        } catch (e) {
          log('v5_reclaim_err', { why, shipmentNo: shipNo, error: e.message });
          return false;
        } finally {
          setTimeout(() => { inflight = null; }, 0);
        }
      })();
      return inflight;
    }
    return { matches, reclaim, release, wasReleased };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  v5.2.0 — JT: what to do when a tote scan does not load
  //
  //  Three get-pack-container failures used to end in a red "Load error" with
  //  nothing the operator could act on:
  //
  //   1. "Shipment not ready for packing" → a neutral popup: put the tote and
  //      its contents on the bookshelf. Nothing is assigned; if Canary7 left a
  //      packing job for this tote on this operator it is quietly unassigned.
  //      "Moved to bookshelf" puts the screen back to scan-a-tote.
  //   2. The tote's packing job belongs to another user → unassign it from them
  //      and assign it to this operator, ONCE per job id (remembered 24 h in
  //      localStorage, so two stations can never tug-of-war over it), then load
  //      the tote again as if it had never been assigned.
  //   3. The tote holds open packing jobs this profile cannot pack ("Job does
  //      not exist for this container") → popup naming the profile and the job
  //      type. A tote with two job types: the one this profile can't pack is
  //      flagged at load, and the popup comes up once the last shipment of the
  //      packable type is closed.
  //
  //  Confirmed read-only against warehouse 10 on 1 Dec 2026:
  //   - configuration/shipment-packing-profile&expand=jobTypes → the job types
  //     each profile packs, e.g. Default Packing Profile (7) = 66,124,125,126,127.
  //   - job/job&close=1&container_number=X binds (a made-up tote returns 0 rows).
  //     expand=job_type gives job_type.job_class_id (4 = packing); expand=user
  //     gives user.name.
  //  The exact wording Canary7 uses for "assigned to another user" was never
  //  captured, so case 2 is decided from the job's user_id, not the message.
  // ═════════════════════════════════════════════════════════════════════════════
  var JT = (() => {
    const log = (e, d) => { try { if (typeof __NL !== 'undefined' && __NL) __NL.event(e, d); } catch (_) {} };
    const NOT_READY_RE = /not ready for pack/i;
    const NO_JOB_RE = /does not exist|no job/i;
    const TAKEN_KEY = 'mp_jt_taken_v1';
    const TAKEN_MS = 24 * 60 * 60 * 1000;
    const RETRY = Object.freeze({ jtRetry: true });
    const pending = new Map();   // tote -> true: holds job types this profile can't pack
    let open = null;             // { ov, keys } while a JT popup is on screen
    let lastTakeNote = null;

    // ── once-per-job memory for case 2 ───────────────────────────────────────
    function readTaken() {
      try {
        const o = JSON.parse(localStorage.getItem(TAKEN_KEY) || '{}') || {};
        const now = Date.now(); const out = {};
        for (const [k, t] of Object.entries(o)) if (now - Number(t) < TAKEN_MS) out[k] = Number(t);
        return out;
      } catch (_) { return {}; }
    }
    function wasTaken(jobId) { return !!readTaken()[String(jobId)]; }
    function markTaken(jobId) {
      try { const o = readTaken(); o[String(jobId)] = Date.now(); localStorage.setItem(TAKEN_KEY, JSON.stringify(o)); } catch (_) {}
    }

    // ── job / profile helpers ────────────────────────────────────────────────
    function isPackJob(j) {
      const t = j && j.job_type;
      if (!t) return false;
      if (t.job_class_id != null) return Number(t.job_class_id) === 4;
      return /pack/i.test(String(t.name || ''));
    }
    function typeName(j) { return String((j && j.job_type && j.job_type.name) || `job type ${j && j.job_type_id}`).trim(); }
    function ownerName(j) { return String((j && j.user && (j.user.name || j.user.username)) || `user ${j && j.user_id}`).trim(); }
    function profileTypeIds(profile) {
      const a = profile && profile.jobTypes;
      return Array.isArray(a) ? a.map(t => Number(t && t.id)).filter(Boolean) : null;
    }
    /** true / false, or null when the profile's job types were not loaded. */
    function canPack(profile, typeId) {
      const ids = profileTypeIds(profile);
      return ids ? ids.includes(Number(typeId)) : null;
    }
    function distinctTypes(jobs) {
      const m = new Map();
      for (const j of jobs) {
        const id = Number(j.job_type_id);
        if (!m.has(id)) m.set(id, { id, name: typeName(j) });
      }
      return [...m.values()];
    }
    function isNotReady(err) { return NOT_READY_RE.test(String((err && err.message) || err || '')); }

    async function totePackJobs(containerNo) {
      const data = await apiGet(
        `job/job&expand=job_type,user&per-page=50&page=1` +
        `&fields=id,job_type_id,user_id,job_no,created_at,job_type,user` +
        `&close=1&container_number=${encodeURIComponent(containerNo)}`);
      const rows = Array.isArray(data) ? data : (data?.items || []);
      return rows.filter(isPackJob);
    }

    /**
     * Pure. What a get-pack-container failure means, given the tote's open jobs.
     *   { kind: 'not_ready' }            case 1
     *   { kind: 'take', job }            case 2, first time for this job
     *   { kind: 'taken_before', job }    case 2, already taken once — leave it
     *   { kind: 'wrong_profile', types } case 3
     *   { kind: 'wrong_profile_other_user', types, job }  case 3 + the job is on someone else (5.3.0)
     *   { kind: 'none' }                 none of these: the old error path
     */
    function decide({ message, jobs = [], profile = null, me = null, taken = () => false }) {
      const msg = String(message || '');
      if (NOT_READY_RE.test(msg)) return { kind: 'not_ready' };
      const pack = (jobs || []).filter(isPackJob);
      if (!pack.length) return { kind: 'none' };
      const packable = pack.filter(j => canPack(profile, j.job_type_id) !== false);
      if (!packable.length) {
        // 5.3.0 — wrong profile AND the job sits on another packer: release it
        // from them (never take it: this packer can't pack it), then say so.
        const held = pack
          .filter(j => j.user_id != null && Number(j.user_id) !== Number(me))
          .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
        if (me && held.length) return { kind: 'wrong_profile_other_user', types: distinctTypes(pack), job: held[0] };
        return { kind: 'wrong_profile', types: distinctTypes(pack) };
      }
      // A packable job held by someone else. Never an unowned one or one of
      // ours: those are not what stopped the load.
      const others = packable
        .filter(j => j.user_id != null && Number(j.user_id) !== Number(me))
        .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0));
      if (me && others.length) {
        const fresh = others.find(j => !taken(j.id));
        return fresh ? { kind: 'take', job: fresh } : { kind: 'taken_before', job: others[0] };
      }
      // Profile job types unknown (the expand failed) and C7 says "no job" while
      // packing jobs exist: the profile is the likeliest cause, so say that.
      if (profileTypeIds(profile) === null && NO_JOB_RE.test(msg)) return { kind: 'wrong_profile', types: distinctTypes(pack) };
      return { kind: 'none' };
    }

    // ── popup ────────────────────────────────────────────────────────────────
    function closePopup() {
      if (!open) return;
      try { document.removeEventListener('keydown', open.keys, true); } catch (_) {}
      try { open.ov.remove(); } catch (_) {}
      open = null;
    }

    /** Mouse only: every key is swallowed while it is up, so a scanner's Enter
     *  can neither dismiss it nor land a tote number behind it. */
    function popup({ tone = 'neutral', icon, title, html, buttons }) {
      closePopup();
      const colour = tone === 'error' ? '#b91c1c' : '#475569';
      const ov = document.createElement('div');
      ov.className = 'mp-jt-overlay';
      ov.setAttribute('role', 'dialog');
      Object.assign(ov.style, { position: 'fixed', inset: '0', background: 'rgba(15,23,42,.55)', zIndex: '2147483600',
        display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'system-ui,sans-serif' });
      const card = document.createElement('div');
      card.className = `mp-jt-card mp-jt-${tone}`;
      Object.assign(card.style, { background: tone === 'error' ? '#fff' : '#f8fafc', border: `5px solid ${colour}`,
        borderRadius: '12px', padding: '26px 30px', maxWidth: '640px', width: 'calc(100% - 32px)', color: '#1e293b',
        boxShadow: '0 24px 60px rgba(0,0,0,.35)' });
      card.innerHTML =
        `<div style="font-size:44px;line-height:1;margin-bottom:10px;text-align:center">${icon}</div>` +
        `<div class="mp-jt-title" style="font-size:26px;font-weight:800;color:${colour};margin-bottom:12px;text-align:center">${esc5(title)}</div>` +
        `<div class="mp-jt-body" style="font-size:19px;line-height:1.45">${html}</div>`;
      const row = document.createElement('div');
      Object.assign(row.style, { display: 'flex', gap: '12px', marginTop: '20px', flexWrap: 'wrap' });
      buttons.forEach((b, i) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `mp-jt-btn mp-jt-btn-${i}`;
        btn.textContent = b.label;
        Object.assign(btn.style, { flex: '1 1 200px', padding: '16px 18px', fontSize: '20px', fontWeight: '800', borderRadius: '6px',
          cursor: 'pointer', border: `2px solid ${colour}`, background: i === 0 ? colour : '#fff', color: i === 0 ? '#fff' : colour });
        btn.addEventListener('click', () => { closePopup(); try { b.onClick && b.onClick(); } catch (e) { log('jt_btn_err', { error: e.message }); } });
        row.append(btn);
      });
      card.append(row);
      ov.append(card);
      const keys = ev => { if (ev.key === 'Tab') return; ev.preventDefault(); ev.stopPropagation(); };
      document.addEventListener('keydown', keys, true);
      document.body.appendChild(ov);
      open = { ov, keys };
      return ov;
    }

    /** Back to the neutral scan-a-tote state. No error, nothing assigned. */
    function backToScan(note) {
      try {
        _currentJobId = null;
        if (R.unassignBtn) {
          R.unassignBtn.disabled = true;
          R.unassignBtn.classList.remove('mp-unassign-alert');
          R.unassignBtn.title = 'No job loaded — scan a tote first';
          R.unassignBtn.textContent = '⛔ Unassign Job';
        }
        clearRetainedToteNumber();
        if (R.toteIn) R.toteIn.value = '';
        renderItems('');
        if (R.toteBtn) R.toteBtn.disabled = false;
        if (R.profSel) R.profSel.disabled = false;
        if (R.locBtn)  R.locBtn.disabled  = false;
        if (R.locIn)   R.locIn.disabled   = false;
        Session.phase = Workflow.usesItemInitiatedFlow() ? 'SIBP_ITEM_SCAN' : 'SCAN_TOTE';
        setStatus(note || 'Scan a tote to begin.', 'idle');
        revealToteScan();
      } catch (e) { log('jt_reset_err', { error: e.message }); }
    }

    // ── case 1: not ready for packing ────────────────────────────────────────
    function showNotReady(containerNo) {
      const tote = String(containerNo || '').trim();
      log('jt_not_ready', { tote });
      setStatus(`Tote ${tote}: shipment not ready for packing — move it to the bookshelf.`, 'idle');
      try { beep('warn'); } catch (_) {}
      releaseMine(tote);
      popup({
        tone: 'neutral', icon: '📚', title: 'Shipment not ready for packing',
        html: `Place tote <b>${esc5(tote)}</b> and all of its contents on the <b>bookshelf</b>.<br><br>` +
              `It is not ready to be packed yet. Nothing has been assigned to you.`,
        buttons: [{ label: '📚 Moved to bookshelf', onClick: () => {
          EventLog.ok(`Tote ${tote}: not ready for packing — moved to the bookshelf.`);
          log('jt_not_ready_done', { tote });
          backToScan('Scan a tote to begin.');
        } }],
      });
    }

    /** "Should not assign": hand back any packing job on this tote that Canary7
     *  left on this operator. Background, best effort, never shown as an error. */
    async function releaseMine(tote) {
      const me = currentOperatorWmsId();
      if (!me || !tote) return;
      try { if (unassignBlockedReason()) return; } catch (_) {}
      try {
        const mine = (await totePackJobs(tote)).filter(j => Number(j.user_id) === me);
        for (const j of mine) {
          try { await unassignJob(j.id); } catch (e) { if (!/already unassigned/i.test(String(e.message))) throw e; }
          try { JR.release(j.id); } catch (_) {}
          log('jt_not_ready_released', { tote, job: j.id });
        }
      } catch (e) { log('jt_not_ready_release_err', { tote, error: e.message }); }
    }

    // ── case 3: wrong profile ────────────────────────────────────────────────
    /** 5.3.0 — the line added to the wrong-profile popup when the job was on
     *  another packer. held = { kind: 'released'|'packing'|'held'|'release_failed', from }. */
    function heldLine(held) {
      if (!held) return '';
      const who = `<b>${esc5(held.from)}</b>`;
      switch (held.kind) {
        case 'released':       return `<br><br>The job was assigned to ${who}. It has been <b>released</b> so a packer on the right profile can load it.`;
        case 'packing':        return `<br><br>${who} has a box open for this order: they are packing it. <b>Hand the tote back to ${esc5(held.from)}.</b>`;
        case 'held':           return `<br><br>The job is assigned to ${who}. It was already released once today, so it has been left with them. <b>Check with a supervisor.</b>`;
        case 'release_failed': return `<br><br>The job is assigned to ${who} and could not be released. <b>Check with a supervisor.</b>`;
        default: return '';
      }
    }

    function showWrongProfile(containerNo, types, profile, held = null) {
      const tote = String(containerNo || '').trim();
      const pName = (profile && profile.name) || 'the selected profile';
      const names = types.map(t => t.name);
      log('jt_wrong_profile', { tote, profile: profile && profile.id, types: types.map(t => t.id), held: held && held.kind });
      setStatus(`Tote ${tote}: ${pName} can't pack ${names.join(' / ')}.`, 'err');
      try { beep('err'); } catch (_) {}
      const html = (types.length === 1
        ? `The profile you have selected (<b>${esc5(pName)}</b>) can not be used to pack job type (<b>${esc5(names[0])}</b>).<br><br>` +
          `Please change profile, or hand tote <b>${esc5(tote)}</b> to another user packing this job type.`
        : `Tote <b>${esc5(tote)}</b> holds <b>${types.length}</b> job types: ${names.map(n => `<b>${esc5(n)}</b>`).join(' and ')}.<br><br>` +
          `The profile you have selected (<b>${esc5(pName)}</b>) can not be used to pack any of them.<br><br>` +
          `Change to a profile for one job type, or hand the tote to another user packing these job types. ` +
          `When the first job type is finished you will be told what to do with the rest.`) + heldLine(held);
      popup({
        tone: 'error', icon: '⛔', title: 'Wrong packing profile', html,
        buttons: [
          { label: '🔄 Change profile', onClick: () => {
            backToScan('Choose a packing profile, then scan the tote again.');
            try { if (R.profSel && R.profSel._list) { R.profSel._list.style.display = ''; R.profSel._btn.classList.add('open'); } } catch (_) {}
          } },
          { label: '🤝 Hand tote to another packer', onClick: () => {
            EventLog.ok(`Tote ${tote}: handed to another packer (${names.join(' / ')}).`);
            backToScan('Scan a tote to begin.');
          } },
        ],
      });
    }

    /** After a failed tote load (and after the consign-pending check).
     *  Returns RETRY (job moved to this operator — load again), true (popup up),
     *  or false (not ours — run the old error path). */
    async function handleLoadFailure(err, containerNo, opts = {}) {
      const tote = String(containerNo || '').trim();
      if (!tote) return false;
      let jobs;
      try { jobs = await totePackJobs(tote); }
      catch (e) { log('jt_lookup_err', { tote, error: e.message }); return false; }   // caller shows showLoadFailed
      const me = currentOperatorWmsId();
      const d = decide({ message: err && err.message, jobs, profile: Session.profile, me, taken: wasTaken });
      log('jt_decide', { tote, kind: d.kind, job: d.job && d.job.id, types: d.types && d.types.map(t => t.id) });

      if (d.kind === 'take') {
        if (opts._jtRetry) return false;
        const job = d.job, from = ownerName(job);
        markTaken(job.id);                       // before the calls: a failure must not loop
        setStatus(`Tote ${tote}: job is assigned to ${from} — moving it to you…`, 'loading');
        try {
          try { await unassignJob(job.id); } catch (e) { if (!/already unassigned/i.test(String(e.message))) throw e; }
          await assignJobToUser(job.id, me);
        } catch (e) {
          EventLog.err(`Could not move job ${job.id} from ${from} to you: ${e.message}`);
          log('jt_take_err', { tote, job: job.id, error: e.message });
          return false;
        }
        lastTakeNote = `Tote ${tote}: job ${job.id} was assigned to ${from} — moved to you.`;
        log('jt_take_ok', { tote, job: job.id, from: job.user_id });
        return RETRY;
      }
      if (d.kind === 'taken_before') {
        EventLog.err(`Tote ${tote}: job ${d.job.id} was already taken from another packer once and is now with ${ownerName(d.job)} again — not taking it twice. Check with a supervisor.`);
        showTakenBefore(tote, d.job);   // 5.3.0 — was console-only: the packer saw a blank screen
        return true;
      }
      if (d.kind === 'wrong_profile') {
        pending.delete(tote);
        showWrongProfile(tote, d.types, Session.profile);
        return true;
      }
      if (d.kind === 'wrong_profile_other_user') {
        pending.delete(tote);
        const held = await releaseFromOther(tote, d.job);
        showWrongProfile(tote, d.types, Session.profile, held);
        return true;
      }
      return false;
    }

    // ── 5.3.0: wrong profile + someone else's job ────────────────────────────
    /** Shipment number a pack job is for: job_no is the shipment number, or
     *  "<shipment>##n" (confirmed 3 Dec 2026: MIBP pack job 1872771 = 304377). */
    function jobShipmentNo(job) {
      return String((job && job.job_no) || '').split('##')[0].trim() || null;
    }

    /** true when the shipment has an open outbound box (status 5, to_container 1),
     *  false when it has none, null when it could not be checked.
     *  shipment-header&shipment_number= returns OPEN shipments only (probed). */
    async function shipmentHasOpenBox(shipNo) {
      if (!shipNo) return null;
      try {
        const rows = await apiGet(`shipment/shipment-header&shipment_number=${encodeURIComponent(shipNo)}` +
          `&warehouse_id=${WAREHOUSE_ID}&fields=id,shipment_number`);
        const arr = Array.isArray(rows) ? rows : (rows?.items || []);
        const h = arr.find(r => String(r.shipment_number) === shipNo) || null;
        if (!h || !h.id) return null;
        const open = await fetchOpenOutboundContainersStrict(h.id);
        return open.length > 0;
      } catch (e) { log('jt_openbox_err', { shipNo, error: e.message }); return null; }
    }

    /** Release (unassign only) a job this packer can't pack from the packer who
     *  holds it, unless they are packing it, or it was already released once.
     *  Fail closed: if "are they packing it?" can't be answered, leave it. */
    async function releaseFromOther(tote, job) {
      const from = ownerName(job);
      if (wasTaken(job.id)) { log('jt_release_skip_taken', { tote, job: job.id }); return { kind: 'held', from }; }
      const busy = await shipmentHasOpenBox(jobShipmentNo(job));
      if (busy !== false) {
        log('jt_release_skip_busy', { tote, job: job.id, busy });
        return busy ? { kind: 'packing', from } : { kind: 'release_failed', from };
      }
      markTaken(job.id);
      try {
        try { await unassignJob(job.id); } catch (e) { if (!/already unassigned/i.test(String(e.message))) throw e; }
        EventLog.ok(`Tote ${tote}: job ${job.id} released from ${from} (wrong profile here).`);
        log('jt_release_ok', { tote, job: job.id, from: job.user_id });
        return { kind: 'released', from };
      } catch (e) {
        log('jt_release_err', { tote, job: job.id, error: e.message });
        return { kind: 'release_failed', from };
      }
    }

    // ── 5.3.0: no tote-load failure ends on a blank screen ──────────────────
    function showTakenBefore(tote, job) {
      log('jt_taken_before_popup', { tote, job: job && job.id });
      try { beep('err'); } catch (_) {}
      popup({
        tone: 'error', icon: '⛔', title: 'Tote is with another packer',
        html: `Tote <b>${esc5(tote)}</b>: the job is assigned to <b>${esc5(ownerName(job))}</b> again.<br><br>` +
              `It was already moved once today, so it has not been moved again. <b>Hand the tote to a supervisor.</b>`,
        buttons: [{ label: '✓ OK', onClick: () => backToScan('Scan a tote to begin.') }],
      });
    }

    /** A consign-only scan that was refused (tryConsignPendingContainer). */
    function showConsignRefusal(containerNo, title, html) {
      log('jt_consign_refused_popup', { tote: String(containerNo || ''), title });
      popup({ tone: 'error', icon: '⚠', title, html,
        buttons: [{ label: '✓ OK', onClick: () => { if (R.toteIn) R.toteIn.focus(); } }] });
    }

    /** The old "Load error" path, made visible. C7's words verbatim. */
    function showLoadFailed(containerNo, message, jobId = null) {
      const tote = String(containerNo || '').trim();
      log('jt_load_failed_popup', { tote, message: String(message || ''), job: jobId });
      try { beep('err'); } catch (_) {}
      popup({
        tone: 'error', icon: '⚠', title: `Tote ${tote || ''} didn't load`.replace(/\s+/g, ' '),
        html: `Canary7 said: <b>${esc5(String(message || 'no reason given'))}</b><br><br>` +
              (jobId ? `A job (${esc5(String(jobId))}) is linked to this tote. If Canary7 shows it locked to someone, ` +
                       `use <b>🛠 Tools → Unassign Job</b>, then scan the tote again.<br><br>` : '') +
              `If it fails again, put the tote aside and tell a supervisor.`,
        buttons: [{ label: '✓ OK', onClick: () => { if (R.toteIn) R.toteIn.focus(); } }],
      });
    }

    /** Called by the load wrapper after a retry, so the note survives the
     *  EventLog.clear() a new load does. */
    function takeNote() { const n = lastTakeNote; lastTakeNote = null; return n; }

    // ── mixed totes: flag at load, tell them after the last packable order ───
    async function noteLoaded(containerNo, jobId, profile) {
      const tote = String(containerNo || '').trim();
      if (!tote || profileTypeIds(profile) === null) return;
      try {
        const jobs = await totePackJobs(tote);
        const others = distinctTypes(jobs.filter(j => Number(j.id) !== Number(jobId) && canPack(profile, j.job_type_id) === false));
        if (!others.length) { pending.delete(tote); return; }
        pending.set(tote, true);
        const names = others.map(t => t.name).join(' and ');
        log('jt_mixed_tote', { tote, profile: profile.id, types: others.map(t => t.id) });
        EventLog.ok(`⚠ Tote ${tote} also holds ${names}, which ${profile.name} can't pack. Pack this order first.`);
        flashNote(`⚠ Tote ${tote} also holds ${names}, which ${profile.name} can't pack. Pack this order first — you'll be told what to do with the tote after.`, 'warn', 15000);
      } catch (e) { log('jt_mixed_err', { tote, error: e.message }); }
    }

    async function afterShipment(containerNo, finishedJobId, ready) {
      const tote = String(containerNo || '').trim();
      if (!tote || !pending.has(tote)) return;
      try { await Promise.race([Promise.resolve(ready).catch(() => {}), new Promise(r => setTimeout(r, 15000))]); } catch (_) {}
      const profile = Session.profile;
      try {
        const jobs = (await totePackJobs(tote)).filter(j => Number(j.id) !== Number(finishedJobId));
        if (jobs.some(j => canPack(profile, j.job_type_id) !== false)) return;   // more for this profile in the tote
        pending.delete(tote);
        if (!jobs.length) return;
        if (open || ['CHOOSE_BOX', 'PACKING', 'CLOSING'].includes(Session.phase) || Session.outboundContainer) return;
        showWrongProfile(tote, distinctTypes(jobs), profile);
      } catch (e) { log('jt_after_err', { tote, error: e.message }); }
    }

    return {
      RETRY, decide, isNotReady, canPack, isPackJob, totePackJobs,
      showNotReady, showWrongProfile, handleLoadFailure, takeNote, noteLoaded, afterShipment,
      backToScan, closePopup, wasTaken, markTaken,
      jobShipmentNo, releaseFromOther, showTakenBefore, showLoadFailed, showConsignRefusal, heldLine, popup,
      get open() { return !!open; }, get pending() { return pending; },
    };
  })();

  // ── SG: a box with stock in it can't be walked away from ──────────────────────
  var SG = (() => {
    const log = (e, d) => { try { if (typeof __NL !== 'undefined' && __NL) __NL.event(e, d); } catch (_) {} };
    const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
    let pop = null;
    function units() {
      try {
        const c = Session.outboundContainer;
        if (!c || !c.id || c._nl7Placeholder) return 0;
        if (!['PACKING', 'CHOOSE_BOX', 'CLOSING'].includes(Session.phase)) return 0;
        return ShipmentCache.allItems.reduce((s, t) =>
          s + Math.max(0, (Number(t.scanned) || 0) - (Number(t._scannedAtPieceStart) || 0)), 0);
      } catch (_) { return 0; }
    }
    function refuse(what) {
      const n = units();
      if (n <= 0) return false;
      const box = Session.outboundContainer?.container_no || 'the box';
      const shipNo = ShipmentCache.shipmentHeader?.shipment_number || '';
      log('v5_close_refused', { what, units: n, box, shipmentNo: shipNo });
      try { beep('err'); } catch (_) {}
      if (pop && pop.isConnected) return true;
      pop = document.createElement('div');
      pop.className = 'mp-v5-guard';
      S(pop, { position: 'fixed', inset: '0', background: 'rgba(0,0,0,.55)', 'z-index': '2147483600',
        display: 'flex', 'align-items': 'center', 'justify-content': 'center', 'font-family': 'system-ui,sans-serif' });
      const card = document.createElement('div');
      S(card, { background: '#fff', border: '5px solid #b91c1c', 'border-radius': '12px', padding: '24px 28px', 'max-width': '620px', color: '#111' });
      const verb = what === 'reset' ? 'reset the pack screen' : 'close the pack screen';
      card.innerHTML =
        `<div style="font-size:26px;font-weight:800;color:#b91c1c;margin-bottom:10px">⛔ Can't ${verb} yet</div>` +
        `<div style="font-size:19px;line-height:1.45"><b>${n} unit${n === 1 ? ' is' : 's are'}</b> already packed in <b>${esc5(box)}</b>` +
        (shipNo ? ` for <b>${esc5(shipNo)}</b>` : '') + `, and the box is not closed yet.<br><br>` +
        `Finish it first: scan the carton / press <b>Close</b>.<br>To stop this order, use <b>⛔ Abort order…</b></div>`;
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'mp-v5-guard-ok';
      btn.textContent = 'OK, go back to the order';
      S(btn, { 'margin-top': '18px', padding: '12px 18px', 'font-size': '18px', background: '#b91c1c', color: '#fff', border: '0', 'border-radius': '6px', cursor: 'pointer' });
      // Mouse only: a scanner's Enter must not dismiss it.
      btn.addEventListener('keydown', ev => { ev.preventDefault(); ev.stopPropagation(); }, true);
      btn.addEventListener('click', () => { try { pop.remove(); } catch (_) {} pop = null; });
      card.append(btn); pop.append(card); document.body.appendChild(pop);
      return true;
    }
    window.addEventListener('beforeunload', e => {
      if (units() > 0) { log('v5_unload_warned', { units: units() }); e.preventDefault(); e.returnValue = ''; return ''; }
    });
    return { units, refuse };
  })();

  function esc5(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])); }

  // ── OB: remember open boxes with stock; rescue one left open ──────────────────
  var OB = (() => {
    const NL = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (e, d) => { try { if (NL) NL.event(e, d); } catch (_) {} };
    const S = (el, css) => { for (const k of Object.keys(css)) el.style.setProperty(k, css[k], 'important'); };
    const KEY = 'mp_v5_open_boxes';
    const STALE_MS = 20000, MAX_AGE_MS = 3 * 24 * 3600 * 1000;
    const checked = new Map();        // box id -> last check time
    let card = null, busy = false;
    const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (_) { return {}; } };
    const save = m => { try { localStorage.setItem(KEY, JSON.stringify(m)); } catch (_) {} };
    function parse(t) { try { return typeof t === 'string' ? JSON.parse(t) : t; } catch (_) { return null; } }

    if (NL && NL.onCall) NL.onCall(rec => {
      try {
        if (!rec || !rec.route) return;
        const ok = rec.ok !== false && Number(rec.status) < 400;
        const p = rec.params || {};
        if (rec.route === 'shipment/shipment-container/move-into-container-v2' && ok) {
          const id = String(p.container_id || '');
          if (!id) return;
          const m = load();
          const b = parse(rec.res_body) || {};
          const cx = rec.ctx_start || {};
          const sh = ShipmentCache.shipmentHeader || {};
          const e = m[id] || { id: Number(id), no: cx.outContainerNo || Session.outboundContainer?.container_no || null,
            shipId: cx.shipmentHeaderId || sh.id || null, shipNo: sh.shipment_number || null,
            tote: ShipmentCache.sourceContainerNo || null, desk: Session.packLocationCode || null, units: 0, t0: Date.now() };
          e.units += Number(b.quantity) || 1;
          e.ts = Date.now();
          m[id] = e; save(m);
        } else if ((rec.route === 'shipment/shipment-container/close-to-container' && ok) ||
                   (rec.route === 'shipment/shipment-container/delete' && ok)) {
          const id = String(p.container_id || p.id || '');
          const m = load();
          if (id && m[id]) { delete m[id]; save(m); }
        } else if (rec.route === 'shipment/shipment-container/get-pack-container' && !ok) {
          setTimeout(check, 300);   // "Job does not exist" on a tote is exactly when a stranded box hides
        }
      } catch (_) {}
    });

    async function check() {
      if (busy || (card && card.isConnected)) return;
      if (['PACKING', 'CLOSING', 'CHOOSE_BOX'].includes(Session.phase)) return;
      const m = load();
      const now = Date.now();
      const curId = Session.outboundContainer?.id || null;
      const ids = Object.keys(m).filter(id => Number(id) !== Number(curId) && now - (m[id].ts || 0) > STALE_MS);
      for (const id of ids) {
        const e = m[id];
        if (now - (e.ts || 0) > MAX_AGE_MS || !e.shipId) { delete m[id]; save(m); continue; }
        if (now - (checked.get(id) || 0) < 60000) continue;
        checked.set(id, now);
        busy = true;
        try {
          const open = await fetchOpenOutboundContainersForShipment(e.shipId);
          const still = (open || []).find(c => Number(c.id) === Number(id) && Number(c.status_id) < 7);
          if (!still) { const mm = load(); delete mm[id]; save(mm); log('v5_box_cleared', { box: e.no }); continue; }
          log('v5_box_left_open', { box: e.no, shipmentNo: e.shipNo, units: e.units });
          show(e);
          return;
        } catch (_) { /* try again later */ }
        finally { busy = false; }
      }
    }

    function show(e) {
      // Above the tote box: that is where the packer is looking when this shows.
      const anchorEl = (R && R.toteSection && R.toteSection.parentElement) ? R.toteSection : null;
      const host = anchorEl ? anchorEl.parentElement : null;
      if (!host) return;
      card = document.createElement('div');
      card.className = 'mp-v5-openbox';
      S(card, { margin: '8px 10px 6px', padding: '14px 16px', 'border-radius': '8px', border: '4px solid #b91c1c',
        background: '#fef2f2', color: '#111', font: '17px/1.45 system-ui,sans-serif' });
      card.innerHTML =
        `<div style="font-size:21px;font-weight:800;color:#b91c1c">⛔ Unfinished box: ${esc5(e.no || 'box')}</div>` +
        `<div><b>${esc5(e.shipNo || 'An order')}</b> has <b>${e.units} unit${e.units === 1 ? '' : 's'}</b> packed in <b>${esc5(e.no || 'a box')}</b>` +
        `${e.desk ? ` at ${esc5(e.desk)}` : ''}, but the box was never closed: <b>no label</b>.</div>` +
        `<div style="margin-top:4px">Do <b>not</b> repack it. <b>Resume packing</b> to carry on with this box${e.tote ? ` (tote ${esc5(e.tote)})` : ''}, or send it to Exceptions if something is wrong.</div>` +
        `<div class="mp-v5-openbox-msg" style="margin-top:6px;font-weight:700;color:#b91c1c"></div>`;
      const row = document.createElement('div');
      S(row, { display: 'flex', gap: '10px', 'margin-top': '10px' });
      const mk = (txt, bg, fg) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = txt;
        S(b, { padding: '10px 14px', 'font-size': '16px', background: bg, color: fg, border: '2px solid #b91c1c', 'border-radius': '6px', cursor: 'pointer' });
        b.addEventListener('keydown', ev => { ev.preventDefault(); ev.stopPropagation(); }, true); return b; };
      // 5.1.0-test.7 — most of these orders have nothing wrong with them: the
      // screen was closed or reloaded mid-box. Loading the tote again goes
      // through initiateContainerCreation, which reuses the open box.
      const resume = mk('▶ Resume packing', '#16a34a', '#fff');
      resume.className = 'mp-v5-openbox-resume';
      S(resume, { 'border-color': '#16a34a', 'font-weight': '700' });
      const msg = card.querySelector('.mp-v5-openbox-msg');
      resume.addEventListener('click', async () => {
        const say = t => { if (msg) msg.textContent = t; };
        if (['PACKING', 'CHOOSE_BOX', 'CLOSING'].includes(Session.phase)) { say('Finish the order that is open now first.'); return; }
        if (!e.tote) { say('The tote is not known. Scan the tote that holds this order to resume it.'); try { R.toteIn && R.toteIn.focus(); } catch (_) {} return; }
        if (!Session.packLocationId) { say('Set the pack-to location first, then press Resume packing.'); return; }
        if (!Session.profileId) { say('Pick the packing profile above first, then press Resume packing.'); try { R.profSel && R.profSel.focus(); } catch (_) {} return; }
        log('v5_box_resume', { box: e.no, shipmentNo: e.shipNo, tote: e.tote });
        resume.disabled = send.disabled = done.disabled = true;
        resume.textContent = 'Loading…'; say('');
        let ok = false;
        try {
          if (R.toteIn) R.toteIn.value = e.tote;
          ok = await onLoadTote(e.tote);
        } catch (err) { say(`Could not load ${e.tote}: ${err.message}`); }
        if (ok && ShipmentCache.shipmentHeader) {
          const same = Session.outboundContainer && Number(Session.outboundContainer.id) === Number(e.id);
          EventLog.ok(same ? `Resumed ${e.shipNo || 'order'} in box ${e.no}.` : `Reloaded ${e.shipNo || 'order'} from tote ${e.tote}.`);
          try { card.remove(); } catch (_) {} card = null;
          return;
        }
        resume.disabled = send.disabled = done.disabled = false;
        resume.textContent = '▶ Resume packing';
        if (msg && !msg.textContent) say(`Tote ${e.tote} did not load (see the message at the top). If Canary7 says the job does not exist, send it to Exceptions.`);
      });
      const send = mk('Send to Exceptions (print error sheet)', '#b91c1c', '#fff');
      send.className = 'mp-v5-openbox-send';
      const done = mk('Already dealt with', '#fff', '#b91c1c');
      done.className = 'mp-v5-openbox-done';
      send.addEventListener('click', async () => {
        send.disabled = true; send.textContent = 'Sending…';
        log('v5_box_sent', { box: e.no, shipmentNo: e.shipNo });
        try {
          const row = await handOffErroredShipment({
            reason: `Box ${e.no} left OPEN with ${e.units} unit(s), not closed, no label (pack screen closed or reloaded mid-order)`,
            stage: 'box-left-open', shipmentNo: e.shipNo, shipmentHeaderId: e.shipId, jobId: null,
            packDesk: e.desk || Session.packLocationCode, containerNo: e.no, sourceTote: e.tote,
            error: null, consignmentId: null, state: null,
          });
          if (row && (!row.printed || row.printed === 'pending')) {
            if (_handoffBannerNodes) { _handoffBannerNodes.forEach(n => { try { n.remove(); } catch (_) {} }); _handoffBannerNodes = null; }
            await printErrorSheet(row).catch(() => null);
            showHandoffBanner(ErroredShipments.find(row.shipmentHeaderId) || row);
          }
        } catch (err) { EventLog.err(`Could not send ${e.shipNo} to Exceptions: ${err.message}`); }
        const mm = load(); delete mm[String(e.id)]; save(mm);
        try { card.remove(); } catch (_) {} card = null;
      });
      done.addEventListener('click', () => {
        log('v5_box_dismissed', { box: e.no, shipmentNo: e.shipNo });
        const mm = load(); delete mm[String(e.id)]; save(mm);
        try { card.remove(); } catch (_) {} card = null;
      });
      S(row, { 'flex-wrap': 'wrap' });
      row.append(resume, send, done); card.append(row);
      host.insertBefore(card, anchorEl);
      try { beep('err'); } catch (_) {}
    }

    // A box that went to Exceptions through any hand-off is already owned: never flag it again.
    function forgetNo(no) {
      if (!no) return;
      const m = load(); let hit = false;
      for (const id of Object.keys(m)) if (m[id] && m[id].no === no) { delete m[id]; hit = true; }
      if (hit) save(m);
    }

    setInterval(() => { check().catch(() => {}); }, 15000);
    setTimeout(() => { check().catch(() => {}); }, 4000);
    return { check, load, forgetNo, show, get card() { return card; } };
  })();

  // ═════════════════════════════════════════════════════════════════════════════
  //  UC — Update Consignment (5.1.0, 27 Nov 2026)
  //
  //  A packer forgot to close a box (one label, two boxes) or opened one too
  //  many (a label on an empty box). Until now the fix was: log in to AusPost,
  //  edit the shipment's parcels by hand, reprint. This panel does that from the
  //  pack screen:
  //
  //    1. find the consignment from a scanned label (AusPost article id, found
  //       inside the barcode), a shipment no. or a consignment no. Tracking
  //       numbers go through the VM (Metabase card 1147): Canary7's API cannot
  //       filter by tracking_number. The rest use the packer's own Canary7 login. CONFIRMED 27 Nov (read-only):
  //       shipment/consignment&consignment_no= filters exactly;
  //       &shipment_number= returns every consignment that shipment ever had
  //       (other carriers, re-consigns), so the list is narrowed to AusPost
  //       (carrier 35) with an AusPost shipment id; &id= is IGNORED (returns
  //       page 1 of everything), so it is never used.
  //    2. read the parcels AusPost holds from the VM (GET /auspost/shipment).
  //       carrier_consignment_reference IS the AusPost shipment id.
  //    3. the packer edits / deletes / adds boxes, confirms, and the VM
  //       (POST /auspost/shipment/update) replaces the parcels at AusPost,
  //       makes the labels and prints them at this desk.
  //
  //  The AusPost credentials live on the VM only. Canary7's own piece rows are
  //  not changed (the VM says so in its header too).
  // ═════════════════════════════════════════════════════════════════════════════
  var UC = (() => {
    const VM = 'http://192.168.1.27:8790';
    const AUSPOST_CARRIER_IDS = [35];
    const LIMITS = { pieces: 20, side: 105, kg: 22 };
    const NL = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (e, d) => { try { if (NL) NL.event(e, d); } catch (_) {} };
    let ov = null;
    let st = null;   // { cons, shipmentId, before: [...], rows: [...], busy }

    function el(tag, cls, text) {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    }

    function vm(method, path, body) {
      return new Promise((resolve, reject) => {
        if (typeof GM_xmlhttpRequest !== 'function') { reject(new Error('This browser cannot reach the VM (no GM_xmlhttpRequest).')); return; }
        GM_xmlhttpRequest({
          method, url: VM + path, timeout: 60000,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          data: body ? JSON.stringify(body) : undefined,
          onload: r => {
            let j = null;
            try { j = JSON.parse(r.responseText || 'null'); } catch (_) {}
            if (r.status >= 400 || !j || j.ok === false) {
              reject(new Error((j && j.error) || `The VM answered ${r.status}${r.status === 404 ? ' — the AusPost route is not installed on the VM yet' : ''}.`));
              return;
            }
            resolve(j);
          },
          onerror: () => reject(new Error('Could not reach the VM (192.168.1.27).')),
          ontimeout: () => reject(new Error('The VM took too long to answer.')),
        });
      });
    }

    const asArr = d => Array.isArray(d) ? d : (d && Array.isArray(d.items) ? d.items : []);
    const FIELDS = 'id,consignment_no,carrier_id,carrier_consignment_reference,status_id';

    // An AusPost article id: 2 digits, 3 letters, 18 digits (34DKK657617101000931503).
    // A label's barcode can carry it inside a longer GS1 string, so it is found
    // anywhere in the scan rather than matched whole.
    const ARTICLE_RE = /\d{2}[A-Z]{3}\d{18}/;

    /** What a scan or typed value is, in the order it is tried. */
    function classify(raw) {
      const v = String(raw || '').trim();
      const compact = v.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (/^MET\d+$/i.test(v)) return { kind: 'consignment', value: v.toUpperCase() };
      const art = compact.match(ARTICLE_RE);
      if (art) return { kind: 'tracking', value: art[0] };
      if (compact.length >= 12 && /[A-Z]/.test(compact) && /\d{6,}/.test(compact)) return { kind: 'tracking', value: compact };
      return { kind: 'shipment', value: v };
    }

    async function byConsignmentNo(no) {
      return asArr(await apiGet(`shipment/consignment&consignment_no=${encodeURIComponent(no)}&expand=consignmentPieces&fields=${FIELDS}`))
        .filter(r => String(r.consignment_no || '').toUpperCase() === String(no).toUpperCase());
    }

    /** Tracking no. -> consignment rows. Canary7's API can't do this; card 1147 via the VM can. */
    async function byTracking(t) {
      const res = await vm('GET', `/consignment-by-tracking?tracking=${encodeURIComponent(t)}`);
      const nos = [...new Set((res.rows || []).map(r => r.consignment_no).filter(Boolean))];
      const out = [];
      for (const no of nos) out.push(...await byConsignmentNo(no));
      return out;
    }

    async function findConsignments(q) {
      const c = classify(q);
      if (!c.value) return [];
      let rows = [];
      if (c.kind === 'consignment') rows = await byConsignmentNo(c.value);
      else if (c.kind === 'tracking') rows = await byTracking(c.value);
      else {
        rows = await byConsignmentNo(c.value);
        if (!rows.length) rows = asArr(await apiGet(`shipment/consignment&shipment_number=${encodeURIComponent(c.value)}&expand=consignmentPieces&fields=${FIELDS}&per-page=50`));
      }
      return rows
        .filter(r => AUSPOST_CARRIER_IDS.includes(Number(r.carrier_id)) && String(r.carrier_consignment_reference || '').trim())
        .sort((a, b) => Number(b.id) - Number(a.id));
    }

    // ── panel ────────────────────────────────────────────────────────────────
    function close() {
      if (st && st.busy) return;
      try { ov && ov.remove(); } catch (_) {}
      ov = null; st = null;
      setTimeout(() => { try { FK.restore('uc-close'); } catch (_) {} }, 0);
    }

    function msg(text, kind) {
      const m = ov && ov.querySelector('.mp-uc-msg');
      if (!m) return;
      m.className = `mp-uc-msg ${kind || ''}`;
      m.textContent = text || '';
    }

    function defaultQuery() {
      const sh = ShipmentCache.shipmentHeader || {};
      if (sh.shipment_number) return String(sh.shipment_number);
      const b = R.shipBadge && R.shipBadge.textContent.trim();
      return b && b !== '—' ? b : '';
    }

    function open(query) {
      if (ov && ov.isConnected) {
        const qi = ov.querySelector('.mp-uc-q');
        if (qi && typeof query === 'string' && query) { qi.value = query; find(); }
        if (qi) qi.focus();
        return;
      }
      st = { cons: null, shipmentId: null, before: [], rows: [], busy: false };
      ov = el('div', 'mp-uc-overlay');
      ov.setAttribute('role', 'dialog');
      const card = el('div', 'mp-uc-card');
      const head = el('div', 'mp-uc-head');
      head.append(el('h2', null, '📦 Update consignment'));
      const x = el('button', 'mp-uc-x', '×'); x.type = 'button'; x.title = 'Close';
      x.addEventListener('click', close);
      head.append(x);

      const body = el('div', 'mp-uc-body');
      const findRow = el('div', 'mp-sg');
      const q = el('input', 'mp-si mp-uc-q'); q.type = 'text';
      q.placeholder = 'Scan label: tracking, shipment or consignment no.';
      q.value = (typeof query === 'string' && query) || defaultQuery(); q.autocomplete = 'off'; q.spellcheck = false;
      // A fresh scan must replace the last one, not append to it.
      q.addEventListener('focus', () => { try { q.select(); } catch (_) {} });
      // Secondary: the panel's one primary action is Update & reprint (DESIGN-SYSTEM §5).
      const findBtn = el('button', 'mp-sb secondary', 'Find'); findBtn.type = 'button';
      findRow.append(q, findBtn);
      const pick = el('div', 'mp-uc-pick');
      const tableWrap = el('div', 'mp-uc-tablewrap');
      const m = el('div', 'mp-uc-msg');
      body.append(findRow, pick, tableWrap, m);

      const foot = el('div', 'mp-uc-foot');
      const cancel = el('button', 'mp-uc-btn', 'Close'); cancel.type = 'button';
      cancel.addEventListener('click', close);
      const save = el('button', 'mp-uc-btn primary mp-uc-save', 'Update & reprint labels'); save.type = 'button';
      save.disabled = true;
      foot.append(cancel, save);

      card.append(head, body, foot);
      ov.append(card);
      // Keys stay in the panel: Esc closes it (not the pack screen), Enter in the
      // search box finds, nothing reaches the pack screen's own key handling.
      ov.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        if (e.key === 'Enter' && e.target === q) { e.preventDefault(); find(); }
      });
      ov.addEventListener('click', e => { e.stopPropagation(); if (e.target === ov) close(); });
      findBtn.addEventListener('click', () => find());
      save.addEventListener('click', () => submit());
      document.body.appendChild(ov);
      log('uc_open', { q: q.value });
      setTimeout(() => { q.focus(); q.select(); }, 30);
      if (q.value) find();
    }

    async function find() {
      if (!ov || st.busy) return;
      const q = ov.querySelector('.mp-uc-q').value.trim();
      const pick = ov.querySelector('.mp-uc-pick');
      pick.innerHTML = '';
      ov.querySelector('.mp-uc-save').disabled = true;
      renderTable(null);
      if (!q) { msg('Scan the parcel label, or type a shipment or consignment number.', 'err'); return; }
      const kind = classify(q).kind;
      msg(`Looking up ${kind === 'tracking' ? 'tracking number' : kind === 'consignment' ? 'consignment' : 'shipment'} ${classify(q).value}…`, 'info');
      let list;
      try { list = await findConsignments(q); }
      catch (e) {
        // Plain English and what to do; the raw reply goes to the Console.
        EventLog.err(`Update consignment lookup for "${q}" failed: ${e.message}`);
        msg(kind === 'tracking'
          ? 'Could not look up that tracking number (the VM did not answer). Try the shipment number instead.'
          : 'Could not reach Canary7. Check you are still signed in, then scan again.', 'err');
        return;
      }
      if (!ov) return;
      if (!list.length) { msg(`No labelled Australia Post consignment for ${q}.`, 'err'); try { beep('err'); } catch (_) {} return; }
      if (list.length === 1) { load(list[0]); return; }
      msg(`${list.length} AusPost consignments match "${q}". Pick one:`, 'info');
      for (const c of list) {
        const n = (c.consignmentPieces || []).length;
        const b = el('button', 'mp-uc-btn', `${c.consignment_no} · ${n} parcel${n === 1 ? '' : 's'} in Canary7`);
        b.type = 'button';
        b.addEventListener('click', () => { pick.innerHTML = ''; load(c); });
        pick.append(b);
      }
    }

    async function load(c) {
      if (!ov) return;
      st.cons = c;
      st.shipmentId = String(c.carrier_consignment_reference).trim();
      const c7n = (c.consignmentPieces || []).length;
      log('uc_pick', { consignment: c.consignment_no, c7_pieces: c7n });
      msg('Reading the parcels from AusPost…', 'info');
      try {
        const res = await vm('GET', `/auspost/shipment?shipment_id=${encodeURIComponent(st.shipmentId)}`);
        if (!ov) return;
        st.before = res.items || [];
        st.rows = st.before.map(it => ({
          item_id: it.item_id, length: it.length, width: it.width, height: it.height, weight: it.weight, article: it.article_id, isNew: false }));
        renderTable();
        msg('', '');   // §11: no instruction sentence; the table and the one primary button say it
        log('uc_loaded', { consignment: c.consignment_no, parcels: st.rows.length, c7_pieces: c7n });
      } catch (e) {
        // Show what Canary7 has, read-only, so the packer still sees the boxes.
        st.before = [];
        st.rows = (c.consignmentPieces || []).map(p => ({
          length: p.length, width: p.width, height: p.height, weight: p.weight, article: p.tracking_number, isNew: false }));
        renderTable(true);
        msg(`Could not read the parcels from AusPost: ${e.message} Showing Canary7's copy, read-only.`, 'err');
      }
    }

    function cartonTypes() {
      return (Session.containerTypes || []).filter(ct =>
        Number(ct.container_length) > 0 && Number(ct.container_width) > 0 && Number(ct.container_height) > 0);
    }

    function renderTable(readOnly) {
      const wrap = ov && ov.querySelector('.mp-uc-tablewrap');
      const save = ov && ov.querySelector('.mp-uc-save');
      if (!wrap) return;
      wrap.innerHTML = '';
      if (readOnly === null || !st || !st.cons) { if (save) save.disabled = true; return; }
      const t = el('table', 'mp-uc-table');
      const hr = el('tr');
      for (const h of ['Box', 'Length cm', 'Width cm', 'Height cm', 'Weight kg', 'AusPost article', '']) hr.append(el('th', null, h));
      t.append(hr);
      st.rows.forEach((r, i) => {
        const tr = el('tr', r.isNew ? 'new' : '');
        tr.append(el('td', null, String(i + 1)));
        for (const k of ['length', 'width', 'height', 'weight']) {
          const td = el('td');
          const inp = el('input', 'mp-uc-in');
          inp.type = 'number'; inp.min = '0'; inp.step = k === 'weight' ? '0.01' : '1';
          inp.value = r[k] == null ? '' : String(r[k]);
          inp.disabled = !!readOnly;
          inp.addEventListener('input', () => { r[k] = inp.value; });
          td.append(inp); tr.append(td);
        }
        tr.append(el('td', 'trk', r.isNew ? 'new label' : (r.article || '—')));
        const td = el('td');
        // A consignment always keeps at least one box: no ✕ on the last one.
        if (!readOnly && st.rows.length > 1) {
          const del = el('button', 'mp-uc-btn', '✕'); del.type = 'button'; del.title = 'Remove this box';
          del.addEventListener('click', () => { st.rows.splice(i, 1); renderTable(); });
          td.append(del);
        }
        tr.append(td);
        t.append(tr);
      });
      wrap.append(t);
      if (!readOnly) {
        const add = el('div', 'mp-uc-row');
        add.style.marginTop = '10px';
        const sel = el('select', 'mp-uc-in');
        sel.append(new Option('Add a box: pick a carton…', ''));
        for (const ct of cartonTypes()) {
          sel.append(new Option(`${cartonLabel(ct)} (${ct.container_length}×${ct.container_width}×${ct.container_height})`, String(ct.id)));
        }
        const addBtn = el('button', 'mp-uc-btn', '+ Add box'); addBtn.type = 'button';
        addBtn.addEventListener('click', () => {
          const ct = cartonTypes().find(x => String(x.id) === sel.value);
          const last = st.rows[st.rows.length - 1] || {};
          st.rows.push(ct
            ? { length: ct.container_length, width: ct.container_width, height: ct.container_height,
                weight: Number(ct.container_weight) > 0 ? ct.container_weight : 0.5, isNew: true }
            : { length: last.length || '', width: last.width || '', height: last.height || '', weight: '', isNew: true });
          renderTable();
          const ins = wrap.querySelectorAll('tr:last-child .mp-uc-in');
          if (ins.length) (ct ? ins[3] : ins[0]).focus();
        });
        add.append(sel, addBtn);
        wrap.append(add);
      }
      if (save) save.disabled = !!readOnly || !st.rows.length;
    }

    function validate(rows) {
      if (!rows.length) return 'There must be at least one box. To cancel a whole consignment, ask a supervisor.';
      if (rows.length > LIMITS.pieces) return `No more than ${LIMITS.pieces} boxes on one consignment.`;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        for (const k of ['length', 'width', 'height']) {
          const v = Number(r[k]);
          if (!(v >= 1 && v <= LIMITS.side)) return `Box ${i + 1}: ${k} must be 1–${LIMITS.side} cm.`;
        }
        const kg = Number(r.weight);
        if (!(kg >= 0.01 && kg <= LIMITS.kg)) return `Box ${i + 1}: weight must be 0.01–${LIMITS.kg} kg.`;
      }
      return null;
    }

    async function submit() {
      if (!ov || !st || !st.cons || st.busy) return;
      const bad = validate(st.rows);
      if (bad) { msg(bad, 'err'); try { beep('err'); } catch (_) {} return; }
      const desk = Session.packLocationCode || null;
      const before = st.before.length, after = st.rows.length;
      const ok = await CF.ask({
        kind: 'update_consignment', tone: 'amber',
        title: `Update ${st.cons.consignment_no} at AusPost?`,
        lines: [
          before === after ? `${after} box${after === 1 ? '' : 'es'}, new sizes / weights.` : `Boxes: ${before} → ${after}.`,
          (() => {
            const kept = st.rows.filter(r => r.item_id && !r.isNew).length, added = st.rows.filter(r => r.isNew || !r.item_id).length;
            return `${kept} box${kept === 1 ? ' keeps its' : 'es keep their'} tracking number${added ? `; ${added} new box${added === 1 ? '' : 'es'} get${added === 1 ? 's' : ''} a new one` : ''}.`;
          })(),
          `All ${after} label${after === 1 ? '' : 's'} will be reprinted${desk ? ` at ${desk}` : ''}. Put the new labels on the boxes.`,
          'Canary7 will still show the old boxes. AusPost (what is billed and delivered) will be right.',
        ],
        yes: 'Yes, update and reprint', no: '← No, go back',
        hintText: 'Click Yes or No.',
        data: { consignment: st.cons.consignment_no, before, after },
      });
      if (!ok || !ov) return;
      st.busy = true;
      const save = ov.querySelector('.mp-uc-save');
      save.disabled = true; save.textContent = 'Updating…';
      msg('Updating AusPost and making the labels… this can take up to 30 seconds.', 'info');
      // 5.1.13 — a box that was already on the shipment goes back with its AusPost
      // item_id, so AusPost updates it and it KEEPS its tracking number. Only new
      // boxes get new tracking numbers; removed boxes are deleted.
      const pieces = st.rows.map(r => Object.assign({ length: Number(r.length), width: Number(r.width), height: Number(r.height), weight: Number(r.weight) },
        r.item_id && !r.isNew ? { item_id: r.item_id } : {}));
      try {
        const res = await vm('POST', '/auspost/shipment/update', {
          shipment_id: st.shipmentId, consignment_no: st.cons.consignment_no, desk,
          operator: currentOperatorName(), pieces,
        });
        st.busy = false;
        if (!ov) return;
        st.before = res.items || [];
        st.rows = st.before.map(it => ({ item_id: it.item_id, length: it.length, width: it.width, height: it.height, weight: it.weight, article: it.article_id, isNew: false }));
        renderTable();
        save.textContent = 'Update & reprint labels';
        EventLog.ok(`Consignment ${st.cons.consignment_no} updated at AusPost: ${before} → ${after} box(es).${res.printed ? ` Labels sent to ${desk}.` : ''}`);
        log('uc_updated', { consignment: st.cons.consignment_no, before, after, printed: !!res.printed });
        try { beep('ok'); } catch (_) {}
        if (res.printed) {
          msg(`✓ Updated. ${after} label${after === 1 ? '' : 's'} sent to the printer at ${desk}. Put them on the boxes.`, 'ok');
        } else {
          msg(`✓ Updated at AusPost. Open the labels and print them, then put them on the boxes.`, 'ok');
          const m = ov.querySelector('.mp-uc-msg');
          const a = el('button', 'mp-uc-btn primary', '🖨 Open labels'); a.type = 'button';
          a.style.marginLeft = '12px';
          a.addEventListener('click', () => { try { window.open(res.label_url, '_blank', 'noopener'); } catch (_) {} });
          m.append(a);
        }
      } catch (e) {
        st.busy = false;
        if (!ov) return;
        save.disabled = false; save.textContent = 'Update & reprint labels';
        msg(`Not updated: ${e.message}`, 'err');
        EventLog.err(`Update consignment ${st.cons.consignment_no} failed: ${e.message}`);
        log('uc_failed', { consignment: st.cons.consignment_no, error: e.message });
        try { beep('err'); } catch (_) {}
      }
    }

    return { open, close, find, findConsignments, classify, validate, get state() { return st; }, get isOpen() { return !!(ov && ov.isConnected); } };
  })();


  // ═════════════════════════════════════════════════════════════════════════════
  //  PK — orders packed by this packer (5.1.1)
  //
  //  The title-bar order badge opens this list. Two sources, merged by shipment:
  //    Metabase card 1157 via the VM (GET /packed-orders?user_id=): every order
  //      this packer finished in the last 7 days at ANY desk, one row per order,
  //      with its pack time, status, units, boxes, client and tracking.
  //    This station's own outcomes (localStorage): the order that is finishing
  //      now, and errors / Exceptions hand-offs, which Canary7 does not show as
  //      such. A local error or Exceptions row wins over the Metabase row.
  //  Pack time ± is against today's team average for the order's category (PT).
  // ═════════════════════════════════════════════════════════════════════════════
  var PK = (() => {
    const KEY = 'mp_packed_orders';
    const MAX = 400, KEEP_MS = 7 * 24 * 3600 * 1000, POLL_MS = 60000;
    const VM_URL = 'http://192.168.1.27:8790/packed-orders';
    const NL = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (e, d) => { try { if (NL) NL.event(e, d); } catch (_) {} };
    let pop = null;
    let remote = null, remoteErr = null, inflight = false, lastFetch = 0;

    const me = () => { try { return currentOperatorName() || 'this station'; } catch (_) { return 'this station'; } };
    const uid = () => { try { return currentOperatorWmsId(); } catch (_) { return null; } };
    function load() {
      try {
        const a = JSON.parse(localStorage.getItem(KEY) || '[]');
        const cut = Date.now() - KEEP_MS;
        return Array.isArray(a) ? a.filter(r => r && r.t > cut) : [];
      } catch (_) { return []; }
    }
    function save(a) { try { localStorage.setItem(KEY, JSON.stringify(a.slice(0, MAX))); } catch (_) {} }
    const keyOf = r => String(r.shipId || r.shipNo || '');

    /** Add or update this packer's local row for an order. */
    function upsert(fields) {
      try {
        if (!fields || !(fields.shipId || fields.shipNo) || fields.shipNo === '—') return null;
        const user = me();
        const a = load();
        const k = keyOf(fields);
        const i = a.findIndex(r => r.user === user && (keyOf(r) === k || (fields.shipNo && r.shipNo === fields.shipNo)));
        let r;
        if (i >= 0) { r = Object.assign(a[i], fields); a.splice(i, 1); }
        else r = Object.assign({ user, t: Date.now(), desk: Session.packLocationCode || null }, fields);
        r.u = Date.now();
        a.unshift(r);
        save(a);
        updateCount();
        if (pop && pop.style.display === 'block') render();
        return r;
      } catch (_) { return null; }
    }
    function note(job, status) {
      if (!job) return;
      const f = { shipNo: job.shipNo, units: job.units, boxes: job.boxes, box: job.box };
      if (job.shipId) f.shipId = job.shipId;
      if (status) f.status = status;
      if (status === 'error') f.err = job.err || 'error';
      if (job.tracking) f.tracking = job.tracking;
      if (job.consId) f.consId = job.consId;
      upsert(f);
      if (status === 'done') setTimeout(() => fetchRemote(true), 8000);   // let Canary7 and the VM cache catch up
    }
    function exceptions(shipNo, shipId, reason) {
      const f = { shipNo, status: 'exceptions', err: reason || '' };
      if (shipId) f.shipId = shipId;
      upsert(f);
    }
    function localMine() { const u = me(); return load().filter(r => r.user === u); }

    function fetchRemote(force) {
      const id = uid();
      if (!id || inflight || typeof GM_xmlhttpRequest !== 'function') return;
      if (!force && Date.now() - lastFetch < POLL_MS - 1000) return;
      inflight = true; lastFetch = Date.now();
      GM_xmlhttpRequest({
        method: 'GET', url: `${VM_URL}?user_id=${encodeURIComponent(id)}`, timeout: 45000,
        headers: { Accept: 'application/json' },
        onload: r => {
          inflight = false;
          let j = null; try { j = JSON.parse(r.responseText || 'null'); } catch (_) {}
          if (r.status >= 400 || !j || j.ok === false || !Array.isArray(j.rows)) remoteErr = r.status === 404 ? 'not on the VM yet' : 'unavailable';
          else { remote = j.rows; remoteErr = null; }
          updateCount();
          if (pop && pop.style.display === 'block') render();
        },
        onerror: () => { inflight = false; remoteErr = 'VM unreachable'; if (pop && pop.style.display === 'block') render(); },
        ontimeout: () => { inflight = false; remoteErr = 'VM slow'; if (pop && pop.style.display === 'block') render(); },
      });
    }

    /** Metabase rows + local rows, one per order, newest first (everything). */
    function merged() {
      const out = new Map();
      for (const m of (remote || [])) {
        out.set(String(m.shipment_number), {
          shipNo: String(m.shipment_number), shipId: m.shipment_id, t: (m.finished_at || 0) * 1000,
          units: m.units, boxes: m.boxes, lines: m.n_lines, client: m.client, tracking: m.tracking,
          sec: m.order_s, cat: m.cat, status: 'mb', mbStatus: m.status, src: 'canary7' });
      }
      for (const r of localMine()) {
        const k = String(r.shipNo || '');
        const m = out.get(k);
        if (!m) { out.set(k || keyOf(r), Object.assign({ src: 'station' }, r)); continue; }
        if (r.status === 'error' || r.status === 'exceptions') { m.status = r.status; m.err = r.err; }
        if (!m.tracking && r.tracking) m.tracking = r.tracking;
        if (r.mispick) m.mispick = r.mispick;   // 5.3.0
      }
      return [...out.values()].sort((a, b) => b.t - a.t);
    }
    // 5.1.12 — only orders the packer completed: label printed here, or Canary7
    // has the shipment past packing (staging / consigning / loading / dispatch /
    // closed). Still finishing, errors and Exceptions hand-offs are left out.
    const DONE_RE = /staging|consign|loading|dispatch|closed/i;
    const isDone = r => r.status === 'done' || (r.status === 'mb' && DONE_RE.test(String(r.mbStatus || '')));
    function mine() { return merged().filter(isDone); }
    function today() { const d = new Date().toDateString(); return mine().filter(r => new Date(r.t).toDateString() === d); }

    function updateCount() {
      try {
        const c = document.getElementById('mp-orders-count');
        if (c) { const n = today().length; c.textContent = String(n); c.title = `${n} order${n === 1 ? '' : 's'} packed today`; }
      } catch (_) {}
    }

    const STATUS = {
      done:       ['✓ Label printed', 'ok'],
      finishing:  ['… Finishing', 'run'],
      error:      ['✗ Error', 'err'],
      exceptions: ['⛔ Exceptions', 'err'],
    };
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const hhmm = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const fmt = s => { s = Math.round(s); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    const dayLabel = t => {
      const d = new Date(t), now = new Date();
      if (d.toDateString() === now.toDateString()) return 'Today';
      const y = new Date(now); y.setDate(now.getDate() - 1);
      if (d.toDateString() === y.toDateString()) return 'Yesterday';
      return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
    };
    function statusOf(r) {
      if (r.status === 'mb') {
        const s = String(r.mbStatus || 'Packed');
        return [`✓ ${s}`, /closed|dispatch|loading|consign|staging/i.test(s) ? 'ok' : 'run'];
      }
      return STATUS[r.status] || ['—', ''];
    }
    /** The order's pack time and its ± against the team average (PT, 7 days). */
    function timeChip(r) {
      if (r.sec == null || r.sec < 2) return null;
      const c = el('span', 'mp-orders-time-chip');
      if (r.sec > 600) return null;   // 5.1.12 — a break, not a pack time: show nothing
      c.textContent = fmt(r.sec);
      let a = null; try { a = typeof PT !== 'undefined' && r.cat ? PT.teamAvg(r.cat) : null; } catch (_) {}
      if (a && a.s) {
        const d = Math.round(r.sec - a.s);
        const pm = el('span', 'mp-pt-pm ' + (d <= 0 ? 'good' : 'slow'), `${d <= 0 ? '−' : '+'}${fmt(Math.abs(d))}`);
        c.append(pm);
        c.title = `Pack time ${fmt(r.sec)}: finished ${fmt(r.sec)} after your order before it. Team ${r.cat} average ${fmt(a.s)} (${a.period}).`;
      } else c.title = `Pack time ${fmt(r.sec)}: finished ${fmt(r.sec)} after your order before it.`;
      return c;
    }

    function render() {
      if (!pop) return;
      const rows = mine();
      pop.textContent = '';
      const head = el('div', 'mp-orders-head');
      head.append(el('span', null, `Orders packed by ${me()}`), el('span', 'mp-orders-sub', `${today().length} today · all desks`));
      pop.append(head);
      if (remoteErr && !remote) pop.append(el('div', 'mp-orders-note', `Canary7 history ${remoteErr}: showing this station only.`));
      if (!rows.length) {
        pop.append(el('div', 'mp-orders-empty', remote || remoteErr ? 'No completed orders in the last 7 days.' : 'Loading…'));
        return;
      }
      let day = '';
      const list = el('div', 'mp-orders-list');
      for (const r of rows) {
        const dl = dayLabel(r.t);
        if (dl !== day) { day = dl; list.append(el('div', 'mp-orders-day', dl)); }
        const row = el('div', 'mp-orders-row');
        const st = statusOf(r);
        const main = el('div', 'mp-orders-main');
        main.append(el('span', 'mp-orders-time', hhmm(r.t)), el('span', 'mp-orders-no', r.shipNo || '—'),
          el('span', 'mp-orders-st ' + st[1], st[0]));
        const tc = timeChip(r);
        if (tc) main.append(tc);
        const bits = [];
        if (r.cat) bits.push(r.cat);
        if (r.units) bits.push(`${r.units} unit${r.units === 1 ? '' : 's'}`);
        if (r.boxes) bits.push(`${r.boxes} box${r.boxes === 1 ? '' : 'es'}`);
        if (r.client) bits.push(r.client);
        if (r.tracking) bits.push(r.tracking);
        if ((r.status === 'error' || r.status === 'exceptions') && r.err) bits.push(r.err);
        if (r.mispick) bits.push(`⚠ Mispick: ${r.mispick}`);   // 5.3.0
        const info = el('div', 'mp-orders-info');
        info.append(main, el('div', 'mp-orders-meta', bits.join(' · ')));
        row.append(info);
        if (r.shipNo) {
          const acts = el('div', 'mp-orders-acts');
          const rp = el('button', 'mp-orders-fix mp-orders-reprint', 'Reprint label');
          rp.type = 'button';
          rp.title = `Reprint the label for ${r.shipNo} at this desk`;
          rp.addEventListener('click', ev => { ev.stopPropagation(); reprintFor(r, rp); });
          acts.append(rp);
          row.append(acts);
          const fix = el('button', 'mp-orders-fix', 'Update consignment');
          fix.type = 'button';
          fix.title = `Open Update Consignment for ${r.shipNo}`;
          fix.addEventListener('click', ev => { ev.stopPropagation(); hide(); log('pk_open_uc', { shipmentNo: r.shipNo }); UC.open(r.shipNo); });
          acts.append(fix);
        }
        list.append(row);
      }
      pop.append(list);
    }

    /**
     * 5.1.12 — reprint an order's label. The consignment is the one this station
     * saw at close, else Canary7's consignment for that shipment number created
     * closest to when the order was packed (shipment numbers repeat across
     * clients, so "the latest" is not safe: 152085 also has an older MET625668).
     */
    async function reprintFor(r, btn) {
      const reset = () => setTimeout(() => { btn.textContent = 'Reprint label'; btn.disabled = false; }, 3000);
      btn.disabled = true; btn.textContent = 'Reprinting…';
      try {
        let id = r.consId || null;
        if (!id) {
          const res = await apiGet(`shipment/consignment&shipment_number=${encodeURIComponent(r.shipNo)}&fields=id,consignment_no,created_date&per-page=50`);
          const arr = Array.isArray(res) ? res : (res && Array.isArray(res.items) ? res.items : []);
          const t = (r.t || Date.now()) / 1000;
          const best = arr.filter(c => c && c.id)
            .map(c => ({ c, d: Math.abs(Number(c.created_date || 0) - t) }))
            .sort((a, b) => a.d - b.d)[0];
          if (!best || best.d > 6 * 3600) throw new Error('no label found for this order');
          id = best.c.id;
        }
        await reprintLabel(id);
        btn.textContent = '✓ Sent to printer';
        log('pk_reprint', { shipmentNo: r.shipNo, consignmentId: id });
      } catch (e) {
        btn.textContent = 'Reprint failed';
        btn.title = `Reprint failed: ${e.message}`;
        log('pk_reprint_fail', { shipmentNo: r.shipNo, msg: e.message });
      }
      reset();
    }

    function attach(btn, view) {
      pop = el('div', 'mp-orders-pop');
      pop.id = 'mp-orders-pop';
      pop.style.display = 'none';
      pop.addEventListener('click', e => e.stopPropagation());
      view.append(pop);
      btn.addEventListener('click', e => {
        e.stopPropagation();
        if (pop.style.display === 'block') { hide(); return; }
        render();
        pop.style.display = 'block';
        const vb = view.getBoundingClientRect(), bb = btn.getBoundingClientRect();
        const w = pop.offsetWidth || 560;
        pop.style.left = Math.max(8, Math.min(bb.left - vb.left, vb.width - w - 8)) + 'px';
        btn.classList.add('open');
        fetchRemote(Date.now() - lastFetch > 15000);
        log('pk_open', { count: today().length });
      });
      document.addEventListener('click', e => { if (pop && !pop.contains(e.target) && !btn.contains(e.target)) hide(); });
      updateCount();
      fetchRemote(true);
      setInterval(() => {
        const v = document.getElementById('mp-tab-view');
        if (v && v.style.display === 'none') return;   // not on the pack screen: no polling
        fetchRemote(false);
      }, 10000);
    }
    function hide() {
      if (pop) pop.style.display = 'none';
      const b = document.getElementById('mp-orders-btn');
      if (b) b.classList.remove('open');
    }

    return { upsert, note, exceptions, mine, merged, today, attach, hide, render, fetchRemote,
             set remote(rows) { remote = rows; remoteErr = null; updateCount(); }, get pop() { return pop; } };
  })();


  // ═════════════════════════════════════════════════════════════════════════════
  //  PT — pack-time strip next to "Items to Pack" (5.1.0)
  //
  //  Team  : today's average pack time per order for the job type being packed
  //          (the current profile's category) only, from
  //          Metabase card 1156 through the VM (GET /pack-times). SIBP, MIBP,
  //          Cluster Carton, Cluster Satchel; wholesale is left out.
  //  You   : this packer's last 10 orders today (same card, by Canary7 users.id).
  //  Last  : this packer's last order, measured HERE: time between two pack
  //          completions at this station (the card's definition: 2-600 s counts,
  //          longer is a break). ± against the team average for the category.
  //          Before the first local measurement it shows the card's last pack.
  //  Pack time = gap between a packer's consecutive pack completions (card 780).
  // ═════════════════════════════════════════════════════════════════════════════
  var PT = (() => {
    const VM_URL = 'http://192.168.1.27:8790/pack-times';
    const POLL_MS = 60000, LKEY = 'mp_pack_last';
    const CATS = [['SIBP', 'SIBP'], ['MIBP', 'MIBP'], ['Cluster Carton', 'Carton'], ['Cluster Satchel', 'Satchel']];
    const NL = (typeof __NL !== 'undefined') ? __NL : null;
    const log = (e, d) => { try { if (NL) NL.event(e, d); } catch (_) {} };
    let strip = null, data = null, err = null, inflight = false, lastFetch = 0;

    const uid = () => { try { return currentOperatorWmsId(); } catch (_) { return null; } };
    function catOf(name) {
      const n = String(name || '');
      if (/cluster.*carton/i.test(n)) return 'Cluster Carton';
      if (/cluster.*satchel/i.test(n)) return 'Cluster Satchel';
      if (/sibp|testing\W*do\W*not\W*use/i.test(n)) return 'SIBP';
      if (/mibp/i.test(n)) return 'MIBP';
      return null;
    }
    const curCat = () => { try { return catOf(Session.profile?.name || Session.profile?.profile_name); } catch (_) { return null; } };
    function teamAvg(cat) {
      const t = data && data.team && data.team[cat];
      if (!t) return null;
      // 5.1.3 — today only (card 1156 v3 returns nothing else).
      if (t.today && t.today.n) return { s: t.today.avg_s, n: t.today.n, period: 'today' };
      return null;
    }
    const fmt = s => {
      if (s == null || !isFinite(s)) return '—';
      s = Math.round(s);
      return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };

    function loadLast() {
      try {
        const o = JSON.parse(localStorage.getItem(LKEY) || 'null');
        return o && o.user === uid() && new Date(o.at).toDateString() === new Date().toDateString() ? o : null;
      } catch (_) { return null; }
    }
    function saveLast(o) { try { localStorage.setItem(LKEY, JSON.stringify(o)); } catch (_) {} }

    /** A pack just completed here (FIN.begin, before its SIBP early-out). */
    function packed(shipNo) {
      try {
        const now = Date.now(), prev = loadLast(), cat = curCat();
        if (prev && shipNo && prev.shipNo === shipNo && now - prev.at < 300000) return;   // same order, second call
        const o = { user: uid(), at: now, shipNo: shipNo || null, cat, sec: null };
        if (prev && prev.at) o.sec = Math.round((now - prev.at) / 1000);
        saveLast(o);
        log('pt_packed', { shipmentNo: shipNo, sec: o.sec, cat });
        render();
        setTimeout(() => fetchNow(true), 1500);
      } catch (_) {}
    }

    function fetchNow(force) {
      if (inflight || typeof GM_xmlhttpRequest !== 'function') return;
      if (!force && Date.now() - lastFetch < POLL_MS - 1000) return;
      inflight = true; lastFetch = Date.now();
      const id = uid();
      GM_xmlhttpRequest({
        method: 'GET', url: VM_URL + (id ? `?user_id=${encodeURIComponent(id)}` : ''), timeout: 30000,
        headers: { Accept: 'application/json' },
        onload: r => {
          inflight = false;
          let j = null; try { j = JSON.parse(r.responseText || 'null'); } catch (_) {}
          if (r.status >= 400 || !j || j.ok === false) { err = r.status === 404 ? 'not on the VM yet' : 'unavailable'; }
          else { data = j; err = null; }
          render();
        },
        onerror: () => { inflight = false; err = 'VM unreachable'; render(); },
        ontimeout: () => { inflight = false; err = 'VM slow'; render(); },
      });
    }

    // 5.1.10 — long labels when the title bar has room, short ones when it does not.
    let compact = false, longW = 0;
    const LB = (long, short) => compact ? short : long;
    function fit() {
      try {
        if (!strip || !strip.isConnected) return;
        let spW = 0; document.querySelectorAll('.mp-titlebar-sp').forEach(e => { spW += e.offsetWidth || 0; });
        if (!compact && strip.scrollWidth > strip.clientWidth + 1) { longW = strip.scrollWidth; compact = true; render(true); }
        else if (compact && longW && strip.clientWidth + spW >= longW + 4) { compact = false; render(true); }
      } catch (_) {}
    }
    const chip = (cls, label, val, title) => {
      const c = document.createElement('span');
      c.className = 'mp-pt-chip' + (cls ? ' ' + cls : '');
      if (title) c.title = title;
      const l = document.createElement('span'); l.className = 'mp-pt-l'; l.textContent = label;
      const v = document.createElement('span'); v.className = 'mp-pt-v'; v.textContent = val;
      c.append(l, v);
      return c;
    };

    function render(fromFit) {
      if (!strip) return;
      try {
        const cat = curCat();
        const out = [];
        // 5.1.2 — team average for the job type this packer is packing only.
        const short = cat ? (CATS.find(c => c[0] === cat) || [cat, cat])[1] : null;
        const a = cat ? teamAvg(cat) : null;
        out.push(chip('mp-pt-teamavg', short ? LB(`Team avg per order · ${short}`, `Team · ${short}`) : LB('Team avg per order', 'Team'), a ? fmt(a.s) : '—',
          !cat ? 'Pick a packing profile (SIBP, MIBP, Cluster Carton or Cluster Satchel) to see the team average'
            : a ? `Team ${cat} today: ${fmt(a.s)} average per order over ${a.n} orders`
            : `Team ${cat}: no orders today yet${err ? ` (${err})` : ''}`));

        const u = data && data.user;
        out.push(chip('mp-pt-you', LB('You · Last 10 Shipments', 'You (10)'), u && u.avg_s != null ? fmt(u.avg_s) : '—',
          u ? `Your average over your last ${u.n} order${u.n === 1 ? '' : 's'} today (breaks over 10 min and wholesale left out)` : 'No orders of yours today yet'));

        // Last order: measured here when possible, else the card's last pack.
        const L = loadLast();
        let sec = null, lcat = cat, ref = null, src = '';
        if (L && L.sec != null) { sec = L.sec; lcat = L.cat || cat; ref = L.shipNo; src = 'measured at this station'; }
        else if (u && u.last_s != null) { sec = u.last_s; lcat = u.last_cat || cat; ref = u.last_ref; src = 'from Canary7'; }
        const last = chip('mp-pt-last', LB('Last Shipment', 'Last'), sec == null ? '—' : fmt(sec));
        if (sec != null && sec > 600) {
          last.classList.add('brk');
          last.title = `${ref || 'Last order'}: ${fmt(sec)} since the pack before it, over 10 minutes, so it counts as a break.`;
        } else if (sec != null) {
          const a = teamAvg(lcat);
          if (a && a.s) {
            const d = Math.round(sec - a.s);
            const pm = document.createElement('span');
            pm.className = 'mp-pt-pm ' + (d <= 0 ? 'good' : 'slow');
            pm.textContent = `${d <= 0 ? '−' : '+'}${fmt(Math.abs(d))}`;
            last.append(pm);
            last.title = `${ref || 'Last order'}: ${fmt(sec)} (${src}). Team ${lcat} average ${fmt(a.s)}, so ${d <= 0 ? `${fmt(-d)} faster` : `${fmt(d)} slower`}.`;
          } else last.title = `${ref || 'Last order'}: ${fmt(sec)} (${src})`;
        } else last.title = 'Pack an order to see its time';
        out.push(last);

        strip.textContent = '';
        strip.append(...out);
        strip.classList.toggle('stale', !!err && !data);
        if (!fromFit) fit();
      } catch (_) {}
    }

    function attach(host) {
      if (strip && strip.isConnected) return;
      strip = document.createElement('div');
      strip.className = 'mp-pt';
      strip.id = 'mp-pt';
      host.append(strip);
      render();
      fetchNow(true);
      window.addEventListener('resize', () => fit());
      setInterval(() => {
        if (!strip || !strip.isConnected) return;
        const v = document.getElementById('mp-tab-view');
        if (v && v.style.display === 'none') return;   // not on the pack screen: no polling
        fetchNow(false);
        render();   // the profile may have changed
      }, 5000);
    }

    return { attach, packed, render, fetchNow, catOf, teamAvg, set data(d) { data = d; err = null; render(); }, get data() { return data; } };
  })();

  // ─────────────────────────────────────────────────────────────────────────────
  //  DEBUG HANDLE — on-device console + offline test harness
  //  Read-only surface onto the internals the v3.4.0 fixes turn on.
  // ─────────────────────────────────────────────────────────────────────────────
  try {
    const _g = (typeof unsafeWindow !== 'undefined') ? unsafeWindow : window;
    try { __NL.attach({ Session, ShipmentCache }); } catch (_) {}   // NETLOG
    _g.__malpaPack = {
      // Read from the @version header rather than hand-maintained here. This
      // said '3.4.0' right through the 3.5.0 release and every change on
      // 10–11 Sep, so anyone checking the running build was told the wrong
      // answer with total confidence. GM_info is absent in the Node test
      // harness, hence the literal fallback.
      VERSION,
      Session, ShipmentCache, SourceToteCache, Workflow, get R() { return R; }, EventLog, PF, EP, FK, LV, TG, SL, AB, CF, FIN, JR, JT, SG, OB, UC,
      // 5.3.0 — between-orders guard, Mispick, footer Last shipment + digit colours
      BO, MP, LS, DC, DIGIT_COLOURS, onScan, onLoadTote, updateFooter,
      buildUI, openPack,   // so the harness builds the real UI and a ReferenceError there fails the tests
      mispickHash: (code) => MP.sha256(code),   // make a SUPERVISOR_CODES entry on any desk
      unassignBlockedReason, syncUnassignBusy, flashNote, showMultiToteModal, renderShipCard, unitsInCurrentBox, refuseEmptyBoxClose, onCartonConfirmScan, showClosePrompt, updateCloseButtonReady, ExpectedCartonCache, PK, PT,
      // v3.7.0 — error log internals, so the pipeline can be inspected from
      // the console on a bench instead of guessed at from null columns.
      ShipmentSnapshot, PickerByTote, reportPackError, ERROR_LOG_URL,
      // failure-mode 1
      looksLikeHardCloseFailure,
      verifyContainerClosed,
      closeContainer,
      onNewContainer,
      MAX_PIECES_PER_SHIPMENT,
      PieceCounts,
      piecesForCurrentShipment,
      setPiecesForCurrentShipment,
      CLOSE_HARD_FAIL_SIGNATURES,
      // failure-mode 2
      getDetailsRemaining,
      loadToteInventoryDetailsInBackground,
      resetForNextTote,
      maybeAutoLoadRetainedTote,
      _onConsignFailure,
      updateShipBadge,
      ErroredShipments,
      handOffErroredShipment,
      refuseHandedOffShipment,
      renderErrorLogInto,
      showHandoffBanner,
      assignJobToUser,
      unassignJob,
      printErrorSheet,
      resolveSourceTote,
      currentOperatorName,
      currentOperatorWmsId,
      findJobToHandOff,
      clearToteInputUnlessRetained,
      // consign-only path
      tryConsignPendingContainer,
      fetchConsigningContainer,
      CONSIGNING_PENDING_STATUS_ID,
      createConsignmentPieces,
      // v3.9.2 — close re-entrancy. `onCloseContainer` is the guarded wrapper;
      // `_closeContainer` is the body. Tests drive the wrapper and assert the
      // body runs once, so exporting both is the point, not an oversight.
      onCloseContainer,
      onGlobalKey,
      get closeInFlight() { return _closeInFlight; },
      // empty-parcel recovery
      deleteEmptyContainersForShipment,
      startPostCloseConsigning,
      EMPTY_PARCEL_ERROR_RE,
      // handy from the browser console when poking at endpoints
      apiGet,
      apiPost,
      fetchPackerForContainer,
      resolvePackDeskPrinter,
      clearPrinterCache() { _printerCache = null; },
      fmtSheetTime,
      retoolWorkflowPost,
      HANDOFF_USER_ID,
      HANDOFF_USER_NAME,
      ERROR_SHEET_TEMPLATE_ID,
      get errorSheetConfigured() {
        return !!(ERROR_SHEET_WORKFLOW_URL && ERROR_SHEET_WORKFLOW_KEY);
      },
      get shipmentGen() { return _shipmentGen; },
      bumpShipmentGen() { _shipmentGen++; },
      renderItems,
    };
  } catch (_) {}

  // Offline harness only. Double-gated (CommonJS present AND the harness flag)
  // so a Tampermonkey sandbox that happens to expose `module` can never take
  // this branch and skip tryInject().
  if (typeof module !== 'undefined' && module.exports
      && typeof window !== 'undefined' && window.__MALPA_HARNESS === true) {
    module.exports = window.__malpaPack;
    return;
  }

  tryInject();

})();
