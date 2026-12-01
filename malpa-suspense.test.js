/* Offline test harness for malpa-suspense.user.js.
 *
 * Runs the REAL script source in a stubbed DOM under node - no browser, no jsdom.
 * The DOM stub is the one malpa-replen-menu.test.js uses (copied, not shared, so
 * each script's harness stands alone). Canary7 is stubbed through fetch and the
 * canary7-proxy through GM_xmlhttpRequest.
 *
 * Usage:  node malpa-suspense.test.js
 */
const fs = require('fs');
const vm = require('vm');

const SCRIPT = __dirname + '/malpa-suspense.user.js';
const GLOBAL = '__malpaSuspense';

const src = fs.readFileSync(SCRIPT, 'utf8');

/* ------------------------------------------------------------------ DOM stub */
function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], style: {}, dataset: {}, _text: '', _html: '',
    id: '', checked: false, disabled: false, value: '',
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); },
      contains(c) { return this._s.has(c); },
    },
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
    insertBefore(c, ref) {
      const i = this.children.indexOf(ref);
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      c.parentNode = this; return c;
    },
    get firstChild() { return this.children[0] || null; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    getBoundingClientRect() { return { top: 55, left: 0, width: 480, height: 700 }; },
    _listeners: null,
    addEventListener(type, fn) {
      (this._listeners || (this._listeners = {}));
      (this._listeners[type] || (this._listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      if (this._listeners && this._listeners[type]) {
        this._listeners[type] = this._listeners[type].filter((f) => f !== fn);
      }
    },
    _fire(type) {
      const ev = { type, target: this, currentTarget: this,
        preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, closest: () => null };
      ((this._listeners && this._listeners[type]) || []).slice().forEach((f) => f.call(this, ev));
    },
    _fireKey(k) {
      const ev = { type: 'keydown', key: k, keyCode: k === 'Enter' ? 13 : 0,
        target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, closest: () => null };
      ((this._listeners && this._listeners.keydown) || []).slice().forEach((f) => f.call(this, ev));
    },
    click() { this._fire('click'); },
    focus() {}, blur() {}, setAttribute() {}, getAttribute() { return null; }, closest() { return null; },
    querySelector(sel) { return findIn(this, sel); },
    querySelectorAll(sel) { return findAllIn(this, sel); },
    contains() { return false; },
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
    set textContent(v) { this._text = String(v); this.children = []; },
    get innerText() { return this.textContent; },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); this.children = parseStub(v); },
  };
  // Real elements keep className and classList in sync; the stub must too.
  Object.defineProperty(el, 'className', {
    get() { return [...el.classList._s].join(' '); },
    set(v) { el.classList._s = new Set(String(v).split(/\s+/).filter(Boolean)); },
    enumerable: true,
  });
  return el;
}

// Parses only what innerHTML needs here: tags plus id / class / data-* attributes.
function parseStub(html) {
  const out = [];
  const re = /<(\w+)([^>]*)>/g;
  let m;
  while ((m = re.exec(html))) {
    const el = makeEl(m[1]);
    const attrs = m[2];
    const id = /id="([^"]+)"/.exec(attrs);
    const cls = /class="([^"]+)"/.exec(attrs);
    if (id) el.id = id[1];
    if (cls) el.className = cls[1];
    let d; const dataRe = /data-([\w-]+)="([^"]*)"/g;
    while ((d = dataRe.exec(attrs))) {
      el.dataset[d[1].replace(/-([a-z])/g, (_x, c) => c.toUpperCase())] = d[2];
    }
    out.push(el);
  }
  return out;
}

