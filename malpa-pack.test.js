/* malpa-pack.test.js - offline harness for malpa-pack.user.js (5.3.0+).
 *   node malpa-pack.test.js      -> must print ALL n CHECKS PASSED
 * Built from the c7-userscript skill's template (references/test-harness.js),
 * same DOM stub as malpa-pick.test.js plus style.setProperty and a shared
 * localStorage so a "reload" can be tested by booting the script twice.
 *
 * Covers the 5.3.0 changes:
 *   1. Tote-load failures never end on a blank screen (JT).
 *   2. Between-orders extra-scan guard (BO).
 *   3. Footer last-digit colours (DC) and Last shipment (LS).
 *   4. Mispick lock that survives a refresh (MP).
 * Payload shapes come from read-only probes against warehouse 10 on 3 Dec 2026.
 */
const fs = require('fs');
const vm = require('vm');
const nodeCrypto = require('crypto');

const SCRIPT = __dirname + '/malpa-pack.user.js';
const GLOBAL = '__malpaPack';
const src = fs.readFileSync(SCRIPT, 'utf8');

/* ------------------------------------------------------------------ DOM stub */
function makeStyle() {
  const s = {};
  Object.defineProperty(s, 'setProperty', { value(k, v) { s[k] = String(v); }, enumerable: false });
  Object.defineProperty(s, 'removeProperty', { value(k) { delete s[k]; }, enumerable: false });
  Object.defineProperty(s, 'getPropertyValue', { value(k) { return s[k] || ''; }, enumerable: false });
  return s;
}
function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    children: [], style: makeStyle(), dataset: {}, _text: '', _html: '',
    id: '', checked: false, disabled: false, value: '', rows: 0, type: '', placeholder: '', title: '',
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      toggle(c, on) { const want = on === undefined ? !this._s.has(c) : on; want ? this._s.add(c) : this._s.delete(c); return want; },
      contains(c) { return this._s.has(c); },
    },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); this.children.push(c); c.parentNode = this; return c; },
    append(...cs) { cs.forEach((c) => (typeof c === 'string' ? this.appendChild(textNode(c)) : this.appendChild(c))); },
    insertBefore(c, ref) {
      const i = this.children.indexOf(ref);
      if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
      c.parentNode = this; return c;
    },
    prepend(...cs) { cs.reverse().forEach((c) => { c = typeof c === 'string' ? textNode(c) : c; if (c.parentNode) c.parentNode.removeChild(c); this.children.unshift(c); c.parentNode = this; }); },
    before(...cs) { const p = this.parentNode; if (p) cs.forEach((c) => p.insertBefore(typeof c === 'string' ? textNode(c) : c, this)); },
    after(...cs) { const p = this.parentNode; if (!p) return; let ref = this.nextSibling; cs.forEach((c) => { c = typeof c === 'string' ? textNode(c) : c; if (ref) p.insertBefore(c, ref); else p.appendChild(c); }); },
    get firstChild() { return this.children[0] || null; },
    get nextSibling() { const p = this.parentNode; if (!p) return null; return p.children[p.children.indexOf(this) + 1] || null; },
    get isConnected() { let n = this; while (n.parentNode) n = n.parentNode; return n === documentStub; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; },
    remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    getBoundingClientRect() { return { top: 55, left: 0, width: 480, height: 700 }; },
    _listeners: null,
    addEventListener(type, fn) {
      (this._listeners || (this._listeners = {}));
      (this._listeners[type] || (this._listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      if (this._listeners && this._listeners[type]) this._listeners[type] = this._listeners[type].filter((f) => f !== fn);
    },
    _fire(type) {
      const ev = { type, target: this, currentTarget: this,
        preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, closest: () => null };
      ((this._listeners && this._listeners[type]) || []).slice().forEach((f) => f.call(this, ev));
    },
    click() { this._fire('click'); },
    focus() {}, blur() {}, closest() { return null; },
    _attrs: null,
    setAttribute(k, v) { (this._attrs || (this._attrs = {}))[k] = String(v); if (k === 'id') this.id = String(v); else if (k === 'class') this.className = String(v); },
    getAttribute(k) { return this._attrs && k in this._attrs ? this._attrs[k] : null; },
    insertAdjacentHTML(_pos, html) { this._html += String(html); parseStub(html).forEach((c) => this.appendChild(c)); },
    querySelector(sel) { return findIn(this, sel); },
    querySelectorAll(sel) { return findAllIn(this, sel); },
    contains(n) { let hit = false; walk(this, (e) => { if (e === n) hit = true; }); return hit || n === this; },
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); },
    set textContent(v) { this._text = String(v); this.children = []; },
    get innerText() { return this.textContent; },
    get innerHTML() { return this._html + this.children.map((c) => c._html || '').join(''); },
    set innerHTML(v) { this._html = String(v); this.children = parseStub(v); this.children.forEach((c) => { c.parentNode = this; }); },
  };
  Object.defineProperty(el, 'className', {
    get() { return [...el.classList._s].join(' '); },
    set(v) { el.classList._s = new Set(String(v).split(/\s+/).filter(Boolean)); },
    enumerable: true,
  });
  return el;
}
function textNode(t) { const n = makeEl('#text'); n._text = String(t); return n; }
function parseStub(html) {
  const out = [];
  const re = /<(\w+)([^>]*)>/g;
  let m;
  while ((m = re.exec(html))) {
    const el = makeEl(m[1]);
    const id = /id="([^"]+)"/.exec(m[2]);
    const cls = /class="([^"]+)"/.exec(m[2]);
    if (id) el.id = id[1];
    if (cls) el.className = cls[1];
    out.push(el);
  }
  return out;
}
function walk(root, fn) { for (const c of root.children || []) { fn(c); walk(c, fn); } }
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

