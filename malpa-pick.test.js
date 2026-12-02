/* malpa-pick.test.js - offline harness for malpa-pick.user.js (4.18.2+).
 *   node malpa-pick.test.js      -> must print ALL n CHECKS PASSED
 * Built from the c7-userscript skill's template. Section 4 is the SIBP/MIBP
 * re-scan incident; keep it green before every release.
 *
 * Offline test harness for a Canary7 userscript.
 *
 * Runs the REAL script source in a stubbed DOM under node - no browser, no jsdom
 * (jsdom hangs in some sandboxes). Assert pure logic and DOM wiring against API
 * payloads captured from live probing, so a regression is caught before the
 * fleet auto-updates.
 *
 * Usage:  cp this file next to your script, set SCRIPT and GLOBAL, run `node test-<name>.js`
 *
 * The script must expose its internals for testing, e.g.:
 *     window.__malpaThing = { VERSION, State, open, close, groupRows, validateRow, ... };
 */
const fs = require('fs');
const vm = require('vm');

const SCRIPT = __dirname + '/malpa-pick.user.js';
const GLOBAL = '__malpaPick';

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

const longTimers = [];
const sandbox = {
  console, document: documentStub,
  localStorage: memStore(), sessionStorage: memStore(),
  location: { href: 'https://malpa.canary7.com/index.php', origin: 'https://malpa.canary7.com' },
  navigator: { clipboard: null },              // no vibrate - script must cope
  MutationObserver: MutationObserverStub,
  XMLHttpRequest: function () {},
  fetch: () => Promise.reject(new Error('no network in harness')),
  // Timers fire on the next macrotask so the script's sleeps/retries resolve
  // without real waiting; intervals (busy clock, focus poll) stay inert.
  // Network deadlines (>= 20s) never fire here unless a test fires them itself.
  setTimeout: (fn, ms) => { if (ms >= 20000) { longTimers.push(fn); return 0; }
    setImmediate(() => { try { fn(); } catch (e) {} }); return 0; },
  clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  addEventListener: () => {}, removeEventListener: () => {},
  encodeURIComponent, URL, Date, Math, JSON, Number, String, Array, Object, Boolean, Error, Map, Set,
  // AudioContext deliberately absent - the script must degrade quietly.
};
function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)),
           removeItem: (k) => m.delete(k),
           key: (i) => [...m.keys()][i], get length() { return m.size; } };
}
sandbox.window = sandbox;
let spoken = 0;
sandbox.speechSynthesis = { speak() { spoken++; }, cancel() {} };
sandbox.SpeechSynthesisUtterance = function (t) { this.text = t; };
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
const flush = () => new Promise((r) => setImmediate(r));   // let awaits settle

/** Stub the network. Route by URL and record what was posted. */
/* ------------------------------------------------------------- network stub
 * Every route can be a value, a function(url, init) -> value, or a Response-
 * like { __status, __body, __headers } to fake an HTTP error / pagination.
 * `deferred(frag)` makes the NEXT call to that route hang until released, so a
 * test can scan while a perform is still in flight.
 */
const calls = [], posted = [];
let routes = {};
const held = {};                     // frag -> { resolve, reject } of a hung call
const holdNext = new Set();
function stubFetch(r) { routes = r; }
function deferred(frag) { holdNext.add(frag); }
function release(frag, value) { const h = held[frag]; delete held[frag]; h.resolve(value); }

function mkRes(v) {
  if (v && v.__status) {
    return { ok: v.__status < 400, status: v.__status, headers: { get: () => null },
             json: () => Promise.resolve(v.__body) };
  }
  const hdr = (v && v.__headers) || {};
  const body = v && v.__headers ? v.__body : v;
  return { ok: true, status: 200, headers: { get: (k) => hdr[k.toLowerCase()] ?? null },
           json: () => Promise.resolve(body) };
}
sandbox.fetch = (url, init) => {
  calls.push({ url, method: (init && init.method) || 'GET' });
  if (init && init.body) { try { posted.push({ url, body: JSON.parse(init.body) }); } catch {} }
  for (const [frag, value] of Object.entries(routes)) {
    if (!url.includes(frag)) continue;
    if (holdNext.has(frag)) {
      holdNext.delete(frag);
      return new Promise((resolve, reject) => { held[frag] = { resolve: (v) => resolve(mkRes(v)), reject }; });
    }
    const v = typeof value === 'function' ? value(url, init) : value;
    return Promise.resolve(mkRes(v));
  }
  return Promise.resolve(mkRes([]));
};
const n = (frag, method) => calls.filter(c => c.url.includes(frag) && (!method || c.method === method)).length;
const reset = () => { calls.length = 0; posted.length = 0; };

/* --------------------------------------------------------------- fixtures */
const tabView = makeEl('div'); tabView.id = 'mpk-tab-view';
const rootEl  = makeEl('div'); rootEl.id = 'mpk-root';
tabView.appendChild(rootEl); documentStub.body.appendChild(tabView);

const ITEM = { item_code: 'GUT-FIBRE-1', description: 'Gut fibre',
  itemUnitOfMeasures: [{ id: 7, itemUnitOfMeasureReference: [{ reference: '9300000000011' }] }] };
const groupInstr = (id, gid) => ({
  id, job_id: 2077877, job_instruction_group_id: gid, reference_number: '#134589',
  quantity: 1, item_id: 28943, from_location_id: 77705,
  fromLocation: { location_code: 'A12-B24-S12' }, item: ITEM, itemUnitOfMeasure: { id: 7, factor: 1 },
});
const I1 = groupInstr(3437000, 75831);
const I2 = groupInstr(3437100, 75832);

function setupGroupPick() {
  T.Busy.end();
  const S = T.State;
  S.reset();
  S.profile = { id: 48, name: 'MIBP' };
  S.jobId = 2077877;
  S.instruction = I1;
  S.groupRecord = { units: 100, updated_at: 1795734966 };
  S.groupRecordFailed = false;
  S.containerTypes = [{ container_number_prefix: 'B' }, { container_number_prefix: 'W' }];
  S.containerPrefixes = ['B', 'W'];
  S.allInstructions = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, job_instruction_group_id: 75831 }));
  S.pickProgress = { current: 1, total: 5 };
  S.scanCount = 0;
  T.clearInflight();
  T.renderContainerScan();
  S.scanCount = 100;
  reset();
}

const tick = async (k = 6) => { for (let i = 0; i < k; i++) await flush(); };