function walk(root, fn) { for (const c of root.children || []) { fn(c); walk(c, fn); } }
// Attribute filters are dropped; descendant selectors match on their last compound.
function matchesCompound(el, sel) {
  const m = /^([a-zA-Z]*)((?:[.#][\w-]+)*)$/.exec(String(sel).replace(/\[[^\]]*\]/g, ''));
  if (!m) return false;
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const tok of m[2].match(/[.#][\w-]+/g) || []) {
    if (tok[0] === '#') { if (el.id !== tok.slice(1)) return false; }
    else if (!el.classList.contains(tok.slice(1))) return false;
  }
  return true;
}
function matches(el, sel) {
  return String(sel).split(',').some((one) => {
    const parts = one.trim().split(/\s+/).filter(Boolean);
    return parts.length ? matchesCompound(el, parts[parts.length - 1]) : false;
  });
}
function findIn(root, sel) { let hit = null; walk(root, (e) => { if (!hit && matches(e, sel)) hit = e; }); return hit; }
function findAllIn(root, sel) { const h = []; walk(root, (e) => { if (matches(e, sel)) h.push(e); }); return h; }

const documentStub = (() => {
  const doc = makeEl('document');
  doc.head = makeEl('head'); doc.body = makeEl('body');
  doc.appendChild(doc.head); doc.appendChild(doc.body);
  doc.readyState = 'complete'; doc.visibilityState = 'visible'; doc.activeElement = null;
  doc.createElement = (t) => makeEl(t);
  doc.getElementById = (id) => findIn(doc, '#' + id);
  doc.querySelector = (s) => findIn(doc, s);
  doc.querySelectorAll = (s) => findAllIn(doc, s);
  doc.addEventListener = () => {}; doc.removeEventListener = () => {};
  doc.contains = (n) => { let hit = false; walk(doc, (e) => { if (e === n) hit = true; }); return hit; };
  return doc;
})();

/** C7's Angular sidebar, so injectNav() has a real target. */
function addFakeSidebar() {
  const sidebar = makeEl('div'); sidebar.className = 'sidebar';
  const nav = makeEl('nav');
  const ul = makeEl('ul'); ul.className = 'nav';
  const li = makeEl('li'); li.className = 'nav-item'; li.textContent = 'Inventory';
  ul.appendChild(li); nav.appendChild(ul); sidebar.appendChild(nav);
  documentStub.body.appendChild(sidebar);
  return ul;
}

/** C7's tab bar + content with two tabs already open. */
function addFakeTabs() {
  const bar = makeEl('ul'); bar.className = 'nav nav-tabs';
  const panes = makeEl('div'); panes.className = 'tab-content';
  const mk = (name, active) => {
    const li = makeEl('li'); li.className = 'nav-item' + (active ? ' active' : '');
    const a = makeEl('a'); a.className = 'nav-link' + (active ? ' active' : '');
    a.textContent = name; li.appendChild(a); bar.appendChild(li);
    const pane = makeEl('div'); pane.className = 'tab-pane' + (active ? ' active' : '');
    pane.id = 'pane-' + name; panes.appendChild(pane);
    return { li, pane };
  };
  const first = mk('Shipments', false), second = mk('Enquiry', true);
  documentStub.body.appendChild(bar); documentStub.body.appendChild(panes);
  return { bar, panes, first, second };
}

/* --------------------------------------------------------------- run the script */
function MutationObserverStub() {}
MutationObserverStub.prototype.observe = function () {};
MutationObserverStub.prototype.disconnect = function () {};


const sandbox = {
  console, document: documentStub,
  localStorage: memStore(), sessionStorage: memStore(),
  location: { href: 'https://malpa.canary7.com/index.php', origin: 'https://malpa.canary7.com' },
  navigator: {},
  MutationObserver: MutationObserverStub,
  XMLHttpRequest: function () {},
  fetch: () => Promise.reject(new Error('no network in harness')),
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  addEventListener: () => {}, removeEventListener: () => {},
  encodeURIComponent, URL, Date, Math, JSON, Number, String, Array, Object, Boolean, Error, Map, Set, Promise, isFinite, parseInt,
};
function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)),
           key: (i) => [...m.keys()][i], get length() { return m.size; } };
}
sandbox.window = sandbox;
sandbox.XMLHttpRequest.prototype = { open() {}, setRequestHeader() {} };
sandbox.localStorage.setItem('access_token', 'ey' + 'x'.repeat(40) + '.abc.def');
sandbox.localStorage.setItem('username', 'jude');

/* canary7-proxy: route by path fragment. A value of { __status, body } is an error response. */
const gmCalls = [];
let gmRoutes = {};
sandbox.GM_xmlhttpRequest = (opts) => {
  gmCalls.push(opts);
  let status = 200, body = { ok: true };
  for (const [frag, value] of Object.entries(gmRoutes)) {
    if (opts.url.includes(frag)) {
      const v = typeof value === 'function' ? value(opts) : value;
      if (v && v.__status) { status = v.__status; body = v.body; } else body = v;
      break;
    }
  }
  Promise.resolve().then(() => opts.onload({ status, responseText: JSON.stringify(body) }));
};

const fakeNavUl = addFakeSidebar();
vm.createContext(sandbox);
try { vm.runInContext(src, sandbox, { filename: SCRIPT }); }
catch (e) { console.log('script threw while booting: ' + e.message); }

const T = sandbox.window[GLOBAL];
if (!T) { console.log('FATAL: script did not expose window.' + GLOBAL); process.exit(1); }

/* ------------------------------------------------------------------- assertions */
let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + '\n        got  ' + g + '\n        want ' + w); }
};
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '  (' + detail + ')' : '')); }
};
const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const throwsMsg = async (p) => { try { await p; return null; } catch (e) { return e.message; } };

/** Canary7 through fetch. Route by URL fragment; first match wins. Records url + init. */
let calls = [];
function stubFetch(routes) {
  calls = [];
  sandbox.fetch = (url, init) => {
    calls.push({ url, init: init || {} });
    let payload = [], status = 200;
    for (const [frag, value] of Object.entries(routes)) {
      if (url.includes(frag)) {
        const v = typeof value === 'function' ? value(url, init) : value;
        if (v && v.__status) { status = v.__status; payload = v.body; } else payload = v;
        break;
      }
    }
    return Promise.resolve({ ok: status < 400, status, text: () => Promise.resolve(JSON.stringify(payload)) });
  };
}