let documentStub;
function makeDocument() {
  const doc = makeEl('document');
  documentStub = doc;
  doc.head = makeEl('head'); doc.body = makeEl('body');
  doc.appendChild(doc.head); doc.appendChild(doc.body);
  doc.readyState = 'complete'; doc.visibilityState = 'visible'; doc.activeElement = null;
  doc.createElement = (t) => makeEl(t);
  doc.createTextNode = (t) => textNode(t);
  doc.getElementById = (id) => findIn(doc, '#' + id);
  doc.querySelector = (s) => findIn(doc, s);
  doc.querySelectorAll = (s) => findAllIn(doc, s);
  doc.addEventListener = () => {}; doc.removeEventListener = () => {};
  return doc;
}

/* ------------------------------------------------------------- network stub */
const calls = [];
let routes = {};
function stubFetch(r) { routes = r; calls.length = 0; }
function mkRes(v) {
  if (v && v.__status) return { ok: v.__status < 400, status: v.__status, headers: { get: () => null }, json: () => Promise.resolve(v.__body) };
  return { ok: true, status: 200, headers: { get: () => null }, json: () => Promise.resolve(v) };
}
// Installed BEFORE boot: NetLog wraps the fetch it finds, so later swaps would be missed.
function dispatchFetch(url, init) {
  calls.push({ url: String(url), method: (init && init.method) || 'GET' });
  // Longest matching fragment wins, so a specific route beats a general one.
  const hit = Object.keys(routes).filter((f) => String(url).includes(f)).sort((a, b) => b.length - a.length)[0];
  if (hit === undefined) return Promise.resolve(mkRes([]));
  const value = routes[hit];
  const v = typeof value === 'function' ? value(String(url), init) : value;
  return Promise.resolve(mkRes(v));
}
const n = (frag) => calls.filter((c) => c.url.includes(frag)).length;

/* --------------------------------------------------------------- boot */
function memStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k), key: (i) => [...m.keys()][i], get length() { return m.size; } };
}
const sharedLocal = memStore();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64').replace(/=+$/, '');
sharedLocal.setItem('access_token', `${b64({ alg: 'none' })}.${b64({ user: { wms_id: 182 } })}.sig`);
sharedLocal.setItem('username', 'Test Packer');

