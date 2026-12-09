/* Offline test harness for a Canary7 userscript.
 *
 * Runs the REAL script source in a stubbed DOM under node - no browser, no jsdom
 * (jsdom hangs in some sandboxes). Assert pure logic and DOM wiring against API
 * payloads captured from live probing, so a regression is caught before the
 * fleet auto-updates.
 *
 * Usage:  node malpa-cyclecount.test.js
 *
 * The script must expose its internals for testing, e.g.:
 *     window.__malpaThing = { VERSION, State, open, close, groupRows, validateRow, ... };
 */
const fs = require('fs');
const vm = require('vm');

const SCRIPT = __dirname + '/malpa-cyclecount.user.js';
const GLOBAL = '__malpaCycleCount';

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

/* ---------------------------------------------------------------- live payloads (8-9 Dec 2026) */
const RULES = [
  { id: 6, name: 'Pick Face Cycle Count', job_type_id: 93, sequence: 1, whereCondition: { whereClauses: [
    { binary_operator: 'AND', opening_parenthesis: 1, column: 'location.allocation_zone_id', comparision_operator: '=', value: '119', closing_parenthesis: 1, sequence: 1 }] } },
  { id: 7, name: 'Wave Pick Cycle Count', job_type_id: 94, sequence: 2, whereCondition: { whereClauses: [
    { binary_operator: 'OR', opening_parenthesis: 2, column: 'location.template_field_4', comparision_operator: '>=', value: 'S500', closing_parenthesis: 1, sequence: 1 },
    { binary_operator: 'OR', opening_parenthesis: 1, column: 'location.allocation_zone_id', comparision_operator: '=', value: '120', closing_parenthesis: 2, sequence: 2 },
    { binary_operator: 'AND', opening_parenthesis: 2, column: 'location.work_zone_id', comparision_operator: '=', value: '1', closing_parenthesis: 1, sequence: 3 },
    { binary_operator: 'OR', opening_parenthesis: 1, column: 'location.work_zone_id', comparision_operator: '=', value: '2', closing_parenthesis: 2, sequence: 4 }] } },
  { id: 8, name: 'Forklift Cycle Count', job_type_id: 95, sequence: 3, whereCondition: { whereClauses: [
    { binary_operator: 'AND', opening_parenthesis: 1, column: 'location.allocation_zone_id', comparision_operator: '<>', value: 'Pick Zone', closing_parenthesis: 1, sequence: 4 },
    { binary_operator: 'AND', opening_parenthesis: 1, column: 'location.work_zone_id', comparision_operator: '<>', value: '1', closing_parenthesis: 1, sequence: 5 }] } }
];
const ZONES = [106, 116, 114, 117, 115, 118].map(z => ({ zone_id: z }));
const PROFILES = [
  { id: 10, name: 'Ground Level Cycle Count', jobTypes: [{ job_type_id: 93 }, { job_type_id: 70 }], jobZones: ZONES },
  { id: 11, name: 'Wave Pick Cycle Count', jobTypes: [{ job_type_id: 94 }], jobZones: ZONES },
  { id: 12, name: 'Forklift Cycle Count', jobTypes: [{ job_type_id: 95 }], jobZones: ZONES }
];
const CC_ROW = { inventory_id: 2249789, inventory_status: 'available', on_hand_quantity: 1, license_plate_no: null, item_id: 25338, item_code: 'MC210',
  item_description: 'RSC - MC210 - 210x210x210mm', enable_batch: 0, item_unit_of_measure_id: 25443, unit_of_measure_name: 'Each', factor: 1,
  allow_partial_units: 0, company_id: 46, company_code: 'MA-TRL', batch_number: null, Counted: 0 };
const JI = { id: 3651406, job_id: 2213643, from_location_id: 77884, status_id: 2,
  fromLocation: { id: 77884, location_code: 'A0-B07-S32', check_digit: '435', work_zone_id: 114, allocation_zone_id: 121 },
  ccPlanLocation: { id: 14544, location_id: 77884, plan_id: 4130, plan: { id: 4130, plan_no: 'CC4130' } } };

