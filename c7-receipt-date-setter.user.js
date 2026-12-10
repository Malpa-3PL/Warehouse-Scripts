// ==UserScript==
// @name         C7 Receipt Date Setter
// @namespace    https://malpa.canary7.com
// @version      1.6.0
// @description  Adds a handheld-friendly Set Date button to Canary7 Receiving, sets receipt header source_state to today's date, has the Malpa server open a Zendesk ticket and stores the ticket number in source_city.
// @author       Malpa 3PL
// @homepageURL  https://github.com/Malpa-3PL/Warehouse-Scripts
// @supportURL   https://github.com/Malpa-3PL/Warehouse-Scripts/issues
// @updateURL    https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/c7-receipt-date-setter.user.js
// @downloadURL  https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/c7-receipt-date-setter.user.js
// @match        https://*.canary7.com/*
// @grant        GM_xmlhttpRequest
// @connect      192.168.1.27
// @run-at       document-idle
// ==/UserScript==

/* =============================================================================
 * c7-receipt-date-setter.user.js  -  v1.6.0
 *
 * v1.6.0  -  NO RETOOL. Retool was turned off (Dec 2026) and every Set Date
 * failed with Retool's 403 "You have reached your workflow usage limit". The
 * two Retool workflows ("zd Requester", "zd Ticket create") are now one call
 * to canary7-proxy on the VM: POST /receiptdate/ticket
 * (proxy/receiptdate_route.py). The server checks your Canary7 session, reads
 * the receipt itself, finds the client's Zendesk contact (zd_company_requester,
 * card 1163, as Suspense and Receival Log do) and opens the ticket as
 * Inventory Management. It refuses a receipt that already has a ticket and
 * gives back the same ticket on a retry, so a second tap never opens a second
 * ticket. No keys in this file. The receipt update itself is unchanged.
 * Also: the receipt must match the scanned number exactly (no more falling
 * back to the first search row), and the done toast no longer says
 * "ZD #Ticket #...".
 * ========================================================================== */

