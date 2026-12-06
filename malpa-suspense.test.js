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
  eq('sortRows: no blocked orders anywhere -> most unable-to-allocate first', T.sortRows([r1, r2]).map(r => r.invId), [11, 12]);
  {
    const a = T.normRow(Object.assign({}, CARD_ROWS[0], { inventory_id: 1, orders_blocked: 1, orders_unable_to_allocate: 0 }));
    const b = T.normRow(Object.assign({}, CARD_ROWS[0], { inventory_id: 2, orders_blocked: 4, orders_unable_to_allocate: 0 }));
    const c = T.normRow(Object.assign({}, CARD_ROWS[0], { inventory_id: 3, orders_blocked: 0, orders_unable_to_allocate: 9 }));
    const d = T.normRow(Object.assign({}, CARD_ROWS[1], { inventory_id: 4, orders_blocked: 0, orders_unable_to_allocate: 0 }));
    const e = T.normRow(Object.assign({}, CARD_ROWS[0], { inventory_id: 5, orders_blocked: 0, orders_unable_to_allocate: 0 }));
    eq('normRow: orders_blocked and available_elsewhere', [T.normRow({ orders_blocked: '3', available_elsewhere: '18' }).blocked, T.normRow({ available_elsewhere: '18' }).elsewhere], [3, 18]);
    eq('sortRows default: Orders Blocked desc, then Unable desc, then longest suspended', T.sortRows([e, c, a, d, b]).map(r => r.invId), [2, 1, 3, 4, 5]);
    eq('sortRows: a column ascending, ties by the default', T.sortRows([e, c, a, d, b], { col: 'unable', dir: 1 }).map(r => r.invId), [2, 1, 4, 5, 3]);
    eq('sortRows: location descending', T.sortRows([r1, r2], { col: 'loc', dir: -1 }).map(r => r.invId), [12, 11]);
    eq('sortRows: oldest first on the age column', T.sortRows([r1, r2], { col: 'age', dir: 1 }).map(r => r.invId), [12, 11]);
    eq('nextSort: new column in its natural direction, same column reverses', [T.nextSort(null, 'blocked'), T.nextSort({ col: 'blocked', dir: -1 }, 'blocked'), T.nextSort({ col: 'blocked', dir: -1 }, 'loc')],
      [{ col: 'blocked', dir: -1 }, { col: 'blocked', dir: 1 }, { col: 'loc', dir: 1 }]);
  }
  eq('findSuspender: the short-pick row wins over a later pick', T.findSuspender(LOG_ROWS, r1).username, 'riley');
  eq('findSuspender: falls back to the latest pick from this bin', T.findSuspender(LOG_ROWS.filter(l => !/short/i.test(l.transaction_type)), r1).username, 'alex');
  eq('findSuspender: nothing at this bin -> null', T.findSuspender(LOG_ROWS, Object.assign({}, r1, { locCode: 'Z9' })), null);
  eq('classifyMove', ['Transfer', 'Inventory Adjustment', 'Receiving Check In', 'replenishment', 'picking'].map(T.classifyMove), ['transfer', 'adjust', 'checkin', 'replen', null]);
  eq('movementRows: only the four types, newest first', T.movementRows(LOG_ROWS, 'all').map(l => l.kind), ['replen', 'transfer', 'adjust', 'checkin']);
  eq('movementRows: one type', T.movementRows(LOG_ROWS, 'adjust').map(l => l.location_code), ['B9-B01-S11']);
  {
    const des = LOG_ROWS.concat([
      { transaction_type: 'transfer', direction: 'to', location_code: 'DES-01', quantity: 1, transaction_time: new Date(NOW - 60000).toISOString() },
      { transaction_type: 'transfer', direction: 'from', location_code: 'DES-01', quantity: -1, transaction_time: new Date(NOW - 50000).toISOString() }]);
    eq('movementRows: "to DES" rows are dropped, "from DES" kept', T.movementRows(des, 'transfer').map(l => l.location_code + ' ' + l.direction), ['DES-01 from', 'A1-B01-S11 to']);
    eq('isToDes', [T.isToDes({ direction: 'to', location_code: 'des-01' }), T.isToDes({ direction: 'from', location_code: 'DES-01' }), T.isToDes({ direction: 'to', location_code: 'A1-DES' })], [true, false, false]);
  }
  const w = T.logWindow(new Date(2026, 10, 30).getTime(), 3);
  eq('logWindow: 3 calendar months back', [w.start_date, w.end_date], ['2026-08-30', '2026-11-30']);
  const w2 = T.logWindow(new Date(2026, 4, 31).getTime(), 3);
  eq('logWindow: the day clamps to the shorter month (31 May -> 28 Feb)', w2.start_date, '2026-02-28');
  const w3 = T.logWindow(new Date(2026, 1, 15).getTime(), 3);
  eq('logWindow: crosses the year', w3.start_date, '2025-11-15');
  eq('movements window: 3 months, pages of 1000, at most 5 pages', [T.CONFIG.MOVES_MONTHS, T.CONFIG.LOG_PAGE, T.CONFIG.LOG_MAX_PAGES], [3, 1000, 5]);
  {
    const pages = [];
    const fake = (n) => (path, p) => { pages.push(p.page + ':' + p['per-page']); return Promise.resolve(Array.from({ length: p.page < n ? 1000 : 7 }, (_x, i) => ({ i }))); };
    const res = await T.readAllLogs({ item_code: 'X' }, fake(2));
    eq('readAllLogs: reads on until a short page', [res.rows.length, res.truncated, pages], [1007, false, ['1:1000', '2:1000']]);
    pages.length = 0;
    const cap = await T.readAllLogs({ item_code: 'X' }, fake(99));
    eq('readAllLogs: stops at the cap and says so', [cap.rows.length, cap.truncated, pages.length], [5000, true, 5]);
    const env = await T.readAllLogs({}, () => Promise.resolve({ data: [{ a: 1 }] }));
    eq('readAllLogs: accepts a { data } envelope', env.rows.length, 1);
  }
  eq('bookoutDecision: whole numbers only', T.bookoutDecision(r1, '1.5').ok, false);
  ok('bookoutDecision: capped at on-hand', /Only 4 CTN/.test(T.bookoutDecision(r2, 5).error));
  eq('bookoutDecision: base = units x factor', T.bookoutDecision(r2, 2), { ok: true, base: 12 });
  eq('defaultBookoutUnits: the suspended amount in the record UOM', [T.defaultBookoutUnits(r1), T.defaultBookoutUnits(r2)], [3, 2]);
  eq('bookoutBody: proven multi-adjust shape, negative, record UOM, chosen reason, tidied comment', T.bookoutBody(r2, 2, '  not   in the bin ', 'Damaged by Malpa'), [{ id: 12, adjustment_type_id: '8', quantity: -2, reason_code: 'Damaged by Malpa', comment: 'not in the bin' }]);
  ok('bookoutBody: no reason, or one not on the list -> refused', /Choose a book-out reason/.test(await throwsMsg(Promise.resolve().then(() => T.bookoutBody(r2, 2, 'x')))) && /Choose/.test(await throwsMsg(Promise.resolve().then(() => T.bookoutBody(r2, 2, 'x', 'STOCK MOVE')))));
  eq('book-out reasons: the live Adjustment-class reasons, nothing else', T.CONFIG.BOOKOUT_REASONS.map(x => x.code), ['Cycle Count', 'Damaged by Malpa', 'Unsaleable Item']);
  const o = T.normOrder({ shipment_header_id: 9, shipment_number: 'S100', leading_status_id: 3, quantity: 2, on_hold: 0 });
  eq('normOrder: no kind, status 3 -> picking, named', [o.kind, o.statusName, o.onHold, o.covered], ['picking', 'Pick Pending', false, false]);
  eq('normOrder: pool is unallocated', T.normOrder({ leading_status_id: 1 }).kind, 'unallocated');
  eq('normOrder: card 1162 "allocated" reads as picking; card 1172 kinds kept; covered_elsewhere', [T.normOrder({ kind: 'allocated' }).kind, T.normOrder({ kind: 'short_picked' }).kind, T.normOrder({ kind: 'soft', covered_elsewhere: 1 }).covered], ['picking', 'short_picked', true]);
  {
    const mk = (id, kind, cov) => T.normOrder({ shipment_header_id: id, shipment_number: 'S' + id, leading_status_id: kind === 'unallocated' ? 1 : 5, kind, covered_elsewhere: cov ? 1 : 0 });
    const rows = [mk(1, 'short_picked'), mk(2, 'picking'), mk(3, 'picking', true), mk(4, 'soft'), mk(5, 'unallocated'), mk(6, 'short_picked', true)];
    eq('ticketOrders: short-picked + open pick, never covered, soft or unallocated', T.ticketOrders(rows).map(x => x.id), [1, 2]);
    eq('poolOrders: every open pick on the record, covered included', T.poolOrders(rows).map(x => x.id), [2, 3]);
    const g = T.orderGroups(rows);
    eq('orderGroups: by kind in order, covered hidden and counted', [g.groups.map(x => x.kind + ':' + x.rows.map(r => r.id).join('')), g.hidden], [['short_picked:1', 'picking:2', 'soft:4', 'unallocated:5'], 2]);
  }
  {
    const l = T.normLoc({ inventory_id: 5, location_code: 'B1-01', location_type: 'Shelf', available_quantity: 14, factor: 6, uom: 'CTN', is_tote: 0 });
    const t = T.normLoc({ inventory_id: 6, location_code: 'U-JUDE', location_class: 'User', license_plate_no: 'G012', available_quantity: 3, factor: 1, is_tote: 1 });
    eq('normLoc: record unit with the remainder in EA; tote shown with its user location', [l.availText, l.tote, t.tote, t.availText, t.locCode], ['2 CTN + 2 EA', null, 'G012', '3 EA', 'U-JUDE']);
  }
  eq('ticketResultText: created / replied / follow-up / recent',
    T.ticketResultText([{ id: 10, action: 'created' }, { id: 10, action: 'created' }, { id: 20, action: 'replied' }, { id: 30, action: 'followup' }, { id: 40, action: 'recent', existing: true }]),
    'Ticket created #10. Replied on #20. Follow-up #30 created (the earlier ticket was closed). Already sent in the last 10 minutes: #40.');
  eq('ticketResultText: old proxy answer (no action) still reads', T.ticketResultText([{ id: 7, existing: false }]), 'Ticket created #7.');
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
  eq('records with suspense left, most affected first (zero-suspense row dropped)', T.S.rows.map(r => r.invId), [11, 12]);
  eq('badge follows the open list', badge().textContent, '2');
  const bodyH = () => sandbox.document.getElementById('msp-body').innerHTML;
  const heads = (bodyH().match(/data-act="sort" data-col="(\w+)" aria-sort="\w+">([^<]+)</g) || []).map(x => x.replace(/.*">/, '').replace('<', ''));
  eq('headings are the full names, in order, each a sort button', heads, ['Location', 'Item', 'Quantity', 'Orders Blocked', 'Orders Unable To Allocate', 'Suspended By', 'Time Suspended']);
  ok('the unlabelled actions column comes first', /<div class="msp-tr msp-th" role="row"><span><\/span><span><button class="msp-sort" data-act="sort" data-col="loc"/.test(bodyH()));
  ok('headings are never cut off (no ellipsis on .msp-th)', /\.msp-th span\{white-space:nowrap;\}/.test(src) && !/\.msp-th span\{[^}]*(overflow:hidden|ellipsis)/.test(src));
  ok('everything left-aligned like Canary7: no right/centre rules on data or headings, badge at the start',
    !/\.msp-td\.msp-(num|age)\{[^}]*text-align:right/.test(src) && !/\.msp-th \.msp-[rc]\{/.test(src) && /\.msp-ord\{justify-self:start;/.test(src));
  ok('carton row shows units in the record UOM (12 EA / 6 = 2)', /A1-B02-S11<\/span><span class="msp-td msp-item"[^>]*>SKU-CTN<\/span><span class="msp-td msp-num">2</.test(bodyH()));
  ok('age is red after a day', /msp-age crit">3d 0h/.test(bodyH()));
  ok('orders badge highlighted when > 0', /msp-ord has">2</.test(bodyH()));
  ok('actions (dots) are the FIRST cell of every row; the row itself opens the accordion', /role="row" data-act="expand" data-id="11" aria-expanded="false"><button class="msp-dots" data-act="menu" data-id="11"/.test(bodyH()));
  ok('Orders Blocked column sits before Unable To Allocate', /msp-td msp-num">3<\/span><span class="msp-ord">0<\/span><span class="msp-ord has">2</.test(bodyH()));
  ok('table sits in a sideways-scroll container', /<div class="msp-tscroll"><div class="msp-table"/.test(bodyH()));
  ok('CSS: columns keep real widths and the container scrolls', /\.msp-tscroll\{overflow-x:auto/.test(src) && /\.msp-tr\{display:grid;grid-template-columns:36px 118px 176px 64px 120px 186px 124px 116px;/.test(src));
  ok('CSS: accordion shows 5 rows (40px) then scrolls inside itself', /\.msp-acc-list\{max-height:200px;overflow-y:auto/.test(src) && /\.msp-acc-row\{[^}]*min-height:40px/.test(src));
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

  console.log('\n3b. Sort and other-locations accordion');
  const root = sandbox.document.getElementById('msp-root');
  const clickAct = (act, data) => {
    const el = { dataset: Object.assign({ act }, data || {}) };
    root._listeners.click.forEach(f => f({ target: { closest: () => el, classList: { contains: () => false } } }));
  };
  const rowOrder = () => (bodyH().match(/data-act="expand" data-id="(\d+)"/g) || []).map(x => x.replace(/\D/g, ''));
  clickAct('sort', { col: 'age' });
  eq('tap Time Suspended -> oldest first, with an up arrow', [rowOrder(), /data-col="age" aria-sort="ascending">Time Suspended<i>▲/.test(bodyH())], [['12', '11'], true]);
  clickAct('sort', { col: 'age' });
  eq('tap it again -> reversed', rowOrder(), ['11', '12']);
  T.R.sort = null; T.renderBody();
  {
    gmCalls.length = 0;
    const LOCS = Array.from({ length: 7 }, (_x, i) => ({ inventory_id: 200 + i, location_code: 'B1-0' + i, location_type: 'Shelf', location_class: 'Inventory', available_quantity: 5 - (i % 3), factor: 1, uom: 'Each', is_tote: 0 }));
    LOCS.push({ inventory_id: 299, location_code: 'U-ALEX', location_class: 'User', location_type: 'User', license_plate_no: 'G012', available_quantity: 2, factor: 1, is_tote: 1 });
    gmRoutes['/suspense/locations'] = { ok: true, rows: LOCS };
    clickAct('expand', { id: '11' });
    ok('row tap shows the accordion while loading', /class="msp-acc"/.test(bodyH()) && /Looking for other stock/.test(bodyH()));
    await flush();
    const lc = gmCalls.find(c => c.url.includes('/suspense/locations'));
    ok('locations asked of the proxy by item, record and warehouse', !!lc && /item_id=71/.test(lc.url) && /inventory_id=11/.test(lc.url) && /warehouse_id=/.test(lc.url));
    ok('accordion lists every location in a scrolling list', (bodyH().match(/class="msp-acc-row"/g) || []).length === 8 && /class="msp-acc-list"/.test(bodyH()) && /Scroll for more/.test(bodyH()));
    ok('a tote shows as the tote, in its user location', /Tote G012<\/b><small>in U-ALEX · nothing allocated/.test(bodyH()));
    ok('the accordion sits directly under its row', /data-id="11" aria-expanded="true">[\s\S]*?<\/div><div class="msp-acc"/.test(bodyH()));
    clickAct('expand', { id: '12' });
    ok('one open at a time', (bodyH().match(/class="msp-acc"/g) || []).length === 1 && /data-id="12" aria-expanded="true"/.test(bodyH()));
    await flush();
    clickAct('expand', { id: '12' });
    ok('tapping the open row closes it', !/class="msp-acc"/.test(bodyH()) && T.R.expanded === null);
    gmRoutes['/suspense/locations'] = { ok: true, rows: [] };
    delete T.R.locs[11];
    clickAct('expand', { id: '11' }); await flush();
    ok('no other stock -> says so', /No other available stock of SKU-ONE/.test(bodyH()));
    clickAct('expand', { id: '11' });
  }

  console.log('\n4. Row menu');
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

  console.log('\n5b. A cleared record stays off the list when a list read predates the clear (7 Dec 2026)');
  {
    const t0 = 1_000_000_000_000;
    const r = { invId: 5, suspendedAt: t0 - 3600000 };
    eq('hiddenAsCleared: hidden while the card still shows the old suspension', T.hiddenAsCleared(r, { 5: t0 }, t0 + 60000), true);
    eq('hiddenAsCleared: shown again when suspended after the clear (a new short pick)', T.hiddenAsCleared({ invId: 5, suspendedAt: t0 + 5000 }, { 5: t0 }, t0 + 60000), false);
    eq('hiddenAsCleared: no suspension time -> hidden', T.hiddenAsCleared({ invId: 5, suspendedAt: null }, { 5: t0 }, t0 + 1000), true);
    eq('hiddenAsCleared: hold ends after 10 minutes', T.hiddenAsCleared(r, { 5: t0 }, t0 + T.CLEARED_HOLD_MS + 1), false);
    eq('hiddenAsCleared: never cleared here -> shown', T.hiddenAsCleared(r, {}, t0), false);

    T.R.cleared = {};
    stubFetch({ 'clear-suspense': null, 'inventory/inventory': [{ id: 11, suspended_quantity: 0, on_hand_quantity: 10 }] });
    row.suspBase = 3;
    await T.clearSuspense(row);
    ok('a successful clear is remembered', typeof T.R.cleared[11] === 'number');
    gmRoutes = { '/suspense/list': { ok: true, rows: CARD_ROWS }, '/suspense/audit': { ok: true } };   // stale: 11 still suspended
    await T.loadList(true);
    eq('stale list read after the clear -> the cleared row does NOT come back', T.S.rows.map(x => x.invId), [12]);
    const resusp = CARD_ROWS.map(x => x.inventory_id === 11 ? Object.assign({}, x, { suspended_at: Math.floor(Date.now() / 1000) + 60 }) : x);
    gmRoutes['/suspense/list'] = { ok: true, rows: resusp };
    await T.loadList(true);
    ok('suspended again after the clear -> it shows', T.S.rows.some(x => x.invId === 11));
    T.R.cleared = {};
    gmRoutes['/suspense/list'] = { ok: true, rows: CARD_ROWS };
    await T.loadList(true);
    row.suspBase = 3;
  }

  console.log('\n6. Book out');
  const has = (k) => calls.some(c => c.url.includes(k));
  stubFetch({ 'clear-suspense': null, 'multi-adjust': { success: true },
    'inventory/inventory': () => [{ id: 11, suspended_quantity: has('clear-suspense') ? 0 : 3, on_hand_quantity: has('multi-adjust') ? 8 : 10 }] });
  row.suspBase = 3; row.onHand = 10;
  eq('book out 2 returns base units', await T.bookOut(row, 2, 'not in the bin', 'Damaged by Malpa'), 2);
  const order = calls.map(c => c.url.includes('clear-suspense') ? 'clear' : c.url.includes('multi-adjust') ? 'adjust' : 'read');
  eq('adjust, read back, THEN clear suspense, read back', order, ['adjust', 'read', 'clear', 'read']);
  eq('suspense cleared after the book-out', [row.suspBase, row.clearWarn], [0, null]);
  const adj = calls.find(c => c.url.includes('multi-adjust'));
  eq('multi-adjust body carries the chosen reason and the comment', JSON.parse(adj.init.body), [{ id: 11, adjustment_type_id: '8', quantity: -2, reason_code: 'Damaged by Malpa', comment: 'not in the bin' }]);
  row.suspBase = 3; row.onHand = 10;
  stubFetch({ 'multi-adjust': { success: true }, 'inventory/inventory': [{ id: 11, suspended_quantity: 3, on_hand_quantity: 10 }] });
  ok('no reason -> refused before any call', /Choose a reason/.test(await throwsMsg(T.bookOut(row, 2, 'not in the bin'))) && calls.length === 0);
  ok('no comment -> refused before any call', /Enter a comment/.test(await throwsMsg(T.bookOut(row, 2, undefined, 'Cycle Count'))) && calls.length === 0);
  ok('blank / too-short comment -> refused before any call', /Enter a comment/.test(await throwsMsg(T.bookOut(row, 2, '   ', 'Cycle Count'))) && /Enter a comment/.test(await throwsMsg(T.bookOut(row, 2, 'ok', 'Cycle Count'))) && calls.length === 0);
  eq('multi-adjust is a POST with JSON', [adj.init.method, adj.init.headers['Content-Type']], ['POST', 'application/json']);
  row.suspBase = 3; row.onHand = 10;
  stubFetch({ 'clear-suspense': null, 'multi-adjust': { __status: 500, body: { code: 1201, message: 'quantity not enough' } }, 'inventory/inventory': [{ id: 11, suspended_quantity: 3, on_hand_quantity: 10 }] });
  await throwsMsg(T.bookOut(row, 2, 'not in the bin', 'Cycle Count'));
  ok('adjust fails -> suspense is NOT cleared', !calls.some(c => c.url.includes('clear-suspense')));
  row.suspBase = 3; row.onHand = 10;
  stubFetch({ 'clear-suspense': null, 'multi-adjust': { success: true },
    'inventory/inventory': () => [{ id: 11, suspended_quantity: 3, on_hand_quantity: has('multi-adjust') ? 8 : 10 }] });
  eq('clear fails after the book-out -> still returns the booked base (never a second book-out)', await T.bookOut(row, 2, 'not in the bin', 'Cycle Count'), 2);
  ok('...and says to clear suspense from the menu', /Clear suspense from the menu/.test(row.clearWarn || ''));
  row.suspBase = 0; row.onHand = 10;
  stubFetch({ 'multi-adjust': {}, 'inventory/inventory': [{ id: 11, suspended_quantity: 0, on_hand_quantity: 10 }] });
  ok('on-hand unchanged after a 200 -> error', /expected 8/.test(await throwsMsg(T.bookOut(row, 2, 'not in the bin', 'Cycle Count'))));
  ok('over on-hand is refused before any call', /Only 10/.test(await throwsMsg(T.bookOut(row, 11, 'not in the bin', 'Cycle Count'))));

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
  lineSt = { 7001: 3, 7002: 5 };
  stubFetch(poolRoutes(5, (u) => { lineSt[Number(u.split('id=')[1])] = 1; }));
  eq('header Pack Pending (another line ahead) but THIS line still picking -> sent (103489)', await T.sendToPool(ord), 'moved');
  eq('...only this line moved', [lineSt[7001], lineSt[7002]], [1, 5]);
  lineSt = { 7001: 5, 7002: 3 };
  stubFetch(poolRoutes(5));
  ok('this item\'s line past picking -> refused before any send', /line for this item is Pack Pending - it cannot go back/.test(await throwsMsg(T.sendToPool(ord))) && !calls.some(c => c.url.includes('send-to-pool')));
  lineSt = { 7001: 3, 7002: 3 };
  stubFetch(poolRoutes(9));
  ok('shipped order (9) refused before reading lines', /cannot go back to the pool/.test(await throwsMsg(T.sendToPool(ord))) && !calls.some(c => c.url.includes('send-to-pool')) && !calls.some(c => c.url.includes('shipment-detail?')));
  stubFetch(poolRoutes(3, null));
  ok('200 but the line still pick pending -> error, not success', /line is still Pick Pending/.test(await throwsMsg(T.sendToPool(ord))));
  stubFetch(poolRoutes(3, null, 901));
  ok('line read that ignored the header filter -> refused', /another order's lines/.test(await throwsMsg(T.sendToPool(ord))) && !calls.some(c => c.url.includes('send-to-pool')));
  ok('no line id from the card -> refused, nothing sent', /no line for this item/.test(await throwsMsg(T.sendToPool(T.normOrder({ shipment_header_id: 900, shipment_number: 'S100', leading_status_id: 3 })))));

  console.log('\n6b. Book-out screen requires a reason and a comment');
  sandbox.document.getElementById('msp-root').hidden = false;
  T.S.row = row; T.S.screen = 'bookout'; T.S.busy = false; T.R.bookUnits = '1'; T.R.bookComment = ''; T.R.bookReason = ''; T.R.alsoTicket = false;
  T.renderBody(); T.renderDock();
  const boH = () => sandbox.document.getElementById('msp-body').innerHTML, boD = () => sandbox.document.getElementById('msp-dock').innerHTML;
  ok('book-out screen shows a required comment field', /id="msp-bo-comment"/.test(boH()) && /Comment <small>\(required\)<\/small>/.test(boH()));
  ok('book-out screen shows a required reason select, nothing preselected', /id="msp-bo-reason"/.test(boH()) && /Reason <small>\(required\)<\/small>/.test(boH()) && /<option value="" selected>Choose a reason/.test(boH()) && (boH().match(/<option value="[^"]+">/g) || []).length === 3);
  ok('book-out button disabled with no reason', /data-act="doBookout" disabled>Choose a reason to book out/.test(boD()));
  T.R.bookReason = 'Unsaleable Item'; T.renderDock();
  ok('book-out button disabled with no comment', /data-act="doBookout" disabled>Enter a comment to book out/.test(boD()));
  T.R.bookComment = 'found 0 in the bin'; T.renderDock();
  ok('book-out button enabled once a reason and comment are given', /data-act="doBookout">Book out 1 EA/.test(boD()));
  T.renderBody();
  ok('the chosen reason stays selected on re-render', /<option value="Unsaleable Item" selected>/.test(boH()));
  T.S.screen = 'ticket'; T.R.alsoBookout = true; T.R.bookComment = ''; T.R.bookReason = ''; T.renderBody();
  ok('ticket + "also book out" shows the reason and comment fields too', /id="msp-bo-comment"/.test(boH()) && /id="msp-bo-reason"/.test(boH()));
  T.R.alsoBookout = false; T.R.bookComment = '';

  console.log('\n7b. Send orders back to pool screen');
  await flush();   // let the orders read the ticket screen above started settle, so it cannot overwrite these fixtures
  T.R.orders[row.invId] = { at: Date.now(), rows: [
    T.normOrder({ shipment_header_id: 900, shipment_number: 'S100', company_id: 46, leading_status_id: 3, kind: 'picking', shipment_detail_ids: '7001' }),
    T.normOrder({ shipment_header_id: 901, shipment_number: 'S101', company_id: 46, leading_status_id: 5, kind: 'picking', shipment_detail_ids: '7003', covered_elsewhere: 1 }),
    T.normOrder({ shipment_header_id: 902, shipment_number: 'S102', company_id: 46, leading_status_id: 1, kind: 'unallocated', shipment_detail_ids: '7004' }),
    T.normOrder({ shipment_header_id: 903, shipment_number: 'S103', company_id: 46, leading_status_id: 5, kind: 'short_picked', shipment_detail_ids: '7005' }),
    T.normOrder({ shipment_header_id: 904, shipment_number: 'S104', company_id: 46, leading_status_id: 1, kind: 'soft', shipment_detail_ids: '7006' })] };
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
  ok('lists every open pick on this record, covered or not (S100, S101 at Pack Pending)', /S100/.test(poolH) && /S101/.test(poolH) && /other stock covers it/.test(poolH));
  ok('does NOT list unallocated, soft or short-picked orders (S102, S104, S103)', !/S102/.test(poolH) && !/S104/.test(poolH) && !/S103/.test(poolH));
  ok('each order has a pool checkbox', (poolH.match(/data-psel="/g) || []).length === 2);
  ok('nothing pre-ticked when the screen opens', !/checked/.test(poolH) && Object.keys(T.R.poolSel).length === 0);
  ok('send button disabled until something is ticked', /data-act="poolSelected" disabled/.test(dockH) && /Tick the orders/.test(dockH));
  T.R.poolSel = { 901: true }; T.renderDock();
  ok('ticking one enables "Send 1 line to pool"', /data-act="poolSelected">Send 1 line to pool</.test(sandbox.document.getElementById('msp-dock').innerHTML));
  T.R.poolSel = {}; T.S.screen = 'orders'; T.renderBody(); T.renderDock();
  const ordH = sandbox.document.getElementById('msp-body').innerHTML;
  ok('See allocated orders is view-only (no checkboxes, no pool button)', !/msp-check/.test(ordH) && !/poolSelected/.test(sandbox.document.getElementById('msp-dock').innerHTML));
  ok('See allocated orders groups by kind', /Short-picked from this inventory record \(1\)/.test(ordH) && /Open pick from this inventory record \(1\)/.test(ordH) && /no location assigned yet \(1\)/.test(ordH) && /Unable to allocate \(1\)/.test(ordH));
  ok('...and hides the order other stock covers, saying how many', !/S101/.test(ordH) && /1 order is not shown: other available stock of SKU-ONE covers it/.test(ordH));
  {
    T.R.sel = {};
    clickAct('openTicket', { id: String(row.invId) }); await flush();
    const tH = sandbox.document.getElementById('msp-body').innerHTML;
    ok('ticket picker: only short-picked + open pick, not covered (S103, S100)', /S100/.test(tH) && /S103/.test(tH) && !/S101/.test(tH) && !/S102/.test(tH) && !/S104/.test(tH));
    eq('ticket picker: those two ticked', Object.keys(T.R.sel).sort(), ['900', '903']);
    ok('ticket picker counts the ticketable orders only', /Orders on the ticket \(2 of 2\)/.test(tH));
    T.R.orders[row.invId] = { at: Date.now(), rows: [T.normOrder({ shipment_header_id: 904, shipment_number: 'S104', leading_status_id: 1, kind: 'soft' })] };
    T.renderBody();
    ok('nothing ticketable -> says so', /nothing to ticket/.test(sandbox.document.getElementById('msp-body').innerHTML));
    T.R.sel = {};
  }

  console.log('\n8. Ticket and training go through the proxy');
  gmCalls.length = 0;
  gmRoutes = { '/suspense/ticket': { ok: true, tickets: [{ id: 49800, shipment_number: 'S100', existing: false, action: 'created' }] }, '/suspense/audit': { ok: true }, '/suspense/training': { ok: true, ts: '1.2' }, '/suspense/list': { ok: true, rows: CARD_ROWS } };
  T.S.row = row; T.S.screen = 'ticket';
  await T.doResolve(row, { bookout: false, ticket: true, orders: [ord] });
  const tk = gmCalls.find(c => c.url.endsWith('/suspense/ticket'));
  const tkBody = JSON.parse(tk.data);
  eq('ticket payload: company, item, orders', [tkBody.company_id, tkBody.item_code, tkBody.orders], [46, 'SKU-ONE', [{ shipment_header_id: 900, shipment_number: 'S100' }]]);
  ok('ticket POST carries the operator token and name', /^Bearer ey/.test(tk.headers.Authorization) && tk.headers['x-malpa-user'] === 'jude');
  ok('success banner names the ticket', /MA-TRL: Ticket created #49800/.test(T.S.msg.text));
  gmRoutes['/suspense/ticket'] = { ok: true, tickets: [{ id: 49800, shipment_number: 'S100', existing: true, action: 'replied' }, { id: 49900, shipment_number: 'S103', existing: false, action: 'followup' }] };
  await T.doResolve(row, { bookout: false, ticket: true, orders: [ord] });
  ok('reply and follow-up are named on screen', /Replied on #49800\. Follow-up #49900 created \(the earlier ticket was closed\)/.test(T.S.msg.text));
  T.S.screen = 'ticket';
  gmRoutes['/suspense/ticket'] = { __status: 503, body: { ok: false, not_configured: 'ZENDESK_API_TOKEN' } };
  await T.doResolve(row, { bookout: false, ticket: true, orders: [ord] });
  ok('unconfigured Zendesk is named on screen', T.S.msg.kind === 'err' && /not set up on the Malpa proxy yet \(ZENDESK_API_TOKEN\)/.test(T.S.msg.text));
  await T.doResolve(row, { bookout: false, ticket: true, orders: [] });
  ok('ticket with no orders refused', /at least one order/.test(T.S.msg.text));
  row.suspendedBy = 'riley'; row.suspBase = 3;
  T.S.rows = [row]; T.S.row = row; T.S.screen = 'training';
  stubFetch({ 'clear-suspense': null, 'inventory/inventory': () => [{ id: 11, suspended_quantity: calls.some(c => c.url.includes('clear-suspense')) ? 0 : 3, on_hand_quantity: 10 }] });
  await T.doTraining(row, 'found it behind');
  const trBody = JSON.parse(gmCalls.find(c => c.url.endsWith('/suspense/training')).data);
  eq('training payload names the short-picker and comment', [trBody.short_picked_by, trBody.comment], ['riley', 'found it behind']);
  ok('training then clears suspense (read back)', calls.some(c => c.url.includes('clear-suspense&id=11')) && row.suspBase === 0);
  ok('training success returns to the list, row gone', T.S.screen === 'list' && /further-training-required for riley\. Suspense cleared at A1-B01-S11/.test(T.S.msg.text) && !T.S.rows.some(r => r.invId === 11));
  gmCalls.length = 0; row.suspBase = 3; T.S.rows = [row]; T.S.screen = 'training';
  stubFetch({ 'clear-suspense': null, 'inventory/inventory': [{ id: 11, suspended_quantity: 3, on_hand_quantity: 10 }] });
  await T.doTraining(row, '');
  ok('clear fails after training -> says so, keeps the row, Slack sent once', T.S.msg.kind === 'err' && /still suspended - use Clear suspense/.test(T.S.msg.text) && T.S.rows.some(r => r.invId === 11) && gmCalls.filter(c => c.url.endsWith('/suspense/training')).length === 1);
  gmCalls.length = 0; calls.length = 0; T.S.screen = 'training';
  gmRoutes['/suspense/training'] = { __status: 502, body: { ok: false, error: 'slack down' } };
  await T.doTraining(row, '');
  ok('training fails -> suspense is NOT cleared', T.S.msg.kind === 'err' && !calls.some(c => c.url.includes('clear-suspense')));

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