(async () => {
  console.log('\nboot');
  ok('sidebar entry injected', !!fakeNavUl.children.find(c => c.id === 'mcc-nav-li'));
  ok('guard installed on XMLHttpRequest', T.Guard.patched === true);

  console.log('\nnatural order + conditions');
  eq('natCmp sorts A2 < A10 < B1', ['A10', 'B1', 'A2', 'a3'].sort(T.natCmp), ['A2', 'a3', 'A10', 'B1']);
  eq('S101 < S1001', T.natCmp('S101', 'S1001') < 0, true);
  const row = { co: 46, coCode: 'MA-TRL', itemCode: 'MC210', aisle: 'A9', bay: 'B07', shelf: 'S32', ltype: 34, qty: 5, lastcc: 0 };
  const blk = (field, op, value) => Object.assign(T.newBlock(field), { op, value });
  ok('between is natural: A9 is between A8 and A12', T.evalBlock(blk('aisle', 'between', ['A8', 'A12']), row));
  ok('A9 is not between A10 and A12', !T.evalBlock(blk('aisle', 'between', ['A10', 'A12']), row));
  ok('starts with, case-blind', T.evalBlock(blk('item', 'starts with', ['mc2']), row));
  ok('client is any of', T.evalBlock(blk('client', 'is any of', [46]), row) && !T.evalBlock(blk('client', 'is none of', [46]), row));
  ok('quantity ≥', T.evalBlock(blk('qty', '≥', 5), row) && !T.evalBlock(blk('qty', '>', 5), row));
  ok('never counted = very old', T.evalBlock(blk('age', '>', 365), row));
  ok('an incomplete condition takes nothing away', T.evalBlock(blk('client', 'is any of', []), row));
  const A = blk('client', 'is any of', [99]), B = blk('aisle', 'is any of', ['A9']), C = blk('qty', '>', 100);
  B.join = 'OR'; C.join = 'AND';
  ok('AND binds tighter than OR: false OR (true AND false) = false', !T.compile([A, B, C])(row));
  const B2 = Object.assign({}, B, { open: 1 }), C2 = Object.assign({}, C, { close: 0 }), A2 = Object.assign({}, A, { open: 1, close: 1 });
  eq('brackets that do not close are reported', T.bracketState([A2, B2, C2]).ok, false);
  const A3 = Object.assign({}, A, { open: 1 }), B3 = Object.assign({}, B, { close: 1 });
  ok('(false OR true) AND false = false; brackets respected', !T.compile([A3, B3, C])(row) && T.bracketState([A3, B3, C]).ok);

  console.log("\nCanary7's job-creation rules (live 9 Dec 2026)");
  const rules = RULES.map(T.c7Rule);
  eq('A0-B07-S32 (alloc 121, work zone 114) -> 95 Forklift, as Canary7 did for CC4130', T.jobTypeFor({ az: 121, wz: 114, l4: '' }, rules), 95);
  eq('pick face (alloc 119) -> 93', T.jobTypeFor({ az: 119, wz: 116, l4: '' }, rules), 93);
  eq('level S600 in work zone 1 -> 94', T.jobTypeFor({ az: 121, wz: 1, l4: 'S600' }, rules), 94);
  eq("level S400 in work zone 1 -> 70 (rule 8 excludes zone 1)", T.jobTypeFor({ az: 121, wz: 1, l4: 'S400' }, rules), 70);
  eq("'Pick Zone' compares as 0 (MySQL): allocation zone 0 -> 70", T.jobTypeFor({ az: 0, wz: 114, l4: '' }, rules), 70);
  eq('job 95 in zone 114 shows in Forklift (12)', T.profileFor(95, 114, PROFILES).id, 12);
  eq('job 93 in zone 116 shows in Ground Level (10)', T.profileFor(93, 116, PROFILES).id, 10);
  eq('job 95 in zone 107 shows nowhere', T.profileFor(95, 107, PROFILES), null);

  console.log('\npreview waterfall + "every bin for these items"');
  const cols = ['inventory_id', 'location_id', 'location_code', 'aisle', 'bay', 'shelf', 'level4', 'location_type_id', 'location_type', 'work_zone_id', 'allocation_zone_id', 'pick_sequence', 'last_cycle_count_date', 'item_id', 'item_code', 'company_id', 'company_code', 'on_hand_quantity', 'factor', 'uom', 'open_plan'];
  const U = T.rowsFrom(cols, [
    [1, 101, 'A1-B01-S11', 'A1', 'B01', 'S11', '', 33, 'Shelf', 114, 119, 1, 0, 500, 'SKU-A', 46, 'MA-TRL', 10, 1, 'Each', 0],
    [2, 102, 'A1-B02-S11', 'A1', 'B02', 'S11', '', 33, 'Shelf', 114, 121, 2, 0, 501, 'SKU-B', 46, 'MA-TRL', 4, 1, 'Each', 0],
    [3, 201, 'A5-B01-S31', 'A5', 'B01', 'S31', '', 34, 'Pallet', 114, 121, 3, 0, 500, 'SKU-A', 46, 'MA-TRL', 24, 12, 'Carton', 0],
    [4, 202, 'A5-B02-S31', 'A5', 'B02', 'S31', '', 34, 'Pallet', 114, 121, 4, 0, 777, 'OTHER', 57, 'CL-B', 3, 1, 'Each', 0],
    [5, 103, 'A1-B03-S11', 'A1', 'B03', 'S11', '', 33, 'Shelf', 114, 119, 5, 0, 502, 'SKU-C', 46, 'MA-TRL', 1, 1, 'Each', 1],
    [6, 301, 'A9-B01-S11', 'A9', 'B01', 'S11', '', 33, 'Shelf', 107, 121, 6, 0, 503, 'SKU-D', 46, 'MA-TRL', 2, 1, 'Each', 0]
  ]);
  eq('rowsFrom keeps units in the record UOM', U[2].units, 2);
  const step = (name, blocks, extra) => Object.assign({ id: name, name, active: true, expand: true, blocks }, extra || {});
  const recipe = { steps: [
    step('aisle A1', [blk('aisle', 'is any of', ['A1'])]),
    step('MA-TRL', [blk('client', 'is any of', [46])]),
    step('off', [blk('client', 'is any of', [57])], { active: false }),
    step('broken', [Object.assign(blk('client', 'is any of', [57]), { open: 1 })])
  ] };
  const pv = T.runPreview(recipe, U, { rules, profiles: PROFILES, now: Date.now() });
  const s1 = pv.steps[0], s2 = pv.steps[1];
  eq('step 1: bins 101, 102 match; 201 added because SKU-A is also there; 103 skipped (already in a plan)', [s1.matched, s1.added, s1.locs, s1.busy], [3, 1, [101, 102, 201], 1]);
  eq('step 1 by profile: 101 pick face -> Ground 10; 102 + 201 -> Forklift 12', s1.byProfile, { 10: 1, 12: 2 });
  eq('step 2 takes only what step 1 left: 301 (zone 107 - no profile)', [s2.locs, s2.taken, s2.unreachable], [[301], 3, 1]);
  ok('an inactive step takes nothing; broken brackets take nothing', pv.steps[2].skipped && pv.steps[3].broken);
  eq('totals', [pv.locs.length, pv.unreachable, pv.byProfile], [4, 1, { 10: 1, 12: 2 }]);
  const noExpand = T.runPreview({ steps: [step('a', [blk('aisle', 'is any of', ['A1'])], { expand: false })] }, U, { rules, profiles: PROFILES });
  eq('with "every other bin" off, 201 is not added', noExpand.steps[0].locs, [101, 102]);
  console.log('\npreview by aisle, item codes by client, AND / OR');
  eq('step 1 bins grouped by aisle, in order', T.aisleGroups(s1, pv.byLoc).map(g => [g.aisle, g.locs.length, g.units]), [['A1', 2, 14], ['A5', 1, 24]]);
  ok('a bin added by "every other bin" is marked', s1.extra.has(201) && !s1.extra.has(101));
  T.S.pvOpen.add('aisle A1|A1');
  const acc = T.aisleAccordion(recipe.steps[0], s1, pv.byLoc);
  ok('an open aisle lists bins, item codes, clients and quantities', /A1-B01-S11/.test(acc) && /SKU-B/.test(acc) && /MA-TRL/.test(acc) && /aria-expanded="true"/.test(acc));
  ok('a closed aisle shows only its line', !/A5-B01-S31/.test(acc) && /A5<\/b>/.test(acc) && /1 bin · 1 records · 24 units/.test(acc));
  T.S.pvOpen.add('aisle A1|A5');
  ok('quantities in the record UOM, and the added bin says "also"', /A5-B01-S31 <span class="mcc-pill brand"[^>]*>also/.test(T.aisleAccordion(recipe.steps[0], s1, pv.byLoc)) && /2 <span class="mcc-muted">Carton/.test(T.aisleAccordion(recipe.steps[0], s1, pv.byLoc)));
  T.S.pvOpen.clear();
  T.setOptionRows(U);
  const io = T.itemOptsFor({ blocks: [blk('client', 'is any of', [57])] });
  eq('item codes follow the chosen client', [io.opts.map(o => o.v), io.note], [['OTHER'], 'Items held by CL-B']);
  eq('no client chosen: every item code', T.itemOptsFor({ blocks: [blk('aisle', 'is any of', ['A1'])] }), null);
  eq('a client left out: its items leave the list', T.itemOptsFor({ blocks: [blk('client', 'is none of', [46])] }).opts.map(o => o.v), ['OTHER']);
  eq('an unfinished client condition filters nothing', T.itemOptsFor({ blocks: [blk('client', 'is any of', [])] }), null);
  T.setOptionRows([]);
  const orEmpty = T.runPreview({ steps: [step('a', [blk('aisle', 'is any of', ['A1']), Object.assign(blk('item', 'is any of', []), { join: 'OR' })], { expand: false })] }, U, { rules, profiles: PROFILES });
  eq('an unfinished OR condition no longer matches every bin', orEmpty.steps[0].locs, [101, 102]);
  eq('brackets on a dropped condition stay balanced', T.liveBlocks([Object.assign(blk('aisle', 'is any of', ['A1']), { open: 1 }), Object.assign(blk('item', 'is any of', []), { join: 'OR', close: 1 }), blk('client', 'is any of', [46])]).map(b => [b.field, b.open, b.close]),
    [['aisle', 1, 1], ['client', 0, 0]]);
  eq('AND / OR say what they mean', T.JOIN_MENU.map(x => x.label), ['AND · must also match', 'OR · can match instead']);
  eq('chunk 250 bins into plans of 100', T.chunk(Array.from({ length: 250 }, (_, i) => i), 100).map(c => c.length), [100, 100, 50]);

  console.log('\ncount rule (approved default 1)');
  const d = (stock, counts) => T.countDecision(stock, counts).state;
  eq('[5] of 5 -> match', d(5, [5]), 'match');
  eq('[4] of 5 -> count again', d(5, [4]), 'again');
  eq('[4,4] -> confirmed (two counts agree)', d(5, [4, 4]), 'confirmed');
  eq('[4,6] -> again', d(5, [4, 6]), 'again');
  eq('[4,6,5] -> match (newest equals the system)', d(5, [4, 6, 5]), 'match');
  eq('[4,6,6] -> confirmed', d(5, [4, 6, 6]), 'confirmed');
  eq('[4,6,7,8] -> cap at 4 counts', d(5, [4, 6, 7, 8]), 'cap');
  eq('stock in the record UOM: 24 each as cartons of 12 = 2', T.stockUnits({ on_hand_quantity: 24, factor: 12 }), 2);
  ok('valid: whole number', T.validCount('3', CC_ROW).ok);
  ok('invalid: a fraction when partial units are off', !T.validCount('3.5', CC_ROW).ok);
  ok('invalid: text', !T.validCount('abc', CC_ROW).ok);
  eq('uomText: carton of 12', T.uomText({ unit_of_measure_name: 'Carton', factor: 12 }, 2), 'cartons of 12');

  console.log('\nscans');
  const recs = [CC_ROW, Object.assign({}, CC_ROW, { inventory_id: 9, item_unit_of_measure_id: 26000, unit_of_measure_name: 'Carton', factor: 12 })];
  eq('item code matches every UOM record of the item', T.matchScan('mc210', recs, []).map(r => r.inventory_id), [2249789, 9]);
  eq('a carton barcode picks the carton record', T.matchScan('9300000000017', recs, [{ ref: '9300000000017', itemId: 25338, iuomId: 26000 }]).map(r => r.inventory_id), [9]);
  eq('unknown scan matches nothing', T.matchScan('NOPE', recs, []), []);
  ok('bin opens on its check digit only', T.locMatches(JI.fromLocation, '435') && !T.locMatches(JI.fromLocation, 'a0-b07-s32') && !T.locMatches(JI.fromLocation, '436'));
  ok('a bin with no check digit set falls back to its code', T.locMatches({ location_code: 'X1-B01-S11', check_digit: '' }, 'x1-b01-s11'));
  ok('the location label is recognised (to say "scan the check digit")', T.isLocLabel(JI.fromLocation, 'a0-b07-s32') && !T.isLocLabel(JI.fromLocation, '435'));
  eq('a carton barcode when the bin only has an each record matches nothing (it is a new record)', T.matchScan('9300000000017', [CC_ROW], [{ ref: '9300000000017', itemId: 25338, iuomId: 26000 }]), []);
  const WBT = { id: 33, item_code: 'WBT-001', description: 'Waterbottle 1L', enable_batch: null, company: { company_code: 'MA-TRL' },
    itemUnitOfMeasures: [{ id: 39, factor: 1, unitOfMeasure: { name: 'Each' } }, { id: 13528, factor: 6, unitOfMeasure: { name: 'Carton' } }] };
  eq('item code -> every UOM is offered', T.foundOptions([WBT], []).map(o => o.uom.id), [39, 13528]);
  eq('barcode -> only its UOM (get-all-items-cc sets item_unit_of_measure_id)', T.foundOptions([Object.assign({}, WBT, { item_unit_of_measure_id: 13528 })], []).map(o => o.uom.id), [13528]);
  eq('a UOM the bin already holds is not offered again', T.foundOptions([WBT], [{ item_id: 33, item_unit_of_measure_id: 39 }]).map(o => o.uom.id), [13528]);
  eq('a batch item is always offered (a new batch is a new record)', T.foundOptions([Object.assign({}, WBT, { enable_batch: 1 })], [{ item_id: 33, item_unit_of_measure_id: 39 }]).length, 2);
  eq('option text names client, item and UOM', T.optionText(T.foundOptions([WBT], [])[1]), 'MA-TRL · WBT-001 · Carton of 6');
  ok('Receiver = role 11', T.isReceiver({ roles: [{ id: 11 }] }) && !T.isReceiver({ roles: [{ id: 15 }] }));

  console.log('\nadjustment guard: what it watches');
  const API = 'https://stgauth.canary7.com/index.php?r=';
  eq('transfer (type 7) is not watched', T.guardTargets('POST', API + 'inventory/inventory/adjust', JSON.stringify({ adjustment_type_id: '7', item_id: 1, quantity: 3 })), null);
  eq('multi-adjust book-out is watched, by inventory id', T.guardTargets('POST', API + 'inventory/inventory/multi-adjust', JSON.stringify([{ id: 11, adjustment_type_id: '8', quantity: -1 }])), { ids: [{ inventory_id: 11 }] });
  eq('status-only change is not watched', T.guardTargets('POST', API + 'inventory/inventory/adjust', JSON.stringify({ adjustment_type_id: '9', item_id: 1, quantity: 0, inventory_status: 'damaged' })), null);
  eq('cycle-count reconcile is watched (encoded route too)', T.guardTargets('POST', API + 'cycle-count%2Fcc-plan-count%2Freconcile&x=1', JSON.stringify({ item_id: 5, inventory_id: 6 })), { ids: [{ item_id: 5 }] });
  eq('a GET is never held', T.guardTargets('GET', API + 'inventory/inventory/adjust', ''), null);
  eq('other routes are never held', T.guardTargets('POST', API + 'inventory/inventory/clear-suspense', '{}'), null);

  /* ------------------------------------------------------------- network stubs for the flows */
  let fetchCalls = [], NET = {};
  function reset(cfg) {
    fetchCalls = [];
    NET = Object.assign({ recs: [Object.assign({}, CC_ROW)], countsList: [], next: [JI], captain: { user_id: 9, name: 'Jo' }, clients: [] }, cfg || {});
  }
  sandbox.fetch = (url, opt) => {
    const u = String(url), body = opt && opt.body ? JSON.parse(opt.body) : null;
    fetchCalls.push({ u, body, m: (opt && opt.method) || 'GET' });
    const reply = (status, data) => Promise.resolve({ ok: status < 400, status, text: () => Promise.resolve(JSON.stringify(data)) });
    if (u.includes('configuration/user/me')) return reply(200, { id: 7, name: 'Sam', username: 'sam@x', roles: [{ id: 15 }] });
    if (u.includes('cycle-count/cc-profile')) return reply(200, PROFILES);
    if (u.includes('get-next-job-instruction')) return NET.next ? reply(200, NET.next) : reply(500, { message: 'No Jobs Available For Selected Profile', 'error-info': 1150 });
    if (u.includes('r=inventory/inventory&')) return reply(200, NET.recs.map(r => ({ id: r.inventory_id, location_id: 77884, item_unit_of_measure_id: r.item_unit_of_measure_id })));
    if (u.includes('check-cc-inventory')) { const uom = Number(/uom_id=(\d+)/.exec(u)[1]); return reply(200, NET.recs.filter(r => r.item_unit_of_measure_id === uom)); }
    if (u.includes('r=configuration/item&')) return reply(200, [{ id: 25338, item_code: 'MC210', itemUnitOfMeasures: [{ id: 25443, itemUnitOfMeasureReference: [{ reference: '93123' }] }] }]);
    if (u.includes('create-cc-record')) return reply(200, { id: 3651406 });
    if (u.includes('get-all-items-cc')) { const code = decodeURIComponent(/item_code=([^&]*)/.exec(u)[1]); return reply(200, (NET.items || {})[code] || []); }
    if (u.includes('cc-plan/create-inventory')) {
      const id = 9001; NET.recs.push({ inventory_id: id, inventory_status: 'available', on_hand_quantity: 0, item_id: body.item_id, item_code: 'WBT-001', item_unit_of_measure_id: body.item_unit_of_measure_id,
        unit_of_measure_name: 'Carton', factor: 6, allow_partial_units: 0, company_id: 46, company_code: 'MA-TRL', batch_number: body.batch_no, Counted: 0 });
      return reply(200, { id, location_id: body.location_id, item_id: body.item_id, on_hand_quantity: 0 });
    }
    if (u.includes('complete-location-count')) return reply(200, { id: 3651406, status_id: 3 });
    if (u.includes('cc-plan-count/reconcile') || u.includes('cc-plan-count/no-adjustment')) { NET.countsList = NET.countsList.filter(c => c.id !== body.id); return reply(200, { status: 200 }); }
    if (u.includes('cc-plan-count/delete-count')) { const id = Number(/cc_plan_count_id=(\d+)/.exec(u)[1]); NET.countsList = NET.countsList.filter(c => c.id !== id); return reply(200, { status: 200 }); }
    if (u.includes('r=cycle-count/cc-plan-count&')) return reply(200, NET.countsList);
    if (u.includes('r=cycle-count/cc-plan&')) return reply(200, NET.plansList || []);
    if (u.includes('r=cycle-count/cc-plan-location&')) { const pid = (/plan_id=(\d+)/.exec(u) || [])[1]; return reply(200, (NET.planLocs || []).filter(r => !r.plan_id || String(r.plan_id) === pid)); }
    if (u.includes('job/job-instruction/view')) return reply(200, { id: 3655375, job_id: 2217091, status_id: 1 });
    if (u.includes('job/job/view')) return reply(200, { id: 2217091, job_type_id: 93 });
    if (u.includes('cc-plan/view') && NET.planViews) { const id = (/[?&]id=(\d+)/.exec(u) || [])[1]; return NET.planViews[id] ? reply(200, NET.planViews[id]) : reply(404, { message: 'no plan' }); }
    if (u.includes('cc-plan/view')) return NET.planView ? reply(200, NET.planView) : reply(404, { message: 'no plan' });
    if (u.includes('cc-plan/confirm-plan')) return reply(200, { id: 1, leading_status_id: 4 });
    if (u.includes('configuration/adjustment-type')) return reply(200, [{ id: 8, name: 'Adjustment', adjustment_class: 1, status: 1 }]);
    if (u.includes('configuration/reason')) return reply(200, [{ id: 26, reason_code: 'Cycle Count', reason_class_id: 1, status: 1 }, { id: 13, reason_code: 'Client Directed', reason_class_id: 3, status: 1 }]);
    if (u.includes('cc-plan-count/recount')) return reply(200, { status: 200 });
    if (u.includes('job/job/assign-job')) return reply(200, {});
    if (u.includes('job/job/unassign-job')) return reply(200, {});
    return reply(404, { message: 'no stub for ' + u });
  };
  let gmCalls = [];
  sandbox.GM_xmlhttpRequest = (o) => {
    const body = o.data ? JSON.parse(o.data) : null;
    gmCalls.push({ url: o.url, body, method: o.method });
    const send = (status, data) => setImmediate(() => o.onload({ status, responseText: JSON.stringify(data) }));
    if (o.url.includes('/cyclecount/state')) return send(200, Object.assign({ ok: true, me: { id: 7 }, receiver: false, captain: NET.captain, clients: NET.clients, recipes: [] }, NET.captains ? { captains: NET.captains } : {}));
    if (o.url.includes('/cyclecount/captains')) return NET.capFail ? send(500, { ok: false, error: 'nope' }) : send(200, { ok: true, captains: body.captains.map(c => Object.assign({ since: 1, by_name: 'Sam' }, c)), captain: null, clients: [], recipes: [] });
    if (o.url.includes('/cyclecount/queue')) return send(200, { ok: true, rows: NET.queue || [] });
    if (o.url.includes('/cyclecount/escalations/resolve')) return send(200, { ok: true, status: 'closed' });
    if (o.url.includes('/cyclecount/escalations/start')) return send(200, { ok: true });
    if (o.url.includes('/cyclecount/runs') && o.method === 'GET') return NET.runs ? send(200, { ok: true, rows: NET.runs }) : send(404, { ok: false });
    if (o.url.includes('/cyclecount/escalations') && o.method === 'GET') return send(200, { ok: true, rows: NET.escs || [] });
    if (o.url.includes('/cyclecount/escalations')) return send(200, { ok: true, id: 55 });
    if (o.url.includes('/cyclecount/inventory-company')) return NET.coFail ? undefined : send(200, { ok: true, company_id: 46, company_code: 'MA-TRL' });
    if (o.url.includes('/cyclecount/audit')) return send(200, { ok: true });
    return send(404, { ok: false });
  };
  const cc = () => fetchCalls.filter(c => c.u.includes('create-cc-record')).map(c => c.body.count);
  const called = (frag) => fetchCalls.some(c => c.u.includes(frag));
  const body = () => sandbox.document.getElementById('mcc-body').innerHTML;

  console.log('\nflow: a count that matches');
  reset();
  addFakeTabs();
  T.open(); await flush(12);
  ok('opened as a real C7 tab', !!sandbox.document.getElementById('mcc-tab-li'));
  ok('a non-Receiver gets no Receiver tabs', T.R.me && !T.R.receiver && !/data-tab="recipes"/.test(sandbox.document.getElementById('mcc-tabs').innerHTML));
  ok('profile cards drawn', /Forklift/.test(body()) && /Ground Level/.test(body()));
  await T.startProfile(12); await flush(12);
  eq('job opened at the bin, items not shown', [T.S.screen, /A0-B07-S32/.test(body()), /MC210/.test(body())], ['locate', true, false]);
  T.handleScan('A1-B01-S11');
  ok('wrong bin refused', T.S.screen === 'locate' && /not the check digit for A0-B07-S32/.test(T.S.msg.text));
  T.handleScan('A0-B07-S32');
  ok('the location label is refused: scan the check digit', T.S.screen === 'locate' && /Scan the check digit on A0-B07-S32/.test(T.S.msg.text));
  T.handleScan('435');
  eq('check digit accepted', T.S.screen, 'scan');
  T.handleScan('93123');
  eq('item barcode -> count screen', T.S.screen, 'qty');
  ok('the system quantity is never on screen', !/on_hand|>1</.test(body().replace(/data-k="1"[^<]*<\/button>/g, '')));
  T.keypadPress('1'); await T.confirmCount(); await flush();
  eq('matching count sent at once', cc(), [1]);
  eq('back to scanning', T.S.screen, 'scan');
  T.handleScan('MC210');
  ok('a second scan of a counted item says so', T.S.screen === 'scan');
  await T.nothingElse(); await flush();
  ok('location completed', called('complete-location-count'));
  eq('no Done screen: straight on to the next bin in the profile', [T.S.screen, fetchCalls.filter(c => c.u.includes('get-next-job-instruction')).length], ['locate', 2]);
  ok('the bin just finished is shown above the next one', T.S.lastBin.note === 'Every count matched.' && /A0-B07-S32<\/b> done · Every count matched\./.test(body()));
  T.handleScan('435');
  ok('and cleared once the new bin\'s check digit is scanned', T.S.screen === 'scan' && T.S.lastBin === null && !/ done · /.test(body()));

  console.log('\nflow: the last bin in the profile goes back to the profiles');
  reset({ next: [JI] });
  T.S.screen = 'home'; T.S.job = null;
  await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('MC210'); T.keypadPress('1'); await T.confirmCount(); await flush();
  NET.next = null;
  await T.nothingElse(); await flush(12);
  eq('profiles, with the result and "no counts waiting"', [T.S.screen, T.S.msg && T.S.msg.text, /A0-B07-S32<\/b> done/.test(body())], ['home', 'No counts waiting in Forklift.', true]);

  console.log('\nflow: the captain goes on to the next recount');
  const ESC = { id: 56, job_id: 2213643, profile_id: 12, location_code: 'A0-B07-S32', items: [] };
  reset({ queue: [ESC] });
  T.R.queue = [ESC]; T.S.screen = 'home'; T.S.job = null;
  await T.startEscalation(56); await flush(12);
  eq('recount opened by its job', [T.S.screen, !!T.S.job.escalation, fetchCalls.some(c => c.u.includes('get-next-job-instruction') && c.u.includes('job_id=2213643'))], ['locate', true, true]);
  ok('the Malpa server is told the captain is counting it', gmCalls.some(c => c.url.includes('/escalations/start') && c.body.id === 56 && c.body.started === true));
  T.handleScan('435'); T.handleScan('MC210'); T.keypadPress('1'); await T.confirmCount(); await flush();
  await T.nothingElse(); await flush(12);
  ok('recount resolved as matched', gmCalls.some(c => c.url.includes('/escalations/resolve') && c.body.outcome === 'matched'));
  eq('next recount opened straight away', [T.S.screen, !!(T.S.job && T.S.job.escalation)], ['locate', true]);
  NET.queue = [];
  T.handleScan('435'); T.handleScan('MC210'); T.keypadPress('1'); await T.confirmCount(); await flush();
  await T.nothingElse(); await flush(12);
  eq('no recounts left: back to the profiles', [T.S.screen, T.S.msg && T.S.msg.text], ['home', 'No more recounts for you.']);

  console.log('\nthe captain\'s recount: agree, or back to the team');
  const DIFF = (id) => ({ id, location_id: 77884, inventory_id: 2249789, item_id: 25338, item_unit_of_measure_id: 25443, status_id: 2, on_hand_quantity_at_count: 1, counted_quantity: 2, difference_at_count: -1,
    item: { item_code: 'MC210' }, company: { id: 46, company_code: 'MA-TRL', adjustment_reason_class: 0 }, inventory: { inventory_status: 'available', batch_id: null, license_plate_no: null }, itemUnitOfMeasure: { factor: 1, allow_partial_units: 0 } });
  const ESCI = (id, first) => ({ id, job_id: 2213643, profile_id: 12, location_code: 'A0-B07-S32', by_name: 'Alex',
    items: first === null ? [] : [{ inventory_id: 2249789, item_id: 25338, item_unit_of_measure_id: 25443, item_code: 'MC210', stock: 1, counts: [first, first] }] });
  const captainCounts = async (esc, n) => {
    reset({ queue: [], countsList: [DIFF(901)] });
    T.R.queue = [esc]; T.S.screen = 'home'; T.S.job = null; gmCalls = [];
    await T.startEscalation(esc.id); await flush(12);
    T.handleScan('435'); T.handleScan('MC210');
    T.keypadPress(String(n)); await T.confirmCount(); T.keypadPress(String(n)); await T.confirmCount(); await flush();
    await T.nothingElse(); await flush(16);
  };
  await captainCounts(ESCI(57, 2), 2);
  const capRc = fetchCalls.filter(c => c.u.includes('cc-plan-count/reconcile')).map(c => c.body);
  eq('captain = first count: accepted at once, as counted (Adjustment, Cycle Count)', capRc.map(b => [b.id, b.new_on_hand_quantity, b.adjustment_type_id, b.reason_id, /captain agreed with Alex/.test(b.comment)]), [[901, 1, 8, 26, true]]);
  ok('and the recount is closed as reconciled', gmCalls.some(c => c.url.includes('/escalations/resolve') && c.body.id === 57 && c.body.outcome === 'reconciled'));
  ok('the bin says so', /agrees with Alex, so it is accepted and stock is updated/.test(T.S.lastBin.note));
  await captainCounts(ESCI(58, 3), 2);
  ok('captain = neither: the captain\'s count is recounted (deleted), nothing reconciled', called('cc_plan_count_id=901') && fetchCalls.some(c => c.u.includes('cc-plan-count/recount')) && !called('cc-plan-count/reconcile'));
  ok('the job goes back to the team: unassigned, bin left open', fetchCalls.some(c => c.u.includes('unassign-job') && c.u.includes('job_id=2213643')) && !called('complete-location-count'));
  ok('closed as requeued', gmCalls.some(c => c.url.includes('/escalations/resolve') && c.body.id === 58 && c.body.outcome === 'requeued'));
  ok('the bin says so', /differs from the system and from Alex, so the bin goes back to the team/.test(T.S.lastBin.note));
  await captainCounts(ESCI(59, null), 2);
  ok('no first count to compare: left for a Receiver, as before', gmCalls.some(c => c.url.includes('/escalations/resolve') && c.body.id === 59 && c.body.outcome === 'reconcile') && !called('cc-plan-count/reconcile') && !called('unassign-job'));
  T.S.screen = 'home'; T.S.job = null; T.R.queue = [];

  console.log('\ncaptains by conditions, as a recipe step');
  const at = (code, cos, items) => T.binRows({ location_code: code }, (cos || [46]).map((co, i) => ({ company_id: co, item_code: (items || [])[i] || 'X' })));
  T.R.state = { captains: [{ user_id: 9, name: 'Jo', aisles: ['A14'], clients: [] }, { user_id: 10, name: 'Kim', aisles: [], clients: [{ company_id: 84, company_code: 'Ecoy' }] },
    { user_id: 11, name: 'Lee', aisles: [], clients: [] }] };
  eq('aisles and clients saved by 1.7.0 still route: aisle, then client, then the one that takes the rest; never the counter',
    [T.captainForRows(at('A14-B01-S11'), 7).name, T.captainForRows(at('A2-B01-S11', [84]), 7).name, T.captainForRows(at('A2-B01-S11'), 7).name, T.captainForRows(at('A14-B01-S11'), 9).name], ['Jo', 'Kim', 'Lee', 'Lee']);
  const CB = (field, op, value, join, open, close) => ({ id: field + String(value), field, op, value, join: join || 'AND', open: open || 0, close: close || 0 });
  T.R.state = { captains: [
    { user_id: 9, name: 'Jo', rules: [CB('aisle', 'between', ['A1', 'A9']), CB('client', 'is none of', [84])] },
    { user_id: 10, name: 'Kim', rules: [CB('client', 'is any of', [84], 'AND', 1), CB('shelf', 'starts with', ['S1'], 'OR', 0, 1), CB('item', 'is any of', ['MC210'], 'OR')] },
    { user_id: 11, name: 'Lee', rules: [] }] };
  eq('recipe conditions: between, is not, starts with, brackets, OR; any item in the bin counts',
    [T.captainForRows(at('A3-B02-S20'), 7).name, T.captainForRows(at('A3-B02-S20', [84]), 7).name, T.captainForRows(at('A12-B02-S11'), 7).name,
      T.captainForRows(at('A12-B02-S20', [46, 46], ['X', 'MC210']), 7).name, T.captainForRows(at('A12-B02-S20'), 7).name], ['Jo', 'Kim', 'Kim', 'Kim', 'Lee']);
  T.R.state = { captains: [{ user_id: 9, name: 'Jo', rules: [CB('aisle', 'is any of', ['A14'], 'AND', 1)] }, { user_id: 11, name: 'Lee', rules: [] }] };
  eq('brackets that do not match take nothing', T.captainForRows(at('A14-B01-S11'), 7).name, 'Lee');
  T.R.state = { captains: [{ user_id: 9, name: 'Jo', rules: [CB('aisle', 'is any of', [])] }] };
  eq('a condition not filled in is left out, as in a recipe: Jo takes everything', T.captainForRows(at('A2-B01-S11'), 7).name, 'Jo');
  T.R.state = { captains: [{ user_id: 9, name: 'Jo', aisles: ['A14'], clients: [] }] };
  eq('nobody covers it: no captain', T.captainForRows(at('A2-B01-S11'), 7), null);
  T.R.state = { captain: { user_id: 9, name: 'Jo' } };
  eq('a captain set before 1.7.0 takes everything', T.captainForRows(at('A2-B01-S11'), 7).name, 'Jo');
  reset({ captains: [{ user_id: 9, name: 'Jo', aisles: ['A9'], clients: [] }, { user_id: 11, name: 'Lee', aisles: [], clients: [] }], countsList: [{ id: 777, location_id: 77884, inventory_id: 2249789, status_id: 2 }] });
  T.R.state = null; gmCalls = []; await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('MC210'); T.keypadPress('2'); await T.confirmCount(); T.keypadPress('2'); await T.confirmCount(); await flush();
  await T.nothingElse(); await flush(12);
  ok('a differing bin in A0 goes to Lee (Jo has only A9)', fetchCalls.some(c => c.u.includes('assign-job') && c.u.includes('user_id=11')) && /sent to Lee/.test(T.S.lastBin.note));
  gmCalls = []; T.R.state = null;

  console.log('\nflow: counts that differ go to the captain');
  reset({ countsList: [{ id: 777, location_id: 77884, inventory_id: 2249789, status_id: 2 }, { id: 778, location_id: 99, inventory_id: 2249789, status_id: 2 }] });
  T.R.state = null; await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('MC210');
  T.keypadPress('2'); await T.confirmCount();
  eq('first count differs: nothing sent, count again', [cc(), T.S.msg && T.S.msg.text], [[], 'Count it again.']);
  T.keypadPress('2'); await T.confirmCount(); await flush();
  eq('second count agrees: sent', cc(), [2]);
  await T.nothingElse(); await flush(12);
  const rc = fetchCalls.filter(c => c.u.includes('cc-plan-count/recount'));
  eq('recount only this bin\'s differing count', rc.map(c => /cc_plan_count_id=(\d+)/.exec(c.u)[1]), ['777']);
  ok('job assigned to the captain', fetchCalls.some(c => c.u.includes('assign-job') && c.u.includes('user_id=9')));
  const escPost = gmCalls.find(c => /\/cyclecount\/escalations\?/.test(c.url) && c.method === 'POST');
  eq('escalation recorded with both counts', escPost && [escPost.body.captain_user_id, escPost.body.items[0].counts, escPost.body.profile_id], [9, [2, 2], 12]);
  ok('location NOT completed (the captain finishes it)', !called('complete-location-count'));
  ok('done note names the captain', /sent to Jo/.test(T.S.lastBin.note));

  console.log('\nflow: an item not scanned is a count of 0, confirmed by a second tap');
  reset({ recs: [Object.assign({}, CC_ROW), Object.assign({}, CC_ROW, { inventory_id: 5, item_id: 26000, item_code: 'OTHER-1', item_unit_of_measure_id: 25443, on_hand_quantity: 3 })],
    countsList: [{ id: 801, location_id: 77884, inventory_id: 5, status_id: 2 }] });
  await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('MC210'); T.keypadPress('1'); await T.confirmCount(); await flush();
  await T.nothingElse(); await flush();
  eq('first tap: not sent, told to look again', [cc(), T.S.screen, /Look again/.test(T.S.msg.text)], [[1], 'scan', true]);
  await T.nothingElse(); await flush(12);
  eq('second tap: 0 sent for the missing record', cc(), [1, 0]);
  ok('and it went to the captain', fetchCalls.some(c => c.u.includes('cc_plan_count_id=801')));

  console.log('\nflow: no captain -> waits for a Receiver');
  reset({ captain: null, countsList: [] });
  T.R.state = null; await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('MC210'); T.keypadPress('3'); await T.confirmCount(); T.keypadPress('3'); await T.confirmCount(); await flush();
  await T.nothingElse(); await flush(12);
  ok('no recount, no assign', !called('recount') && !called('assign-job'));
  ok('escalation raised then parked for reconciling', gmCalls.some(c => c.url.includes('/escalations/resolve') && c.body.outcome === 'reconcile'));
  ok('done note says a Receiver reconciles', /Receiver to reconcile/.test(T.S.lastBin.note));

  console.log('\nflow: an item not on record in the bin is added and counted');
  const WBT_C = { id: 33, item_code: 'WBT-001', description: 'Waterbottle 1L', enable_batch: null, company: { company_code: 'MA-TRL' }, item_unit_of_measure_id: 13528,
    itemUnitOfMeasures: [{ id: 13528, factor: 6, unitOfMeasure: { name: 'Carton' } }] };
  reset({ items: { yenahyenah: [WBT_C] }, countsList: [{ id: 901, location_id: 77884, inventory_id: 9001, status_id: 2 }] });
  T.R.state = null; T.S.screen = 'home'; T.S.job = null;
  await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('yenahyenah'); await flush();
  eq('looked up across Canary7 -> Add to bin screen, one choice', [T.S.screen, T.S.found && T.S.found.opts.length, T.S.found && T.S.found.pick], ['found', 1, 0]);
  ok('the screen says it is not on record here and offers Add to bin', /not on record in this bin/.test(body()) && /data-act="found-add"/.test(sandbox.document.getElementById('mcc-dock').innerHTML));
  ok('nothing written yet', !called('create-inventory'));
  await T.addFound(); await flush();
  const mk = fetchCalls.find(c => c.u.includes('cc-plan/create-inventory'));
  eq('create-inventory sent as Canary7 sends it', mk && [mk.m, /expand=batch/.test(mk.u), mk.body.location_id, mk.body.item_id, mk.body.item_unit_of_measure_id, mk.body.inventory_status, mk.body.job_instruction_id, mk.body.batch_no],
    ['POST', true, 77884, 33, 13528, 'available', 3651406, null]);
  ok('read back through check-cc-inventory in that UOM', fetchCalls.some(c => c.u.includes('check-cc-inventory') && c.u.includes('uom_id=13528')));
  eq('straight to the count screen for the new record', [T.S.screen, T.S.queue], ['qty', [9001]]);
  T.keypadPress('2'); await T.confirmCount();
  eq('0 on record, 2 counted: count again', [cc(), T.S.msg && T.S.msg.text], [[], 'Count it again.']);
  T.keypadPress('2'); await T.confirmCount(); await flush();
  const sentNew = fetchCalls.filter(c => c.u.includes('create-cc-record')).pop();
  eq('second count agrees: 2 cartons sent against the new record', sentNew && [sentNew.body.count, sentNew.body.inventory_id, sentNew.body.item_id], [2, 9001, 33]);
  T.handleScan('MC210'); T.keypadPress('1'); await T.confirmCount(); await flush();
  await T.nothingElse(); await flush(12);
  const escNew = gmCalls.filter(c => /\/cyclecount\/escalations\?/.test(c.url) && c.method === 'POST').pop();
  const it = escNew && escNew.body.items.find(x => x.inventory_id === 9001);
  eq('it goes to the captain, marked as added, with its UOM', it && [it.found, it.item_unit_of_measure_id, it.stock, it.counts], [true, 13528, 0, [2, 2]]);
  ok('found_added audited', gmCalls.some(c => c.url.includes('/audit') && c.body.kind === 'found_added' && c.body.inventory_id === 9001));

  console.log('\nflow: the captain recount reads the added record back');
  reset();
  await T.openJob(JI, 12, { id: 55, job_id: 2213643, items: [{ inventory_id: 9001, item_unit_of_measure_id: 13528 }] }); await flush(12);
  ok('check-cc-inventory asked for the recount item UOM too', fetchCalls.some(c => c.u.includes('check-cc-inventory') && c.u.includes('uom_id=13528')));

  console.log('\nflow: a batch item needs its batch number');
  reset({ items: { 'BAT-1': [{ id: 77, item_code: 'BAT-1', enable_batch: 1, company: { company_code: 'MA-TRL' }, itemUnitOfMeasures: [{ id: 700, factor: 1, unitOfMeasure: { name: 'Each' } }] }] } });
  T.S.screen = 'home'; T.S.job = null;
  await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('BAT-1'); await flush();
  ok('batch field shown', /id="mcc-batch"/.test(body()));
  await T.addFound(); await flush();
  eq('no batch typed: refused, nothing written', [/batch number/.test(T.S.msg.text), called('create-inventory')], [true, false]);
  T.S.found.batch = 'L2026-12'; await T.addFound(); await flush();
  eq('with a batch: sent with batch_no', (fetchCalls.find(c => c.u.includes('cc-plan/create-inventory')) || { body: {} }).body.batch_no, 'L2026-12');

  console.log('\nflow: a code Canary7 does not know');
  reset({ items: {} });
  T.S.screen = 'home'; T.S.job = null;
  await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('ZZZ-NOPE'); await flush();
  eq('told it is not an item; stays on the scan screen', [T.S.screen, /is not an item in Canary7/.test(T.S.msg.text)], ['scan', true]);

  console.log('\nflow: no jobs');
  reset({ next: null });
  T.S.screen = 'home'; T.S.job = null;
  await T.startProfile(12); await flush();
  eq('friendly message, not the Canary7 stack trace', T.S.msg.text, 'No counts waiting in Forklift.');

  console.log('\nflow: a scanner burst on the count screen is not a count');
  reset();
  await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('MC210');
  const qty = sandbox.document.getElementById('mcc-qty');
  const root = sandbox.document.getElementById('mcc-root');
  const key = (k) => (root._listeners.keydown || []).forEach(f => f({ key: k, target: qty, preventDefault() {}, stopPropagation() {} }));
  '9312345'.split('').forEach(key); key('Enter'); await flush();
  eq('burst rejected, nothing sent', [cc(), T.S.keypad, /That was a scan/.test(T.S.msg.text)], [[], '', true]);

  const layer = () => sandbox.document.getElementById('mcc-layer').innerHTML;
  console.log('\nplans: what is waiting, item by item, and who stands behind it');
  const CNT = (id, item, onhand, counted) => { const q = item === 'QCO'; return { id, plan_id: 3664, location_id: 78526, item_id: q ? 26484 : 33, inventory_id: q ? 3215314 : 3424048, item_unit_of_measure_id: q ? 26593 : 39, status_id: 2,
    counted_quantity: counted, on_hand_quantity_at_count: onhand, difference_at_count: onhand - counted, location: { location_code: 'A14-B11-S101' }, plan: { plan_no: 'CC3664', name: 'user_initiated_job_1' },
    item: { item_code: q ? 'QCO-Q-CARAMELPOLKA' : 'WBT-001' }, company: { id: q ? 84 : 46, company_code: q ? 'Ecoy' : 'MA-TRL', adjustment_reason_class: q ? 1 : 0 },
    inventory: { inventory_status: 'available', batch_id: null, license_plate_no: null }, itemUnitOfMeasure: { factor: 1, allow_partial_units: 0, unitOfMeasure: { name: 'Each' } }, countedUser: { name: 'Sam' } }; };
  reset({ countsList: [CNT(19687, 'QCO', 43, 1), CNT(19698, 'WBT', 0, 70)], planView: { id: 3664, plan_no: 'CC3664', leading_status_id: 3 },
    escs: [{ id: 60, status: 'reconcile', plan_id: 3664, location_id: 78526, location_code: 'A14-B11-S101', captain_user_id: 9, captain_name: 'Jo', resolved_by_user_id: 9, items: [], created_at: 2 },
      { id: 61, status: 'open', plan_id: 3700, location_id: 1, location_code: 'A0-B01-S11', captain_user_id: 9, captain_name: 'Jo', by_name: 'Alex', items: [{ item_code: 'MC210' }], created_at: 3 }] });
  T.S.sheet = null; T.S.job = null; T.R.receiver = true;
  await T.loadPlans(); await flush(12);
  eq('both items waiting in the one bin are counted', [T.readyCount(), T.S.ready.length], [2, 1]);
  T.S.tab = 'plans'; T.render();
  ok('the panel and the tab both say 2', /2 items/.test(body()) && /<span class="n">2<\/span>/.test(sandbox.document.getElementById('mcc-tabs').innerHTML));
  ok('the captain\'s recount is marked', /Confirmed by Jo/.test(body()));
  ok('short-pick counts are not shown', !/Short-pick/.test(body()) && !/data-act="shortpicks"/.test(body()));
  ok('a recount still with the captain is listed', /With the captain/.test(body()) && /A0-B01-S11/.test(body()) && /Recount pending/.test(body()));

  console.log('\nreconcile: change the amount, no adjustment, type, reason, comment');
  await T.openReconcile('3664:78526'); await flush(12);
  let sh = T.S.sheet;
  eq('the change offered is counted minus system', [sh.rows[19687].amount, sh.rows[19698].amount], ['-42', '70']);
  ok('Adjust / No adjustment / Delete for each item', (layer().match(/data-act="rc-mode"/g) || []).length === 6);
  eq('type and reason default to Adjustment and Cycle Count', [sh.typeId, sh.reasonId], [8, 26]);
  ok('Ecoy must give a reason', /Reason<\/span>/.test(layer()) && !/Reason \(optional\)/.test(layer()));
  sh.reasonId = null; await T.doReconcile();
  ok('no reason, nothing sent', /Choose a reason/.test(sh.error) && !called('cc-plan-count/reconcile'));
  sh.reasonId = 26; sh.rows[19687].mode = 'none'; sh.rows[19698].amount = '60';
  await T.doReconcile(); await flush(12);
  const rcb = fetchCalls.find(c => c.u.includes('cc-plan-count/reconcile'));
  eq('the change is sent the way Canary7 sends it', [rcb.body.id, rcb.body.new_on_hand_quantity, rcb.body.adjustment_type_id, rcb.body.reason_id, rcb.body.inventory_status, rcb.body.batch_no, rcb.body.comment],
    [19698, 60, 8, 26, 'available', null, 'Malpa Cycle Count']);
  const na = fetchCalls.find(c => c.u.includes('no-adjustment'));
  eq('No adjustment sends 0 for that count', [na.body.id, na.body.new_on_hand_quantity], [19687, 0]);
  ok('the escalation closes as reconciled', gmCalls.some(c => c.url.includes('/escalations/resolve') && c.body.id === 60 && c.body.outcome === 'reconciled'));
  ok('nothing left in the plan: it is confirmed by itself', called('cc-plan/view') && called('cc-plan/confirm-plan') && T.S.sheet === null);

  reset({ countsList: [CNT(19687, 'QCO', 43, 1)], escs: [] });
  await T.loadPlans(); await flush(12); await T.openReconcile('3664:78526'); await flush(12);
  T.S.sheet.rows[19687].mode = 'delete'; T.render();
  ok('Delete says what it does and the button says so', /off the plan\. Stock is not changed/.test(layer()) && /Apply and delete/.test(layer()));
  await T.doReconcile(); await flush(12);
  const del = fetchCalls.find(c => c.u.includes('delete-count'));
  eq('Delete sends that count with DELETE', [del && del.m, del && /cc_plan_count_id=19687/.test(del.u)], ['DELETE', true]);
  ok('a plan that is not finished is not confirmed', !called('cc-plan/confirm-plan'));

  reset({ countsList: [CNT(19698, 'WBT', 0, 70)], escs: [] });
  await T.loadPlans(); await flush(12); await T.openReconcile('3664:78526'); await flush(12);
  ok('MA-TRL needs no reason', /Reason \(optional\)/.test(layer()));
  T.S.sheet.rows[19698].amount = '-5'; await T.doReconcile();
  ok('below 0 refused before anything is sent', /less than 0/.test(T.S.sheet.error) && !called('cc-plan-count/reconcile'));
  T.S.sheet.rows[19698].amount = '2.5'; await T.doReconcile();
  ok('part units refused for a whole-unit UOM', /whole Each/.test(T.S.sheet.error));
  T.S.sheet = null; T.R.receiver = false; T.S.tab = 'count';

  console.log('\nopen plans by profile, and who is counting');
  // job 501: Ground Level (93), Sam has it, on A14-B11-S102; job 502: Forklift (95), nobody; job 503: Ground Level, Alex
  const PL = (plan, loc, code, job, type, seq, status, user) => ({ id: loc, plan_id: plan, location_id: loc, location: { location_code: code, work_zone_id: 116 },
    jobInstruction: { id: loc * 10, sequence: seq, status_id: status, job: { id: job, job_type_id: type, user_id: user && user.id, user } } });
  const SAM = { id: 7, name: 'Sam' }, ALEX = { id: 8, name: 'Alex' }, JO = { id: 9, name: 'Jo' };
  eq('assigned and unfinished is being counted; counted or unassigned is not',
    [T.counterOf(PL(1, 1, 'A1', 1, 93, 1, 2, SAM)), T.counterOf(PL(1, 2, 'A2', 1, 93, 1, 3, SAM)), T.counterOf(PL(1, 3, 'A3', 1, 93, 1, 1, null)), T.counterOf({ id: 4 })],
    [SAM, null, null, null]);
  reset({
    plansList: [
      { id: 3700, plan_no: 'CC3700', name: 'user_initiated_1796775160', leading_status_id: 2, created_at: 1796775161 },
      { id: 3699, plan_no: 'CC3699', name: 'user_initiated_job_1796768145', leading_status_id: 1 },   // a short-pick plan
      { id: 3698, plan_no: 'CC3698', name: 'user_initiated_1796000000', leading_status_id: 4 }],      // closed
    runs: [{ id: 1, plans: [{ plan_id: 3700 }, { plan_id: 3600 }, { plan_id: 3500 }] }],
    planViews: { 3600: { id: 3600, plan_no: 'CC3600', name: 'user_initiated_1795000000', leading_status_id: 3, created_at: 1795000000 },
                 3500: { id: 3500, plan_no: 'CC3500', name: 'user_initiated_1794000000', leading_status_id: 4 } },
    planLocs: [
      PL(3700, 11, 'A14-B11-S101', 501, 93, 1, 3, SAM), PL(3700, 12, 'A14-B11-S102', 501, 93, 2, 2, SAM), PL(3700, 13, 'A14-B11-S103', 501, 93, 3, 1, SAM),
      PL(3700, 14, 'A15-B21-S22', 502, 95, 1, 1, null), PL(3700, 15, 'A15-B26-S41', 502, 95, 2, 1, null),
      PL(3700, 16, 'A3-B01-S01', 503, 93, 1, 2, JO),                        // the captain's recount: not "counting now"
      PL(3600, 21, 'A2-B01-S01', 601, 93, 1, 3, null), PL(3600, 22, 'A2-B01-S02', 601, 93, 2, 3, null)],
    escs: [{ id: 70, status: 'open', plan_id: 3700, location_id: 16, location_code: 'A3-B01-S01', captain_user_id: 9, captain_name: 'Jo', items: [], created_at: 1,
             started_by_name: 'Jo', started_at: 1796775700 },
           { id: 71, status: 'open', plan_id: 3700, location_id: 17, location_code: 'A5-B01-S01', captain_user_id: 9, captain_name: 'Jo', items: [], created_at: 2 }] });
  T.R.receiver = true; T.S.tab = 'plans'; T.S.planOpen = new Set();
  await T.loadPlans(); await flush(16);
  eq('our open plans only: the run record finds older ones; short-pick and closed plans are left out', T.S.plans.map(p => p.plan_no), ['CC3700', 'CC3600']);
  const heads = () => [...body().matchAll(/data-act="plan-prof" data-id="(-?\d+)"[^>]*>([^]*?)<\/button>/g)].map(m => [Number(m[1]), m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()]);
  eq('one accordion per profile, in the Count tab\'s order, closed, with plans, bins and who is counting',
    heads(), [[10, '▸ Ground Level 2 plans · 3 of 6 bins counted Sam'], [12, '▸ Forklift 1 plan · 0 of 2 bins counted']]);
  ok('closed: no plan rows yet', !/CC3700/.test(body()));
  T.S.planOpen.add(10); T.render();
  const prow = (code) => (body().split('<tr>').find(r => r.includes(code)) || '');
  ok('opened: CC3700 counts only its Ground Level bins (1 of 4)', /1 \/ 4/.test(prow('CC3700')));
  ok('Sam is on the bin he started, with what is left of his job', /Sam<\/b> <span class="mcc-mono mcc-sub">A14-B11-S102 · 2 left/.test(prow('CC3700')));
  ok('the captain\'s recount is not "counting now" there', !/Jo<\/b>/.test(prow('CC3700')));
  ok('a counted plan offers Confirm', /2 \/ 2/.test(prow('CC3600')) && /data-act="confirm-plan" data-id="3600"/.test(prow('CC3600')));
  ok('the captain\'s recount says who is counting it, and since when', /Counting: Jo<\/span><span class="mcc-sub">since \d+:\d\d [ap]m/.test(prow('A3-B01-S01')));
  ok('a recount not started yet still says Recount pending', /Recount pending/.test(prow('A5-B01-S01')));
  T.R.receiver = false; T.S.tab = 'count';

  console.log('\nready: tick bins and accept as counted; auto reconcile within a percentage');
  const RC = (id, loc, code, onhand, counted) => Object.assign(CNT(id, 'WBT', onhand, counted), { location_id: loc, location: { location_code: code }, inventory_id: 5000 + id, item_id: 6000 + id, item: { item_code: 'IT-' + id } });
  reset({ countsList: [RC(1, 501, 'A1-B01-S01', 100, 97), RC(2, 501, 'A1-B01-S01', 50, 49), RC(3, 502, 'A1-B01-S02', 10, 8), RC(4, 503, 'A1-B01-S03', 0, 5)],
    planView: { id: 3664, plan_no: 'CC3664', leading_status_id: 3 }, escs: [] });
  const keepState = T.R.state;
  T.R.receiver = true; T.S.tab = 'plans'; T.S.rcSel = new Set(); T.S.autoPct = 5; T.R.state = { captains: [] };
  await T.loadPlans(); await flush(12);
  eq('within 5%: only the bin whose counts are all within; within 25%: two; a system of 0 never',
    [T.autoBins(5).map(b => b.location_code), T.autoBins(25).map(b => b.location_code), T.autoBins(100).some(b => b.location_code === 'A1-B01-S03'), T.autoBins(0).length],
    [['A1-B01-S01'], ['A1-B01-S01', 'A1-B01-S02'], false, 0]);
  ok('the preview says how many, and the button is ready', /id="mcc-autoprev">1 bin · 2 items</.test(body()) && /data-act="auto-run" id="mcc-autorun">Auto reconcile 1</.test(body()));
  ok('a tick per bin and one for all', (body().match(/data-act="rc-sel"/g) || []).length === 3 && /data-act="rc-all"/.test(body()));
  T.S.rcSel.add('3664:501'); T.S.rcSel.add('3664:503'); T.render();
  ok('ticked: the accept bar counts bins and items', /2 bins selected<\/b><span class="mcc-muted">3 items/.test(body()) && /data-act="accept-sel"/.test(body()));
  T.openAccept([...T.S.rcSel], 'accepted as counted'); await flush();
  ok('asks first, listing each change', T.S.sheet.kind === 'accept' && /Accept 2 bins as counted\?/.test(layer()) && /IT-4 <b>\+5<\/b>/.test(layer()));
  await T.doAccept(); await flush(16);
  eq('each count reconciled with the change offered', fetchCalls.filter(c => c.u.includes('cc-plan-count/reconcile')).map(c => [c.body.id, c.body.new_on_hand_quantity, c.body.reason_id]), [[1, -3, 26], [2, -1, 26], [4, 5, 26]]);
  ok('the plan with nothing left is confirmed; the sheet closes and the ticks clear', called('cc-plan/confirm-plan') && T.S.sheet === null && T.S.rcSel.size === 0);
  reset({ countsList: [RC(1, 501, 'A1-B01-S01', 100, 97), RC(2, 501, 'A1-B01-S01', 50, 49), RC(3, 502, 'A1-B01-S02', 10, 8)], escs: [] });
  await T.loadPlans(); await flush(12);
  T.openAccept(T.autoBins(5).map(b => b.key), 'auto reconcile, every count within 5% of the system'); await T.doAccept(); await flush(16);
  eq('auto reconcile does only the bins within', fetchCalls.filter(c => c.u.includes('cc-plan-count/reconcile')).map(c => c.body.id), [1, 2]);
  T.S.sheet = null;

  console.log('\ncaptain tab: the recipe editor, for captains');
  const keepUni = T.R.universe;
  const UROW = (loc, code, co, coCode, itemCode) => { const p = code.split('-'); return { loc, code, aisle: p[0], bay: p[1], shelf: p[2], co, coCode, itemCode }; };
  T.R.universe = [UROW(1, 'A14-B01-S11', 46, 'MA-TRL', 'MC210'), UROW(2, 'A15-B01-S11', 84, 'Ecoy', 'QCO'), UROW(3, 'A2-B01-S11', 46, 'MA-TRL', 'MC210')];
  T.setOptionRows(T.R.universe);
  T.R.state = { captains: [{ user_id: 9, name: 'Jo', aisles: ['A14'], clients: [] }, { user_id: 11, name: 'Lee', aisles: [], clients: [] }], clients: [], recipes: [] };
  T.S.capDirty = false; T.S.capFrom = null; T.S.capId = null; T.S.tab = 'captain'; gmCalls = []; T.render();
  ok('captains listed like recipe steps, the first open in the condition builder; 1.7.0 aisles read as a condition',
    /data-sortable="caps"/.test(body()) && /data-act="cap" data-id="9"/.test(body()) && /data-act="pick-field"/.test(body()) && /Aisle is A14/.test(body()) && /Every bin nobody else takes/.test(body()));
  ok('the card no longer vanishes when nobody takes the rest (1.7.0 bug)', (() => { T.R.state = { captains: [{ user_id: 9, name: 'Jo', aisles: [], clients: [{ company_id: 84, company_code: 'Ecoy' }] }] }; T.S.capFrom = null; T.render(); return /Nobody takes the rest/.test(body()) && /data-act="cap" data-id="9"/.test(body()) && /Client is Ecoy/.test(body()); })());
  T.R.state = { captains: [{ user_id: 9, name: 'Jo', aisles: ['A14'], clients: [] }, { user_id: 11, name: 'Lee', aisles: [], clients: [] }], clients: [], recipes: [] };
  T.S.capFrom = null; T.render();
  eq('the live split of the stock list: Jo 1 bin, Lee the other 2', [T.capCoverage(T.S.capDraft).bins['9'], T.capCoverage(T.S.capDraft).bins['11']], [1, 2]);
  eq('the condition editor works on the captain, with the fields a bin has when it is counted', [T.blockOwner() === T.curCaptain(), T.fieldKeys()], [true, ['client', 'item', 'aisle', 'bay', 'shelf']]);
  const nb = T.newBlock('client'); nb.value = [84]; nb.join = 'OR'; T.blockOwner().blocks.push(nb); T.touch(); T.render();
  ok('an edit shows Unsaved changes and Save, as for a recipe', T.S.capDirty && /data-act="cap-save"/.test(body()));
  eq('and moves the split: Jo now has A14 and Ecoy', T.capCoverage(T.S.capDraft).bins['9'], 2);
  await T.setCaptain({ id: 12, name: 'Mo' }); T.render();
  ok('a second captain with no conditions takes nothing while Lee takes the rest', /Nothing: Lee takes every other bin/.test(body()));
  await T.saveCaptainsDraft(); await flush();
  let capPost = gmCalls.filter(c => c.url.includes('/cyclecount/captains')).pop();
  eq('Save sends the conditions, and aisles and clients for handhelds on 1.7.0',
    capPost.body.captains.map(c => [c.name, c.rules.map(b => b.field + ' ' + b.op + ' ' + b.value.join('/')), c.aisles, c.clients]),
    [['Jo', ['aisle is any of A14', 'client is any of 84'], ['A14'], [{ company_id: 84, company_code: 'Ecoy' }]], ['Lee', [], [], []], ['Mo', [], [], []]]);
  ok('saved: nothing unsaved', !T.S.capDirty && !/data-act="cap-save"/.test(body()));
  T.S.capId = '9'; T.S.capDraft[0].blocks[0].open = 1; T.touch(); T.render();
  ok('brackets that do not match: a warning, and Save waits', /This captain gets nothing until they match/.test(body()) && /data-act="cap-save" disabled/.test(body()));
  T.discardCaptains();
  eq('Discard goes back to what was saved', [T.S.capDirty, T.S.capDraft[0].blocks[0].open], [false, 0]);
  T.removeCaptain(9); NET.captains = undefined; NET.capFail = true; await T.saveCaptainsDraft(); await flush(8);
  ok('refused by the Malpa server: the change is kept and it says so', T.S.capDirty && T.S.capDraft.length === 2 && /Not saved/.test(T.S.msg.text));
  NET.capFail = false; T.S.msg = null; T.discardCaptains(); T.R.universe = keepUni; T.setOptionRows(keepUni || []);
  ok('the sidebar entry has the Malpa nav style', /#mcc-nav\{display:flex!important;align-items:center;gap:10px;padding:10px 12px;color:#f5836a!important/.test(sandbox.document.getElementById('mcc-css').textContent));
  T.R.receiver = false; T.S.tab = 'count'; T.R.state = keepState;

  console.log('\nsend a bin back to the captain (confirmed on CC3664)');
  const withZone = (c) => Object.assign(c, { location: { location_code: 'A14-B11-S101', work_zone_id: 116 } });
  reset({ countsList: [withZone(CNT(19687, 'QCO', 43, 1)), withZone(CNT(19698, 'WBT', 0, 70))], planLocs: [{ id: 14078, location_id: 78526, job_instruction_id: 3655375, recount: 1 }],
    escs: [{ id: 60, status: 'reconcile', plan_id: 3664, location_id: 78526, location_code: 'A14-B11-S101', captain_user_id: null, items: [], created_at: 2 }] });
  T.R.state = Object.assign({}, T.R.state, { captain: { user_id: 9, name: 'Jo' } }); T.R.receiver = true; T.S.tab = 'plans';
  await T.loadPlans(); await flush(12);
  ok('each bin waiting offers Send to Jo', /data-act="send-captain"[^>]*>Send to Jo</.test(body()));
  await T.sendToCaptain('3664:78526'); await flush(12);
  eq('every count recounted, by id', fetchCalls.filter(c => c.u.includes('cc-plan-count/recount')).map(c => /cc_plan_count_id=(\d+)/.exec(c.u)[1]), ['19687', '19698']);
  ok('the new recount job goes to the captain', fetchCalls.some(c => c.u.includes('assign-job') && /job_id=2217091/.test(c.u) && /user_id=9/.test(c.u)));
  const sent = gmCalls.filter(c => /\/cyclecount\/escalations\?/.test(c.url) && c.method === 'POST').pop();
  eq('on the captain\'s list with the job, its profile and both items', [sent.body.job_id, sent.body.job_instruction_id, sent.body.profile_id, sent.body.captain_user_id, sent.body.items.map(i => [i.item_code, i.stock, i.counts])],
    [2217091, 3655375, 10, 9, [['QCO-Q-CARAMELPOLKA', 43, [1]], ['WBT-001', 0, [70]]]]);
  ok('the old reconcile record is closed', gmCalls.some(c => c.url.includes('/escalations/resolve') && c.body.id === 60 && c.body.outcome === 'cancelled'));
  ok('no message left saying it failed', !(T.S.msg && T.S.msg.kind === 'err'));
  reset({ countsList: [withZone(CNT(19687, 'QCO', 43, 1))], planLocs: [{ id: 14078, location_id: 78526, job_instruction_id: null }], escs: [] });
  await T.loadPlans(); await flush(12);
  await T.sendToCaptain('3664:78526'); await flush(12);
  ok('no recount job from Canary7: said, and nothing assigned', /made no recount job/.test(T.S.msg.text) && !called('assign-job'));
  T.R.receiver = false; T.S.tab = 'count'; T.S.msg = null;

  console.log('\na bin that matches finishes its plan');
  reset({ planView: { id: 4135, plan_no: 'CC4135', leading_status_id: 3 } });
  T.S.screen = 'home'; T.S.job = null;
  await T.startProfile(12); await flush(12);
  T.handleScan('435'); T.handleScan('MC210'); T.keypadPress('1'); await T.confirmCount(); await flush();
  await T.nothingElse(); await flush(12);
  ok('plan confirmed by itself and the note says so', called('cc-plan/confirm-plan') && /CC4135 is finished/.test(T.S.lastBin.note));
  await T.leaveBin(true); await flush();

  console.log('\nthe signed-in user is read again when the session changes');
  const meCalls = () => fetchCalls.filter(c => c.u.includes('configuration/user/me')).length;
  reset(); await T.loadMe();
  eq('kept while the session is the same', meCalls(), 0);
  sandbox.localStorage.setItem('access_token', 'ey' + 'y'.repeat(40) + '.abc.def');
  await T.loadMe();
  eq('read again after someone else signs in', meCalls(), 1);

  console.log('\nguard: a fully counted client');
  const XHR = sandbox.XMLHttpRequest;
  reset({ clients: [{ company_id: 46, company_code: 'MA-TRL', counted: 1, counted_at: 1796700000, by_name: 'Sam' }] });
  T.R.state = null; T.Guard.clients = null;
  let x = new XHR(); x.open('POST', API + 'inventory/inventory/multi-adjust');
  sandbox._xhrSent.length = 0; sandbox._xhrEvents.length = 0;
  x.send(JSON.stringify([{ id: 11, adjustment_type_id: '8', quantity: -1 }])); await flush(12);
  const g = sandbox.document.getElementById('mcc-guard');
  ok('send held and the warning shown with the date and who', sandbox._xhrSent.length === 0 && /MA-TRL was fully counted/.test(g.innerHTML) && /by Sam/.test(g.innerHTML));
  g.children.find(c => c.dataset && c.dataset.g === 'no').click(); await flush();
  eq('Cancel: nothing sent, the page gets an error event', [sandbox._xhrSent.length, sandbox._xhrEvents], [0, ['error', 'loadend']]);
  ok('cancel audited', gmCalls.some(c => c.url.includes('/audit') && c.body.kind === 'guard_cancel'));
  x = new XHR(); x.open('POST', API + 'inventory/inventory/multi-adjust');
  x.send('[{"id":11,"adjustment_type_id":"8","quantity":-1}]'); await flush(12);
  sandbox.document.getElementById('mcc-guard').children.find(c => c.dataset && c.dataset.g === 'yes').click(); await flush();
  eq('Adjust anyway: the original request goes', sandbox._xhrSent, ['[{"id":11,"adjustment_type_id":"8","quantity":-1}]']);
  ok('override audited', gmCalls.some(c => c.url.includes('/audit') && c.body.kind === 'guard_override'));

  console.log('\nguard: no client counted -> straight through');
  reset({ clients: [] }); T.R.state = null; T.Guard.clients = null; sandbox._xhrSent.length = 0;
  x = new XHR(); x.open('POST', API + 'inventory/inventory/multi-adjust'); x.send('[{"id":12,"adjustment_type_id":"8","quantity":-2}]'); await flush(12);
  eq('sent without a lookup', [sandbox._xhrSent.length, gmCalls.some(c => c.url.includes('inventory-company?inventory_id=12'))], [1, false]);
  sandbox._xhrSent.length = 0;
  x = new XHR(); x.open('POST', API + 'inventory/inventory/adjust'); x.send('{"adjustment_type_id":"7","item_id":1,"quantity":3}'); await flush();
  eq('a transfer is sent immediately', sandbox._xhrSent.length, 1);

  console.log('\nproxy errors read as sentences');
  eq('Canary7 stack traces never reach the screen', T.friendly(500, { message: 'SQLSTATE[23000] ... /var/app/current/x.php' }), 'Canary7 could not do that (HTTP 500). Try again.');

  console.log('\n' + (fail === 0 ? 'ALL ' + pass + ' CHECKS PASSED' : pass + ' passed, ' + fail + ' FAILED'));
  process.exit(fail === 0 ? 0 : 1);
})();
