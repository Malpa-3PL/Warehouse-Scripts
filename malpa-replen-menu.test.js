/* Offline test harness for a Canary7 userscript.
 *
 * Runs the REAL script source in a stubbed DOM under node - no browser, no jsdom
 * (jsdom hangs in some sandboxes). Assert pure logic and DOM wiring against API
 * payloads captured from live probing, so a regression is caught before the
 * fleet auto-updates.
 *
 * Usage:  node malpa-replen-menu.test.js
 *
 * The script must expose its internals for testing, e.g.:
 *     window.__malpaThing = { VERSION, State, open, close, groupRows, validateRow, ... };
 */
const fs = require('fs');
const vm = require('vm');

const SCRIPT = __dirname + '/malpa-replen-menu.user.js';
const GLOBAL = '__malpaReplenMenu';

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
  fetch: () => Promise.reject(new Error('no network in harness')),
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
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
sandbox.XMLHttpRequest.prototype = { open() {}, setRequestHeader() {} };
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
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** Stub the network. Route by URL fragment; a value of { __status, body } returns an error response. */
const calls = [];
function stubFetch(routes, keepOwners) {
  if (!keepOwners) owners = {};   // a new stub is a fresh Canary7 unless told otherwise
  sandbox.fetch = (url) => {
    calls.push(url);
    let payload = [], status = 200;
    for (const [frag, value] of Object.entries(routes)) {
      if (url.includes(frag)) {
        const v = typeof value === 'function' ? value(url) : value;
        if (v && v.__status) { status = v.__status; payload = v.body; } else payload = v;
        break;
      }
    }
    // Canary7 keeps job ownership: a successful assign makes the job mine (user 500),
    // unassign frees it, and every later list read shows that owner.
    const jid = (url.match(/[&?]job_id=([^&]*)/) || [])[1];
    if (status < 400 && jid && url.includes('assign-replenishment-job')) owners[jid] = ME;
    if (status < 400 && jid && url.includes('job/job/unassign-job')) owners[jid] = null;
    if (status < 400 && jid && url.includes('job/job/assign-job')) owners[jid] = Number(param(url, 'user_id'));
    if (url.includes('get-replenishment-jobs') && Array.isArray(payload)) {
      payload = payload.map((r) => (r && r.job && r.job.user_id == null && String(r.job_id) in owners   // a fixture's own owner is Canary7's truth
        ? Object.assign({}, r, { job: Object.assign({}, r.job, { user_id: owners[String(r.job_id)] }) }) : r));
    }
    return Promise.resolve({ ok: status < 400, status, text: () => Promise.resolve(JSON.stringify(payload)) });
  };
}
const ME = 500;
let owners = {};   // job_id -> user id, as assigned during the test (reset with owners = {})
const called = (frag) => calls.filter((u) => u.includes(frag));
const param = (url, k) => { const m = new RegExp('[&?]' + k + '=([^&]*)').exec(url); return m ? decodeURIComponent(m[1]) : undefined; };

/* ------------------------------------------------------------- fixtures (shapes confirmed live 2026-11-30) */
const P7 = { id: 7, name: 'Replenishment Profile', initiation_method_id: 2, overpick: 1, shortpick: 1, order_by: 'start_position',
  replenishmentProfileJobTypes: [{ job_type_id: 114 }],
  replenishmentProfileVerifications: [{ verification_id: 1 }, { verification_id: 2 }, { verification_id: 3 }, { verification_id: 7 }] };
const P8 = { id: 8, name: 'WavePicker Replen', overpick: 1, shortpick: 0, replenishmentProfileVerifications: [{ verification_id: 1 }, { verification_id: 2 }, { verification_id: 3 }] };
const P9 = { id: 9, name: 'UOM Adjust', overpick: 1, shortpick: 0, replenishmentProfileVerifications: [] };

function row(o) {
  return {
    id: o.ji, job_id: o.job, status_id: o.status || 1, quantity: o.base,
    item: { item_code: o.item, description: o.desc || 'Desc ' + o.item,
      itemUnitOfMeasures: [{ itemUnitOfMeasureReference: [{ reference: o.bc }] }] },
    fromLocation: { id: o.fromId, location_code: o.from, check_digit: '11' },
    toLocation: { id: o.toId, location_code: o.to, check_digit: o.cd, enable_license_plate: 0, location_class_id: 1 },
    job: { id: o.job, user_id: o.user || null,
      replenishmentDetail: [{ quantity: o.base, inventory: { id: o.inv, on_hand_quantity: o.oh,
        itemUnitOfMeasure: { factor: o.factor, unitOfMeasure: { name: o.uom } } } }] }
  };
}
const ROW1 = row({ ji: 9001, job: 501, item: 'HB-BOT-750B', bc: '93104512', base: 36, factor: 12, uom: 'CTN', inv: 7001, oh: 48,
  from: 'A17-B11-S31', fromId: 56793, to: 'A3-B02-S11', toId: 60001, cd: '47' });
const ROW2 = row({ ji: 9002, job: 502, item: 'LL-CANDLE-SM', bc: '93556610', base: 10, factor: 1, uom: 'EA', inv: 7002, oh: 40,
  from: 'A12-B03-S21', fromId: 56800, to: 'A1-B04-S11', toId: 60002, cd: '36', user: 500 });
const ROW3 = row({ ji: 9003, job: 503, item: 'EC-TOTE-NAT', bc: '93330019', base: 24, factor: 6, uom: 'INR', inv: 7003, oh: 30,
  from: 'A15-B24-S41', fromId: 56591, to: 'A2-B09-S21', toId: 60003, cd: '93' });
const USERS = [
  { id: 427, name: 'Zach Parsons', username: 'zach.parsons', status: 1, roles: [{ id: 11, name: 'Receiver' }] },
  { id: 291, name: 'Douglas Ferreira', username: 'douglas.f', status: 1, roles: [{ id: 11 }, { id: 25 }] },
  { id: 168, name: 'Jordan Harrison', username: 'jordan.harrison', status: 1, roles: [{ id: 3 }, { id: 12 }] },
  { id: 500, name: 'Me Myself', username: 'me.myself', status: 1, roles: [{ id: 11 }] }
];