// flags: e.g. { MISPICK_ENABLED: true } turns a shipped-off feature on for its own tests.
function boot(flags) {
  let code = src;
  for (const [k, v] of Object.entries(flags || {})) {
    const re = new RegExp('(const ' + k + '\\s*=\\s*)(true|false)');
    if (!re.test(code)) throw new Error('flag not found in script: ' + k);
    code = code.replace(re, '$1' + String(!!v));
  }
  const doc = makeDocument();
  function MO() {} MO.prototype.observe = () => {}; MO.prototype.disconnect = () => {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },   // the script is chatty
    document: doc, localStorage: sharedLocal, sessionStorage: memStore(),
    location: { href: 'https://malpa.canary7.com/index.php', origin: 'https://malpa.canary7.com', hostname: 'malpa.canary7.com' },
    navigator: { clipboard: null, userAgent: 'node' }, MutationObserver: MO,
    XMLHttpRequest: function () {}, fetch: dispatchFetch,
    setTimeout: (fn, ms) => setTimeout(() => { try { fn(); } catch (e) {} }, Math.min(Number(ms) || 0, 20)),
    clearTimeout: (t) => clearTimeout(t), setInterval: () => 0, clearInterval: () => {},
    addEventListener: () => {}, removeEventListener: () => {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    performance: { now: () => Date.now() },
    atob: (s) => Buffer.from(s, 'base64').toString('binary'), btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    TextEncoder, crypto: nodeCrypto.webcrypto, Uint8Array, Promise,
    encodeURIComponent, decodeURIComponent, URL, URLSearchParams, Date, Math, JSON, Number, String, Array, Object, Boolean, Error, Map, Set, RegExp,
    module: { exports: {} }, __MALPA_HARNESS: true,
  };
  sandbox.XMLHttpRequest.prototype = { open() {}, setRequestHeader() {}, send() {}, addEventListener() {} };
  sandbox.window = sandbox;
  sandbox.getComputedStyle = () => ({ getPropertyValue: () => '' });
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: SCRIPT });
  const T = sandbox.window[GLOBAL];
  if (!T) throw new Error('script did not expose window.' + GLOBAL);
  return { T, sandbox, doc };
}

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(60);

/* --------------------------------------------------------------- fixtures */
const item = (code, desc) => ({ item_code: code, description: desc, itemUnitOfMeasures: [] });
const child = (id, code, qty) => ({ id, quantity: qty, status_id: 4, shipmentDetail: { item: item(code, code + ' desc') } });
const gpc = (shipNo, shipId, tote, children) => [{ id: 1, container_no: tote, shipment_header_id: shipId,
  shipmentHeader: { id: shipId, shipment_number: shipNo }, shipmentDetailChildren: children }];
const packJob = (over) => Object.assign({ id: 9, job_type_id: 126, user_id: 212, job_no: '321648', created_at: 100,
  job_type: { id: 126, name: 'Cluster - Packing', job_class_id: 4 }, user: { id: 212, name: 'Jude Loutit' } }, over || {});
const MIBP = { id: 21, name: 'MIBP Packing', jobTypes: [{ id: 125 }] };

function overlays(doc, cls) { return doc.body.children.filter((c) => c.classList.contains(cls)); }
function jtHtml(doc) { const o = overlays(doc, 'mp-jt-overlay')[0]; return o ? o.innerHTML : ''; }
function clearOverlays(T, doc) { try { T.JT.closePopup(); } catch (_) {} doc.body.children.slice().forEach((c) => { if (/overlay/.test(c.className)) c.remove(); }); }