const NOW = Date.now();
const CARD_ROWS = [
  { inventory_id: 11, location_id: 501, location_code: 'A1-B01-S11', item_id: 71, item_code: 'SKU-ONE', description: 'Blue mug', company_id: 46, company_code: 'MA-TRL',
    item_unit_of_measure_id: 81, factor: 1, uom: 'Each', suspended_quantity: 3, on_hand_quantity: 10, allocated_quantity: 0, inventory_status: 'available',
    suspended_at: Math.floor((NOW - 90 * 60000) / 1000), suspended_by: null, orders_unable_to_allocate: 2 },
  { inventory_id: 12, location_id: 502, location_code: 'A1-B02-S11', item_id: 72, item_code: 'SKU-CTN', description: 'Carton of 6', company_id: 46, company_code: 'MA-TRL',
    item_unit_of_measure_id: 82, factor: 6, uom: 'CTN', suspended_quantity: 12, on_hand_quantity: 24, allocated_quantity: 0, inventory_status: 'available',
    suspended_at: Math.floor((NOW - 3 * 86400000) / 1000), suspended_by: 'sam', orders_unable_to_allocate: 0 },
  { inventory_id: 13, location_id: 503, location_code: 'A1-B03-S11', item_id: 73, item_code: 'SKU-GONE', company_id: 46, suspended_quantity: 0 }
];
const LOG_ROWS = [
  { item_code: 'SKU-ONE', transaction_type: 'picking', direction: 'from', location_code: 'A1-B01-S11', quantity: -1, transaction_time: new Date(NOW - 100 * 60000).toISOString(), username: 'alex' },
  { item_code: 'SKU-ONE', transaction_type: 'Short Pick', direction: 'from', location_code: 'A1-B01-S11', quantity: 0, transaction_time: new Date(NOW - 95 * 60000).toISOString(), username: 'riley' },
  { item_code: 'SKU-ONE', transaction_type: 'transfer', direction: 'to', location_code: 'A1-B01-S11', quantity: 5, transaction_time: new Date(NOW - 5 * 86400000).toISOString(), username: 'sam' },
  { item_code: 'SKU-ONE', transaction_type: 'Adjustment', direction: 'from', location_code: 'B9-B01-S11', quantity: -2, transaction_time: new Date(NOW - 6 * 86400000).toISOString(), username: 'kim' },
  { item_code: 'SKU-ONE', transaction_type: 'Receiving Check In', direction: 'to', location_code: 'RCV-DOCK', quantity: 20, transaction_time: new Date(NOW - 9 * 86400000).toISOString(), username: 'kim' },
  { item_code: 'SKU-ONE', transaction_type: 'replenishment', direction: 'to', location_code: 'A1-B01-S11', quantity: 6, transaction_time: new Date(NOW - 2 * 86400000).toISOString(), username: 'lee' }
];