(async () => {
  console.log('\n1. Boot');
  ok('script exposed its internals', !!T);
  eq('@version matches the VERSION constant', (/@version\s+([\d.]+)/.exec(src) || [])[1], T.VERSION);
  ok('sidebar nav item injected', !!sandbox.document.getElementById('mrp-nav'));
  ok('injected at the top of the nav list', fakeNavUl.children[0] && fakeNavUl.children[0].id === 'mrp-nav-li');
  ok('source is pure ASCII (TC51 copy/paste mangles anything else)', !/[^\x00-\x7F]/.test(src));

  console.log('\n2. Verifications');
  eq('profile 7: to check digit, units, item; id 7 ignored', T.verifFlags(P7), { toCd: true, units: true, item: true, fromCd: false });
  eq('profile 9: no verifications', T.verifFlags(P9), { toCd: false, units: false, item: false, fromCd: false });

  console.log('\n3. normJob - units come from base / factor');
  const j1 = T.normJob(ROW1);
  eq('qty in the job UOM', [j1.qty, j1.uom, j1.factor, j1.baseQty], [3, 'CTN', 12, 36]);
  eq('ids', [j1.jiId, j1.jobId, j1.invId], [9001, 501, 7001]);
  eq('to-location', j1.to, { id: 60001, code: 'A3-B02-S11', cd: '47', lp: false, isNew: false });
  eq('barcodes collected', j1.refs, ['93104512']);
  eq('factor 0 or missing falls back to 1', T.normJob(row({ ji: 1, job: 1, item: 'X', bc: 'Y', base: 5, factor: 0, uom: 'EA' })).factor, 1);

  console.log('\n4. Item and check digit');
  ok('item code matches, any case', T.itemMatches(j1, 'hb-bot-750b'));
  ok('barcode matches', T.itemMatches(j1, ' 93104512 '));
  ok('other item refused', !T.itemMatches(j1, 'LL-CANDLE-SM'));
  ok('right check digit', T.cdMatches(j1.to, '47'));
  ok('wrong check digit', !T.cdMatches(j1.to, '74'));
  ok('no check digit configured: location code accepted', T.cdMatches({ code: 'A1-B01-S11', cd: null }, 'a1-b01-s11'));
  ok('no check digit configured: anything else refused', !T.cdMatches({ code: 'A1-B01-S11', cd: null }, ''));

  console.log('\n5. Units decision');
  eq('exact', T.unitsDecision(j1, 3, P7, 48).kind, 'exact');
  eq('short on a shortpick profile', T.unitsDecision(j1, 2, P7, 48).kind, 'short');
  ok('short refused on WavePicker', !T.unitsDecision(T.normJob(ROW2), 8, P8, 40).ok);
  eq('over allowed on an overpick profile', T.unitsDecision(j1, 4, P7, 48).kind, 'over');
  const over = T.unitsDecision(j1, 5, P7, 48);
  ok('over-move against live on-hand blocked (5 x 12 > 48)', !over.ok && /Only 4 CTN/.test(over.error), over.error);
  ok('unknown on-hand fails open', T.unitsDecision(j1, 5, P7, null).ok);
  ok('zero refused', !T.unitsDecision(j1, 0, P7, 48).ok);
  ok('fraction refused', !T.unitsDecision(j1, 2.5, P7, 48).ok);

  console.log('\n6. Execute params - BASE units, to-location id, literal "undefined" container');
  eq('params', T.executeParams(j1, j1.to, 3, 7, ''), { job_instruction_id: 9001, container_no: 'undefined', location_id: 60001, quantity: 36, profile_id: 7 });
  eq('changed to-location is just a different id', T.executeParams(j1, { id: 61234 }, 2, 7, 'LP1').location_id, 61234);

  console.log('\n7. Bin contents');
  const bin = T.binContents([
    { location_id: 60001, on_hand_quantity: 6, item: { item_code: 'HB-BOT-750B', description: 'Navy' } },
    { location_id: 60001, on_hand_quantity: 12, item: { item_code: 'HB-BOT-750B', description: 'Navy' } },
    { location_id: 60001, on_hand_quantity: 0, item: { item_code: 'ZERO' } },
    { location_id: 60099, on_hand_quantity: 50, item: { item_code: 'PREFIX-NEIGHBOUR' } },
    { location_id: 60001, on_hand_quantity: 31, item: { item_code: 'HB-LID-STRAW', description: 'Lid' } }
  ], 60001);
  eq('exact location only, zeros dropped, summed per item, biggest first', bin.map((b) => [b.itemCode, b.qty]), [['HB-LID-STRAW', 31], ['HB-BOT-750B', 18]]);

  console.log('\n8. Skip list - Receiver role, search as you type');
  const rec = T.receiversFrom(USERS, 'me.myself');
  eq('Receivers only, not me, A-Z', rec.map((u) => u.name), ['Douglas Ferreira', 'Zach Parsons']);
  eq('partial match on name', T.filterUsers(rec, 'zac').map((u) => u.id), [427]);
  eq('partial match mid-word', T.filterUsers(rec, 'erre').map((u) => u.id), [291]);
  eq('matches username too', T.filterUsers(rec, 'douglas.f').map((u) => u.id), [291]);
  eq('empty query shows everyone', T.filterUsers(rec, '  ').length, 2);

  console.log('\n9. Error classification');
  ok('C7 500 with a code is a business refusal', T.isBusinessError({ status: 500, c7code: 1087 }));
  ok('network error is not', !T.isBusinessError({ network: true }));
  ok('session expiry is not', !T.isBusinessError({ status: 401, c7code: 1, code: 'SESSION_EXPIRED' }));
  eq('pct', [T.pct(80, 91), T.pct(0, 0), T.pct(5, 0)], [47, 100, 100]);

  console.log('\n10. Flow: profile -> item -> units -> check digit -> next job');
  sandbox.localStorage.setItem('username', 'me.myself');
  let jobsList = [ROW1, ROW2, ROW3];
  stubFetch({
    'configuration/replenishment-profile': [P7, P8, P9],
    'get-replenishment-jobs': () => jobsList,
    'assign-replenishment-job': {},
    'execute-replenishment-job': { from_location_id: 56793 },
    'create-plan-after-picking-last': { created: true },
    'job/job/unassign-job': {},
    'job/job/assign-job': {},
    'configuration/user': USERS,
    'inventory/inventory': [{ id: 7001, location_id: 56793, on_hand_quantity: 48 }]
  });
  T.open(); await flush();
  eq('profiles loaded, A-Z', T.S.profiles.map((p) => p.id), [7, 9, 8]);
  ok('job lists prefetched for every profile on open', called('get-replenishment-jobs').length >= 3);
  ok('start location is "null" before any move', param(called('get-replenishment-jobs')[0], 'location_id') === 'null');
  ok('per-page 400 like C7', param(called('get-replenishment-jobs')[0], 'per-page') === '400');

  const before = calls.length;
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  eq('first job on screen at the item step', [T.S.screen, T.S.cur && T.S.cur.jiId, T.S.stage], ['job', 9001, 'item']);
  eq('unassigned job is assigned to me', called('assign-replenishment-job').map((u) => param(u, 'job_id')), ['501']);
  ok('used the prefetched list (no wait on a fresh fetch before showing the job)', calls.slice(before).indexOf(calls.slice(before).find((u) => u.includes('assign-replenishment-job'))) >= 0);

  T.handleScan('LL-CANDLE-SM');
  eq('wrong item: stays on item, red message', [T.S.stage, T.S.msg && T.S.msg.kind], ['item', 'err']);
  T.handleScan('93104512');
  eq('barcode accepted, units pre-filled with the job qty', [T.S.stage, T.S.units], ['units', '3']);
  T.S.units = '5'; T.confirmUnits();
  ok('over-move blocked against live on-hand', T.S.stage === 'units' && /Only 4 CTN/.test(T.S.msg.text), T.S.msg && T.S.msg.text);
  T.S.units = '3'; T.confirmUnits();
  eq('exact units -> check digit', T.S.stage, 'cd');
  T.handleScan('99');
  eq('wrong check digit stays put', [T.S.stage, T.S.msg.kind, T.S.cur.jiId], ['cd', 'err', 9001]);
  T.handleScan('47');
  eq('right check digit: next job on screen immediately', [T.S.cur.jiId, T.S.stage], [9002, 'item']);
  eq('job 2 was already assigned to me (user 500): no second assign call', called('assign-replenishment-job').length, 1);
  await flush();
  const ex = called('execute-replenishment-job')[0] || '';
  eq('execute sent base units to the to-location', [param(ex, 'job_instruction_id'), param(ex, 'quantity'), param(ex, 'location_id'), param(ex, 'container_no'), param(ex, 'profile_id')],
     ['9001', '36', '60001', 'undefined', '7']);
  eq('history entry saved', [T.R.history[0].status, T.R.history[0].base], ['saved', 36]);
  eq('last to-location remembered for the next job list', sandbox.localStorage.getItem('mrp_lastloc_10'), '60001');
  eq('no cycle count for an exact move', called('create-plan-after-picking-last').length, 0);

  console.log('\n11. Short move raises a cycle count');
  T.handleScan('93556610');
  T.S.units = '8'; T.confirmUnits();
  eq('first confirm warns, stays on units', [T.S.stage, T.S.msg.kind], ['units', 'warn']);
  T.confirmUnits();
  eq('second confirm accepts', T.S.stage, 'cd');
  T.handleScan('36'); await flush();
  eq('short execute quantity', param(called('execute-replenishment-job')[1], 'quantity'), '8');
  eq('cycle count requested on the from-location', called('create-plan-after-picking-last').map((u) => param(u, 'location_id')), ['56800']);

  console.log('\n12. Business refusal is not retried blind; Retry checks Canary7 first');
  stubFetch({
    'execute-replenishment-job': { __status: 500, body: { message: 'Multiple Items not allowed in this location', code: 1087 } },
    'get-replenishment-jobs': () => jobsList,
    'inventory/inventory': [],
    'job/job/unassign-job': {}, 'job/job/assign-job': {}, 'configuration/user': USERS
  });
  const execBefore = called('execute-replenishment-job').length;
  T.handleScan('93330019'); T.confirmUnits(); T.handleScan('93'); await flush();
  const failed = T.R.history[0];
  eq('refusal recorded as failed with the reason', [failed.status, failed.error], ['failed', 'Multiple Items not allowed in this location']);
  eq('exactly one execute attempt', called('execute-replenishment-job').length - execBefore, 1);
  jobsList = [ROW2];   // 9003 no longer in my list -> it went through after all
  await T.retry(failed.id); await flush();
  eq('retry found it already done: saved, no second execute', [failed.status, called('execute-replenishment-job').length - execBefore], ['saved', 1]);
  eq('list ran out -> done screen', T.S.screen, 'done');

  console.log('\n13. Skip: unassign, then assign to the chosen person, then the next job');
  jobsList = [ROW1, ROW3];
  T.R.jobCache = {}; T.R.history = [];   // earlier sections saved these ids today
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  eq('on job 9001', T.S.cur.jiId, 9001);
  T.skipTo({ id: 427, name: 'Zach Parsons' });
  eq('next job straight away', T.S.cur.jiId, 9003);
  await flush();
  const seq = calls.filter((u) => /unassign-job|job\/job\/assign-job/.test(u));
  eq('unassign then assign-job with user_id', seq.map((u) => [u.includes('unassign') ? 'unassign' : 'assign', param(u, 'job_id'), param(u, 'user_id')]),
     [['unassign', '501', undefined], ['assign', '501', '427']]);
  eq('skip logged', [T.R.history[0].status, T.R.history[0].note], ['skipped', 'Skipped, given to Zach Parsons']);
  T.skipTo(null); await flush();
  eq('leave unassigned: unassign only', calls.filter((u) => /job\/job\/assign-job/.test(u)).length, 1);

  console.log('\n14. Empty list (C7 answers 500 code 1150)');
  stubFetch({ 'get-replenishment-jobs': { __status: 500, body: { message: 'No Jobs Available For Selected Profile', code: 1150 } } });
  T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 8)); await flush();
  eq('1150 means no jobs, not an error', [T.S.screen, T.S.msg], ['done', null]);

  console.log('\n15. Profile with no verifications saves straight after units');
  stubFetch({ 'get-replenishment-jobs': [ROW3], 'assign-replenishment-job': {}, 'execute-replenishment-job': {}, 'inventory/inventory': [] });
  T.R.jobCache = {}; T.R.history = [];
  T.selectProfile(T.S.profiles.find((p) => p.id === 9)); await flush();
  eq('starts on units (no item check)', T.S.stage, 'units');
  T.confirmUnits(); await flush();
  eq('saved without a check digit step', param(called('execute-replenishment-job').slice(-1)[0] || '', 'quantity'), '24');

  console.log('\n16. A lookup miss on the from-bin fails open');
  const live = T.R.live[9003];
  ok('no matching inventory record -> on-hand unknown (null), not 0', live === null || live === undefined, String(live));

  console.log('\n17. Light / dark toggle');
  const root = sandbox.document.getElementById('mrp-root');
  sandbox.localStorage.setItem('mrp_theme', '');
  T.open();
  eq('no choice and no device setting: light', [T.currentTheme(), root.dataset.theme], ['light', 'light']);
  ok('button offers dark mode', /M21 12.8/.test(sandbox.document.getElementById('mrp-theme-btn').innerHTML));
  T.toggleTheme();
  eq('toggle: dark, remembered on this handheld', [root.dataset.theme, sandbox.localStorage.getItem('mrp_theme')], ['dark', 'dark']);
  ok('button now offers light mode', /circle/.test(sandbox.document.getElementById('mrp-theme-btn').innerHTML));
  T.toggleTheme();
  eq('toggle again: light', [root.dataset.theme, sandbox.localStorage.getItem('mrp_theme')], ['light', 'light']);
  sandbox.localStorage.setItem('mrp_theme', '');
  sandbox.matchMedia = () => ({ matches: true });
  eq('no choice yet: follows a dark device setting', T.currentTheme(), 'dark');
  sandbox.localStorage.setItem('mrp_theme', 'light');
  eq('a saved choice beats the device setting', T.currentTheme(), 'light');
  delete sandbox.matchMedia;
  ok('dark tokens defined in the CSS', src.indexOf('#mrp-root[data-theme="dark"]{--bg:#0f1114') !== -1);

  console.log('\n18. Real C7 tab (same framework as transfer / pick)');
  T.closeUI();
  ok('closing the overlay removed it', !sandbox.document.getElementById('mrp-tab-view'));
  const tabs = addFakeTabs();
  T.open();
  const ourLi = sandbox.document.getElementById('mrp-tab-li');
  const ourPane = sandbox.document.getElementById('mrp-tab-view');
  eq('tab mode', T.T7.mode, 'tab');
  ok('our tab is the last one in the tab bar', tabs.bar.children[tabs.bar.children.length - 1] === ourLi);
  ok('tab is labelled Malpa Replen with a close x', /Malpa Replen/.test(ourLi.innerHTML) && !!sandbox.document.getElementById('mrp-tab-close'));
  ok('our pane sits in C7 tab-content as an active tab-pane', ourPane.parentNode === tabs.panes && ourPane.classList.contains('tab-pane') && ourPane.classList.contains('active'));
  ok('our tab is active, C7 tabs are not', ourLi.classList.contains('active') && !tabs.second.li.classList.contains('active'));
  eq('C7 panes hidden with their previous display remembered', [tabs.first.pane.style.display, tabs.second.pane.style.display, tabs.second.pane.dataset.mrpPrevDisplay], ['none', 'none', '']);
  T.showOurs(); T.showOurs();
  eq('showing twice is idempotent (never records our own none)', tabs.second.pane.dataset.mrpPrevDisplay, '');
  ok('C7 sidebar minimised for screen space', sandbox.document.body.classList.contains('sidebar-minimized'));

  // Angular re-activates a pane right after we take the screen: hold on (grace window).
  tabs.second.li.classList.add('active');
  T.syncTabs();
  ok('within the grace window we keep the screen', ourPane.classList.contains('active') && tabs.second.pane.style.display === 'none');

  // Later, the operator taps a C7 tab: C7 wins and its panes come back.
  T.T7.activatedAt = 0;
  tabs.first.li.classList.add('active');
  T.syncTabs();
  eq('C7 tab tapped: ours steps back', [ourPane.classList.contains('active'), ourPane.style.display, ourLi.classList.contains('active')], [false, 'none', false]);
  eq('C7 panes restored and bookkeeping cleared', [tabs.first.pane.style.display, tabs.second.pane.style.display, tabs.first.pane.dataset.mrpPrevDisplay], ['', '', undefined]);

  // Sidebar again: our tab comes back to the front with the same job.
  const jobBefore = T.S.cur && T.S.cur.jiId;
  T.open();
  ok('reopening shows our tab again', ourPane.classList.contains('active') && tabs.first.pane.style.display === 'none');
  eq('only one Malpa Replen tab ever', tabs.bar.children.filter((c) => c.id === 'mrp-tab-li').length, 1);
  eq('same job still on screen', T.S.cur && T.S.cur.jiId, jobBefore);

  tabs.first.li.classList.remove('active'); tabs.second.li.classList.remove('active');
  T.closeUI();
  ok('close removes our tab and pane', !sandbox.document.getElementById('mrp-tab-li') && !sandbox.document.getElementById('mrp-tab-view'));
  eq('C7 panes visible and clean after close', [tabs.first.pane.style.display, tabs.second.pane.style.display, tabs.second.pane.dataset.mrpPrevDisplay], ['', '', undefined]);
  ok('the tab that was active before we opened is active again', tabs.second.li.classList.contains('active') && tabs.second.pane.classList.contains('active'));
  ok('sidebar restored', !sandbox.document.body.classList.contains('sidebar-minimized'));
  eq('state kept in memory for the next open', T.S.cur && T.S.cur.jiId, jobBefore);

  console.log('\n19. Sidebar item matches Malpa Pick');
  const navA = sandbox.document.getElementById('mrp-nav');
  ok('icon is the forklift PNG and the label reads Malpa Replen', /<img[^>]*src="data:image\/png;base64,/.test(navA.innerHTML) && /mrp-nav-label">Malpa Replen/.test(navA.innerHTML));
  ok('coral 17px semibold, like Malpa Pick', src.indexOf('#mrp-nav{display:flex !important') !== -1 && src.indexOf('color:#f5836a !important') !== -1 && src.indexOf('#mrp-nav .mrp-nav-label{font-size:17px;font-weight:600;}') !== -1);

  console.log('\n20. TC51 layout');
  stubFetch({ 'get-replenishment-jobs': [ROW1, ROW3], 'assign-replenishment-job': {}, 'inventory/inventory': [] });
  T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  T.S.teamProgress = { '7': { done: 90, open: 101 } };
  T.open();
  const handle = sandbox.document.getElementById('mrp-title');
  ok('progress names the selected profile only', /<b>90<\/b>\/<b>191<\/b> today &middot; Replenishment Profile/.test(handle.innerHTML), handle.innerHTML.slice(0, 160));
  ok('no separate progress strip in the job body', !/mrp-strip/.test(sandbox.document.getElementById('mrp-body').innerHTML));
  const dock = sandbox.document.getElementById('mrp-dock');
  ok('scan field is docked outside the scrolling body', /id="mrp-scan"/.test(dock.innerHTML) && !/id="mrp-scan"/.test(sandbox.document.getElementById('mrp-body').innerHTML));
  ok('scan field is one slim row with no label line', /mrp-scanrow mrp-slim/.test(dock.innerHTML) && !/mrp-dlabel/.test(dock.innerHTML));
  ok('scan field never opens the keyboard by itself (inputmode none, keyboard on tap)', /id="mrp-scan"[^>]*inputmode="none" data-kb="text"/.test(dock.innerHTML));
  ok('job body children do not shrink (the squashed-card bug)', src.indexOf('.mrp-body>*{flex-shrink:0;}') !== -1);
  T.handleScan('93104512');
  ok('units field also keyboard-on-tap only', /id="mrp-units"[^>]*inputmode="none" data-kb="numeric"/.test(dock.innerHTML));
  T.S.teamProgress = null;
  T.open();
  ok('fallback label is still this profile only', /<b>\d+<\/b> done, <b>\d+<\/b> left &middot; Replenishment Profile/.test(handle.innerHTML), handle.innerHTML.slice(0, 160));

  console.log('\n21. NEW to-location starts empty; choose a bin in the dock');
  eq('NEW / n/a / none / blank mean no to-location', ['NEW', 'new', ' N/A ', 'none', '', null, 'A1-B01-S11'].map((c) => T.isNoLocation(c)), [true, true, true, true, true, true, false]);
  const ROWNEW = row({ ji: 9100, job: 600, item: 'NW-ITEM-1', bc: '93999001', base: 6, factor: 1, uom: 'EA', inv: 7100, oh: 40,
    from: 'A20-B01-S11', fromId: 57000, to: 'NEW', toId: 78170, cd: null });
  stubFetch({
    'get-replenishment-jobs': [ROWNEW], 'assign-replenishment-job': {}, 'inventory/inventory': [],
    'configuration/location': (u) => [
      { id: 61110, location_code: 'A5-B01-S211', check_digit: '91', warehouse_id: 10, enable_license_plate: 0 },
      { id: 61111, location_code: 'A5-B01-S21', check_digit: '84', warehouse_id: 10, enable_license_plate: 0 }],
    'execute-replenishment-job': {}
  });
  T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  eq('NEW job: to-location empty, nothing to load', [T.S.to.id, T.S.to.code, T.S.to.isNew, T.S.to.stock], [null, '', true, []]);
  ok('no bin-contents lookup for NEW', !called('location_code=NEW').length);
  ok('card shows NEW as the to-location', /mrp-noloc">NEW</.test(sandbox.document.getElementById('mrp-body').innerHTML));
  T.handleScan('93999001'); T.confirmUnits();
  eq('after units: choose a bin', T.S.stage, 'bin');
  const dock2 = sandbox.document.getElementById('mrp-dock');
  ok('bin field is in the dock (no sheet over the screen)', /id="mrp-lsearch"/.test(dock2.innerHTML) && !/mrp-sheet/.test(sandbox.document.getElementById('mrp-overlay').innerHTML));
  ok('bin field is keyboard-on-tap only', /id="mrp-lsearch"[^>]*inputmode="none" data-kb="text"/.test(dock2.innerHTML));
  const ex0 = called('execute-replenishment-job').length;
  T.handleScan('A5-B01-S21'); await flush();
  eq('scanning the bin label picks the exact bin (not the prefix neighbour)', [T.S.to.id, T.S.to.code], [61111, 'A5-B01-S21']);
  eq('choosing a bin does NOT save: the check digit is still required', [T.S.stage, called('execute-replenishment-job').length - ex0], ['cd', 0]);
  T.handleScan('99'); await flush();
  eq('wrong check digit for the chosen bin is refused', [T.S.stage, called('execute-replenishment-job').length - ex0], ['cd', 0]);
  T.handleScan('84'); await flush();
  const exNew = called('execute-replenishment-job').slice(-1)[0] || '';
  eq('right check digit saves to the chosen bin', [called('execute-replenishment-job').length - ex0, param(exNew, 'location_id'), param(exNew, 'quantity')], [1, '61111', '6']);
  eq('history shows the chosen bin', T.R.history[0].to, 'A5-B01-S21');

  console.log('\n22. Changing the to-location happens in the dock');
  stubFetch({ 'get-replenishment-jobs': [ROW1], 'assign-replenishment-job': {}, 'inventory/inventory': [],
    'configuration/location': [{ id: 62000, location_code: 'A4-B06-S11', check_digit: '62', warehouse_id: 10 }] });
  T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  T.S.locEdit = true; T.open();
  ok('pencil opens the bin field in the dock, job card still rendered', /id="mrp-lsearch"/.test(sandbox.document.getElementById('mrp-dock').innerHTML) && /A17-B11-S31/.test(sandbox.document.getElementById('mrp-body').innerHTML));
  T.R.locQuery = 'A4-B06-S11'; T.R.locSubmitted = true; await T.searchLocations('A4-B06-S11'); await flush();
  eq('changed, back to the item step, marked Changed', [T.S.to.id, T.S.to.code, T.S.toChanged, T.S.locEdit, T.S.stage], [62000, 'A4-B06-S11', true, false, 'item']);
  T.S.stage = 'bin';
  T.chooseLocation({ id: 62001, location_code: 'A4-B06-S12', check_digit: '19' }, false);
  eq('picked from the list (not scanned) on a bin step: still needs the check digit', T.S.stage, 'cd');

  console.log('\n23. Units that differ from the job show in orange');
  stubFetch({ 'get-replenishment-jobs': [ROW2], 'assign-replenishment-job': {}, 'inventory/inventory': [], 'execute-replenishment-job': {} });
  T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  const j2 = T.S.cur;
  ok('no chip while units match the job', /id="mrp-moving" hidden/.test(T.movingChip(j2)));
  T.handleScan('93556610');
  T.S.units = '12';
  ok('12 entered against a job of 10: orange chip shows 12 EA', /id="mrp-moving" title="Units you are moving">12 EA</.test(T.movingChip(j2)));
  T.S.units = '10';
  ok('back to 10: chip hidden', /hidden/.test(T.movingChip(j2)));

  console.log('\n24. Shared history through canary7-proxy');
  const gm = [];
  let teamRows = [];
  sandbox.GM_xmlhttpRequest = (o) => {
    gm.push(o);
    const body = o.method === 'GET' && o.url.includes('/replen-history') ? { ok: true, rows: teamRows } : { ok: true };
    setImmediate(() => o.onload({ status: o.method === 'POST' ? 202 : 200, responseText: JSON.stringify(body) }));
  };
  T.S.units = '10'; T.confirmUnits(); T.handleScan('36'); await flush(10);
  const post = gm.filter((o) => o.method === 'POST' && o.url.endsWith('/replen-history')).slice(-1)[0];
  ok('a saved move is posted to /replen-history', !!post);
  const pl = post ? JSON.parse(post.data) : {};
  eq('payload carries who, what, where and how many', [pl.status, pl.username, pl.warehouse_id, pl.item_code, pl.from_location, pl.to_location, pl.units, pl.base_qty, pl.job_qty, pl.script_version],
     ['saved', 'me.myself', 10, 'LL-CANDLE-SM', 'A12-B03-S21', 'A1-B04-S11', 10, 10, 10, T.VERSION]);
  ok('event_id is the handheld entry id (idempotent upsert)', pl.event_id === T.R.history[0].id);
  ok('entry marked shared once the proxy accepted it', T.R.history[0].shared === true);
  teamRows = [
    { event_id: 'other-1', at: Date.now() - 60000, username: 'zach.parsons', status: 'saved', profile_name: 'Replenishment Profile', item_code: 'OC-D-SAGE', from_location: 'A14-B07-S21', to_location: 'A3-B02-S11', units: 2, uom: 'EA', base_qty: 2 },
    { event_id: pl.event_id, at: pl.at, username: 'me.myself', status: 'saved', item_code: 'LL-CANDLE-SM', from_location: 'A12-B03-S21', to_location: 'A1-B04-S11', units: 10, uom: 'EA', base_qty: 10 },
    { event_id: 'mine-other-device', at: Date.now() - 120000, username: 'me.myself', status: 'saved', item_code: 'X-1', from_location: 'A1', to_location: 'A2', units: 1, uom: 'EA', base_qty: 1 }
  ];
  await T.loadTeamHistory(); await flush();
  const everyone = T.historyRows('everyone'), mine = T.historyRows('mine');
  ok('Everyone includes another operator', everyone.some((r) => r.who === 'zach.parsons'));
  ok('no duplicate of a move this device already has', everyone.filter((r) => String(r.id) === String(pl.event_id)).length === 1);
  ok('Mine picks up my moves from another device, not other people', mine.some((r) => r.id === 'mine-other-device') && !mine.some((r) => r.who === 'zach.parsons'));
  ok('newest first', everyone.every((r, i, a) => i === 0 || Number(a[i - 1].at) >= Number(r.at)));
  sandbox.GM_xmlhttpRequest = (o) => setImmediate(() => o.onload({ status: 503, responseText: '{"ok":false}' }));
  await T.loadTeamHistory(); await flush();
  eq('proxy down: shared history unavailable, local history kept', [T.R.teamHistory, T.historyRows('mine').length > 0], [null, true]);
  delete sandbox.GM_xmlhttpRequest;

  console.log('\n25. Back button');
  stubFetch({ 'get-replenishment-jobs': [ROW1], 'assign-replenishment-job': {}, 'inventory/inventory': [], 'execute-replenishment-job': {} });
  T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  eq('no Back on the first step', [T.S.stage, T.prevStage()], ['item', null]);
  ok('Back button shown disabled on the first step', /data-act="back" disabled/.test(sandbox.document.getElementById('mrp-foot').innerHTML));
  T.handleScan('93104512'); T.S.units = '2'; T.confirmUnits(); T.confirmUnits();
  eq('at check digit after a short move', T.S.stage, 'cd');
  const exB = called('execute-replenishment-job').length;
  T.goBack();
  eq('Back from check digit: units, number kept, short warning reset', [T.S.stage, T.S.units, T.S.shortOk], ['units', '2', false]);
  T.S.units = '3'; T.confirmUnits();
  eq('changed the quantity and carried on', T.S.stage, 'cd');
  T.goBack(); T.goBack();
  eq('Back from units: item', T.S.stage, 'item');
  eq('going back never saved anything', called('execute-replenishment-job').length - exB, 0);
  T.S.stage = 'cd'; T.S.locEdit = true;
  T.goBack();
  eq('with the change-location field open, Back just closes it', [T.S.locEdit, T.S.stage], [false, 'cd']);

  const ROWNEW2 = row({ ji: 9200, job: 700, item: 'NW-2', bc: '93999002', base: 4, factor: 1, uom: 'EA', inv: 7200, oh: 40, from: 'A21-B01-S11', fromId: 57100, to: 'NEW', toId: 78170, cd: null });
  stubFetch({ 'get-replenishment-jobs': [ROWNEW2], 'assign-replenishment-job': {}, 'inventory/inventory': [],
    'configuration/location': [{ id: 63000, location_code: 'A6-B01-S11', check_digit: '55', warehouse_id: 10 }] });
  T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  T.handleScan('93999002'); T.confirmUnits(); T.handleScan('A6-B01-S11'); await flush();
  eq('NEW: location chosen, at check digit', [T.S.stage, T.S.to.code], ['cd', 'A6-B01-S11']);
  T.goBack();
  eq('Back from check digit on NEW: location emptied to scan again', [T.S.stage, T.S.to.id, T.S.to.isNew], ['bin', null, true]);
  T.goBack();
  eq('Back from the location step: units', T.S.stage, 'units');

  console.log('\n26. Orange quantities and the struck-through job quantity');
  stubFetch({ 'get-replenishment-jobs': [ROW1], 'assign-replenishment-job': {}, 'execute-replenishment-job': {},
    'inventory/inventory': (u) => u.includes('item_code=') ? [{ id: 7001, location_id: 56793, on_hand_quantity: 48 }]
      : [{ location_id: 60001, on_hand_quantity: 6, item: { item_code: 'HB-BOT-750B', description: 'Navy' } }, { location_id: 60001, on_hand_quantity: 14, item: { item_code: 'HB-BOT-750G', description: 'Green' } }] });
  T.R.jobCache = {}; T.R.stock = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  T.open();
  const bodyH = () => sandbox.document.getElementById('mrp-body').innerHTML;
  ok('from-location on-hand is an orange chip', /mrp-oh"><span class="mrp-qchip"[^>]*>48 EA</.test(bodyH()));
  ok('this item in the to-location is an orange chip', /mrp-qchip" title="Already in this bin">6 EA</.test(bodyH()));
  ok('other items in the to-location stay plain', /14 <small>EA<\/small>/.test(bodyH()));
  ok('job quantity not struck while units match', /class="mrp-jobqty" id="mrp-jobqty"/.test(bodyH()));
  T.handleScan('93104512'); T.S.units = '4'; T.open();
  ok('different units: job quantity struck through, orange chip shows 4 CTN', /class="mrp-jobqty mrp-struck"/.test(bodyH()) && /id="mrp-moving" title="Units you are moving">4 CTN</.test(bodyH()));
  T.S.units = '3'; T.open();
  ok('back to the job quantity: line removed', /class="mrp-jobqty" id="mrp-jobqty"/.test(bodyH()));

  console.log('\n27. Copying text: selection survives focus pulls and background redraws');
  const selOn = (t) => { sandbox._sel = { isCollapsed: false, toString: () => t }; };
  const selOff = () => { sandbox._sel = { isCollapsed: true, toString: () => '' }; };
  const fireSel = () => (sandbox.document._docListeners.selectionchange || []).forEach((f) => f({}));
  selOff();
  eq('no selection: hasSelection false', T.hasSelection(), false);
  selOn('A3-B02-S11');
  eq('text highlighted: hasSelection true', T.hasSelection(), true);
  selOn('   ');
  eq('whitespace-only selection does not count', T.hasSelection(), false);
  selOn('HB-BOT-750B');
  const titleBefore = sandbox.document.getElementById('mrp-title').innerHTML;
  T.S.teamProgress = { 7: { done: 99, open: 1, pct: 99 } };
  T.softRender();
  eq('background redraw held while text is selected', sandbox.document.getElementById('mrp-title').innerHTML, titleBefore);
  ok('redraw queued for later', !!T.R.pendingRender);
  fireSel();
  eq('selection still there: still held', sandbox.document.getElementById('mrp-title').innerHTML, titleBefore);
  selOff(); fireSel();
  ok('selection cleared: queued redraw runs', !T.R.pendingRender && /99/.test(sandbox.document.getElementById('mrp-title').innerHTML));
  let ran = 0; T.softRender(() => { ran++; });
  eq('no selection: softRender runs straight away', ran, 1);
  sandbox._sel = undefined;
  eq('no getSelection support: treated as no selection', T.hasSelection(), false);

  console.log('\n28. Live job queue: saves land first, reassignments and new jobs show up');
  const R1 = { ji: 9001, job: 501, item: 'HB-BOT-750B', bc: '93104512', base: 36, factor: 12, uom: 'CTN', inv: 7001, oh: 48,
    from: 'A17-B11-S31', fromId: 56793, to: 'A3-B02-S11', toId: 60001, cd: '47' };
  const R3 = { ji: 9003, job: 503, item: 'EC-TOTE-NAT', bc: '93330019', base: 24, factor: 6, uom: 'INR', inv: 7003, oh: 30,
    from: 'A15-B24-S41', fromId: 56591, to: 'A2-B09-S21', toId: 60003, cd: '93' };
  const NEWJOB = row({ ji: 9010, job: 510, item: 'LL-CANDLE-LG', bc: '93556699', base: 4, factor: 1, uom: 'EA', inv: 7010, oh: 20,
    from: 'A12-B04-S21', fromId: 56810, to: 'A1-B05-S11', toId: 60010, cd: '12', user: 500 });
  const ids = (list) => list.map((j) => j.jiId);

  // pure rules
  const mixed = [ROW1, ROW2, row(Object.assign({}, R3, { status: 3 })), row(Object.assign({}, R3, { ji: 9004, job: 504, user: 291 }))];
  eq('queue: drops closed, saved-here and someone else\'s', ids(T.queueFrom(mixed, [{ jiId: 9001, status: 'saved' }], 500)), [9002]);
  eq('queue: my id unknown -> only free jobs, never an assigned one', ids(T.queueFrom(mixed, [], null)), [9001]);
  eq('queue: saving, unknown and failed all count as handled (the stock was moved)',
    ids(T.queueFrom([ROW1, ROW2, ROW3], [{ jiId: 9001, status: 'unknown' }, { jiId: 9002, status: 'failed' }], 500)), [9003]);
  eq('queue: a skip whose unassign failed is still a skip, not a save',
    ids(T.queueFrom([row(Object.assign({}, R1, { user: 500 }))], [{ jiId: 9001, status: 'failed', skip: true }], 500)), [9001]);
  eq('queue: skipped job stays out while unassigned', ids(T.queueFrom([ROW1], [{ jiId: 9001, status: 'skipped' }], 500)), []);
  eq('queue: skipped job comes back if assigned back to me', ids(T.queueFrom([row(Object.assign({}, R1, { user: 500 }))], [{ jiId: 9001, status: 'skipped' }], 500)), [9001]);
  const jv = T.normJob(ROW1);
  eq('verdict ok', T.jobVerdict(jv, [ROW1], 500), 'ok');
  eq('verdict done', T.jobVerdict(jv, [row(Object.assign({}, R1, { status: 3 }))], 500), 'done');
  eq('verdict gone', T.jobVerdict(jv, [ROW3], 500), 'gone');
  eq('verdict taken', T.jobVerdict(jv, [row(Object.assign({}, R1, { user: 291 }))], 500), 'taken');
  eq('verdict: my id unknown and not claimed by me -> taken', T.jobVerdict(jv, [row(Object.assign({}, R1, { user: 291 }))], null), 'taken');
  eq('verdict: my id unknown but I just claimed it -> ok (that owner is me)', T.jobVerdict(Object.assign({}, jv, { claimed: true }), [row(Object.assign({}, R1, { user: 291 }))], null), 'ok');

  // a list read waits for saves in flight
  let liveList = [ROW1];
  stubFetch({ 'get-replenishment-jobs': () => liveList, 'assign-replenishment-job': {}, 'execute-replenishment-job': {},
    'configuration/user': USERS, 'inventory/inventory': [{ id: 7001, location_id: 56793, on_hand_quantity: 48 }],
    'job/job/unassign-job': {}, 'job/job/assign-job': {} });
  T.R.users = null; await T.loadUsers();
  eq('my user id and names come from the user list', [T.R.myUserId, T.R.userNames['291']], [500, 'Douglas Ferreira']);
  let release; T.R.chain = new Promise((r) => { release = r; });
  const n0 = called('get-replenishment-jobs').length;
  const fp = T.fetchJobs(7, true); await flush();
  eq('list read waits while a save is in flight', called('get-replenishment-jobs').length - n0, 0);
  release(); await fp; await flush();
  ok('then reads once the save has landed', called('get-replenishment-jobs').length - n0 >= 1);
  T.R.chain = Promise.resolve();

  // Douglas, ARSBOHT: last job saved, Canary7's list still shows it open -> must not come back
  T.R.history = []; T.R.jobCache = {}; liveList = [ROW1];
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  eq('on the only job', [T.S.screen, T.S.cur && T.S.cur.jiId], ['job', 9001]);
  T.handleScan('93104512'); T.S.units = '3'; T.confirmUnits(); T.handleScan('47'); await flush();
  eq('saved, list empty -> done screen', [T.R.history[0].status, T.S.screen], ['saved', 'done']);
  const exIdx = calls.lastIndexOf(called('execute-replenishment-job').slice(-1)[0]);
  T.R.jobCache = {}; T.selectProfile(T.S.profile); await flush();   // "Check again"
  eq('Check again with a stale list: the saved job does not come back', T.S.screen, 'done');

  // reassigned mid-queue, and a new job for me appears
  T.R.history = []; T.R.jobCache = {}; liveList = [ROW1, ROW3, ROW2];
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  T.handleScan('93104512');
  eq('working 9001, queue as loaded', [T.S.cur.jiId, T.S.stage, ids(T.S.jobs.slice(T.S.idx))], [9001, 'units', [9001, 9003, 9002]]);
  liveList = [ROW1, row(Object.assign({}, R3, { user: 291 })), NEWJOB];   // 9003 given to Douglas, 9002 done elsewhere, 9010 new for me
  await T.syncQueue(); await flush();
  eq('queue follows Canary7, current job and step untouched', [T.S.cur.jiId, T.S.stage, ids(T.S.jobs.slice(T.S.idx))], [9001, 'units', [9001, 9010]]);

  // the job on screen is given to someone else
  liveList = [row(Object.assign({}, R1, { user: 291 })), NEWJOB];
  await T.syncQueue(); await flush();
  ok('current job taken: told who has it, moved to the next job',
    T.S.cur.jiId === 9010 && T.S.stage === 'item' && /now assigned to Douglas Ferreira/.test(T.S.msg && T.S.msg.text), T.S.msg && T.S.msg.text);

  // the job on screen vanishes from my list: confirmed with a second read before moving on
  liveList = [ROW3];
  const g0 = called('get-replenishment-jobs').length;
  await T.syncQueue(); await flush();
  ok('current job gone: two reads, then the next job', called('get-replenishment-jobs').length - g0 >= 2 && T.S.cur.jiId === 9003 && /no longer yours/.test(T.S.msg.text),
    (called('get-replenishment-jobs').length - g0) + ' ' + (T.S.msg && T.S.msg.text));

  // done screen picks up new work by itself
  liveList = [];
  T.R.jobCache = {}; T.selectProfile(T.S.profile); await flush();
  eq('nothing left: done screen', T.S.screen, 'done');
  liveList = [ROW3]; owners = {};   // 9003 freed again in Canary7
  const a0 = called('assign-replenishment-job').length;
  await T.syncQueue(); await flush();
  eq('new job arrives: starts it and claims it', [T.S.screen, T.S.cur && T.S.cur.jiId, called('assign-replenishment-job').length - a0], ['job', 9003, 1]);

  // never claim a job someone else took after my list was read
  T.R.history = []; owners = {}; liveList = [row(Object.assign({}, R1, { user: 291 })), ROW3];
  T.R.jobCache = { 7: { at: Date.now(), rows: [ROW1, ROW3] } };   // prefetched before Douglas took 9001
  const c0 = called('assign-replenishment-job').slice();
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  const newAssigns = called('assign-replenishment-job').filter((u) => c0.indexOf(u) === -1 || true).slice(c0.length).map((u) => param(u, 'job_id'));
  eq('stale prefetched job: not claimed, moved on to the next free one', [T.S.cur.jiId, newAssigns], [9003, ['503']]);

  // one blank read (a blip) is not enough to take the job off the operator
  await T.syncQueue(); await flush();
  let reads = 0;
  stubFetch({ 'get-replenishment-jobs': () => (reads++ === 0 ? [] : [ROW3]), 'assign-replenishment-job': {}, 'inventory/inventory': [], 'configuration/user': USERS });
  T.S.msg = null;
  await T.syncQueue(); await flush();
  eq('one empty read then the job is back: stays on it, no warning', [T.S.cur.jiId, T.S.msg], [9003, null]);

  console.log('\n29. Deadlock on save: re-sent automatically, plain message if it keeps failing');
  const DL = { __status: 500, body: { name: 'Database Exception', code: 40001, message: 'SQLSTATE[40001]: Serialization failure: 1213 Deadlock found when trying to get lock; try restarting transaction The SQL being executed was: UPDATE `job_instruction` SET `status_id`=3' } };
  ok('deadlock recognised', T.isDeadlock({ message: DL.body.message }));
  ok('lock wait timeout recognised', T.isDeadlock({ message: 'SQLSTATE[HY000]: General error: 1205 Lock wait timeout exceeded; try restarting transaction' }));
  ok('a real refusal is not a deadlock', !T.isDeadlock({ message: 'Multiple Items not allowed in this location' }));
  T.R.deadlockWaits = [0, 0, 0];

  // deadlocks twice, then goes through
  let execN = 0;
  stubFetch({ 'execute-replenishment-job': () => (++execN <= 2 ? DL : {}), 'get-replenishment-jobs': () => [ROW1, ROW3],
    'assign-replenishment-job': {}, 'inventory/inventory': [], 'configuration/user': USERS, 'job/job/unassign-job': {} });
  T.R.history = []; T.R.jobCache = {}; T.R.chain = Promise.resolve();
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  T.handleScan('93104512'); T.S.units = '3'; T.confirmUnits(); T.handleScan('47'); await flush(12);
  const dl1 = T.R.history.find((h) => h.jiId === 9001);
  eq('two deadlocks then saved on the third send', [dl1.status, execN], ['saved', 3]);
  eq('operator already on the next job', T.S.cur && T.S.cur.jiId, 9003);

  // deadlocks every time: gives up after 3 re-sends with a plain message, job kept out of the queue
  execN = 0;
  stubFetch({ 'execute-replenishment-job': () => { execN++; return DL; }, 'get-replenishment-jobs': () => [ROW3, ROW1],
    'assign-replenishment-job': {}, 'inventory/inventory': [], 'configuration/user': USERS, 'job/job/unassign-job': {} });
  T.handleScan('93330019'); T.confirmUnits(); T.handleScan('93'); await flush(12);
  const dl2 = T.R.history.find((h) => h.jiId === 9003);
  eq('four sends in all, then failed', [dl2.status, execN], ['failed', 4]);
  ok('plain message, no SQL dump', /Canary7 was busy/.test(dl2.error) && !/SQLSTATE/.test(dl2.error), dl2.error);
  eq('the failed job is not offered again', T.queueFrom([ROW3, ROW1], T.R.history, 500).map((j) => j.jiId).indexOf(9003), -1);

  // Check and retry: still open in Canary7 -> sent again and saved
  stubFetch({ 'execute-replenishment-job': {}, 'get-replenishment-jobs': () => [ROW3], 'assign-replenishment-job': {},
    'inventory/inventory': [], 'configuration/user': USERS });
  await T.retry(dl2.id); await flush(12);
  eq('Check and retry after a deadlock: saved', [dl2.status, dl2.error], ['saved', null]);

  // a real refusal is not re-sent
  execN = 0;
  stubFetch({ 'execute-replenishment-job': () => { execN++; return { __status: 500, body: { message: 'Multiple Items not allowed in this location', code: 1087 } }; },
    'get-replenishment-jobs': () => [ROW1], 'assign-replenishment-job': {}, 'inventory/inventory': [], 'configuration/user': USERS });
  T.R.history = []; T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush();
  T.handleScan('93104512'); T.S.units = '3'; T.confirmUnits(); T.handleScan('47'); await flush(12);
  eq('refusal: one send only', execN, 1);

  console.log('\n30. One job, one operator: workable only once Canary7 shows it as mine');
  const R1o = { ji: 9001, job: 501, item: 'HB-BOT-750B', bc: '93104512', base: 36, factor: 12, uom: 'CTN', inv: 7001, oh: 48,
    from: 'A17-B11-S31', fromId: 56793, to: 'A3-B02-S11', toId: 60001, cd: '47' };
  const base30 = { 'assign-replenishment-job': {}, 'execute-replenishment-job': {}, 'inventory/inventory': [], 'configuration/user': USERS, 'job/job/unassign-job': {} };
  let list30 = [ROW1, ROW3];
  stubFetch(Object.assign({ 'get-replenishment-jobs': () => list30 }, base30));
  T.R.history = []; T.R.jobCache = {}; T.R.chain = Promise.resolve(); T.R.myUserId = 500; T.S.msg = null;

  // free job: claimed, read back, only then workable
  T.R.jobCache = { 7: { at: Date.now(), rows: [ROW1, ROW3] } };
  const realFetch = sandbox.fetch; let releaseClaim;
  const claimGate = new Promise((r) => { releaseClaim = r; });
  sandbox.fetch = (u) => (u.includes('assign-replenishment-job') ? claimGate.then(() => realFetch(u)) : realFetch(u));
  T.selectProfile(T.S.profiles.find((p) => p.id === 7));
  await flush(8);
  ok('before Canary7 confirms: card says it is checking', T.S.cur && T.S.cur.owned === false && /Checking this job is yours/.test(sandbox.document.getElementById('mrp-body').innerHTML));
  T.handleScan('93104512');
  eq('a scan before it is confirmed is refused', [T.S.stage, !!(T.S.msg && T.S.msg.checking)], ['item', true]);
  releaseClaim(); await flush(12); sandbox.fetch = realFetch;
  eq('claimed, read back as mine: workable', [T.S.cur.jiId, T.S.cur.owned, owners['501']], [9001, true, 500]);
  ok('the checking message clears once confirmed', !(T.S.msg && T.S.msg.checking));
  T.handleScan('93104512');
  eq('now the scan is accepted', T.S.stage, 'units');

  // two handhelds race for the same free job: my assign "succeeds" but Canary7 shows Douglas holds it
  T.R.history = []; owners = {};
  let douglasWon = false;
  stubFetch(Object.assign({}, base30, { 'get-replenishment-jobs': () => (douglasWon ? [row(Object.assign({}, R1o, { user: 291 })), ROW3] : list30),
    'assign-replenishment-job': (u) => { if (param(u, 'job_id') === '501') douglasWon = true; return {}; } }));
  T.R.jobCache = {}; T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush(14);
  ok('lost the race: told Douglas has it, moved on, never workable on 9001',
    T.S.cur.jiId === 9003 && T.S.cur.owned === true && T.R.history.every((h) => h.jiId !== 9001), T.S.cur.jiId + ' ' + (T.S.msg && T.S.msg.text));

  // Canary7 refuses the claim every time: the operator is told, and cannot work it
  owners = {};
  stubFetch(Object.assign({}, base30, { 'get-replenishment-jobs': () => [ROW1],
    'assign-replenishment-job': { __status: 500, body: { message: 'Job is locked', code: 1999 } } }));
  const as0 = called('assign-replenishment-job').length;
  T.R.jobCache = {}; T.S.msg = null; T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush(16);
  await T.syncQueue(); await flush(8);
  ok('claim refused: not workable, operator told to skip or ask', T.S.cur.owned === false && /would not give you this job/.test(T.S.msg && T.S.msg.text), JSON.stringify([T.S.screen, T.S.cur && T.S.cur.jiId, T.S.cur && T.S.cur.owned, T.S.cur && T.S.cur.claimTries, T.S.msg, called('assign-replenishment-job').filter((u) => param(u, 'job_id') === '501').length]));
  eq('two claim attempts, not a loop', called('assign-replenishment-job').length - as0, 2);

  // a job assigned to someone else is never offered at all
  owners = {};
  stubFetch(Object.assign({ 'get-replenishment-jobs': () => [row(Object.assign({}, R1o, { user: 291 })), ROW3] }, base30));
  T.R.jobCache = {}; T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush(12);
  eq("Douglas's job never appears in my queue", T.S.jobs.map((j) => j.jiId), [9003]);

  // given to Douglas after I scanned it but before my save went: the save is not sent
  owners = {}; let held = 500; let execs = 0;
  stubFetch(Object.assign({}, base30, { 'get-replenishment-jobs': () => [row(Object.assign({}, R1o, { user: held })), ROW3],
    'execute-replenishment-job': () => { execs++; return {}; } }));
  T.R.history = []; T.R.jobCache = {}; T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush(12);
  eq('on 9001, mine', [T.S.cur.jiId, T.S.cur.owned], [9001, true]);
  T.handleScan('93104512'); T.S.units = '3'; T.confirmUnits();
  held = 291;   // supervisor reassigns while the operator walks
  T.handleScan('47'); await flush(14);
  const blk = T.R.history.find((h) => h.jiId === 9001);
  eq('save not sent to Canary7', execs, 0);
  ok('History says who has it and that the stock is not booked', blk.status === 'failed' && /gave this job to Douglas Ferreira/.test(blk.error), blk.error);

  // closed by someone else before my save: not sent
  owners = {}; let st = 1; execs = 0;
  stubFetch(Object.assign({}, base30, { 'get-replenishment-jobs': () => [row(Object.assign({}, R1o, { user: 500, status: st })), ROW3],
    'execute-replenishment-job': () => { execs++; return {}; } }));
  T.R.history = []; T.R.jobCache = {}; T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush(12);
  T.handleScan('93104512'); T.S.units = '3'; T.confirmUnits(); st = 3; T.handleScan('47'); await flush(14);
  ok('job already closed: save not sent, History says so', execs === 0 && /already done in Canary7/.test(T.R.history.find((h) => h.jiId === 9001).error));

  // user list down: my id is learnt from my own claim, then the job is workable
  owners = {};
  stubFetch(Object.assign({ 'get-replenishment-jobs': () => [ROW1] }, base30, { 'configuration/user': { __status: 500, body: { message: 'down' } } }));
  T.R.myUserId = null; T.R.users = null; T.R.history = []; T.R.jobCache = {};
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush(16);
  eq('user list down: id learnt from the claim, job workable', [T.R.myUserId, T.S.cur && T.S.cur.owned], [500, true]);
  T.R.myUserId = 500;

  // update banner
  eq('version compare', [T.newerVersion('1.7.1', '1.7.0'), T.newerVersion('1.7.0', '1.7.0'), T.newerVersion('1.6.9', '1.7.0'), T.newerVersion('1.10.0', '1.9.9')], [true, false, false, true]);
  sandbox.GM_xmlhttpRequest = (o) => setImmediate(() => o.onload({ status: 200, responseText: '// ==UserScript==\n// @version      9.9.9\n' }));
  T.checkForUpdate(); await flush();
  const shown = sandbox.document.getElementById('mrp-dock').innerHTML + sandbox.document.getElementById('mrp-body').innerHTML;
  ok('newer copy published: one-tap update banner', /9\.9\.9 is out/.test(shown) && /raw\.githubusercontent\.com\/Malpa-3PL/.test(shown), shown.slice(0, 200));
  T.R.newVersion = null; delete sandbox.GM_xmlhttpRequest;

  console.log('\n31. From and to quantities stay current while a job is on screen');
  let fromOh = 48, toQty = 11, invFail = false, invCalls = 0;
  const inv31 = (u) => {
    invCalls++;
    if (invFail) return { __status: 500, body: { message: 'down' } };
    if (u.includes('item_code=')) return [{ id: 7001, location_id: 56793, on_hand_quantity: fromOh }];
    return [{ id: 8801, location_id: 60001, item_id: 1, on_hand_quantity: toQty, item: { item_code: 'HB-BOT-750B', description: 'Bottle' } }];
  };
  stubFetch({ 'get-replenishment-jobs': () => [row(Object.assign({}, R1o, { user: 500 })), ROW3], 'assign-replenishment-job': {},
    'inventory/inventory': inv31, 'configuration/user': USERS, 'execute-replenishment-job': {} });
  T.R.history = []; T.R.jobCache = {}; T.R.stock = {}; T.R.live = {}; T.R.myUserId = 500; T.S.msg = null;
  T.selectProfile(T.S.profiles.find((p) => p.id === 7)); await flush(12);
  T.open(); await flush(8);
  const body31 = () => sandbox.document.getElementById('mrp-body').innerHTML;
  ok('job opens with the quantities of the moment', T.S.cur.jiId === 9001 && />48 EA</.test(body31()) && /1 SKU, 11 EA/.test(body31()), body31().slice(0, 300));
  fromOh = 36; toQty = 7;   // a picker takes 4 from the to-bin, someone moves 12 out of the from-bin
  T.refreshStock(); await flush(8);
  ok('30s refresh re-reads both: from and to now current', />36 EA</.test(body31()) && /1 SKU, 7 EA/.test(body31()), body31().slice(0, 300));
  ok('re-read is not served from the 30s cache', invCalls >= 4);
  toQty = 5;
  sandbox.document.visibilityState = 'visible';
  (sandbox.document._docListeners.visibilitychange || []).forEach((f) => f({})); await flush(8);
  ok('coming back to the screen re-reads too', /1 SKU, 5 EA/.test(body31()), body31().slice(0, 300));
  invFail = true;
  T.refreshStock(); await flush(8);
  ok('a failed re-read keeps the last good figures (no "could not load")', /1 SKU, 5 EA/.test(body31()) && />36 EA</.test(body31()));
  invFail = false;
  T.handleScan('93104512');
  const stageBefore = T.S.stage, unitsBefore = T.S.units;
  toQty = 4; T.refreshStock(); await flush(8);
  eq('a refresh mid-job leaves the step and entered units alone', [T.S.stage, T.S.units], [stageBefore, unitsBefore]);

  console.log('\n' + (fail === 0 ? 'ALL ' + pass + ' CHECKS PASSED' : pass + ' passed, ' + fail + ' FAILED'));
  process.exit(fail === 0 ? 0 : 1);
})();