(async () => {
  let { T, sandbox, doc } = boot();

  console.log('\n1. Boot and version');
  ok('script exposed its internals', !!T);
  eq('@version is 5.3.1', (/@version\s+([\d.]+)/.exec(src) || [])[1], '5.3.1');
  eq('VERSION constant matches @version', (/const VERSION = '([\d.]+)'/.exec(src) || [])[1], '5.3.1');
  eq('debug handle fallback VERSION', T.VERSION, '5.3.1');
  ok('footer version is not hard-coded any more', !/Malpa Pack 5\.\d\.\d<\/span>/.test(src));

  console.log('\n1b. The pack screen actually builds');
  // 5.3.0 shipped with `${VERSION}` in buildUI while VERSION lived only in the NetLog
  // IIFE: a ReferenceError on open that no check caught. Build the real UI here.
  // The bits of Canary7's page buildUI hangs off; without the tab bar it returns early.
  const c7Page = (d) => {
    const sb = d.createElement('div'); sb.className = 'sidebar'; d.body.appendChild(sb);
    const bar = d.createElement('ul'); bar.className = 'nav nav-tabs'; d.body.appendChild(bar);
  };
  c7Page(doc);
  let buildErr = null;
  try { T.buildUI(); } catch (e) { buildErr = e; }
  ok('buildUI runs without throwing', !buildErr, buildErr && (buildErr.name + ': ' + buildErr.message));
  ok('buildUI mounted the pack view (did not bail early)', !!doc.getElementById('mp-tab-view'));
  const foot = doc.querySelector('.mp-foot');
  ok('footer shows the running version', !!foot && /Malpa Pack 5\.3\.1/.test(foot.innerHTML));
  ({ T, sandbox, doc } = boot());
  c7Page(doc);
  T.openPack();
  const errBox = doc.body.children.find((c) => /\[MalpaPack Error\]/.test(c.textContent || ''));
  ok('openPack shows no error box', !errBox, errBox && errBox.textContent.slice(0, 160));
  ok('openPack mounted the pack view', !!doc.getElementById('mp-tab-view'));
  ({ T, sandbox, doc } = boot());   // fresh page for the rest

  console.log('\n2. JT.decide');
  const D = (o) => T.JT.decide(Object.assign({ me: 182, taken: () => false }, o));
  eq('not ready', D({ message: 'Shipment not ready for packing' }).kind, 'not_ready');
  eq('no pack jobs -> none', D({ message: 'x', jobs: [] }).kind, 'none');
  eq('wrong profile, unowned job', D({ message: 'x', jobs: [packJob({ user_id: null })], profile: MIBP }).kind, 'wrong_profile');
  eq('wrong profile, my own job', D({ message: 'x', jobs: [packJob({ user_id: 182 })], profile: MIBP }).kind, 'wrong_profile');
  const wpo = D({ message: 'x', jobs: [packJob()], profile: MIBP });
  eq('wrong profile + another packer -> wrong_profile_other_user', wpo.kind, 'wrong_profile_other_user');
  eq('... carries the job', wpo.job && wpo.job.id, 9);
  eq('right profile + another packer -> take', D({ message: 'x', jobs: [packJob({ job_type_id: 125, job_type: { id: 125, job_class_id: 4 } })], profile: MIBP }).kind, 'take');
  eq('right profile + taken once -> taken_before', D({ message: 'x', jobs: [packJob({ job_type_id: 125, job_type: { id: 125, job_class_id: 4 } })], profile: MIBP, taken: () => true }).kind, 'taken_before');
  eq('job types unknown + "does not exist" -> wrong_profile', D({ message: 'Job does not exist for this container', jobs: [packJob({ user_id: null })], profile: { id: 1, name: 'x' } }).kind, 'wrong_profile');
  eq('jobShipmentNo strips ##n', T.JT.jobShipmentNo({ job_no: 'LA_TEST.1##50' }), 'LA_TEST.1');

  console.log('\n3. JT.handleLoadFailure: wrong profile + another packer');
  T.Session.profile = MIBP;
  const JOB_ROUTE = 'job/job&expand=job_type,user';
  const base = (openBoxes) => ({
    [JOB_ROUTE]: [packJob()],
    'shipment/shipment-header&shipment_number=321648': [{ id: 1001171, shipment_number: '321648' }],
    'shipment/shipment-container&shipment_header_id=1001171': openBoxes,
    'job/job/unassign-job': { code: 200, status: 'success' },
  });
  stubFetch(base([]));
  let r = await T.JT.handleLoadFailure(new Error('Job does not exist for this container'), 'O085');
  eq('returns true (popup up)', r, true);
  eq('unassigned the other packer\'s job', n('unassign-job&job_id=9'), 1);
  eq('never assigned it to this packer', n('assign-job'), n('unassign-job'));
  ok('popup says wrong profile', /Wrong packing profile/.test(jtHtml(doc)) || overlays(doc, 'mp-jt-overlay').length === 1);
  ok('popup says it was released from Jude', /released/.test(jtHtml(doc)) && /Jude Loutit/.test(jtHtml(doc)), jtHtml(doc).slice(0, 200));
  ok('job remembered as taken', T.JT.wasTaken(9));
  clearOverlays(T, doc);

  stubFetch(base([{ id: 5, container_no: 'AC000000972240', status_id: 5, to_container: 1 }]));
  r = await T.JT.handleLoadFailure(new Error('x'), 'O085');   // job 9 already taken: 'held' before the box check
  ok('already released once -> left alone', n('unassign-job') === 0 && /already released once/.test(jtHtml(doc)), jtHtml(doc).slice(0, 200));
  clearOverlays(T, doc);

  stubFetch(Object.assign(base([{ id: 5, container_no: 'AC000000972240', status_id: 5, to_container: 1 }]), { [JOB_ROUTE]: [packJob({ id: 10 })] }));
  r = await T.JT.handleLoadFailure(new Error('x'), 'O085');
  ok('other packer has a box open -> not released', n('unassign-job') === 0 && /box open/.test(jtHtml(doc)), jtHtml(doc).slice(0, 200));
  clearOverlays(T, doc);

  stubFetch(Object.assign(base([]), { [JOB_ROUTE]: [packJob({ id: 11 })], 'shipment/shipment-header&shipment_number=321648': { __status: 500, __body: { message: 'boom' } } }));
  r = await T.JT.handleLoadFailure(new Error('x'), 'O085');
  ok('cannot check for an open box -> fail closed, not released', n('unassign-job') === 0 && /could not be released/.test(jtHtml(doc)), jtHtml(doc).slice(0, 200));
  clearOverlays(T, doc);

  console.log('\n4. No load failure is silent');
  T.Session.profile = { id: 7, name: 'Default', jobTypes: [{ id: 126 }] };
  T.JT.markTaken(12);
  stubFetch({ [JOB_ROUTE]: [packJob({ id: 12 })] });
  r = await T.JT.handleLoadFailure(new Error('x'), 'O086');
  eq('taken_before returns true', r, true);
  ok('taken_before shows a popup', /another packer/.test(jtHtml(doc)), jtHtml(doc).slice(0, 200));
  clearOverlays(T, doc);
  T.JT.showLoadFailed('O087', 'Something odd <b>happened</b>', 4242);
  const lf = jtHtml(doc);
  ok('load-failed popup shows C7\'s message, escaped', /Something odd &lt;b&gt;happened/.test(lf), lf.slice(0, 200));
  ok('load-failed popup names the related job', /4242/.test(lf));
  clearOverlays(T, doc);

  stubFetch({ 'get-consigning-container': [{ id: 1, container_no: 'O085', status_id: 5, to_container: null }] });
  eq('consign check: a source tote at Pack Pending goes back to JT (false)', await T.tryConsignPendingContainer('O085'), false);
  stubFetch({ 'get-consigning-container': [{ id: 1, container_no: 'AC1', status_id: 9, to_container: 1, status: { description: 'Closed' } }] });
  eq('consign check: a box at another status is refused (true)', await T.tryConsignPendingContainer('AC1'), true);
  ok('... and the refusal is on screen', /not Consigning Pending/.test(jtHtml(doc)), jtHtml(doc).slice(0, 200));
  clearOverlays(T, doc);

  console.log('\n5. DC: last-digit colour');
  eq('ends in 1 -> orange', T.DC.colourFor('321641'), 'orange');
  eq('ends in 2 -> blue', T.DC.colourFor('#60952'), 'blue');
  eq('ends in a letter -> none', T.DC.colourFor('LA_TEST_B'), null);
  eq('empty -> none', T.DC.colourFor(''), null);
  eq('null -> none', T.DC.colourFor(null), null);
  eq('trailing space ignored', T.DC.colourFor('3216481 '), 'orange');
  ok('every DIGIT_COLOURS value is null or a known palette colour',
    Object.values(T.DIGIT_COLOURS).every((v) => v === null || !!T.DC.PALETTE[v]));
  eq('DIGIT_COLOURS covers 0-9', Object.keys(T.DIGIT_COLOURS).sort().join(''), '0123456789');
  eq('every digit has a colour', Object.values(T.DIGIT_COLOURS).filter(Boolean).length, 10);
  eq('no two digits share a colour', new Set(Object.values(T.DIGIT_COLOURS)).size, 10);
  eq('ends in 0 -> black', T.DC.colourFor('321640'), 'black');
  const sw = doc.createElement('strong');
  T.DC.paint(sw, '11'); eq('paint sets the colour', sw.dataset.digitColour, 'orange');
  T.DC.paint(sw, 'A'); eq('paint clears it for a letter', sw.dataset.digitColour, undefined);

  console.log('\n6. BO: between-orders guard');
  stubFetch({});
  T.Session.profile = { id: 21, name: 'MIBP Packing', jobTypes: [{ id: 125 }] };
  T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('A100', 1, 'O085', [child(101, 'NOSE-BK', 3)]));
  T.ShipmentCache.allItems.forEach((t) => { t.scanned = t.required; t.done = true; });
  T.BO._reset();
  T.BO.arm();
  eq('armed on order A', T.BO.armed && T.BO.armed.shipNo, 'A100');
  ok('not active while A is still on screen', !T.BO.active());
  T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('B200', 2, 'O085', [child(201, 'NOSE-BK', 1), child(202, 'MOUTH-BK', 1)]));
  T.BO.noteLoaded();
  T.Session.phase = 'PACKING';
  ok('active once B is on screen', T.BO.active());
  eq('a scan that is not on A passes through', T.BO.intercept('mouth-bk'), false);
  eq('a scan matching A is taken over', T.BO.intercept('nose-bk'), true);
  await settle();
  const cf = overlays(doc, 'mp-nl9-confirm-overlay')[0];
  ok('red between-orders popup is up', !!cf && cf.dataset.kind === 'between_orders');
  const bNose = T.ShipmentCache.allItems.find((t) => t.sku === 'NOSE-BK');
  eq('nothing counted to B yet', bNose.scanned, 0);
  const noBtn = cf && cf.querySelector('.mp-nl9-no');
  noBtn && noBtn.click();
  await settle();
  eq('"Extra item": still nothing counted to B', bNose.scanned, 0);
  ok('"Extra item": popup gone', overlays(doc, 'mp-nl9-confirm-overlay').length === 0);
  ok('after an answer the guard is off', !T.BO.active());

  // Held scans replayed by EP after the window -> counted normally.
  T.BO._reset(); T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('A101', 3, 'O085', [child(301, 'NOSE-BK', 1)]));
  T.BO.arm(); T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('B201', 4, 'O085', [child(401, 'NOSE-BK', 2)]));
  T.BO.noteLoaded();
  T.BO.armed.bAt = Date.now() - T.BO.WINDOW_MS - 1;
  eq('after the window a matching scan passes through', T.BO.intercept('nose-bk'), false);

  // "For the next order" -> counted to B.
  T.BO._reset(); T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('A102', 5, 'O085', [child(501, 'NOSE-BK', 1)]));
  T.BO.arm(); T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('B202', 6, 'O085', [child(601, 'NOSE-BK', 2)]));
  T.BO.noteLoaded();
  T.Session.phase = 'PACKING';
  T.Session.outboundContainer = { id: 77, container_no: 'AC9' };
  eq('two held scans: first taken over', T.BO.intercept('nose-bk'), true);
  eq('two held scans: second queued, not dropped', T.BO.intercept('nose-bk'), true);
  await settle();
  await sleep(450);   // CF ignores Yes for its first 400 ms
  let cf2 = overlays(doc, 'mp-nl9-confirm-overlay')[0];
  cf2 && cf2.querySelector('.mp-nl9-yes').click();
  await settle();
  const b2 = T.ShipmentCache.allItems[0];
  eq('"For the next order": counted to B', b2.scanned, 1);
  cf2 = overlays(doc, 'mp-nl9-confirm-overlay')[0];
  ok('the queued second scan gets its own question', !!cf2);
  cf2 && cf2.querySelector('.mp-nl9-no').click();
  await settle();
  eq('second answered "extra": B still at 1', b2.scanned, 1);
  T.Session.outboundContainer = null;
  T.BO._reset();

  console.log('\n7. LS: Last shipment survives a refresh');
  T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('321641', 7, 'O085', [child(701, 'NOSE-BK', 2), child(702, 'MOUTH-BK', 1)]));
  T.ShipmentCache.allItems.forEach((t) => { t.scanned = t.required; t.done = true; });
  T.Session.outboundContainer = { id: 88, container_no: 'AC000000972240' };
  T.LS.snapshot('scan');
  T.ShipmentCache.clear(); T.Session.outboundContainer = null;
  T.LS.fromJob({ shipNo: '321641', tracking: '34DKK650314601000931505', ms: 61000, box: 'AC000000972240' }, 'done');
  ({ T, sandbox, doc } = boot());   // reload
  const ls = T.LS.get();
  eq('shipment kept', ls && ls.shipNo, '321641');
  eq('lines kept', ls && ls.lines.map((l) => `${l.sku}x${l.packed}`), ['NOSE-BKx2', 'MOUTH-BKx1']);
  eq('box kept once', ls && ls.boxes.map((b) => b.no), ['AC000000972240']);
  eq('tracking patched in', ls && ls.tracking, '34DKK650314601000931505');
  eq('status done', ls && ls.status, 'done');
  const slot = doc.createElement('span'); doc.body.appendChild(slot);
  T.LS.attach(slot);
  const lsBtn = slot.querySelector('.mp-ls-btn');
  ok('footer button shows the shipment', !!lsBtn && /321641/.test(lsBtn.textContent));
  eq('footer number coloured for a 1', lsBtn && lsBtn.querySelector('.mp-ls-no').dataset.digitColour, 'orange');
  T.LS.open();
  ok('popover lists the lines', T.LS.isOpen && /NOSE-BK/.test(doc.body.querySelector('.mp-ls-pop').innerHTML));
  T.LS.close();

  console.log('\n8. MP: Mispick lock survives a refresh (MISPICK_ENABLED forced on)');
  const MP_ON = { MISPICK_ENABLED: true, SUPERVISOR_CONFIRM_ENABLED: true };
  ({ T, sandbox, doc } = boot(MP_ON));
  const route = {
    'job/job&expand=job_type&per-page=20': [{ id: 1868315, job_type_id: 76, created_at: 5, job_type: { name: 'Group 1 Cluster', job_class_id: 2 } },
      { id: 1869717, job_type_id: 126, created_at: 6, job_type: { name: 'Cluster - Packing', job_class_id: 4 } }],
    'job/job-instruction&job_id=1868315': [
      { id: 1, reference_number: '321648', quantity: 1, cluster_position_id: 20, item: { item_code: 'NOSE-BK', description: 'Nose' } },
      { id: 2, reference_number: '321648', quantity: 2, cluster_position_id: 20, item: { item_code: 'NOSE-BK', description: 'Nose' } },
      { id: 3, reference_number: '303938', quantity: 1, cluster_position_id: 3, item: { item_code: 'MOUTH-BK', description: 'Mouth' } }],
    'shipment/shipment-header&shipment_number=303938': [{ id: 859298, shipment_number: '303938' }],
    'shipment/shipment-container&shipment_header_id=859298': [{ id: 1, container_no: 'O012', to_container: null }, { id: 2, container_no: 'AC1', to_container: 1 }],
    'inventory/inventory&license_plate_no=O085': [{ item_id: 1, quantity: 4, item: { item_code: 'NOSE-BK' } }],
  };
  stubFetch(route);
  eq('groupPositions sums a position\'s SKUs and sorts by position',
    T.MP.groupPositions(route['job/job-instruction&job_id=1868315']).map((p) => `${p.pos}:${p.shipNo}:${p.items.map((i) => i.sku + 'x' + i.qty).join('+')}`),
    ['3:303938:MOUTH-BKx1', '20:321648:NOSE-BKx3']);
  eq('sourceTotes drops outbound boxes', T.MP.sourceTotes(route['shipment/shipment-container&shipment_header_id=859298']), ['O012']);
  T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('321648', 1001171, 'O085', [child(801, 'NOSE-BK', 3)]));
  T.Session.phase = 'PACKING';
  T.MP.tick();
  T.MP.open();
  eq('panel opens in packer mode', T.MP.mode, 'packer');
  // apiGet waits ~200 ms for an x-session-id the harness never has, per call.
  for (let i = 0; i < 60 && n('shipment/shipment-container&shipment_header_id=859298') === 0; i++) await sleep(50);
  ok('cart positions loaded from the pick job', n('job/job-instruction&job_id=1868315') === 1);
  ok('tote for another position resolved', n('shipment/shipment-container&shipment_header_id=859298') === 1);
  T.MP.callSupervisor();
  ok('locked', T.MP.locked && T.MP.mode === 'locked');
  ({ T, sandbox, doc } = boot(MP_ON));   // refresh
  ok('nothing on screen before the restore tick', !T.MP.isOpen);
  T.MP.tick();
  ok('after a refresh the lock is back', T.MP.isOpen && T.MP.mode === 'locked');
  eq('a wrong code does not unlock', await T.MP.tryCode('MPSUP-NOBODY-123456'), false);
  ok('... still locked', T.MP.locked && T.MP.mode === 'locked');
  eq('a short scan is not even hashed', await T.MP.supervisorFor('123'), null);
  ok('every SUPERVISOR_CODES entry is a sha256 hex', T.MP.SUPERVISOR_CODES.length > 0 && T.MP.SUPERVISOR_CODES.every((s) => /^[0-9a-f]{64}$/.test(s.sha256) && s.name));
  const want = nodeCrypto.createHash('sha256').update('MPSUP-TEST-ABC123').digest('hex');
  eq('sha256 is upper-cased and trimmed like the barcode', await T.MP.sha256('  mpsup-test-abc123 '), want);
  T.MP.unlockAs('Test Supervisor');
  ok('after a valid code: review screen, still locked until an outcome', T.MP.mode === 'review' && T.MP.locked);
  ({ T, sandbox, doc } = boot(MP_ON));   // refresh during the review
  T.MP.tick();
  eq('a refresh during review comes back to the review', T.MP.mode, 'review');
  stubFetch({});
  T.MP.outcome('false');
  ok('False error: unlocked and closed', !T.MP.locked && !T.MP.isOpen);
  const pk = JSON.parse(sharedLocal.getItem('mp_packed_orders') || '[]');
  ok('outcome recorded on the packed-orders row', pk.some((row) => row.shipNo === '321648' && /false error/.test(row.mispick || '')));

  console.log('\n9. Shipped flags are off (5.3.1)');
  ok('SHOW_DIGIT_LEGEND is false in the script', /const SHOW_DIGIT_LEGEND\s*=\s*false/.test(src));
  ok('MISPICK_ENABLED is false in the script', /const MISPICK_ENABLED\s*=\s*false/.test(src));
  // Legend off: no slot, no Colours toggle. The digit colouring itself stays.
  ({ T, sandbox, doc } = boot());
  c7Page(doc); T.buildUI();
  await sleep(30);
  ok('legend off: no colour slot in the footer', !doc.getElementById('mp-dc-slot'));
  ok('legend off: no Colours toggle', !doc.querySelector('.mp-dc-btn'));
  ok('legend off: Last shipment slot still there', !!doc.getElementById('mp-ls-slot'));
  eq('legend off: last-digit colour still worked out', T.DC.colourFor('321641'), 'orange');
  ({ T, sandbox, doc } = boot({ SHOW_DIGIT_LEGEND: true }));
  c7Page(doc); T.buildUI();
  await sleep(30);
  ok('legend on (flag flipped): Colours toggle comes back', !!doc.querySelector('.mp-dc-btn'));
  // Mispick off: a lock left in storage must not lock the desk; no Tools entry.
  const staleLock = () => JSON.stringify({ shipNo: '321648', tote: 'O085', at: Date.now(), lines: [] });
  sharedLocal.setItem('mp_mispick_lock_v1', staleLock());
  ({ T, sandbox, doc } = boot());
  ok('mispick off: stale lock cleared on boot', sharedLocal.getItem('mp_mispick_lock_v1') === null);
  ok('mispick off: desk not locked', !T.MP.locked);
  c7Page(doc); T.buildUI();
  T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('321648', 1001171, 'O085', [child(801, 'NOSE-BK', 3)]));
  T.Session.phase = 'PACKING';
  sharedLocal.setItem('mp_mispick_lock_v1', staleLock());
  T.MP.tick();
  ok('mispick off: a lock that turns up later is dropped, no overlay', !T.MP.isOpen && sharedLocal.getItem('mp_mispick_lock_v1') === null);
  ok('mispick off: no Mispick entry in Tools', !doc.querySelector('.mp-tool-mispick'));
  T.MP.open();
  ok('mispick off: open() does nothing', !T.MP.isOpen);
  ({ T, sandbox, doc } = boot(MP_ON));
  c7Page(doc); T.buildUI();
  T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('321648', 1001171, 'O085', [child(801, 'NOSE-BK', 3)]));
  T.Session.phase = 'PACKING';
  T.MP.tick();
  ok('mispick on (flag flipped): Tools entry comes back', !!doc.querySelector('.mp-tool-mispick'));

  // Supervisor confirmation off (Mispick forced on): no lock, no code, straight to the outcome.
  ok('SUPERVISOR_CONFIRM_ENABLED is false in the script', /const SUPERVISOR_CONFIRM_ENABLED\s*=\s*false/.test(src));
  const SUP_OFF = { MISPICK_ENABLED: true };
  sharedLocal.setItem('mp_mispick_lock_v1', staleLock());
  ({ T, sandbox, doc } = boot(SUP_OFF));
  ok('supervisor off: stale lock cleared on boot', sharedLocal.getItem('mp_mispick_lock_v1') === null && !T.MP.locked);
  c7Page(doc); T.buildUI();
  stubFetch({});
  T.ShipmentCache.clear();
  T.ShipmentCache.loadFromGPC(gpc('321648', 1001171, 'O085', [child(801, 'NOSE-BK', 3)]));
  T.Session.phase = 'PACKING';
  T.MP.tick();
  T.MP.open();
  eq('supervisor off: Mispick still opens', T.MP.mode, 'packer');
  const callBtn = doc.querySelector('.mp-mis-call');
  ok('supervisor off: button says Report mispick, not Call a supervisor', !!callBtn && /Report mispick/.test(callBtn.textContent));
  T.MP.callSupervisor();
  eq('supervisor off: straight to the outcome screen', T.MP.mode, 'review');
  ok('supervisor off: desk not locked, nothing stored', !T.MP.locked && sharedLocal.getItem('mp_mispick_lock_v1') === null);
  T.MP.tick();
  eq('supervisor off: tick leaves the review alone', T.MP.mode, 'review');
  T.MP.outcome('false');
  ok('supervisor off: outcome closes it', !T.MP.isOpen && !T.MP.locked);
  const pk2 = JSON.parse(sharedLocal.getItem('mp_packed_orders') || '[]');
  ok('supervisor off: row says no supervisor scan', pk2.some((row) => row.shipNo === '321648' && /no supervisor scan/.test(row.mispick || '')));

  console.log('\n' + (fail === 0 ? 'ALL ' + pass + ' CHECKS PASSED' : pass + ' passed, ' + fail + ' FAILED'));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.log('HARNESS CRASH: ' + (e && e.stack || e)); process.exit(1); });
