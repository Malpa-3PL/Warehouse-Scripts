/* Offline test harness for a Canary7 userscript.
 *
 * Runs the REAL script source in a stubbed DOM under node - no browser, no jsdom
 * (jsdom hangs in some sandboxes). Assert pure logic and DOM wiring against API
 * payloads captured from live probing, so a regression is caught before the
 * fleet auto-updates.
 *
 * Usage:  node malpa-invtools.test.js
 *
 * The script must expose its internals for testing, e.g.:
 *     window.__malpaThing = { VERSION, State, open, close, groupRows, validateRow, ... };
 */
const fs = require('fs');
const vm = require('vm');

const SCRIPT = __dirname + '/malpa-invtools.user.js';
const GLOBAL = '__malpaInvTools';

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
  doc._docListeners = {};
  doc.addEventListener = (t, fn) => { (doc._docListeners[t] || (doc._docListeners[t] = [])).push(fn); }; doc.removeEventListener = () => {};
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
  navigator: { clipboard: null },              // no vibrate - script must cope
  MutationObserver: MutationObserverStub,
  XMLHttpRequest: function () {},
  fetch: (url, opts) => sandbox._fetch(url, opts || {}),
  setTimeout: (fn) => { setImmediate(fn); return 0; }, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  addEventListener: () => {}, removeEventListener: () => {},
  getSelection: () => sandbox._sel,
  encodeURIComponent, URL, Date, Math, JSON, Number, String, Array, Object, Boolean, Error, Map, Set,
  // AudioContext deliberately absent - the script must degrade quietly.
};
function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)),
           key: (i) => [...m.keys()][i], get length() { return m.size; } };
}
sandbox.window = sandbox;
sandbox.XMLHttpRequest.prototype = { open() {}, setRequestHeader() {}, send(b) { (this._sent = this._sent || []).push(b); sandbox._xhrSent.push(b); }, dispatchEvent(ev) { (sandbox._xhrEvents).push(ev.type); } };
sandbox._xhrSent = []; sandbox._xhrEvents = []; sandbox.ProgressEvent = function (type) { this.type = type; };
sandbox.localStorage.setItem('access_token', 'ey' + 'x'.repeat(40) + '.abc.def');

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
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };


