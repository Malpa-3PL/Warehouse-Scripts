/* Offline test harness for a Canary7 userscript.
 *
 * Runs the REAL script source in a stubbed DOM under node - no browser, no jsdom
 * (jsdom hangs in some sandboxes). Assert pure logic and DOM wiring against API
 * payloads captured from live probing, so a regression is caught before the
 * fleet auto-updates.
 *
 * Usage:  node malpa-receivallog.test.js
 *
 * The script must expose its internals for testing, e.g.:
 *     window.__malpaThing = { VERSION, State, open, close, groupRows, validateRow, ... };
 */
const fs = require('fs');
const vm = require('vm');

const SCRIPT = __dirname + '/malpa-receivallog.user.js';
const GLOBAL = '__malpaReceivalLog';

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

/* Every GM_xmlhttpRequest the script makes, answered by sandbox._gmReply(options). */
sandbox._gm = [];
sandbox._gmReply = () => ({ status: 200, responseText: '{}' });
sandbox.GM_xmlhttpRequest = (o) => {
  sandbox._gm.push(o);
  const r = sandbox._gmReply(o);
  Promise.resolve().then(() => (r === 'network' ? o.onerror() : o.onload(r)));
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

/* ------------------------------------------------------------------- 1.10.0: the Malpa server */
const reply = (status, body) => ({ status, responseText: typeof body === 'string' ? body : JSON.stringify(body) });

(async () => {
  console.log('malpa-receivallog ' + T.version);
  eq('version', T.version, '1.11.0');
  ok('no Retool or Metabase key in the source', !/retool_wk_|mb_[A-Za-z0-9/+]{10}|X-Workflow-Api-Key|X-API-Key/.test(src));
  const connects = (src.match(/@connect\s+(\S+)/g) || []).map((l) => l.split(/\s+/)[1]);
  eq('connects only to the VM and the two internal sites', connects, [
    '192.168.1.27',
    'wms-internalsoft-com.jordan-4c9.workers.dev',
    'wms-internalsoft-com-staging.jordan-4c9.workers.dev',
  ]);

  // list: posted to /receivallog with the operator's own bearer
  sandbox._gm.length = 0;
  sandbox._gmReply = () => reply(200, { billed: [{ r: 'REC-1', c: 'Ecoy' }], logged: [{ r: 'REC-1', c: 'Ecoy' }, { r: 'REC-2', c: 'Ecoy' }] });
  T.State.loading = false;
  await T.loadBilled('test');
  const call = sandbox._gm[sandbox._gm.length - 1];
  eq('list goes to the VM', call && call.url, 'http://192.168.1.27:8790/receivallog');
  eq('list is a POST of mode list', call && [call.method, JSON.parse(call.data).mode], ['POST', 'list']);
  ok('bearer is the Canary7 token', call && /^Bearer ey/.test(call.headers.Authorization));
  eq('logged and billed read', [T.State.logged && T.State.logged.size, T.State.billed && T.State.billed.size], [2, 1]);

  // a 401 says to sign in again, and is shown, not swallowed
  sandbox._gmReply = () => reply(401, { ok: false, error: 'Canary7 session not recognised' });
  T.State.loading = false;
  await T.loadBilled('test 401');
  ok('401 names the Canary7 session', /sign in to Canary7/.test(T.State.statusError || ''), T.State.statusError);

  // a server not set up yet names what is missing
  sandbox._gmReply = () => reply(503, { ok: false, not_configured: 'RECEIVALLOG_DSN_FILE' });
  T.State.loading = false;
  await T.loadBilled('test 503');
  ok('503 names the missing setting', /RECEIVALLOG_DSN_FILE/.test(T.State.statusError || ''), T.State.statusError);

  // off the network
  sandbox._gmReply = () => 'network';
  let netErr = null;
  try { await T.serverCall({ mode: 'get', receipt_num: 'REC-1' }); } catch (e) { netErr = e.message; }
  ok('network failure says where', /could not be reached/.test(netErr || ''), netErr);

  // the rate card comes from the VM in card 824's shape
  sandbox._gm.length = 0;
  sandbox._gmReply = () => reply(200, { data: { cols: [{ name: 'company_code' }, { name: 'pallet_receival' }], rows: [['Ecoy', 12], ['Bprimal', null]] } });
  const rates = await T.fetchRates();
  eq('rate card from /receivallog/ratecard', [sandbox._gm[0].method, sandbox._gm[0].url], ['GET', 'http://192.168.1.27:8790/receivallog/ratecard']);
  eq('rate card read by name', [rates.ECOY.pallet_receival, rates.BPRIMAL.pallet_receival], [12, null]);

  // no Canary7 token: nothing is sent
  sandbox._gm.length = 0;
  const saved = sandbox.localStorage.getItem('access_token');
  sandbox.localStorage.setItem('access_token', '');
  let noTok = null;
  try { await T.serverCall({ mode: 'list' }); } catch (e) { noTok = e.message; }
  sandbox.localStorage.setItem('access_token', saved);
  ok('without a Canary7 token nothing is sent', sandbox._gm.length === 0 && /not signed in/.test(noTok || ''), noTok);

  /* ------------------------------------------------------------------- 1.11.0: soft allocation */
  const REC = { receipt_num: 'BPRIMAL-VIVO', company_code: 'Bprimal' };

  sandbox._gm.length = 0;
  sandbox._gmReply = () => reply(202, { ok: true, queued: true, already: false, items: 7,
    message: 'Soft allocation queued on the site for the 7 items received on BPRIMAL-VIVO, oldest orders first.' });
  const alloc = await T.allocateReceipt(REC);
  const ac = sandbox._gm[0];
  eq('allocate goes to the production site', ac && [ac.method, ac.url],
    ['POST', 'https://wms-internalsoft-com.jordan-4c9.workers.dev/api/receivals/allocate']);
  ok('allocate carries the Canary7 bearer', ac && /^Bearer ey/.test(ac.headers.Authorization));
  eq('allocate names the receipt, client and warehouse', ac && JSON.parse(ac.data),
    { receiptNum: 'BPRIMAL-VIVO', companyCode: 'Bprimal', warehouseId: 10 });
  eq('allocate hands back the site\'s answer', alloc.items, 7);

  // the site's refusal is the operator's sentence
  sandbox._gmReply = () => reply(403, { ok: false, message: 'You don’t have “Soft allocate a receipt’s items from the receival log” in this warehouse.' });
  let refused = null;
  try { await T.allocateReceipt(REC); } catch (e) { refused = e.message; }
  ok('a refusal reads as the site wrote it', /Soft allocate a receipt/.test(refused || ''), refused);

  sandbox._gmReply = () => 'network';
  let offline = null;
  try { await T.allocateReceipt(REC); } catch (e) { offline = e.message; }
  ok('off the network says so', /could not be reached/.test(offline || ''), offline);

  // only the two known sites, whatever is in storage
  sandbox.localStorage.setItem('malpa.receivallog.site', 'staging');
  eq('staging switch', T.siteBase(), 'https://wms-internalsoft-com-staging.jordan-4c9.workers.dev');
  sandbox.localStorage.setItem('malpa.receivallog.site', 'https://evil.example');
  eq('any other value is production', T.siteBase(), 'https://wms-internalsoft-com.jordan-4c9.workers.dev');
  sandbox.localStorage.setItem('malpa.receivallog.site', '');

  // no Canary7 token: nothing is sent
  sandbox._gm.length = 0;
  sandbox.localStorage.setItem('access_token', '');
  let noTok2 = null;
  try { await T.allocateReceipt(REC); } catch (e) { noTok2 = e.message; }
  sandbox.localStorage.setItem('access_token', saved);
  ok('allocate without a Canary7 token sends nothing', sandbox._gm.length === 0 && /not signed in/.test(noTok2 || ''), noTok2);

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