(async () => {
  console.log('\n1. Boot');
  ok('script exposed its internals', !!T);
  eq('@version matches the VERSION constant', (/@version\s+([\d.]+)/.exec(src) || [])[1], T.VERSION);
  ok('sidebar nav item injected', !!sandbox.document.getElementById('mpk-nav'));
  ok('source is pure ASCII (TC51 copy/paste rule)', !/[^\x00-\x7F]/.test(src));

  console.log('\n2. CSS');
  T.injectCSS();
  const css = (sandbox.document.getElementById('mpk-styles') || {}).textContent || '';
  eq('every /* has a matching */ (4.13 swallowed the flash rules)',
     (css.match(/\/\*/g) || []).length, (css.match(/\*\//g) || []).length);
  ok('.mpk-flash is a live rule, not inside a comment',
     /\*\/\s*\.mpk-flash\s*\{/.test(css.replace(/\/\*[\s\S]*?\*\//g, '*/')));
  ok('portal coral token present', css.includes('--mpk-brand: #f26247'));
  ok('text on coral is the dark on-brand token, never white',
     /\.mpk-btn-primary[^{]*\{[^}]*color:\s*var\(--mpk-on-brand\)/.test(css) && css.includes('--mpk-on-brand: #14153f'));
  ok('tokens scoped to the panel, not :root', !/:root\s*\{/.test(css));
  ok('busy overlay styled', css.includes('#mpk-busy {'));

  console.log('\n3. Summary list - slim + paged');
  stubFetch({
    'job/job-instruction&job_id=9&per-page=400': (url) => url.includes('page=1')
      ? { __headers: { 'x-pagination-page-count': '2' },
          __body: [{ id: 1, reference_number: 'A', quantity: 2, job_instruction_group_id: 5 },
                   { id: 2, reference_number: 'B', quantity: 3, job_instruction_group_id: 5 }] }
      : [{ id: 2, reference_number: 'B', quantity: 3, job_instruction_group_id: 5 },
         { id: 3, reference_number: 'C', quantity: 1, job_instruction_group_id: null }],
  });
  reset();
  const all = await T.fetchJobInstructions(9);
  ok('asks for fields=, not expand=', calls[0] && calls[0].url.includes('fields=') && !calls[0].url.includes('expand='));
  ok('asks for C7\'s 400-row page', calls[0].url.includes('per-page=400'));
  eq('reads page 2 when x-pagination-page-count says 2', n('page=2'), 1);
  eq('dedupes the re-served row', all.map(i => i.id), [1, 2, 3]);
  eq('a whole group counts as one pick', T.countPickActions(all), 2);

  console.log('\n4. THE INCIDENT - re-scanning the tote while group-perform runs');
  stubFetch({
    'group-perform': { job_instruction: { id: I2.id, job_instruction_group_id: 75832 } },
    'get-job-instructions': [I2],
    'get-job-instruction-groups': [{ units: 40, updated_at: 2 }],
    'change-sequence': {},
  });
  setupGroupPick();
  deferred('group-perform');
  const p = T.onContainerScan('B197');
  await tick(20);
  ok('busy lock is up while Canary7 works', T.Busy.isActive());
  ok('overlay painted', !!sandbox.document.getElementById('mpk-busy'));
  ok('in-flight ledger written BEFORE the answer', !!T.loadInflight() && T.loadInflight().tote === 'B197');
  const busyText = (sandbox.document.getElementById('mpk-busy') || {})._html || '';
  ok('busy card says "Moving items to container" + "Please wait"',
     busyText.includes('Moving items to container') && busyText.includes('Please wait'));
  ok('no instructions to the picker (no DO NOT SCAN / scan once)', !/do not scan|scan once/i.test(busyText));
  ok('the tote is named', busyText.includes('B197'));
  ok('a 100-order group gets a determinate progress bar', T.Busy.active.estMs > 30000 && !busyText.includes('indeterminate'));
  const spokenBefore = spoken;
  for (let i = 0; i < 5; i++) T._onScan('B197');
  T._onScan('9300000000011');
  eq('six panicked scans -> still ONE group-perform', n('group-perform', 'POST'), 1);
  eq('repeat scans were swallowed', T.Busy.active.ignored, 6);
  eq('...silently: nothing spoken for them', spoken, spokenBefore);
  ok('Back is refused while busy', (() => {
    const before = T.Busy.active.ignored;
    const back = sandbox.document.getElementById('mpk-back-btn'); back && back.click();
    return T.Busy.active.ignored === before + 1 && T.State.screen === 'PERFORMING';
  })());
  eq('closing the tab is refused while busy', T.closeUI(), false);
  release('group-perform', { job_instruction: { id: I2.id, job_instruction_group_id: 75832 } });
  await p; await tick();
  ok('lock released after the next pick is painted', !T.Busy.isActive());
  eq('now on the next instruction', T.State.instruction && T.State.instruction.id, I2.id);
  eq('screen is the item step', T.State.screen, 'PICK_ITEM');
  ok('ledger cleared', !T.loadInflight());
  eq('still exactly one group-perform', n('group-perform', 'POST'), 1);
  eq('picking_qty is the whole group', posted.find(x => x.url.includes('group-perform')).body.picking_qty, 100);
  ok('last scanned = the confirmed pick (qty, item, tote, time)',
     T.State.lastPick && T.State.lastPick.qty === 100 && T.State.lastPick.tote === 'B197' &&
     T.State.lastPick.sku === 'GUT-FIBRE-1' && Date.now() - T.State.lastPick.at < 60000);
  ok('banner sits above Short Pick on the next pick screen',
     /id="mpk-last"[\s\S]*?GUT-FIBRE-1[\s\S]*?B197[\s\S]*?mpk-pick-actions[\s\S]*?mpk-shortpick-btn/
       .test(sandbox.document.getElementById('mpk-root')._html));
  ok('banner shows an HH:MM:SS time', /mpk-last-time">\d\d:\d\d:\d\d</.test(sandbox.document.getElementById('mpk-root')._html));
  ok('banner shows units under the quantity', /<b>100<\/b><small>units<\/small>/.test(sandbox.document.getElementById('mpk-root')._html));
  ok('banner is a reminder, not a button', /<div class="mpk-last" id="mpk-last"/.test(sandbox.document.getElementById('mpk-root')._html));
  ok('the move is recorded against the tote for Cart Positions',
     T.State.toteContents.B197 && T.State.toteContents.B197.items[0].qty === 100 &&
     T.State.toteContents.B197.items[0].sku === 'GUT-FIBRE-1');

  console.log('\n5. Gateway timeout, but Canary7 DID finish -> no retry, carry on');
  stubFetch({
    'group-perform': { __status: 504, __body: {} },
    'get-job-instructions': [I2],
    'get-job-instruction-groups': [{ units: 40, updated_at: 2 }],
    'change-sequence': {},
  });
  setupGroupPick();
  await T.onContainerScan('B197'); await tick();
  eq('no blind retry of the perform', n('group-perform', 'POST'), 1);
  ok('reconciled via a read of the current instruction', n('get-job-instructions') >= 1);
  eq('advanced to the next instruction', T.State.instruction.id, I2.id);
  ok('unlocked', !T.Busy.isActive());

  console.log('\n6. Business rejection, Canary7 still on this group -> unlock for a real re-scan');
  stubFetch({
    'group-perform': { __status: 500, __body: { code: 1022, message: 'Container belongs to another shipment' } },
    'get-job-instructions': [I1],
  });
  setupGroupPick();
  await T.onContainerScan('B197'); await tick();
  eq('one perform, one verify', [n('group-perform', 'POST'), n('get-job-instructions')], [1, 1]);
  eq('back on the tote step', T.State.screen, 'SCAN_CONTAINER');
  ok('unlocked', !T.Busy.isActive());
  ok('tells them which tote problem', /another shipment/.test(T.R.scanFb && T.R.scanFb.textContent));
  ok('ledger cleared', !T.loadInflight());

  console.log('\n7. Unknown failure that never confirms -> waits, then unlocks');
  stubFetch({ 'group-perform': { __status: 502, __body: {} }, 'get-job-instructions': [I1] });
  setupGroupPick();
  await T.onContainerScan('B197'); await tick();
  ok('checked Canary7 repeatedly before giving up', n('get-job-instructions') > 3);
  eq('still only one perform', n('group-perform', 'POST'), 1);
  eq('unlocked onto the tote step', [T.Busy.isActive(), T.State.screen], [false, 'SCAN_CONTAINER']);

  console.log('\n8. Wrong-step scans get an answer, not silence');
  stubFetch({});
  setupGroupPick();
  T.onContainerScan('9300000000011');
  ok('item scanned on the tote step -> "already scanned" nudge',
     /already scanned/i.test(T.R.scanFb.textContent) && T.R.scanFb.className.includes('warn'));
  eq('and no perform', n('perform'), 0);
  T.onContainerScan('ZZZ-not-a-tote');
  ok('junk on the tote step names the barcode', /Not a tote: ZZZ/.test(T.R.scanFb.textContent));
  T.State.lastTote = { tote: 'B197', instrId: I1.id, at: Date.now() };
  T.renderPickScreen(I2);
  T.State.groupRecord = { units: 40 };
  T.onItemScan('B197');
  ok('the just-used tote on the item step -> "already done"',
     /already done/i.test(T.R.scanFb.textContent));

  console.log('\n9. Reload mid-perform -> reconcile before any scan');
  stubFetch({ 'get-job-instructions': [I2], 'get-job-instruction-groups': [{ units: 40 }], 'change-sequence': {} });
  setupGroupPick();
  T.saveInflight({ instrId: I1.id, groupId: 75831, jobId: 2077877, tote: 'B197' });
  const took = await T.reconcileInflightOnEntry(); await tick();
  ok('took over the screen', took === true);
  eq('found the move had landed and moved on', T.State.instruction.id, I2.id);
  eq('without performing again', n('perform', 'POST'), 0);

  console.log('\n10. Double-tap Start does not assign two jobs');
  stubFetch({ 'get-job-instructions': [I1], 'job/job-instruction&job_id': [] });
  T.State.reset();
  T.State.profiles = [{ id: 48, name: 'MIBP', initiation_method: 1 }];
  const sel = makeEl('select'); sel.value = '48'; T.R.profileSel = sel; T.R.startBtn = makeEl('button');
  reset();
  deferred('get-job-instructions');
  const s1 = T.onStartPicking(); const s2 = T.onStartPicking();
  await tick(20);
  release('get-job-instructions', [I1]);
  await s1; await s2; await tick();
  eq('one get-job-instructions call', n('get-job-instructions'), 1);
  ok('group record prefetched from the summary screen', T.groupCache.has(75831));

  console.log('\n4c. Percentage on the wait bar');
  T.Busy.start('perform', 'Moving items to container', { estMs: 10000 });
  T.Busy.active.startedAt = Date.now() - 5000;          // half way to the estimate
  T.Busy._refresh();
  const pctTxt = () => (sandbox.document.getElementById('mpk-busy-pct') || {}).textContent;
  eq('half the estimate -> 45%', pctTxt(), '45%');
  T.Busy.active.startedAt = Date.now() - 1e9;           // far past the estimate
  T.Busy._refresh();
  eq('never shows 100% while still waiting', pctTxt(), '99%');
  T.Busy.complete();
  eq('100% once Canary7 answers', pctTxt(), '100%');
  T.Busy.update('Checking with Canary7', { indeterminate: true });
  T.Busy.active.done = false;
  T.Busy._refresh();
  eq('no % on the sliding (checking) bar', pctTxt(), '');
  T.Busy.end();

  console.log('\n4b. Progress estimate');
  const P = T.progressAt;
  ok('0% at the start, 90% at the estimate', P(0, 10000) === 0 && Math.abs(P(10000, 10000) - 0.9) < 1e-9);
  ok('keeps creeping after the estimate but never reaches 100%',
     P(20000, 10000) > P(15000, 10000) && P(15000, 10000) > 0.9 && P(1e9, 10000) < 0.991);
  ok('never goes backwards', [0, 1, 5, 9, 10, 11, 30, 90].map(x => P(x * 1000, 10000)).every((v, i, a) => !i || v >= a[i - 1]));
  sandbox.localStorage.setItem('mpk_perform_rate', JSON.stringify({ baseMs: 1500, perOrderMs: 550 }));
  const e1 = T.Rate.estimate(100);
  eq('seed estimate for 100 orders (1.5s + 100 x 0.55s)', e1, 56500);
  T.Rate.learn(100, 31500);                   // this site ran at 0.3s/order
  const r1 = JSON.parse(sandbox.localStorage.getItem('mpk_perform_rate'));
  ok('learns a faster per-order rate from a real group', r1.perOrderMs < 550 && r1.perOrderMs > 300);
  T.Rate.learn(100, 9e9);
  ok('one absurd sample is clamped', JSON.parse(sandbox.localStorage.getItem('mpk_perform_rate')).perOrderMs <= 2000);
  sandbox.localStorage.setItem('mpk_perform_rate', 'garbage');
  eq('corrupt storage falls back to the seed', T.Rate.estimate(1), 2050);

  console.log('\n10b. Summary counts paint from get-job-summary before the slow list');
  stubFetch({
    'get-job-summary': { total_shipments: 100, total_instructions: 100, total_quantity: 112 },
    'job/job-instruction&job_id': [],
    'get-job-instruction-groups': [{ units: 100 }],
  });
  T.State.reset();
  T.State.profile = { id: 48, name: 'MIBP' };
  T.State.jobId = 2077877;
  T.State.instruction = I1;
  reset();
  deferred('job/job-instruction&job_id');
  T.renderJobSummary({}, I1, T.State.profile);
  await tick(20);
  const txt = (id) => (sandbox.document.getElementById(id) || {}).textContent;
  eq('shipments + units shown while the list is still loading',
     [txt('mpk-sum-shipments'), txt('mpk-sum-qty')], ['100', '112']);
  ok('grouped job: Picks waits for the list (C7 counts one instruction per shipment)',
     txt('mpk-sum-instructions') !== '100');
  const listRows = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1, reference_number: '#' + i, quantity: i === 0 ? 13 : 1, job_instruction_group_id: 75831 }));
  release('job/job-instruction&job_id', listRows);
  await tick(20);
  eq('list lands: the whole group is 1 pick', txt('mpk-sum-instructions'), '1');

  console.log('\n12. Queue progress on the profile screen');
  let gmCalls = [];
  let gmReply = { ok: true, as_of: 1, age_s: 20, stale: false, queues: {
    47: { remaining: 755, picked_today: 1195, pct: 61 },
    48: { remaining: 1908, picked_today: 2009, pct: 51 },
    53: { remaining: 0, picked_today: 0, pct: null } } };
  sandbox.GM_xmlhttpRequest = (o) => {
    gmCalls.push(o.url);
    if (!o.url.includes('/pick-queues')) return;           // error log posts: ignore
    setImmediate(() => gmReply === 'down' ? o.onerror && o.onerror() : o.onload({ responseText: JSON.stringify(gmReply) }));
  };
  T.State.reset();
  T.State.profile = null;
  T.State.profiles = [{ id: 47, name: 'SIBP' }, { id: 48, name: 'MIBP' }, { id: 53, name: 'Wholesale Cluster' }];
  T.renderProfileSelect();
  await tick(10);
  const g = (id) => (sandbox.document.getElementById(id) || {}).textContent;
  ok('asked the LAN proxy, not Canary7 or Metabase', gmCalls.some(u => u === 'http://192.168.1.27:8790/pick-queues'));
  eq('MIBP shows instructions left (thousands separator)', g('mpk-q-meta-48'), '1,908 Instructions to Pick');
  eq('and % picked today', [g('mpk-q-pct-47'), g('mpk-q-pct-48')], ['61%', '51%']);
  eq('an empty queue says so, with no fake %', [g('mpk-q-meta-53'), g('mpk-q-pct-53')], ['Nothing to pick', '']);
  ok('freshness shown', /Updated just now/.test(g('mpk-q-updated')));
  ok('Start disabled until a queue is tapped', /mpk-btn-primary" disabled>/.test(sandbox.document.getElementById('mpk-root')._html));
  const n0 = gmCalls.filter(u => u.includes('pick-queues')).length;
  T.renderProfileSelect(); await tick(10);
  eq('re-render within 30s reuses the numbers (no new request)', gmCalls.filter(u => u.includes('pick-queues')).length, n0);
  gmReply = 'down';
  T.paintQueueStats(null);
  eq('proxy down: says so, nothing breaks', g('mpk-q-updated'), 'Queue counts unavailable');
  delete sandbox.GM_xmlhttpRequest;
  console.log('\n13. Summary list comes from the proxy, not the slow API');
  let gmUrls = [];
  sandbox.GM_xmlhttpRequest = (o) => {
    gmUrls.push(o.url);
    if (o.url.includes('/job-instructions?job_id=77'))
      setImmediate(() => o.onload({ responseText: JSON.stringify({ ok: true, rows: [
        { id: 1, reference_number: '#1', quantity: 4, job_instruction_group_id: 9 },
        { id: 2, reference_number: '#2', quantity: 1, job_instruction_group_id: 9 }] }) }));
    else if (o.url.includes('/job-instructions?job_id=78'))
      setImmediate(() => o.onerror());
  };
  stubFetch({ 'job/job-instruction&job_id=78': [{ id: 5, reference_number: '#5', quantity: 2, job_instruction_group_id: null }] });
  reset();
  const fastRows = await T.fetchJobInstructions(77);
  eq('proxy rows used', fastRows.map(r => r.id), [1, 2]);
  eq('Canary7 list NOT called when the proxy answers', n('job/job-instruction&job_id'), 0);
  const slowRows = await T.fetchJobInstructions(78);
  eq('proxy down -> falls back to the Canary7 list', slowRows.map(r => r.id), [5]);
  ok('asked the LAN proxy', gmUrls.includes('http://192.168.1.27:8790/job-instructions?job_id=77'));
  delete sandbox.GM_xmlhttpRequest;

  const names = (arr) => arr.map(p => p.name);
  const PROF = [{ id: 53, name: 'Wholesale Cluster' }, { id: 48, name: 'MIBP' }, { id: 47, name: 'SIBP' },
                { id: 40, name: 'Group 1 Clusters' }, { id: 46, name: 'Group 6 Clusters' }];
  eq('no counts yet: plain A-Z', names(T.orderProfiles(PROF, null)),
     ['Group 1 Clusters', 'Group 6 Clusters', 'MIBP', 'SIBP', 'Wholesale Cluster']);
  eq('queues with work A-Z first, then empty / 100% done A-Z',
     names(T.orderProfiles(PROF, { queues: {
       40: { remaining: 0, picked_today: 540, pct: 100 },     // done
       46: { remaining: 0, picked_today: 0, pct: null },      // empty
       47: { remaining: 693, picked_today: 1257, pct: 64 },
       48: { remaining: 4837, picked_today: 3791, pct: 44 } } })),   // 53 missing = nothing
     ['MIBP', 'SIBP', 'Group 1 Clusters', 'Group 6 Clusters', 'Wholesale Cluster']);

  console.log('\n14. Cart Positions');
  T.State.reset();
  T.renderPickScreen(I2);
  ok('no banner before the first pick of a job', !/id="mpk-last"/.test(sandbox.document.getElementById('mpk-root')._html));
  T.State.reset();
  T.State.profile = { id: 40, name: 'Group 1 Clusters' };
  T.State.jobId = 1;
  T.State.containersByPosition = { 3: 'B197', 7: 'W128' };
  T.State.containerPrefixes = ['B', 'W'];
  const C = Object.assign({}, I2, { cluster_position_id: 3 });
  T.State.instruction = C;
  T.State.groupRecord = { units: 40 };
  T.recordToteContents('B197', C, 3, 2);
  T.recordToteContents('B197', I1, 3, 1);
  T.renderPickScreen(C);
  const rootHtml = sandbox.document.getElementById('mpk-root')._html;
  ok('Short Pick and Cart Positions share the action bar',
     /mpk-shortpick-btn[\s\S]*mpk-cart-btn/.test(rootHtml));
  T.showCartPositions();
  const cart = sandbox.document.getElementById('mpk-cart');
  ok('opens', !!cart);
  const html = cart ? cart._html : '';
  eq('4 x 5 grid for up to 20 positions', (html.match(/class="mpk-cart-cell/g) || []).length, 20);
  ok('position 3 shows its tote and pick count', /mpk-cart-pos-3"[\s\S]*?B197[\s\S]*?2 picks/.test(html));
  ok('current pick\'s position highlighted', /mpk-cart-cell has current" *\n? *id="mpk-cart-pos-3"/.test(html));
  T.State.containersByPosition[23] = 'B300';
  eq('more positions -> more rows (24 slots for position 23)', T.cartSlots().slots.length, 24);
  T._onScan('9300000000011');
  ok('any scan closes it...', !sandbox.document.getElementById('mpk-cart'));
  eq('...and still counts as the item scan', T.State.screen === 'SCAN_CONTAINER' || T.State.screen === 'QTY_MODAL', true);
  T.State.containersByPosition = {};
  T.State.instruction = Object.assign({}, I2, { cluster_position_id: null });
  T.State.containerTypes = [
    { name: 'Tote Blue', description: 'Blue Totes', container_number_prefix: 'B' },
    { name: 'EBPak B150 Diecut', description: '{E-669.4.1}', container_number_prefix: 'B150-' },
    { name: 'Tote', description: 'Picking Tote', container_number_prefix: 'R' },
    { name: 'Tote Red', description: 'Red Totes', container_number_prefix: 'R' },
    { name: 'Tote White', description: 'White Totes', container_number_prefix: 'W' },
    { name: 'Lou Lou Carton', description: 'LLCs', container_number_prefix: 'L' },
  ];
  eq('B tote is blue (from Canary7\'s "Tote Blue" type)', (T.toteColour('B197') || {}).name, 'blue');
  eq('longest prefix wins: a B150- carton is not blue', T.toteColour('B150-0001'), null);
  eq('generic "Tote" and "Tote Red" share R -> red', (T.toteColour('R057') || {}).name, 'red');
  eq('white tote gets dark text', (T.toteColour('W128') || {}).fg, '#14153f');
  eq('cartons stay uncoloured', T.toteColour('L0001'), null);
  T.State.containersByPosition = { 3: 'B197' };
  T.State.instruction = C;
  T.renderPickScreen(C);
  T.showCartPositions();
  ok('cell painted with the tote colour', /mpk-cart-cell has coloured tote-blue current"[\s\S]*?--cart-bg:#2f6fdb/.test(sandbox.document.getElementById('mpk-cart')._html));
  T.closeCart();
  T.State.containersByPosition = {};
  T.State.instruction = Object.assign({}, I2, { cluster_position_id: null });
  eq('no cluster positions: lists the totes used', T.cartSlots().slots.map(x => x.tote), ['B197']);

  console.log('\n15. Tote scanned while the quantity keypad is open');
  const M = { id: 3438000, job_id: 2077877, job_instruction_group_id: null, reference_number: '#200001',
    quantity: 4, item_id: 1, from_location_id: 1, fromLocation: { location_code: 'B01-A02' },
    item: ITEM, itemUnitOfMeasure: { id: 7, factor: 1 } };
  const setupKeypad = () => {
    T.Busy.end();
    T.State.reset();
    T.State.profile = { id: 49, name: 'Wholesale Queue' };
    T.State.jobId = 2077877;
    T.State.instruction = M;
    T.State.groupRecord = null;
    T.State.containerPrefixes = ['B', 'W'];
    T.clearInflight();
    T.renderPickScreen(M);
    T.onItemScan('9300000000011');
    reset();
  };
  stubFetch({ 'job-instruction/perform': { job_instruction: null }, 'change-sequence': {} });
  setupKeypad();
  eq('item scan on a 4-unit pick opens the keypad', T.State.screen, 'QTY_MODAL');
  await T._onScan('B197'); await tick(10);
  eq('keypad showing the full 4: the tote scan confirms and moves - ONE perform', n('job-instruction/perform', 'POST'), 1);
  eq('...with the full quantity', posted.find(x => x.url.includes('job-instruction/perform')).body.picking_qty, 4);
  eq('...into the scanned tote', posted.find(x => x.url.includes('job-instruction/perform')).body.container_no, 'B197');

  setupKeypad();
  T._onScan('9300000000011');                 // 2 of 4 counted
  T._onScan('B197'); await tick(10);
  eq('only 2 of 4 counted: nothing moves', n('job-instruction/perform', 'POST'), 0);
  eq('keypad stays open', T.State.screen, 'QTY_MODAL');
  ok('and says what is missing', /Confirm the quantity first - 2 of 4 counted/.test(
     (sandbox.document.getElementById('mpk-numpad-err') || {}).textContent || ''));

  console.log('\n11. Short pick goes through the same lock');
  stubFetch({ 'pick-short': { job_instruction: null } });
  setupGroupPick();
  T.renderPickScreen(I1);
  deferred('pick-short');
  const sp = T.onShortPickConfirm(I1, 'Damaged');
  await tick(20);
  T._onScan('9300000000011');
  ok('scan during short pick is swallowed', T.Busy.isActive() && T.Busy.active.ignored === 1);
  release('pick-short', { job_instruction: null });
  await sp; await tick();
  eq('job complete after the last short pick', T.State.screen, 'JOB_COMPLETE');
  eq('one pick-short', n('pick-short', 'POST'), 1);

  console.log('\n12. 4.18.5 - cart + count survive re-entering the same job');
  const CL = (id, job, ref, pos) => ({
    id, job_id: job, job_instruction_group_id: null, reference_number: ref, cluster_position_id: pos,
    quantity: 1, item_id: 1, from_location_id: 1,
    fromLocation: { location_code: 'A10-B08-S102' }, item: ITEM, itemUnitOfMeasure: { id: 7, factor: 1 },
  });
  const C30 = CL(9000030, 555, '68087', 10);
  const jobRows = Array.from({ length: 51 }, (_, i) => ({ id: i + 1, reference_number: i < 2 ? ['68087', '68086'][i] : 'S' + i,
    quantity: 1, job_instruction_group_id: null }));
  const S = T.State;
  T.Busy.end(); S.reset(); T.clearInflight();
  sandbox.sessionStorage.removeItem('mpk_resume');
  S.profiles = [{ id: 40, name: 'Group 1', initiation_method: 1 }];
  S.profile = S.profiles[0];
  S.containerTypes = [{ container_number_prefix: 'G', name: 'Tote Green' }];
  S.jobId = 555; S.instruction = C30;
  S.containersByPosition = { 9: 'G147', 10: 'G099' };
  S.toteContents = {
    G147: { tote: 'G147', pos: 9,  items: [{ sku: 'X', qty: 1, ship: '68086' }] },
    G099: { tote: 'G099', pos: 10, items: [{ sku: 'Y', qty: 1, ship: '68087' }] },
  };
  S.lastPick = { sku: 'ORANGEDRINKBOTTLE', desc: '', qty: 1, uom: '', tote: 'G147', pos: 9, at: Date.now() };
  S.pickProgress = { current: 30, total: 51 };
  S.screen = 'PICK_ITEM';

  // Session lapses mid-pick: the next Canary7 call 401s.
  stubFetch({ 'job/job-instruction&job_id=': { __status: 401, __body: {} } });
  await T.fetchJobInstructions(555); await tick();
  const dismiss = sandbox.document.getElementById('mpk-session-dismiss');
  ok('session-expired banner shown', !!dismiss);
  const saved = T.loadPickResumeState();
  ok('cart saved the moment the session expired',
     saved && saved.containersByPosition[10] === 'G099' && saved.pickProgressCurrent === 30);
  dismiss && dismiss.click();
  eq('Dismiss still resets to the queue list', [S.screen, Object.keys(S.containersByPosition).length], ['PROFILE_SELECT', 0]);

  // Log back in, Start picking: Canary7 hands back the SAME job.
  stubFetch({
    'get-job-instructions': [CL(9000030, 555, '68087', 10)],
    'get-job-summary': { total_instructions: 51, total_shipments: 51, total_quantity: 51 },
    'job/job-instruction&job_id=': jobRows,
    'change-sequence': {},
  });
  T.renderProfileSelect();
  T.R.profileSel.value = '40';
  await T.onStartPicking(); await tick();
  eq('summary shown for the same job', [S.screen, S.jobId], ['JOB_SUMMARY', 555]);
  await T.onAcceptJob(); await tick();
  eq('pick screen', S.screen, 'PICK_ITEM');
  eq('cart positions restored', S.containersByPosition, { 9: 'G147', 10: 'G099' });
  ok('tote contents restored', S.toteContents.G099 && S.toteContents.G147);
  eq('counter carries on, not 1 / 51', [S.pickProgress.current, S.pickProgress.total], [30, 51]);
  const html12 = sandbox.document.getElementById('mpk-root')._html || '';
  ok('header shows 30 / 51', html12.includes('30 / 51 picks'));
  ok('position 10 strip shows its tote', /mpk-cluster-container assigned[^>]*>G099</.test(html12));
  ok('last-scanned strip is back', /id="mpk-last"[\s\S]*?G147/.test(html12));
  eq('Cart Positions counts 2 totes', T.cartSlots().slots.filter(s => s.tote).length, 2);

  // A DIFFERENT job must never inherit the snapshot.
  S.reset(); S.profile = S.profiles[0];
  stubFetch({ 'get-job-instructions': [CL(9100001, 777, 'Z1', 10)], 'job/job-instruction&job_id=': [], 'get-job-summary': null });
  T.renderProfileSelect(); T.R.profileSel.value = '40';
  await T.onStartPicking(); await tick();
  await T.onAcceptJob(); await tick();
  eq('different job starts with an empty cart', Object.keys(S.containersByPosition).length, 0);
  eq('...and counts from 1', S.pickProgress.current, 1);
  eq('adoptSavedCart refuses it', T.adoptSavedCart(S.instruction), false);

  // Closing from the queue list no longer throws the snapshot away.
  sandbox.sessionStorage.setItem('mpk_resume', JSON.stringify(saved));
  S.screen = 'PROFILE_SELECT';
  T.closeUI();
  ok('close from the queue list keeps the saved cart', !!T.loadPickResumeState());
  // Closing from the multi-tote question saves the cart (was cleared).
  sandbox.sessionStorage.removeItem('mpk_resume');
  S.profile = S.profiles[0]; S.jobId = 555; S.instruction = C30;
  S.containersByPosition = { 10: 'G099' }; S.pickProgress = { current: 31, total: 51 };
  S.screen = 'TOTE_CONFIRM';
  T.closeUI();
  ok('close from the tote question saves the cart',
     (T.loadPickResumeState() || {}).containersByPosition && T.loadPickResumeState().containersByPosition[10] === 'G099');

  console.log('\n13. 4.18.6 - pick counter comes from Canary7 status_id');
  documentStub.body.appendChild(tabView);            // closeUI above removed the panel
  if (!sandbox.document.getElementById('mpk-root')) tabView.appendChild(rootEl);
  // Shaped like job 2112580 on 30 Nov 2026: 52 instructions, one group of 2,
  // so 51 picks. 12 instructions done (status 3), the rest open (status 2).
  const rows13 = Array.from({ length: 52 }, (_, i) => ({
    id: 5000 + i, reference_number: 'R' + Math.floor(i / 2), quantity: 1,
    job_instruction_group_id: (i === 3 || i === 4) ? 76722 : null,
    status_id: i >= 40 ? 3 : 2,                     // 12 done, group (3,4) open
  }));
  eq('rows without status_id give no count (proxy today)', T.pickProgressFromRows(rows13.map(({ status_id, ...r }) => r)), null);
  eq('12 done of 51 picks (a group counts once)', T.pickProgressFromRows(rows13), { done: 12, total: 51 });
  const half = rows13.map((r, i) => i === 3 ? { ...r, status_id: 3 } : r);
  eq('a group with one instruction still open is not done', T.pickProgressFromRows(half).done, 12);
  const both = half.map((r, i) => i === 4 ? { ...r, status_id: 3 } : r);
  eq('...and counts once both are done', T.pickProgressFromRows(both).done, 13);

  // Same job re-entered with a saved device tally of 30: Canary7's 12 done wins.
  const C13 = CL(9000030, 555, 'R0', 10);
  S.reset(); T.Busy.end(); T.clearInflight();
  S.profile = S.profiles[0];
  sandbox.sessionStorage.setItem('mpk_resume', JSON.stringify(Object.assign({}, saved, { pickProgressCurrent: 30, toteContents: { G099: { tote: 'G099', pos: 10, items: [{ sku: 'Y', qty: 1, ship: 'R0' }] } } })));
  let apiListCalls = 0;
  stubFetch({
    'get-job-instructions': [C13],
    'get-job-summary': null,
    'job/job-instruction&job_id=': () => { apiListCalls++; return rows13; },
    'change-sequence': {},
  });
  T.renderProfileSelect(); T.R.profileSel.value = '40';
  await T.onStartPicking(); await tick();
  await T.onAcceptJob(); await tick();
  ok('job list asked Canary7 for status_id', calls.some(c => c.url.includes('job/job-instruction&job_id=') && decodeURIComponent(c.url).includes('status_id')));
  eq('counter = Canary7 done + 1, not the saved 30', [S.pickProgress.current, S.pickProgress.total], [13, 51]);
  ok('header shows 13 / 51', (sandbox.document.getElementById('mpk-root')._html || '').includes('13 / 51 picks'));
  eq('cart still restored from the save', S.containersByPosition[10], 'G099');

  // Proxy rows lack status_id -> background Canary7 read corrects the counter.
  S.reset(); S.profile = S.profiles[0]; S.jobId = 555; S.instruction = C13;
  S.pickProgress = { current: 1, total: 51 };
  apiListCalls = 0;
  const ok13 = await T.refreshProgressFromCanary7(555);
  ok('background refresh reads Canary7 and applies', ok13 === true && apiListCalls === 1);
  eq('...counter now 13 / 51', [S.pickProgress.current, S.pickProgress.total], [13, 51]);
  S.jobId = 999;
  eq('a refresh for a job no longer on screen is ignored', await T.refreshProgressFromCanary7(555), false);

  console.log('\n16. 4.19.0 - cluster pick: Canary7 crashes AFTER the move landed');
  const err = (st, body) => Object.assign(new Error('x'), { _status: st, _body: body });
  eq('code 2 (PHP "shipmentDetail on null") is a crash, not a decision',
     T.classifyPerformError(err(500, { code: 2, message: 'Attempt to read property "shipmentDetail" on null' })), 'crash');
  eq('SQLSTATE with no code is a crash', T.classifyPerformError(err(500, { message: 'SQLSTATE[40001]: Deadlock' })), 'crash');
  eq('1022 wrong tote is still a business rejection', T.classifyPerformError(err(500, { code: 1022, message: 'belongs to another shipment' })), 'business');
  eq('504 is still unknown', T.classifyPerformError(err(504, {})), 'unknown');

  const K1 = CL(3508001, 2131622, '69349', 13);
  const K2 = CL(3508002, 2131622, '69382', 9);
  const setupCluster = () => {
    T.Busy.end(); S.reset(); T.clearInflight();
    S.profile = { id: 40, name: 'Group 4 Clusters' };
    S.jobId = 2131622; S.instruction = K1;
    S.containerPrefixes = ['P', 'R', 'O'];
    S.containersByPosition = { 9: 'P204' };
    S.toteContents = { P204: { tote: 'P204', pos: 9, items: [{ sku: 'X', qty: 1, ship: '69382' }] } };
    S.allInstructions = [K1, K2];
    S.pickProgress = { current: 5, total: 20 };
    T.renderPickScreen(K1);
    T.onItemScan('9300000000011');
    reset();
  };

  // The real 30 Nov / 1 Dec pattern: 500 code 2, then Canary7 moves on a beat later.
  let gji = 0;
  stubFetch({
    'job-instruction/perform': { __status: 500, __body: { code: 2, message: 'Attempt to read property "shipmentDetail" on null' } },
    'get-job-instructions': () => (++gji <= 1 ? [K1] : [K2]),
    'change-sequence': {},
  });
  setupCluster();
  eq('item verified -> tote step', S.screen, 'SCAN_CONTAINER');
  deferred('job-instruction/perform');
  const pc = T.onContainerScan('R037');
  await tick(20);
  ok('cluster pick: lock is up...', T.Busy.isActive());
  ok('...but NO loading overlay', !sandbox.document.getElementById('mpk-busy'));
  release('job-instruction/perform', { __status: 500, __body: { code: 2, message: 'Attempt to read property "shipmentDetail" on null' } });
  await pc; await tick(20);
  eq('one perform, never retried', n('job-instruction/perform', 'POST'), 1);
  eq('moved on to the next pick, not the finished one', S.instruction.id, K2.id);
  eq('on the item step', S.screen, 'PICK_ITEM');
  ok('no "nothing was moved" error', !/nothing was moved/.test(T.R.scanFb.textContent));
  eq('tote recorded for position 13', S.containersByPosition[13], 'R037');

  // Crash, and get-job-instructions keeps naming the done pick: the row status decides.
  gji = 0;
  stubFetch({
    'job-instruction/perform': { __status: 500, __body: { code: 2, message: 'Attempt to read property "shipmentDetail" on null' } },
    'get-job-instructions': () => (++gji <= 7 ? [K1] : [K2]),
    'job/job-instruction&job_id=': [{ id: K1.id, status_id: 3, job_instruction_group_id: null }, { id: K2.id, status_id: 2, job_instruction_group_id: null }],
    'change-sequence': {},
  });
  setupCluster();
  await T.onContainerScan('R037'); await tick(30);
  ok('instruction row read when the list lagged', n('job/job-instruction&job_id=') >= 1);
  eq('landed -> next pick, never the finished one again', S.instruction.id, K2.id);

  // Crash, and Canary7 really did NOT take it: unlock for a re-scan.
  stubFetch({
    'job-instruction/perform': { __status: 500, __body: { code: 2, message: 'Attempt to read property "shipmentDetail" on null' } },
    'get-job-instructions': [K1],
    'job/job-instruction&job_id=': [{ id: K1.id, status_id: 2, job_instruction_group_id: null }],
  });
  setupCluster();
  await T.onContainerScan('R037'); await tick(30);
  eq('not landed: back on the tote step, unlocked', [S.screen, T.Busy.isActive()], ['SCAN_CONTAINER', false]);
  ok('says nothing was moved', /nothing was moved/.test(T.R.scanFb.textContent));
  eq('still one perform', n('job-instruction/perform', 'POST'), 1);

  console.log('\n17. 4.19.0 - wrong cluster position resets the item check');
  stubFetch({ 'job-instruction/perform': { job_instruction: null }, 'change-sequence': {} });
  setupCluster();
  await T.onContainerScan('P204'); await tick();
  eq('tote of position 9 scanned for position 13: no perform', n('job-instruction/perform', 'POST'), 0);
  eq('back to the item step', S.screen, 'PICK_ITEM');
  eq('item count reset', S.scanCount, 0);
  ok('names the position the tote belongs to', /Wrong position - P204 is Position 9/.test(T.R.scanFb.textContent));
  T._onScan('R037'); await tick(10);
  eq('a tote scan now is refused until the item is re-scanned', n('job-instruction/perform', 'POST'), 0);
  ok('...told to scan the ITEM first', /scan the ITEM/i.test(T.R.scanFb.textContent));
  T._onScan('9300000000011');
  eq('item re-verified -> tote step again', S.screen, 'SCAN_CONTAINER');

  stubFetch({ 'job-instruction/perform': { __status: 500, __body: { code: 1022, message: 'This container O048 belongs to another shipment' } },
              'get-job-instructions': [K1] });
  setupCluster();
  await T.onContainerScan('O048'); await tick(10);
  eq('Canary7 refuses the cluster tote (1022) -> item step', S.screen, 'PICK_ITEM');
  ok('...and says so', /O048 has another order in it/.test(T.R.scanFb.textContent));

  console.log('\n18. 4.19.1 - SIBP/MIBP: a tote attached to ANOTHER in-progress job is refused');
  // Shapes confirmed live 1 Dec 2026: job/job&container_number=O048 -> packing
  // job 2117382, job_no B-88456; its instruction open (status 1) on O048.
  const GP = { 'group-perform': { job_instruction: { id: I2.id, job_instruction_group_id: 75832 } },
               'get-job-instructions': [I2], 'get-job-instruction-groups': [{ units: 40, updated_at: 2 }], 'change-sequence': {} };
  const jobsOn = (list) => ({ 'job/job&container_number=': list });
  const instrOf = (map) => ({ 'job/job-instruction&job_id=': (url) => map[/job_id=(\d+)/.exec(url)[1]] || [] });

  stubFetch(Object.assign({}, GP, jobsOn([{ id: 2117382, job_no: 'B-88456', job_type_id: 126 }, { id: 1606242, job_no: '52308', job_type_id: 126 }]),
    instrOf({ 2117382: [{ id: 3489493, job_id: 2117382, status_id: 1, reference_number: 'B-88456', container_number: 'B300' }],
              1606242: [{ id: 1, job_id: 1606242, status_id: 4, reference_number: '52308', container_number: 'B300' }] })));
  setupGroupPick();
  await T.onContainerScan('B300'); await tick();
  ok('asked Canary7 which jobs the tote is on, newest first',
     calls.some(c => c.url.includes('job/job&container_number=B300') && c.url.includes('sort=-id')));
  eq('no group-perform into a tote on another open job', n('group-perform', 'POST'), 0);
  ok('says "Please use another tote, this tote has items attached to it already"',
     T.R.scanFb.textContent === 'Please use another tote, this tote has items attached to it already');
  eq('stays on the tote step, unlocked', [S.screen, T.Busy.isActive()], ['SCAN_CONTAINER', false]);

  stubFetch(Object.assign({}, GP, jobsOn([{ id: 1606242, job_no: '52308' }]),
    instrOf({ 1606242: [{ id: 1, job_id: 1606242, status_id: 3, reference_number: '52308', container_number: 'W500' }] })));
  setupGroupPick();
  await T.onContainerScan('W500'); await tick();
  eq('tote whose old jobs are all closed -> picks', n('group-perform', 'POST'), 1);

  stubFetch(Object.assign({}, GP, jobsOn([{ id: 2200001, job_no: '#134589' }]),
    instrOf({ 2200001: [{ id: 9, job_id: 2200001, status_id: 1, reference_number: '#134589', container_number: 'B197' }] })));
  setupGroupPick();
  await T.onContainerScan('B197'); await tick();
  eq('open job for THIS job\'s own order (resume on another device) -> not even read', n('job/job-instruction&job_id='), 0);
  eq('...and picks', n('group-perform', 'POST'), 1);

  stubFetch(Object.assign({}, GP, jobsOn([{ id: 2117382, job_no: 'B-88456' }]),
    instrOf({ 2117382: [{ id: 3489493, job_id: 2117382, status_id: 1, reference_number: 'B-88456', container_number: 'R018' }] })));
  setupGroupPick();
  await T.onContainerScan('B300'); await tick();
  eq('an open instruction on a DIFFERENT tote does not block', n('group-perform', 'POST'), 1);

  stubFetch(Object.assign({}, GP, jobsOn([])));
  setupGroupPick();
  await T.onContainerScan('W501'); await tick();
  eq('fresh tote, no jobs -> picks', n('group-perform', 'POST'), 1);

  stubFetch(GP);
  setupGroupPick();
  S.toteContents = { B197: { tote: 'B197', items: [{ sku: 'GUT-FIBRE-1', qty: 5, ship: '#1' }] } };
  await T.onContainerScan('B197'); await tick();
  eq('tote already used in THIS job on this device is not re-checked', n('job/job&container_number='), 0);
  eq('...and picks', n('group-perform', 'POST'), 1);

  stubFetch(Object.assign({}, GP, { 'job/job&container_number=': { __status: 500, __body: {} } }));
  setupGroupPick();
  await T.onContainerScan('B198'); await tick();
  eq('check fails -> the pick is NOT blocked (fails open)', n('group-perform', 'POST'), 1);

  stubFetch({ 'job/job&container_number=': [{ id: 1, job_no: 'X' }], 'job-instruction/perform': { job_instruction: null }, 'change-sequence': {} });
  setupCluster();
  await T.onContainerScan('R100'); await tick();
  eq('cluster jobs are not tote-checked', n('job/job&container_number='), 0);

  console.log('\n21. 4.19.2 - null UoM barcodes, 1118, tote length, network deadline');
  {
    T.Busy.end(); S.reset(); T.clearInflight();
    // Lou Lou job 2158876: itemUnitOfMeasure is null on the instruction.
    const LOU = { item_code: '19NB038BLK-XS/S.MS', itemUnitOfMeasures: [{ id: 12409, factor: 1,
      itemUnitOfMeasureReference: [{ reference: '2000575019894' }, { reference: '19NB038BLK-XS/S' }] }] };
    const louInstr = () => ({ id: 3550782, item: LOU, itemUnitOfMeasure: null, fromLocation: { location_code: 'A8-B03-S801' } });
    S.instruction = louInstr();
    ok('null UoM: default EAN accepted', T.verifyItem('2000575019894'));
    ok('null UoM: secondary reference accepted', T.verifyItem('19NB038BLK-XS/S'));
    ok('null UoM: SKU still accepted', T.verifyItem('19NB038BLK-XS/S.MS'));
    ok('null UoM: unrelated barcode refused', !T.verifyItem('9300000000011'));
    const CTN = { item_code: 'X1', itemUnitOfMeasures: [
      { id: 1, factor: 1, itemUnitOfMeasureReference: [{ reference: '111' }] },
      { id: 2, factor: 6, itemUnitOfMeasureReference: [{ reference: '666' }] }] };
    S.instruction = { id: 1, item: CTN, itemUnitOfMeasure: null };
    ok('null UoM, multi-UoM item: each barcode accepted', T.verifyItem('111'));
    ok('null UoM, multi-UoM item: carton barcode still refused', !T.verifyItem('666'));
    S.instruction = { id: 1, item: CTN, itemUnitOfMeasure: { id: 2, factor: 6 } };
    ok('carton UoM: each barcode still refused', !T.verifyItem('111'));
    ok('carton UoM: carton barcode accepted', T.verifyItem('666'));

    S.instruction = louInstr();
    T.renderPickScreen(S.instruction);
    T.onItemScan('9399999999999');
    ok('wrong item says what was scanned', /scanned 9399999999999/.test(T.R.scanFb.textContent), T.R.scanFb.textContent);

    T._showPerformError(Object.assign(new Error('Outbound Status flow is not set for the current order'), { _body: { code: 1118 } }));
    ok('1118 explained as an already-picked duplicate, not "nothing was moved"',
       /already picked/.test(T.R.scanFb.textContent) && !/nothing was moved/.test(T.R.scanFb.textContent));

    S.containerTypes = [{ container_number_prefix: 'B', container_number_length: 4 },
                        { container_number_prefix: 'B150-', container_number_length: 8 },
                        { container_number_prefix: 'W', container_number_length: 4 }];
    S.containerPrefixes = ['B', 'B150-', 'W'];
    ok('B183 is a tote', T.validateContainerLabel('B183'));
    ok('B150-001 is a carton', T.validateContainerLabel('B150-001'));
    ok('B0C7CWYPD2 (an item barcode) is not a tote', !T.validateContainerLabel('B0C7CWYPD2'));
    ok('www.veritroo.com is not a tote', !T.validateContainerLabel('www.veritroo.com'));
    ok('B75 (too short) is not a tote', !T.validateContainerLabel('B75'));

    // A fetch that never answers must time out, be logged, and reject.
    const logged = [];
    sandbox.GM_xmlhttpRequest = (o) => { logged.push(JSON.parse(o.data)); };
    longTimers.length = 0;
    stubFetch({ 'never-answers': [] }); deferred('never-answers');
    reset();
    let rejected = null;
    const p = T.apiGet('never-answers').catch(e => { rejected = e; });
    await tick();
    eq('a pending GET armed one deadline', longTimers.length, 1);
    longTimers.splice(0).forEach(fn => fn());
    await p; await tick();
    ok('...which rejects the call when it fires', !!rejected && /did not answer/.test(rejected.message), rejected && rejected.message);
    ok('...and the timeout reaches the error log', logged.some(r => /did not answer/.test(r.response_message) && r.request_method === 'GET'));
    delete sandbox.GM_xmlhttpRequest;
  }

  console.log('\n' + (fail === 0 ? 'ALL ' + pass + ' CHECKS PASSED' : pass + ' passed, ' + fail + ' FAILED'));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('HARNESS CRASH: ' + (e && e.stack || e)); process.exit(1); });