/* ------------------------------------------------------------------ fake Canary7 */
// Shapes captured read-only on 9 Dec 2026 (see the script header).
const calls = [];
let ROUTES = {};
sandbox._fetch = (url, opts) => {
  const u = new URL(url);
  const route = u.searchParams.get('r') || u.pathname.replace(/^\/outbound\/api\/wms\/v1\//, 'OUT:');
  const params = Object.fromEntries([...u.searchParams.entries()].filter(([k]) => k !== 'r'));
  const body = opts.body ? JSON.parse(opts.body) : undefined;
  calls.push({ method: opts.method, route, params, body });
  const h = ROUTES[opts.method + ' ' + route] || ROUTES[route];
  const [status, data, pageCount] = h ? h(params, body) : [200, []];
  return Promise.resolve({ ok: status < 400, status, text: () => Promise.resolve(JSON.stringify(data)),
    headers: { get: (n) => (n === 'x-pagination-page-count' && pageCount ? String(pageCount) : null) } });
};
const reset = (routes) => { calls.length = 0; ROUTES = Object.assign({
  'configuration/company': () => [200, [{ id: 46, company_code: 'MA-TRL' }, { id: 49, company_code: 'Bprimal' }]],
  'inventory/replenishment-plan-header': () => [200, []],
}, routes || {}); };
const waitModal = async () => { for (let i = 0; i < 200 && !T.R.modal; i++) await flush(1); return T.R.modal; };
const callsTo = (route) => calls.filter(c => c.route === route);

(async () => {
  reset();
  console.log('\nboot');
  ok('sidebar entry injected', !!fakeNavUl.children.find(c => c.id === 'mit-nav-li'));
  addFakeTabs();
  T.open();
  await flush(20);
  ok('opens as a tab', T.T7.mode === 'tab');
  eq('client list loaded and sorted', (T.R.companies || []).map(c => c.code), ['Bprimal', 'MA-TRL']);

  console.log('\nquantities + units of measure');
  eq('never-touched line (open null) books its quantity', T.lineQty({ open_quantity: null, quantity: 4 }), 4);
  eq('fully received line books nothing', T.lineQty({ open_quantity: 0, quantity: 4 }), 0);
  eq('part received line books what is open', T.lineQty({ open_quantity: '2', quantity: 4 }), 2);
  const WBT = [{ id: 13528, item_id: 33, factor: 6, unit_of_measure: { name: 'Carton' } }, { id: 39, item_id: 33, factor: 1, unit_of_measure: { name: 'Each' } }];
  const u12 = T.uomFor(WBT, 33, 12);
  eq('Each wins even when a carton divides', [u12.uom.id, u12.quantity], [39, 12]);
  const onlyCarton = WBT.slice(0, 1);
  const c12 = T.uomFor(onlyCarton, 33, 12);
  eq('carton-only item: 12 eaches = 2 cartons', [c12.uom.id, c12.quantity], [13528, 2]);
  ok('carton-only item: 7 eaches refused', !!T.uomFor(onlyCarton, 33, 7).error);
  ok('a UOM for another item is never used', !!T.uomFor(WBT, 34, 1).error);
  eq('expiry blank -> null', T.expiryValue(''), null);
  eq('expiry date -> C7 datetime', T.expiryValue('2027-03-01'), '2027-03-01 00:00:00');
  eq('expiry rubbish -> undefined (refused)', T.expiryValue('3/1/27'), undefined);

  console.log('\ncheck-in body');
  const line = { itemId: 33, uomId: 39, quantity: 3, receiptNum: 'Ret-BP1' };
  eq('the Retool body, receipt number as receipt_id', T.checkinBody(line, 'SC-1', { id: 12, check_in_by: 1 }),
    { check_in_by: 1, item_id: 33, item_unit_of_measure_id: 39, license_plate_no: 'SC-1', quantity: 3, receipt_id: 'Ret-BP1', receiving_profile_id: 12 });
  const withBatch = T.checkinBody(line, 'SC-1', { id: 12, check_in_by: 1 }, { batch: 'B7', expiry: '' });
  eq('batch item sends batch_no and batch_expiry', [withBatch.batch_no, withBatch.batch_expiry], ['B7', null]);
  ok('"Undefined array key company" is commit-then-fail', T.isCommitThenFail({ raw: 'Undefined array key "company"' }));
  ok('"Undefined array key batch_no" is not', !T.isCommitThenFail({ raw: 'Undefined array key "batch_no"' }));
  ok('fk_job_detail_job is an open job', T.isOpenJob({ raw: 'SQLSTATE[23000] ... fk_job_detail_job ...' }));

  console.log('\nplates + plans + sorting');
  const rows = [{ id: 1, license_plate_no: 'SC-6007' }, { id: 2, license_plate_no: 'sc-6007 ' }, { id: 3, license_plate_no: 'SC-60070' }];
  eq('exact plate, case and spaces ignored', T.onPlate(rows, 'sc-6007').map(r => r.id), [1, 2]);
  eq('blank plate matches nothing', T.onPlate(rows, '  ').length, 0);
  ok('user_initiated_job_<t> is a short-pick plan', T.isShortPickPlan({ name: 'user_initiated_job_1790654986' }));
  ok('"User Initiated Job" is one too', T.isShortPickPlan({ name: 'User Initiated Job' }));
  ok('Malpa Cycle Count plan user_initiated_<t> is NOT', !T.isShortPickPlan({ name: 'user_initiated_1790654986' }));
  ok('a plan whose only mention is in another field is NOT', !T.isShortPickPlan({ name: 'Aisle A', note: 'user_initiated_job' }));
  eq('natural shipment-number order', T.sortShipments([{ id: 3, shipment_number: 'S10' }, { id: 1, shipment_number: 'S9' }, { id: 2, shipment_number: 'S100' }], 'shipment_number').map(s => s.id), [1, 3, 2]);
  eq('id order', T.sortShipments([{ id: 3 }, { id: 1 }, { id: 2 }], 'shipment_header_id').map(s => s.id), [1, 2, 3]);

  console.log('\npaging');
  let n = 0;
  const pages = { 1: [{ id: 1 }, { id: 2 }], 2: [{ id: 3 }, { id: 4 }] };
  let got = await T.collectPages((p) => { n++; return Promise.resolve({ data: pages[p] || pages[2] }); }, 2);
  eq('re-served last page ends the loop (no page count)', [got.map(r => r.id), n], [[1, 2, 3, 4], 3]);
  n = 0;
  got = await T.collectPages((p) => { n++; return Promise.resolve({ data: pages[p] || pages[2], pageCount: 2 }); }, 2);
  eq('page count header stops exactly', n, 2);
  n = 0;
  got = await T.collectPages((p) => { n++; return Promise.resolve({ data: p === 1 ? [{ id: 1 }, { id: 2 }] : [{ id: 3 }] }); }, 2);
  eq('short page stops', [got.length, n], [3, 2]);

  console.log('\nreplen waves');
  const today = Date.UTC(2026, 11, 9) / 1000 - 10 * 3600;   // 9 Dec 00:00 Brisbane
  const plans = [
    { id: 1, created_at: today + 6 * 3600, replenishment_template: { name: 'Lou Lou Replenishment Template' }, replenishmentDetailsCount: 4 },
    { id: 2, created_at: today + 6 * 3600 + 60, replenishment_template: { name: 'Default Replenishment Template' }, replenishmentDetailsCount: 9 },
    { id: 3, created_at: today + 12 * 3600, replenishment_template: { name: 'Default Replenishment Template' } },
    { id: 4, created_at: today - 3600, replenishment_template: { name: 'Default Replenishment Template' } }
  ];
  const w = T.replenWaves(plans, today + 13 * 3600);
  eq('6:00 wave, Default before Lou Lou', w.wave1.map(p => [p.id, p.time]), [[2, '06:01'], [1, '06:00']]);
  eq('12:00 wave', w.wave2.map(p => p.id), [3]);

  console.log('\nreplen jobs + replenishers');
  const users = { 240: 'Ana', 291: 'Ben' };
  const ji = (status, by, at, extra) => Object.assign({ status_id: status, updated_by: by, updated_at: at, quantity: 6, item: { item_code: 'NFSOG375' }, toLocation: { location_code: 'TCC-B03-S102' } }, extra || {});
  const jDone = T.replenJob({ id: 1, status_id: 3, quantity: 6, job: { user_id: null, user: null, jobInstructions: [ji(3, 240, today + 8 * 3600)] }, fromLocation: { location_code: 'TCS' } }, users);
  eq('done job: done by from the instruction', [jDone.done, jDone.doneBy, jDone.item, jDone.from, jDone.to, jDone.status], [true, 'Ana', 'NFSOG375', 'TCS', 'TCC-B03-S102', 'Done']);
  const jOpen = T.replenJob({ id: 2, status_id: 1, quantity: 6, job: { user_id: 291, user: { name: 'Ben' }, jobInstructions: [ji(1, 360, today + 6 * 3600)] } }, users);
  eq('open job: assigned, and the plan runner is NOT "done by"', [jOpen.done, jOpen.assigned, jOpen.doneBy], [false, 'Ben', '']);
  const jNone = T.replenJob({ id: 3, status_id: 4, job: null }, users);
  eq('status 4: no job', [jNone.status, jNone.done, jNone.assigned], ['No job', false, '']);
  const mk = (by, h) => T.replenJob({ id: by * 100 + h * 10, status_id: 3, job: { jobInstructions: [ji(3, by, today + h * 3600)] } }, users);
  const ru = T.replenUsers([mk(240, 8), mk(240, 8.5), mk(240, 9), mk(291, 9.25), jOpen, jNone,
    T.replenJob({ id: 9, status_id: 3, job: { jobInstructions: [ji(3, 291, today - 3600)] } }, users)], today + 13 * 3600);
  eq('replenishers: most moves first, yesterday ignored', ru.map(u => [u.name, u.done]), [['Ana', 3], ['Ben', 1]]);
  eq('rate = moves / first-to-last hours', ru[0].rate, 3);
  eq('one move: no rate', ru[1].rate, null);
  eq('last replen is the latest move', ru[0].lastJob.doneAt, today + 9 * 3600);
  eq('short burst floors at 15 minutes', T.replenUsers([mk(240, 8), mk(240, 8 + 1 / 60)], today + 13 * 3600)[0].rate, 8);

  console.log('\ncheck out');
  reset();
  T.S.plate = '';
  await T.runCheckout();
  ok('blank plate: nothing sent to Canary7', calls.length === 0);
  ok('blank plate: says why', /blank plate/i.test((T.S.result.returns || {}).text || ''));

  let remaining = [
    { id: 101, license_plate_no: 'SC-1', item: { item_code: 'A' }, quantity: 1 },
    { id: 102, license_plate_no: 'SC-1', item: { item_code: 'B' }, quantity: 1 },
    { id: 900, license_plate_no: 'SC-9', item: { item_code: 'X' }, quantity: 1 }   // a filter Canary7 ignored
  ];
  reset({
    'receiving/receipt-container': () => [200, remaining],
    'receiving/receipt-container/unlocate': (p) => p.id === '102' ? [500, { message: 'SQLSTATE[23000]: fk_job_detail_job' }] : [200, {}],
    'DELETE receiving/receipt-container/delete': (p) => { remaining = remaining.filter(r => String(r.id) !== p.id); return [204, null]; }
  });
  T.S.plate = 'sc-1';
  const pOut = T.runCheckout();
  const mOut = await waitModal();
  ok('asks first', !!mOut && /SC-1/.test(mOut.title));
  ok('the list shows only SC-1 records', mOut && !/>X</.test(mOut.html) && />A</.test(mOut.html) && />B</.test(mOut.html));
  ok('the plate goes to Canary7 upper-cased', callsTo('receiving/receipt-container')[0].params.license_plate_no === 'SC-1');
  mOut.resolve(true);
  await pOut;
  eq('unlocate then delete, per record; the held one is not deleted; SC-9 untouched',
    calls.filter(c => /unlocate|delete/.test(c.route)).map(c => c.method + ' ' + c.route.split('/').pop() + ' ' + c.params.id),
    ['GET unlocate 101', 'DELETE delete 101', 'GET unlocate 102']);
  ok('the held record is reported as an open job', /open putaway job/.test(JSON.stringify(T.S.result.returns)));
  ok('read back: 1 still putaway-pending', /1 record still putaway-pending/.test(T.S.result.returns.text));

  console.log('\ncheck in');
  const posted = [];
  reset({
    'configuration/receiving-profile/my-list': () => [200, [{ id: 11, check_in_by: 1 }, { id: 12, check_in_by: 1 }]],
    'receiving/receipt-header': () => [200, [{ id: 7882, receipt_num: 'Ret-EMPTY', company: { company_code: 'Bprimal' } }, { id: 7900, receipt_num: 'Ret-1', company: { company_code: 'MA-TRL' } }]],
    'receiving/receipt-detail': (p) => p.receipt_header_id === '7882' ? [200, []] : [200, [
      { id: 1, item_id: 33, quantity: 3, open_quantity: posted.some(b => b.item_id === 33) ? 0 : 3, item: { item_code: 'WBT-001', enable_batch: 0 } },
      { id: 2, item_id: 34, quantity: 5, open_quantity: 0, item: { item_code: 'DONE-1', enable_batch: 0 } },
      { id: 3, item_id: 35, quantity: 2, open_quantity: null, item: { item_code: 'BAT-1', enable_batch: 1 } }]],
    'configuration/item-unit-of-measure': (p) => [200, p.item_code === 'WBT-001' ? WBT : [{ id: 77, item_id: 35, factor: 1 }]],
    'POST receiving/receiving/checkin': (p, b) => { posted.push(b); return b.item_id === 35 ? [500, { message: 'Undefined array key "company"' }] : [200, {}]; }
  });
  T.S.plate = 'sc-77';
  const pIn = T.runCheckin();
  const mIn = await waitModal();
  ok('asks first, naming the plate', !!mIn && /SC-77/.test(mIn.title));
  ok('the fully received line is listed as not booked', /DONE-1/.test(mIn.html) && /already received/.test(mIn.html));
  mIn.resolve(true);
  const mBatch = await (async () => { for (let i = 0; i < 200 && !(T.R.modal && /Batch/.test(T.R.modal.title)); i++) await flush(1); return T.R.modal; })();
  ok('a batch item asks for its batch', !!mBatch && /BAT-1/.test(mBatch.title));
  eq('validation refuses a missing batch', mBatch.validate({ batch: '', expiry: '' }) ? 'refused' : 'ok', 'refused');
  mBatch.resolve({ batch: 'B1', expiry: '2027-01-31' });
  await pIn;
  eq('two lines posted, in eaches, Each UOM, plate upper-cased',
    posted.map(b => [b.item_id, b.item_unit_of_measure_id, b.quantity, b.license_plate_no, b.receipt_id, b.receiving_profile_id, b.batch_no || null]),
    [[33, 39, 3, 'SC-77', 'Ret-1', 12, null], [35, 77, 2, 'SC-77', 'Ret-1', 12, 'B1']]);
  eq('expiry sent as a C7 datetime', posted[1].batch_expiry, '2027-01-31 00:00:00');
  ok('commit-then-fail counts as checked in', /2 lines checked in/.test(T.S.result.returns.text), T.S.result.returns.text);
  ok('nothing posted for the empty return', !posted.some(b => b.receipt_id === 'Ret-EMPTY'));

  console.log('\nsoft allocation');
  reset({ 'shipment/shipment-header': (p) => [200, p.soft_allocation_status === '2' ? [{ id: 5, shipment_number: 'S5', company: { company_code: 'Bprimal' } }] : []] });
  T.S.company = '46'; T.S.sort = '';
  await T.runSoft();
  ok('Run needs a sort', /Pick a sort/.test(T.S.result.soft.text) && calls.length === 0);
  T.S.sort = 'shipment_number';
  await T.runSoft();
  ok('a shipment for another client stops the run', /other clients/.test(T.S.result.soft.text));
  ok('and nothing is posted', !calls.some(c => c.method === 'POST'));

  let pool = [{ id: 8, shipment_number: 'S10', company: { company_code: 'MA-TRL' } }, { id: 7, shipment_number: 'S9', company: { company_code: 'MA-TRL' } }];
  reset({
    'shipment/shipment-header': (p) => [200, p.soft_allocation_status === '1' ? pool : []],
    'POST shipment/shipment-detail/soft-allocation-multiple-shipments': (p, b) => { pool = []; return [200, {}]; }
  });
  await T.runSoft();
  const soft = calls.find(c => c.route === 'shipment/shipment-detail/soft-allocation-multiple-shipments');
  eq('posted in shipment-number order', soft && soft.body.map(s => s.shipment_number), ['S9', 'S10']);
  ok('reports 2 allocated', /2 shipments fully allocated/.test(T.S.result.soft.text), T.S.result.soft.text);

  console.log('\nitem code');
  ok('exact item in a comma list', T.hasItem({ items: 'ABC-1, WBT-001' }, 'wbt-001'));
  ok('contains match is refused', !T.hasItem({ items: 'WBT-0011' }, 'WBT-001'));
  ok('no item code keeps everything', T.hasItem({ items: 'X' }, ''));
  let pool2 = [{ id: 8, shipment_number: 'S1', items: 'WBT-001', company: { company_code: 'MA-TRL' } }, { id: 9, shipment_number: 'S2', items: 'WBT-0011', company: { company_code: 'MA-TRL' } }];
  reset({
    'shipment/shipment-header': (p) => [200, p.soft_allocation_status === '1' ? pool2 : []],
    'POST shipment/shipment-detail/soft-allocation-multiple-shipments': (p, b) => { pool2 = pool2.filter(s => !b.some(x => x.id === s.id)); return [200, {}]; }
  });
  T.S.item = 'wbt-001';
  await T.runSoft();
  const soft2 = calls.find(c => c.route === 'shipment/shipment-detail/soft-allocation-multiple-shipments');
  eq('item code goes to C7 upper-cased', callsTo('shipment/shipment-header')[0].params.item_code, 'WBT-001');
  eq('only the exact-item shipment is allocated', soft2 && soft2.body.map(s => s.id), [8]);
  ok('result names the item', /MA-TRL \(WBT-001\)/.test(T.S.result.soft.text), T.S.result.soft.text);
  T.S.item = '';

  console.log('\ncycle counts');
  reset({
    'cycle-count/cc-plan': () => [200, [{ id: 1, name: 'user_initiated_job_1', plan_no: 'CC1' }, { id: 2, name: 'user_initiated_1790', plan_no: 'CC2' }, { id: 3, name: 'user_initiated_job_3', plan_no: 'CC3' }]],
    'cycle-count/cc-plan/close': () => [200, {}]
  });
  const pCc = T.closeShortPickCounts();
  const mCc = await waitModal();
  ok('asks first with the count', !!mCc && /Close 2 cycle counts/.test(mCc.title));
  mCc.resolve(true);
  await pCc;
  eq('closes only the short-pick plans', callsTo('cycle-count/cc-plan/close').map(c => c.params.id), ['1', '3']);

  console.log('\nreplen load');
  const nowSec = Math.floor(Date.now() / 1000);
  reset({
    'inventory/replenishment-plan-header': () => [200, [
      { id: 50, created_at: nowSec - 60, replenishment_template: { name: 'Default Replenishment Template' }, replenishmentDetailsCount: 2, replenishment_status: { description: 'Closed' } },
      { id: 49, created_at: nowSec - 3 * 86400, replenishment_template: { name: 'Ecoy Replen' } }
    ]],
    'configuration/user': () => [200, [{ id: 240, name: 'Ana' }]],
    'inventory/replenishment-detail': (q) => [200, [
      { id: 1, replenishment_plan_id: Number(q.replenishment_plan_id), status_id: 3, quantity: 6, job: { jobInstructions: [{ status_id: 3, updated_by: 240, updated_at: nowSec - 30 }] } },
      { id: 2, replenishment_plan_id: 9999, status_id: 3, job: { jobInstructions: [{ status_id: 3, updated_by: 240, updated_at: nowSec - 20 }] } }
    ], 1]
  });
  T.S.planJobs = {};
  await T.loadWaves();
  const hdr = callsTo('inventory/replenishment-plan-header')[0];
  ok('plans read without close=1 (that hides finished plans)', hdr && hdr.params.close === undefined);
  eq('jobs read only for today\'s plans, by replenishment_plan_id', callsTo('inventory/replenishment-detail').map(c => c.params.replenishment_plan_id), ['50']);
  eq('rows from another plan are dropped', (T.S.planJobs[50] || []).map(j => [j.id, j.doneBy]), [[1, 'Ana']]);
  ok('no writes', calls.every(c => c.method === 'GET'));

  console.log('\nwarehouse guard');
  reset();
  sandbox.localStorage.setItem('warehouse_id', '9');
  T.S.plate = 'SC-1';
  await T.runCheckout();
  ok('no writes outside warehouse 10', calls.length === 0 && /only write in warehouse 10/.test(T.S.result.returns.text));
  sandbox.localStorage.setItem('warehouse_id', '10');

  console.log('\nclose');
  T.closeUI();
  ok('closed cleanly', T.R.open === false && T.T7.mode === null);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('HARNESS ERROR', e && e.stack); process.exit(1); });