(async () => {
  console.log('\n1. Pure logic');
  eq('toMs: unix seconds', T.toMs(1700000000), 1700000000000);
  eq('toMs: ms kept', T.toMs(1700000000000), 1700000000000);
  eq('toMs: blank is null', T.toMs(''), null);
  eq('fmtAge: minutes under an hour', T.fmtAge(NOW - 59 * 60000, NOW), '59m');
  eq('fmtAge: hours and minutes', T.fmtAge(NOW - 61 * 60000, NOW), '1h 1m');
  eq('fmtAge: days and hours', T.fmtAge(NOW - (51 * 60 + 5) * 60000, NOW), '2d 3h');
  eq('fmtAge: just now', T.fmtAge(NOW - 10000, NOW), 'now');
  eq('ageClass: amber after 4h, red after a day', [T.ageClass(NOW - 3600000, NOW), T.ageClass(NOW - 5 * 3600000, NOW), T.ageClass(NOW - 25 * 3600000, NOW)], ['', 'warn', 'crit']);
  const r1 = T.normRow(CARD_ROWS[0]), r2 = T.normRow(CARD_ROWS[1]);
  eq('normRow: base quantities, factor, ids', [r1.invId, r1.suspBase, r1.factor, r2.factor, r2.uom, r1.orders], [11, 3, 1, 6, 'CTN', 2]);
  eq('sortRows: longest suspended first', T.sortRows([r1, r2]).map(r => r.invId), [12, 11]);
  eq('findSuspender: the short-pick row wins over a later pick', T.findSuspender(LOG_ROWS, r1).username, 'riley');
  eq('findSuspender: falls back to the latest pick from this bin', T.findSuspender(LOG_ROWS.filter(l => !/short/i.test(l.transaction_type)), r1).username, 'alex');
  eq('findSuspender: nothing at this bin -> null', T.findSuspender(LOG_ROWS, Object.assign({}, r1, { locCode: 'Z9' })), null);
  eq('classifyMove', ['Transfer', 'Inventory Adjustment', 'Receiving Check In', 'replenishment', 'picking'].map(T.classifyMove), ['transfer', 'adjust', 'checkin', 'replen', null]);
  eq('movementRows: only the four types, newest first', T.movementRows(LOG_ROWS, 'all').map(l => l.kind), ['replen', 'transfer', 'adjust', 'checkin']);
  eq('movementRows: one type', T.movementRows(LOG_ROWS, 'adjust').map(l => l.location_code), ['B9-B01-S11']);
  const w = T.logWindow(new Date(2026, 10, 30).getTime(), 30);
  eq('logWindow: 30 days back', [w.start_date, w.end_date], ['2026-10-31', '2026-11-30']);
  eq('bookoutDecision: whole numbers only', T.bookoutDecision(r1, '1.5').ok, false);
  ok('bookoutDecision: capped at on-hand', /Only 4 CTN/.test(T.bookoutDecision(r2, 5).error));
  eq('bookoutDecision: base = units x factor', T.bookoutDecision(r2, 2), { ok: true, base: 12 });
  eq('defaultBookoutUnits: the suspended amount in the record UOM', [T.defaultBookoutUnits(r1), T.defaultBookoutUnits(r2)], [3, 2]);
  eq('bookoutBody: proven multi-adjust shape, negative, record UOM, tidied comment', T.bookoutBody(r2, 2, '  not   in the bin '), [{ id: 12, adjustment_type_id: '8', quantity: -2, reason_code: 'Cycle Count', comment: 'not in the bin' }]);
  const o = T.normOrder({ shipment_header_id: 9, shipment_number: 'S100', leading_status_id: 3, quantity: 2, on_hold: 0 });
  eq('normOrder: status 3 is allocated, named', [o.kind, o.statusName, o.onHold], ['allocated', 'Pick Pending', false]);
  eq('normOrder: pool is unallocated', T.normOrder({ leading_status_id: 1 }).kind, 'unallocated');
  const tp = T.trainingPayload(Object.assign({}, r1, { suspendedBy: 'riley' }), '  behind the box ');
  eq('trainingPayload: short-picker, reporter, trimmed comment', [tp.short_picked_by, tp.reported_by, tp.comment, tp.location_code], ['riley', 'jude', 'behind the box', 'A1-B01-S11']);
  eq('trainingPayload: blank comment is null', T.trainingPayload(r1, '   ').comment, null);

  console.log('\n2. Sidebar item and badge');
  const navLi = fakeNavUl.children.find(c => c.id === 'msp-nav-li');
  ok('Suspense injected into the sidebar', !!navLi);
  ok('nav carries a badge element', /id="msp-nav-badge"/.test(navLi.children[0].innerHTML));
  const badge = () => sandbox.document.getElementById('msp-nav-badge');
  gmRoutes = { '/suspense/count': { ok: true, count: 5 } };
  await T.refreshBadge(); await flush();
  eq('badge shows the count', [badge().hidden, badge().textContent], [false, '5']);
  gmRoutes = { '/suspense/count': { ok: true, count: 0 } };
  await T.refreshBadge();
  eq('badge hidden at 0', badge().hidden, true);
  gmRoutes = { '/suspense/count': { ok: true, count: 150 } };
  await T.refreshBadge();
  eq('badge caps at 99+', badge().textContent, '99+');
  gmRoutes = { '/suspense/count': { __status: 503, body: { ok: false, not_configured: 'SUSPENSE_LIST_CARD_ID' } } };
  T.R.badge = null; await T.refreshBadge();
  eq('badge hidden when the proxy cannot answer', badge().hidden, true);

  console.log('\n3. Opening: the table');
  addFakeTabs();
  gmRoutes = { '/suspense/list': { ok: true, rows: CARD_ROWS }, '/suspense/audit': { ok: true } };
  stubFetch({ 'logging/inventory_log/list': LOG_ROWS });
  T.open(); await flush(20);
  eq('records with suspense left, oldest first (zero-suspense row dropped)', T.S.rows.map(r => r.invId), [12, 11]);
  eq('badge follows the open list', badge().textContent, '2');
  const bodyH = () => sandbox.document.getElementById('msp-body').innerHTML;
  ok('headings are the full names, in order, after the unlabelled actions column',
    /<span><\/span><span>Location<\/span><span>Item<\/span><span>Quantity<\/span><span>Suspended By<\/span><span>Time Suspended<\/span><span>Orders Unable To Allocate<\/span><\/div>/.test(bodyH()));
  ok('headings are never cut off (no ellipsis on .msp-th)', /\.msp-th span\{white-space:nowrap;\}/.test(src) && !/\.msp-th span\{[^}]*(overflow:hidden|ellipsis)/.test(src));
  ok('everything left-aligned like Canary7: no right/centre rules on data or headings, badge at the start',
    !/\.msp-td\.msp-(num|age)\{[^}]*text-align:right/.test(src) && !/\.msp-th \.msp-[rc]\{/.test(src) && /\.msp-ord\{justify-self:start;/.test(src));
  ok('carton row shows units in the record UOM (12 EA / 6 = 2)', /A1-B02-S11<\/span><span class="msp-td msp-item"[^>]*>SKU-CTN<\/span><span class="msp-td msp-num">2</.test(bodyH()));
  ok('age is red after a day', /msp-age crit">3d 0h/.test(bodyH()));
  ok('orders badge highlighted when > 0', /msp-ord has">2</.test(bodyH()));
  ok('actions (dots) are the FIRST cell of every row', /role="row" data-act="menu" data-id="11"><button class="msp-dots"/.test(bodyH()) && /<span><\/span><span>Location<\/span>/.test(bodyH()));
  ok('table sits in a sideways-scroll container', /<div class="msp-tscroll"><div class="msp-table"/.test(bodyH()));
  ok('CSS: columns keep real widths and the container scrolls', /\.msp-tscroll\{overflow-x:auto/.test(src) && /\.msp-tr\{display:grid;grid-template-columns:36px 118px/.test(src));
  const logCall = calls.find(c => c.url.includes('logging/inventory_log/list'));
  ok('suspended-by read from the logging service with x-access-token', !!logCall && /^Bearer /.test(logCall.init.headers['x-access-token']) && /item_code=SKU-ONE/.test(logCall.url));
  eq('only the row without suspended_by was looked up', calls.filter(c => c.url.includes('inventory_log')).length, 1);
  eq('suspended-by filled from the log', T.S.rows.find(r => r.invId === 11).suspendedBy, 'riley');
  ok('tab added to the C7 tab bar with its badge', !!sandbox.document.getElementById('msp-tab-li') && !!sandbox.document.getElementById('msp-tab-badge'));
  {
    // stgauth's CORS preflight rejects x-access-token: a legacy call carrying it never leaves the browser.
    stubFetch({ 'clear-suspense': null, 'inventory/inventory': [{ id: 11, suspended_quantity: 0, on_hand_quantity: 10 }] });
    const rr = T.S.rows.find(r => r.invId === 11); const keep = rr.suspBase; rr.suspBase = 3;
    await T.clearSuspense(rr);
    rr.suspBase = keep;
    const legacy = calls.filter(c => c.url.includes('stgauth.canary7.com'));
    ok('legacy (stgauth) calls never carry x-access-token (CORS preflight would block them)', legacy.length >= 2 && legacy.every(c => !('x-access-token' in c.init.headers)));
    ok('legacy calls still carry Authorization + x-warehouse-id', legacy.every(c => /^Bearer /.test(c.init.headers.Authorization) && 'x-warehouse-id' in c.init.headers));
  }

  console.log('\n4. Row menu');
  const root = sandbox.document.getElementById('msp-root');
  const clickAct = (act, data) => {
    const el = { dataset: Object.assign({ act }, data || {}) };
    root._listeners.click.forEach(f => f({ target: { closest: () => el, classList: { contains: () => false } } }));
  };
  clickAct('menu', { id: '11' });
  const ovH = () => sandbox.document.getElementById('msp-overlay').innerHTML;
  ['See allocated orders', 'Send orders back to pool', 'Book out inventory', 'Send ticket to client', 'Clear suspense', 'Last movements', 'Request user training']
    .forEach(l => ok('menu offers "' + l + '"', ovH().includes(l)));
  clickAct('closeSheet');
  eq('cancel closes it', ovH(), '');

  console.log('\n5. Clear suspense - the read-back decides');
  const row = T.S.rows.find(r => r.invId === 11);
  stubFetch({ 'clear-suspense': null, 'inventory/inventory': [{ id: 11, location_id: 501, suspended_quantity: 0, on_hand_quantity: 10 }, { id: 99, suspended_quantity: 4 }] });
  await T.clearSuspense(row);
  ok('clear-suspense called with the record id', calls[0].url.includes('inventory/inventory/clear-suspense&id=11'));
  eq('row suspense now 0', row.suspBase, 0);
  row.suspBase = 3;
  stubFetch({ 'clear-suspense': null, 'inventory/inventory': [{ id: 11, suspended_quantity: 3, on_hand_quantity: 10 }] });
  ok('still suspended after a 200 -> error, not success', /still suspended/.test(await throwsMsg(T.clearSuspense(row))));

  console.log('\n6. Book out');
  const has = (k) => calls.some(c => c.url.includes(k));
  stubFetch({ 'clear-suspense': null, 'multi-adjust': { success: true },
    'inventory/inventory': () => [{ id: 11, suspended_quantity: has('clear-suspense') ? 0 : 3, on_hand_quantity: has('multi-adjust') ? 8 : 10 }] });
  row.suspBase = 3; row.onHand = 10;
  eq('book out 2 returns base units', await T.bookOut(row, 2, 'not in the bin'), 2);
  const order = calls.map(c => c.url.includes('clear-suspense') ? 'clear' : c.url.includes('multi-adjust') ? 'adjust' : 'read');
  eq('adjust, read back, THEN clear suspense, read back', order, ['adjust', 'read', 'clear', 'read']);
  eq('suspense cleared after the book-out', [row.suspBase, row.clearWarn], [0, null]);
  const adj = calls.find(c => c.url.includes('multi-adjust'));
  eq('multi-adjust body carries reason "Cycle Count" and the comment', JSON.parse(adj.init.body), [{ id: 11, adjustment_type_id: '8', quantity: -2, reason_code: 'Cycle Count', comment: 'not in the bin' }]);
  row.suspBase = 3; row.onHand = 10;
  stubFetch({ 'multi-adjust': { success: true }, 'inventory/inventory': [{ id: 11, suspended_quantity: 3, on_hand_quantity: 10 }] });
  ok('no comment -> refused before any call', /Enter a comment/.test(await throwsMsg(T.bookOut(row, 2))) && calls.length === 0);
  ok('blank / too-short comment -> refused before any call', /Enter a comment/.test(await throwsMsg(T.bookOut(row, 2, '   '))) && /Enter a comment/.test(await throwsMsg(T.bookOut(row, 2, 'ok'))) && calls.length === 0);
  eq('multi-adjust is a POST with JSON', [adj.init.method, adj.init.headers['Content-Type']], ['POST', 'application/json']);
  row.suspBase = 3; row.onHand = 10;
  stubFetch({ 'clear-suspense': null, 'multi-adjust': { __status: 500, body: { code: 1201, message: 'quantity not enough' } }, 'inventory/inventory': [{ id: 11, suspended_quantity: 3, on_hand_quantity: 10 }] });
  await throwsMsg(T.bookOut(row, 2, 'not in the bin'));
  ok('adjust fails -> suspense is NOT cleared', !calls.some(c => c.url.includes('clear-suspense')));
  row.suspBase = 3; row.onHand = 10;
  stubFetch({ 'clear-suspense': null, 'multi-adjust': { success: true },
    'inventory/inventory': () => [{ id: 11, suspended_quantity: 3, on_hand_quantity: has('multi-adjust') ? 8 : 10 }] });
  eq('clear fails after the book-out -> still returns the booked base (never a second book-out)', await T.bookOut(row, 2, 'not in the bin'), 2);
  ok('...and says to clear suspense from the menu', /Clear suspense from the menu/.test(row.clearWarn || ''));
  row.suspBase = 0; row.onHand = 10;
  stubFetch({ 'multi-adjust': {}, 'inventory/inventory': [{ id: 11, suspended_quantity: 0, on_hand_quantity: 10 }] });
  ok('on-hand unchanged after a 200 -> error', /expected 8/.test(await throwsMsg(T.bookOut(row, 2, 'not in the bin'))));
  ok('over on-hand is refused before any call', /Only 10/.test(await throwsMsg(T.bookOut(row, 11, 'not in the bin'))));

  console.log('\n7. Send to pool - LINE level only, line status read back');
  // Order S100 has two lines: 7001 is this item's (the card names it), 7002 is another item's.
  let lineSt = { 7001: 3, 7002: 3 };
  const linesFor = (hid) => () => [{ id: 7001, shipment_header_id: hid, leadingStatus: lineSt[7001] }, { id: 7002, shipment_header_id: hid, leadingStatus: lineSt[7002] }];
  const poolRoutes = (hStatus, onSend, hid) => ({
    'shipment-detail/send-to-pool': (u) => { if (onSend) onSend(u); return null; },
    'shipment/shipment-detail': linesFor(hid || 900),
    'shipment/shipment-header': () => [{ id: 900, shipment_number: 'S100', leading_status_id: hStatus }]
  });
  stubFetch(poolRoutes(3, (u) => { lineSt[Number(u.split('id=')[1])] = 1; }));
  const ord = T.normOrder({ shipment_header_id: 900, shipment_number: 'S100', company_id: 46, leading_status_id: 3, kind: 'allocated', shipment_detail_ids: '7001' });
  eq('card line ids parsed', ord.detailIds, ['7001']);
  eq('pick pending line -> moved', await T.sendToPool(ord), 'moved');
  const sends = calls.filter(c => c.url.includes('/send-to-pool'));
  eq('ONLY this item\'s line is sent, on the outbound line route', sends.map(c => c.url), ['https://malpa.canary7.com/outbound/api/wms/v1/shipment/shipment-detail/send-to-pool?id=7001']);
  ok('the whole-order send-to-pool is never called', !calls.some(c => c.url.includes('shipment-header/send-to-pool')));
  eq('the other line on the order is untouched', lineSt[7002], 3);
  ok('lines read back by header id with leadingStatus', calls.some(c => /shipment\/shipment-detail\?shipment_header_id=900&expand=leadingStatus/.test(c.url)));
  ok('header found by company + number', calls[0].url.includes('shipment-header?company_id=46&shipment_number=S100'));
  calls.length = 0;
  eq('line already in pool -> no send', await T.sendToPool(ord), 'already');
  ok('...and no send-to-pool call', !calls.some(c => c.url.includes('send-to-pool')));
  lineSt = { 7001: 3, 7002: 3 };
  stubFetch(poolRoutes(5));
  ok('order past Pick Pending refused before any send', /cannot go back/.test(await throwsMsg(T.sendToPool(ord))) && !calls.some(c => c.url.includes('send-to-pool')));
  stubFetch(poolRoutes(3, null));
  ok('200 but the line still pick pending -> error, not success', /line is still Pick Pending/.test(await throwsMsg(T.sendToPool(ord))));
  stubFetch(poolRoutes(3, null, 901));
  ok('line read that ignored the header filter -> refused', /another order's lines/.test(await throwsMsg(T.sendToPool(ord))) && !calls.some(c => c.url.includes('send-to-pool')));
  ok('no line id from the card -> refused, nothing sent', /no line for this item/.test(await throwsMsg(T.sendToPool(T.normOrder({ shipment_header_id: 900, shipment_number: 'S100', leading_status_id: 3 })))));

  console.log('\n6b. Book-out screen requires a comment');
  sandbox.document.getElementById('msp-root').hidden = false;
  T.S.row = row; T.S.screen = 'bookout'; T.S.busy = false; T.R.bookUnits = '1'; T.R.bookComment = ''; T.R.alsoTicket = false;
  T.renderBody(); T.renderDock();
  ok('book-out screen shows a required comment field', /id="msp-bo-comment"/.test(sandbox.document.getElementById('msp-body').innerHTML) && /Comment <small>\(required\)<\/small>/.test(sandbox.document.getElementById('msp-body').innerHTML));
  ok('book-out button disabled with no comment', /data-act="doBookout" disabled>Enter a comment to book out/.test(sandbox.document.getElementById('msp-dock').innerHTML));
  T.R.bookComment = 'found 0 in the bin'; T.renderDock();
  ok('book-out button enabled once a comment is typed', /data-act="doBookout">Book out 1 EA/.test(sandbox.document.getElementById('msp-dock').innerHTML));
  T.S.screen = 'ticket'; T.R.alsoBookout = true; T.R.bookComment = ''; T.renderBody();
  ok('ticket + "also book out" shows the comment field too', /id="msp-bo-comment"/.test(sandbox.document.getElementById('msp-body').innerHTML));
  T.R.alsoBookout = false; T.R.bookComment = '';

  console.log('\n6c. See all locations');
  // Shape of a real Inventory Enquiry record (legacy inventory/inventory with expand, 1 Dec 2026).
  const encRec = (id, loc, item, extra) => Object.assign({ id, location_id: id + 1, on_hand_quantity: 12, allocated_quantity: 0, suspended_quantity: 0, in_transit_quantity: 0,
    inventory_status: 'available', license_plate_no: null, is_with_user: 0, item: { item_code: item, company_id: 46 },
    itemUnitOfMeasure: { factor: 6, unitOfMeasure: { name: 'Carton' } }, location: { location_code: loc }, onHandUnits: 2, allocatedUnits: 0, suspendedUnits: 0 }, extra || {});
  stubFetch({ 'inventory/inventory': [
    encRec(21, 'B2-B01-S11', 'SKU-ONE', { in_transit_quantity: 6 }),
    encRec(11, 'A1-B01-S11', 'SKU-ONE', { suspended_quantity: 6, suspendedUnits: 1 }),
    encRec(31, 'USER-0465-0Training6', 'SKU-ONE', { is_with_user: 1, license_plate_no: 'R166' }),
    encRec(41, 'C1-B01-S11', 'SKU-ONE-XL')] });             // a LIKE match for another SKU - must be dropped
  delete T.R.locs[row.itemCode + '|' + row.companyId];
  const locs = await T.fetchLocs(row);
  const lc = calls.find(c => c.url.includes('inventory/inventory'));
  ok('reads Inventory Enquiry for the item + client with units expanded', /r=inventory\/inventory&item_code=SKU-ONE&company_id=46&expand=item%2Clocation%2CitemUnitOfMeasure\.unitOfMeasure%2ConHandUnits/.test(lc.url));
  eq('only exact item matches, sorted by location', locs.map(l => l.locCode), ['A1-B01-S11', 'B2-B01-S11', 'USER-0465-0Training6']);
  eq('quantities in the record unit (12 EA / 6 = 2 Carton; 6 EA in transit = 1)', [locs[1].onHand, locs[1].unit, locs[1].transit], [2, 'Carton', 1]);
  T.S.row = row; T.S.screen = 'locs'; T.renderBody();
  const locH = sandbox.document.getElementById('msp-body').innerHTML;
  ok('full headings, in order', /<span>Location<\/span><span>Unit<\/span><span>On Hand<\/span><span>Allocated<\/span><span>Suspended<\/span><span>In Transit<\/span><span>Status<\/span>/.test(locH));
  ok('this record\'s location highlighted', /msp-ltr msp-here" role="row"><span class="msp-td msp-loc">A1-B01-S11/.test(locH));
  ok('suspended quantity flagged, licence plate and user stock shown', /msp-susp">1</.test(locH) && /LP R166/.test(locH) && />with user</.test(locH));
  ok('total row in EA (36 on hand, 6 suspended, 6 in transit)', /Total \(EA\)<\/span><span><\/span><span class="msp-td msp-num">36<\/span><span class="msp-td msp-num">0<\/span><span class="msp-td msp-num">6<\/span><span class="msp-td msp-num">6</.test(locH));
  ok('scrolls sideways like the main table', /<div class="msp-tscroll"><div class="msp-table"[^>]*>.*msp-ltr msp-th/.test(locH));
  {
    const root = sandbox.document.getElementById('msp-root');
    T.S.menu = String(row.invId); T.renderOverlay ? T.renderOverlay() : T.render();
    ok('row menu offers "See all locations"', /See all locations/.test(sandbox.document.getElementById('msp-overlay').innerHTML));
    T.S.menu = null;
  }

  console.log('\n7b. Send orders back to pool screen');
  T.R.orders[row.invId] = { at: Date.now(), rows: [
    T.normOrder({ shipment_header_id: 900, shipment_number: 'S100', company_id: 46, leading_status_id: 3, kind: 'allocated', shipment_detail_ids: '7001' }),
    T.normOrder({ shipment_header_id: 901, shipment_number: 'S101', company_id: 46, leading_status_id: 2, kind: 'allocated', shipment_detail_ids: '7003' }),
    T.normOrder({ shipment_header_id: 902, shipment_number: 'S102', company_id: 46, leading_status_id: 1, kind: 'unallocated', shipment_detail_ids: '7004' })] };
  T.S.row = row; T.R.poolSel = { 900: true };       // stale selection must not survive opening the screen
  T.S.rows = T.S.rows || [row];
  sandbox.document.getElementById('msp-root').hidden = false;
  {
    const root = sandbox.document.getElementById('msp-root');
    const el = { dataset: { act: 'openPool', id: String(row.invId) } };
    root._listeners.click.forEach(f => f({ target: { closest: () => el, classList: { contains: () => false } } }));
  }
  const poolH = sandbox.document.getElementById('msp-body').innerHTML;
  const dockH = sandbox.document.getElementById('msp-dock').innerHTML;
  eq('opens the pool screen', T.S.screen, 'pool');
  ok('lists the orders allocated to this record (S100, S101)', /S100/.test(poolH) && /S101/.test(poolH));
  ok('does NOT list orders unable to allocate (S102, already in pool)', !/S102/.test(poolH));
  ok('each order has a pool checkbox', (poolH.match(/data-psel="/g) || []).length === 2);
  ok('nothing pre-ticked when the screen opens', !/checked/.test(poolH) && Object.keys(T.R.poolSel).length === 0);
  ok('send button disabled until something is ticked', /data-act="poolSelected" disabled/.test(dockH) && /Tick the orders/.test(dockH));
  T.R.poolSel = { 901: true }; T.renderDock();
  ok('ticking one enables "Send 1 line to pool"', /data-act="poolSelected">Send 1 line to pool</.test(sandbox.document.getElementById('msp-dock').innerHTML));
  T.R.poolSel = {}; T.S.screen = 'orders'; T.renderBody(); T.renderDock();
  const ordH = sandbox.document.getElementById('msp-body').innerHTML;
  ok('See allocated orders is view-only (no checkboxes, no pool button)', !/msp-check/.test(ordH) && !/poolSelected/.test(sandbox.document.getElementById('msp-dock').innerHTML));
  ok('See allocated orders names the record, and still shows unable-to-allocate', /Allocated to this inventory record \(2\)/.test(ordH) && /Unable to allocate \(1\)/.test(ordH));

  console.log('\n8. Ticket and training go through the proxy');
  gmCalls.length = 0;
  gmRoutes = { '/suspense/ticket': { ok: true, tickets: [{ id: 49800, shipment_number: 'S100' }] }, '/suspense/audit': { ok: true }, '/suspense/training': { ok: true, ts: '1.2' }, '/suspense/list': { ok: true, rows: CARD_ROWS } };
  T.S.row = row; T.S.screen = 'ticket';
  await T.doResolve(row, { bookout: false, ticket: true, orders: [ord] });
  const tk = gmCalls.find(c => c.url.endsWith('/suspense/ticket'));
  const tkBody = JSON.parse(tk.data);
  eq('ticket payload: company, item, orders', [tkBody.company_id, tkBody.item_code, tkBody.orders], [46, 'SKU-ONE', [{ shipment_header_id: 900, shipment_number: 'S100' }]]);
  ok('ticket POST carries the operator token and name', /^Bearer ey/.test(tk.headers.Authorization) && tk.headers['x-malpa-user'] === 'jude');
  ok('success banner names the ticket', /Ticket #49800 sent to MA-TRL/.test(T.S.msg.text));
  gmRoutes['/suspense/ticket'] = { __status: 503, body: { ok: false, not_configured: 'ZENDESK_API_TOKEN' } };
  await T.doResolve(row, { bookout: false, ticket: true, orders: [ord] });
  ok('unconfigured Zendesk is named on screen', T.S.msg.kind === 'err' && /not set up on the Malpa proxy yet \(ZENDESK_API_TOKEN\)/.test(T.S.msg.text));
  await T.doResolve(row, { bookout: false, ticket: true, orders: [] });
  ok('ticket with no orders refused', /at least one order/.test(T.S.msg.text));
  row.suspendedBy = 'riley';
  T.S.row = row; T.S.screen = 'training';
  await T.doTraining(row, 'found it behind');
  const trBody = JSON.parse(gmCalls.find(c => c.url.endsWith('/suspense/training')).data);
  eq('training payload names the short-picker and comment', [trBody.short_picked_by, trBody.comment], ['riley', 'found it behind']);
  ok('training success returns to the list', T.S.screen === 'list' && /further-training-required for riley/.test(T.S.msg.text));

  console.log('\n9. Proxy not set up');
  T.S.rows = null; T.S.listAt = 0;
  gmRoutes = { '/suspense/list': { __status: 503, body: { ok: false, not_configured: 'SUSPENSE_LIST_CARD_ID' } } };
  await T.loadList(true); T.render();
  ok('list explains what is missing', /not set up on the Malpa proxy yet \(SUSPENSE_LIST_CARD_ID\)/.test(bodyH()));
  gmRoutes = { '/suspense/list': { __status: 404, body: { error: 'unknown route' } } };
  await T.loadList(true);
  ok('route missing entirely is named too', /not installed on the Malpa proxy/.test(T.S.listError));

  console.log('\n10. Close leaves Canary7 as it was');
  T.closeUI();
  ok('our tab and pane removed', !sandbox.document.getElementById('msp-tab-li') && !sandbox.document.getElementById('msp-tab-view'));

  console.log('\n' + (fail === 0 ? 'ALL ' + pass + ' CHECKS PASSED' : pass + ' passed, ' + fail + ' FAILED'));
  process.exit(fail === 0 ? 0 : 1);
})();