(function () {
  'use strict';

  const VERSION = '1.6.0';
  const PREFIX = 'c7-rds';
  const API_BASE = 'https://stgauth.canary7.com/index.php?r=';
  const WAREHOUSE_ID = 10;

  // canary7-proxy on the VM (warehouse network only). Opens the Zendesk ticket.
  const PROXY = 'http://192.168.1.27:8790';

  const State = {
    busy: false,
    observer: null,
    ensureTimer: null,
    routeTimer: null,
    lastReceiptNum: null,
  };

  function log(...args) {
    console.log('[C7ReceiptDateSetter]', ...args);
  }

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  // -----------------------------
  // AUTH / SESSION
  // -----------------------------

  function getToken() {
    for (const key of ['access_token', 'token', 'id_token', 'auth_token']) {
      const v = localStorage.getItem(key) || sessionStorage.getItem(key);

      if (v && v.length > 20) {
        return v;
      }
    }

    return null;
  }

  let _sessionId = null;

  function captureSessionId() {
    if (_sessionId) return;

    for (const store of [localStorage, sessionStorage]) {
      try {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i);
          const val = store.getItem(key);

          if (
            key &&
            /session|shift/i.test(key) &&
            val &&
            /^\d+$/.test(val.trim())
          ) {
            _sessionId = val.trim();
            return;
          }
        }
      } catch (_) {}
    }

    // Patch XHR to capture session ID dynamically
    if (!window._c7RdsXHRPatched) {
      window._c7RdsXHRPatched = true;

      const origSet = XMLHttpRequest.prototype.setRequestHeader;

      XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        if (
          String(name).toLowerCase() === 'x-session-id' &&
          value &&
          !_sessionId
        ) {
          _sessionId = String(value);
          log('Captured x-session-id:', _sessionId);
        }

        return origSet.call(this, name, value);
      };
    }
  }

  function mkHeaders() {
    captureSessionId();

    const token = getToken();

    if (!token) {
      throw new Error('Auth token not found.');
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
      'x-warehouse-id': String(WAREHOUSE_ID),
    };

    if (_sessionId) {
      headers['x-session-id'] = _sessionId;
    }

    return headers;
  }

  // -----------------------------
  // API (Canary7 — uses page fetch, no CORS issue)
  // -----------------------------

  async function safeJson(res) {
    const text = await res.text();

    if (!text) return null;

    try {
      return JSON.parse(text);
    } catch (_) {
      return { message: text.slice(0, 300) };
    }
  }

  async function apiGet(path) {
    const res = await fetch(API_BASE + path, {
      method: 'GET',
      headers: mkHeaders(),
    });

    const body = await safeJson(res);

    if (!res.ok) {
      throw new Error(body?.message || `GET failed (${res.status})`);
    }

    return body;
  }

  async function apiPut(path, data) {
    const res = await fetch(API_BASE + path, {
      method: 'PUT',
      headers: mkHeaders(),
      body: JSON.stringify(data),
    });

    const body = await safeJson(res);

    if (!res.ok) {
      throw new Error(body?.message || `PUT failed (${res.status})`);
    }

    return body;
  }

  // -----------------------------
  // MALPA SERVER (canary7-proxy on the VM) — GM XHR, so no CORS
  // -----------------------------

  function serverError(res) {
    let body = null;

    try {
      body = JSON.parse(res.responseText);
    } catch (_) {}

    if (res.status === 503 && body && body.not_configured) {
      return `the Malpa server is not set up for this yet (${body.not_configured}) - tell the office`;
    }

    const said = (body && (body.error || body.message)) ||
      String(res.responseText || '').slice(0, 200);

    return `the Malpa server answered ${res.status}${said ? ': ' + said : ''}`;
  }

  function serverPost(path, payload) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('GM_xmlhttpRequest is unavailable - check the @grant line and that Tampermonkey allowed the script.'));
        return;
      }

      const token = getToken();

      if (!token) {
        reject(new Error('not signed in to Canary7 in this browser - sign in, then try again'));
        return;
      }

      GM_xmlhttpRequest({
        method: 'POST',
        url: PROXY + path,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'x-warehouse-id': String(WAREHOUSE_ID),
        },
        data: JSON.stringify(payload),
        responseType: 'text',
        timeout: 45000,
        onload(res) {
          let body = null;

          try {
            body = JSON.parse(res.responseText);
          } catch (_) {}

          if (res.status < 200 || res.status >= 300) {
            const err = new Error(serverError(res));
            err.status = res.status;
            err.body = body;
            reject(err);
            return;
          }

          if (!body) {
            reject(new Error('the Malpa server sent a reply that could not be read'));
            return;
          }

          resolve(body);
        },
        onerror() {
          reject(new Error('the Malpa server could not be reached (are you on the warehouse network?)'));
        },
        ontimeout() {
          reject(new Error('the Malpa server did not answer in time - check Source City before trying again'));
        },
      });
    });
  }

  // -----------------------------
  // HELPERS
  // -----------------------------

  function todayIso() {
    const d = new Date();

    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');

    return `${day}/${m}/${y}`;
  }

  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);

    for (const [k, v] of Object.entries(props)) {
      if (k === 'cls') {
        el.className = v;
      } else if (k === 'style') {
        el.style.cssText = v;
      } else if (k.startsWith('on')) {
        el.addEventListener(k.slice(2), v);
      } else {
        el.setAttribute(k, v);
      }
    }

    for (const kid of kids) {
      if (typeof kid === 'string') {
        el.append(document.createTextNode(kid));
      } else if (kid) {
        el.append(kid);
      }
    }

    return el;
  }

  // -----------------------------
  // UI
  // -----------------------------

  function injectCss() {
    if (document.getElementById(`${PREFIX}-style`)) return;

    const style = h('style', { id: `${PREFIX}-style` });

    style.textContent = `
      .${PREFIX}-header-wrap {
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 8px !important;
        width: 100% !important;
      }

      .${PREFIX}-btn {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        gap: 5px !important;
        margin-left: auto !important;
        white-space: nowrap !important;
        touch-action: manipulation !important;
      }

      .${PREFIX}-btn[disabled] {
        cursor: not-allowed !important;
        opacity: .7 !important;
      }

      .${PREFIX}-toast {
        position: fixed !important;
        z-index: 2147483647 !important;
        left: 50% !important;
        bottom: 18px !important;
        transform: translateX(-50%) !important;
        max-width: calc(100vw - 24px) !important;
        padding: 10px 14px !important;
        border-radius: 6px !important;
        color: #fff !important;
        font-size: 14px !important;
        font-weight: 600 !important;
        box-shadow: 0 4px 14px rgba(0,0,0,.22) !important;
      }

      .${PREFIX}-toast.ok {
        background: #28a745 !important;
      }

      .${PREFIX}-toast.err {
        background: #dc3545 !important;
      }

      .${PREFIX}-toast.info {
        background: #007bff !important;
      }
    `;

    document.head.append(style);
  }

  function toast(msg, type = 'info') {
    document
      .querySelectorAll(`.${PREFIX}-toast`)
      .forEach(el => el.remove());

    const el = h(
      'div',
      { cls: `${PREFIX}-toast ${type}` },
      msg
    );

    document.body.append(el);

    setTimeout(() => {
      el.remove();
    }, type === 'err' ? 5000 : 2500);
  }

  // -----------------------------
  // RECEIPT DETECTION
  // -----------------------------

  async function waitForReceiptNum(timeout = 8000) {
    const start = Date.now();

    while (Date.now() - start < timeout) {
      const selectors = [
        'input[formcontrolname="receipt_id"]',
        '#inputSuccess2',
        'input[placeholder*="Receipt"]',
      ];

      for (const selector of selectors) {
        const input = document.querySelector(selector);

        if (!input) continue;

        const value = String(input.value || '')
          .trim()
          .toUpperCase();

        if (value) {
          return value;
        }
      }

      await sleep(250);
    }

    throw new Error('Receipt number field not ready.');
  }

  async function fetchReceipt(receiptNum) {
    const expand =
      'company,warehouse,country,openLines,totalLines,openContainers,receiving_status,itemImages,receipt_preference,receiptPreference,event_status';

    const fields =
      'id,trailing_status,leading_status,event_status_id,itemImages,receipt_num,order_number,company.company_code,warehouse.warehouse_code,receipt_date,source_id,source_address,source_city,source_state,source_zipcode,country.name,receiving_status.description,trailingStatus.description,totalLines,openLines,openContainers,event_status.description,receipt_preference.name,advice_number';

    const path =
      `receiving/receipt-header` +
      `&expand=${encodeURIComponent(expand)}` +
      `&per-page=10&page=1&sort=-receipt_date` +
      `&fields=${encodeURIComponent(fields)}` +
      `&close=1` +
      `&receipt_num=${encodeURIComponent(receiptNum)}`;

    const data = await apiGet(path);

    const rows = Array.isArray(data)
      ? data
      : (data?.items || []);

    // Exact match only: falling back to rows[0] could date (and ticket) another receipt.
    const receipt =
      rows.find(
        r =>
          String(r.receipt_num || '')
            .trim()
            .toUpperCase() === receiptNum
      ) || null;

    if (!receipt?.id) {
      throw new Error(`Receipt ${receiptNum} not found.`);
    }

    return receipt;
  }

  // -----------------------------
  // ZENDESK (opened by the Malpa server — see proxy/receiptdate_route.py)
  // -----------------------------

  /**
   * The server checks the Canary7 session, reads the receipt, finds the
   * client's Zendesk contact and opens the ticket. Reply: { ok, ticket_id, existing }.
   * 409 = the receipt already names a ticket in Source City.
   */
  async function createZendeskTicket(receiptNum, date) {
    log('Asking the Malpa server for a ticket — receipt:', receiptNum);

    const data = await serverPost('/receiptdate/ticket', {
      receipt_num: receiptNum,
      date,
    });

    log('/receiptdate/ticket response:', data);

    const ticketId = data && data.ticket_id;

    if (!ticketId) {
      throw new Error('the Malpa server did not send back a ticket number');
    }

    return { label: `Ticket #${ticketId}`, existing: !!data.existing };
  }

  // -----------------------------
  // DOM
  // -----------------------------

  function findReceivingHeader() {
    const headers = [
      ...document.querySelectorAll('.card-header'),
    ];

    return (
      headers.find(header => {
        const strong = header.querySelector('strong');

        return (
          strong &&
          /^Receiving$/i.test(
            strong.textContent.trim()
          )
        );
      }) || null
    );
  }

  function ensureButton() {
    injectCss();

    // Prevent duplicates globally
    if (document.getElementById(`${PREFIX}-btn`)) {
      return;
    }

    const header = findReceivingHeader();

    if (!header || !header.isConnected) {
      return;
    }

    const strong = header.querySelector('strong');

    let wrap = header.querySelector(
      `.${PREFIX}-header-wrap`
    );

    if (!wrap) {
      wrap = h('div', {
        cls: `${PREFIX}-header-wrap`,
      });

      if (strong) {
        wrap.append(strong);
      }

      while (header.firstChild) {
        const child = header.firstChild;

        if (child !== wrap && child !== strong) {
          wrap.append(child);
        } else {
          header.removeChild(child);
        }
      }

      if (!wrap.contains(strong) && strong) {
        wrap.prepend(strong);
      }

      if (!header.isConnected) {
        return;
      }

      header.append(wrap);
    }

    const btn = h(
      'button',
      {
        id: `${PREFIX}-btn`,
        cls:
          `btn btn-sm btn-primary btn-apply ng-star-inserted ` +
          `${PREFIX}-btn`,
        type: 'button',
        title: 'Set receipt date and create Zendesk ticket',
        onclick: onSetDate,
      },
      h('i', { cls: 'fa fa-calendar' }),
      ' Set Date'
    );

    wrap.append(btn);
  }

  // -----------------------------
  // UPDATE PAYLOAD
  // -----------------------------

  function buildUpdatePayload(receipt, sourceState, sourceCity) {
    const payload = {
      ...receipt,
      source_state: sourceState,
      source_city: sourceCity,
    };

    delete payload.leadingStatus;
    delete payload.trailingStatus;
    delete payload.company;
    delete payload.warehouse;
    delete payload.receiptDetails;
    delete payload.receipt_preference;

    return payload;
  }

  // -----------------------------
  // MAIN ACTION
  // -----------------------------

  async function onSetDate() {
    if (State.busy) {
      log('Already processing...');
      return;
    }

    const btn = document.getElementById(`${PREFIX}-btn`);

    State.busy = true;

    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<i class="fa fa-spinner fa-spin"></i> Setting…';
    }

    try {
      // --- Step 1: Detect receipt & fetch from API ---
      toast('Loading receipt...', 'info');

      const receiptNum = await waitForReceiptNum();

      log('Receipt detected:', receiptNum);

      const receipt = await fetchReceipt(receiptNum);

      if (!receipt?.id) {
        throw new Error('No active receipt found.');
      }

      // --- Check source_city from API response before proceeding ---
      const existingCity = String(receipt.source_city || '').trim();

      if (/ticket/i.test(existingCity)) {
        toast(`Already has ticket: ${existingCity}`, 'err');
        log('Aborted — source_city already contains ticket:', existingCity);
        return;
      }

      const date = todayIso();

      // --- Step 2: Zendesk ticket, opened by the Malpa server ---
      toast('Creating Zendesk ticket...', 'info');

      if (btn) {
        btn.innerHTML = '<i class="fa fa-spinner fa-spin"></i> Creating Ticket…';
      }

      let ticket;

      try {
        ticket = await createZendeskTicket(receiptNum, date);
      } catch (e) {
        if (e.status === 409 && e.body && e.body.ticket_id) {
          // Source City changed since we read it: someone else already did this receipt.
          toast(`Already has ticket: Ticket #${e.body.ticket_id}`, 'err');
          log('Aborted — server says receipt already has ticket', e.body.ticket_id);
          return;
        }

        throw e;
      }

      const ticketId = ticket.label;

      log(ticket.existing ? 'Reusing ticket already opened for this receipt:' : 'Zendesk ticket created:', ticketId);

      // --- Step 3: PUT receipt — source_state = date, source_city = ticket ID ---
      toast('Updating receipt...', 'info');

      if (btn) {
        btn.innerHTML = '<i class="fa fa-spinner fa-spin"></i> Updating…';
      }

      const payload = buildUpdatePayload(receipt, date, ticketId);

      log('Updating receipt:', receipt.id, 'ticket:', ticketId);

      const updated = await apiPut(
        `receiving/receipt-header/update&id=${encodeURIComponent(receipt.id)}`,
        payload
      );

      State.lastReceiptNum = receiptNum;

      toast(
        `Receipt ${receiptNum} updated — ${date} — ${ticketId}`,
        'ok'
      );

      log(
        `Updated ${receiptNum}: source_state=${date}, source_city=${ticketId}`,
        updated
      );
    } catch (err) {
      console.error('[C7ReceiptDateSetter]', err);

      toast(`Set Date failed: ${err.message}`, 'err');
    } finally {
      State.busy = false;

      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.innerHTML = '<i class="fa fa-calendar"></i> Set Date';
      }
    }
  }

  // -----------------------------
  // BOOT
  // -----------------------------

  function setupObserver() {
    if (State.observer) {
      State.observer.disconnect();
    }

    State.observer = new MutationObserver(() => {
      clearTimeout(State.ensureTimer);

      State.ensureTimer = setTimeout(() => {
        ensureButton();
      }, 300);
    });

    State.observer.observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  function monitorRoutes() {
    let lastHref = location.href;

    State.routeTimer = setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;

        log('Route changed:', lastHref);

        setTimeout(() => {
          ensureButton();
        }, 800);
      }
    }, 500);
  }

  function boot() {
    log('Booting C7 Receipt Date Setter v' + VERSION);

    captureSessionId();

    injectCss();

    setTimeout(() => {
      ensureButton();
    }, 1000);

    setupObserver();

    monitorRoutes();
  }

  // -----------------------------
  // START
  // -----------------------------

  if (document.body) {
    boot();
  } else {
    window.addEventListener(
      'DOMContentLoaded',
      boot,
      { once: true }
    );
  }
})();
