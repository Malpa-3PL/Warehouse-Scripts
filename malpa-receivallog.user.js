// ==UserScript==
// @name         Malpa Receival Log
// @namespace    https://malpa.canary7.com
// @version      1.11.0
// @description  Adds a Billed column to the Canary7 Receipt Enquiry grid; opens the receival log form and saves it to the Malpa server
// @author       Malpa 3PL
// @homepageURL  https://github.com/Malpa-3PL/Warehouse-Scripts
// @supportURL   https://github.com/Malpa-3PL/Warehouse-Scripts/issues
// @updateURL    https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-receivallog.user.js
// @downloadURL  https://raw.githubusercontent.com/Malpa-3PL/Warehouse-Scripts/main/malpa-receivallog.user.js
// @match        https://*.canary7.com/*
// @grant        GM_xmlhttpRequest
// @connect      192.168.1.27
// @connect      wms-internalsoft-com.jordan-4c9.workers.dev
// @connect      wms-internalsoft-com-staging.jordan-4c9.workers.dev
// @run-at       document-idle
// ==/UserScript==

/* =============================================================================
 * malpa-receivallog.user.js  -  v1.11.0
 *
 * WHAT IT DOES
 *   Receipt Enquiry (sidebar > RECEIVING > Receipt Enquiry, which opens as a
 *   workbench tab at #/workbench) gets a "Billed" column at the START of every
 *   result row. Empty box -> click opens the receival log form. Ticked -> click
 *   opens the saved record for editing. Save sends it to the Malpa server
 *   (canary7-proxy /receivallog, proxy/receivallog_route.py), which writes
 *   Supabase receivals.receival_log - what the office bills from.
 *
 * ---------------------------------------------------------------------------
 * v1.11.0  -  SUBMIT ZDT ALSO SOFT ALLOCATES THE RECEIPT'S STOCK.
 *
 * The ticket tells the client "all stock ... is now available and ready to be
 * allocated to orders", and the house rule is to run soft allocation after a
 * receipt is finalised. Nothing did it since the log left Retool. Now, once the
 * ticket has gone, the form asks the internal site to soft allocate every order
 * of that client with any item received on this receipt (POST
 * /api/receivals/allocate on wms-internalsoft-com). The site runs it in the
 * background, oldest orders first; Tools > Soft Allocation there shows it.
 *
 *   - It goes with your own Canary7 session, like everything else here. The
 *     site checks it with Canary7 and its staff rule; no site role is needed.
 *     What your login may do is Canary7's call: the run uses it.
 *   - A refusal or a network fault never touches the ticket or the log: the
 *     message under the form says what happened and to run it from Tools.
 *   - Pressing Submit ZDT again while that receipt's run is still queued does
 *     not queue a second one.
 *   - Testing: localStorage 'malpa.receivallog.site' = 'staging' sends it to
 *     the staging site instead. Only those two sites can ever be chosen.
 * ---------------------------------------------------------------------------
 * v1.10.0  -  SAVED TO THE MALPA SERVER, NOT RETOOL. NOTHING SECRET IN HERE.
 *
 * Every call that went to the Retool workflow (list / get / save / ticket) and
 * the rate card that came from Metabase card 824 now go to canary7-proxy on the
 * VM (http://192.168.1.27:8790, /receivallog and /receivallog/ratecard), the way
 * malpa-cyclecount does. Same modes, same replies: the form did not change.
 *
 *   - The logs live in Supabase (receivals.receival_log), which the office's
 *     Billing > Receivals page on wms.internalsoft.com reads and bills from.
 *     Retool no longer holds them.
 *   - 1.9.3 carried a Retool workflow key and a Metabase API key in its source.
 *     This repo is public, so both are gone: they live on the VM.
 *   - The server knows who you are from your own Canary7 session (the same
 *     token the Canary7 tab uses), so a save is recorded against the name
 *     Canary7 has for you. Signed out of Canary7 = nothing saves, and it says so.
 *   - Changing a log the office has already approved or billed is still allowed;
 *     the office sees it come back to them (Review, or Disputed once billed).
 *   - The VM is on the warehouse network: off-site, the column shows '?' and
 *     the form says the server could not be reached.
 * ---------------------------------------------------------------------------
 * v1.4.2  -  A MALFORMED REPLY IS A FAILURE, NOT AN EMPTY ANSWER.
 *
 * THE BUG THIS FIXES, because it is worth writing down. Retool returns data to
 * the caller ONLY through a Response block - a plain code block at the end of a
 * workflow does not become the webhook's reply. The workflow shipped with a
 * code block, so the SQL ran and every save landed perfectly, but the webhook
 * answered with its own run payload. refreshStatus() read `out.billed` as
 * undefined, fell back to an empty list, and marked every receipt "not billed".
 * A receipt with a row in the database showed an empty box, and nothing
 * anywhere said why.
 *
 * The fallback is gone. A status reply without a `billed` ARRAY now throws, and
 * a get reply with no `record` key says so in the dialog - both naming the
 * missing Response block, because that is the cause every time.
 * ---------------------------------------------------------------------------
 *
 * v1.4.1  -  A FAILED STATUS LOOKUP IS NO LONGER SILENT.
 *
 * If the Retool webhook cannot be reached - not configured, not deployed, a bad
 * key, a network fault - refreshStatus() used to warn to the console and return.
 * Nothing was cached, so every box stayed faintly empty, which looks EXACTLY
 * like "the database says this receipt is not billed yet". The one state the
 * column must never confuse with "not billed" is "I could not find out".
 *
 * Unknown now paints an amber '?' with the reason in its tooltip, and the column
 * header reads "Billed ?" while the lookup is failing. The form still opens and
 * submitting still works - not knowing the status does not stop anyone billing.
 * ---------------------------------------------------------------------------
 *
 * v1.4.0  -  "Container type and unpack type" was one free-text box. It is now
 * TWO SELECTS, and two columns:
 *     container_type -> 40FT Container | 20FT Container
 *     unpack_type    -> Palletised | Loose
 * Two columns rather than one combined string, because "how many 40ft containers
 * did we unpack loose last month" is the question this data exists to answer,
 * and that is a group-by, not a LIKE.
 *
 * A saved value that is no longer on either list is ADDED BACK as an option
 * when the record is opened, rather than resetting the field to blank and being
 * lost on the next save - the same rule the disclosure blocks follow. The
 * extra-work dropdown now shares that builder, so it gains the behaviour too.
 * ---------------------------------------------------------------------------
 *
 * v1.3.0  -  ONE NEW COLUMN IN THE DATA CONTRACT (receivers, total_minutes),
 * five fixes, and a performance bug that was the real cause of the lag.
 *
 *   1. MANY RECEIVERS, EACH WITH THEIR OWN HOURS. Times is now a repeater:
 *      person, start, finish, and that person's own duration, with the section
 *      header carrying the ACCUMULATED total across every row. Two people on a
 *      container for two hours each is 4h of labour, and that is what bills.
 *      Receiver has therefore LEFT Details - a single receiver field beside a
 *      list of receivers would be two answers to one question.
 *      The record gains `receivers` (an array of {user_id, name, start_time,
 *      finish_time, minutes}) and `total_minutes`. The old single-value columns
 *      are still written - receiver_name / receiver_user_id from the first row,
 *      start_time from the earliest, finish_time from the latest - so every
 *      query already written against this table keeps working.
 *
 *   2. THE DATETIME PICKER IS GONE. <input type="datetime-local"> makes an
 *      operator tab through a date they already entered at the top of the form
 *      just to type a finish time. Each row now takes a plain <input type=
 *      "time"> and the instants are built against the log date.
 *
 *   3. THE LAG AFTER CLICKING YES WAS NOT THE ANIMATION - IT WAS A FULL GRID
 *      RESCAN PER CLICK. appRoot() falls back to document.body when C7's own
 *      shell element is not matched, and the dialog is appended to document.body,
 *      so every mutation the FORM made - every reveal, every keystroke - woke
 *      the MutationObserver and ran watch() over every ag-grid on the page.
 *      The observer now ignores mutations inside our own subtree, and skips
 *      entirely while the dialog is open. The reveal animation went too: the
 *      answer to "this felt slow" is never a transition.
 *
 *   4. THE SEGMENTED CONTROL DREW TWO RINGS. Clicking Yes left the focus
 *      outline sitting around the filled segment, so the fill looked bordered
 *      and wrong. The ring is now drawn only for KEYBOARD focus - :focus-visible
 *      via a guarded matches() call - so a mouse click leaves a clean fill.
 *      The segment also fills its whole track now; the old 2px gap read as a
 *      rendering fault.
 *
 *   5. TYPE IS UP A STEP - 23/18/15/14/12 where it was 20/15/13/12/11 - and
 *      controls are 44px to match. The header carries the receipt number and
 *      client BOLD IN THE HEADING FACE, because that is the identity of the
 *      thing being filled in. The receipt date came out: it is on the grid row
 *      the operator clicked from, and it was not what they needed here.
 * ---------------------------------------------------------------------------
 *
 * v1.2.0  -  the dialog was redesigned. No change to the data contract, the
 * Retool modes, the Canary7 calls or the grid injection.
 *
 *   WHAT WAS WRONG WITH v1.1.0, point by point, because each fix is deliberate:
 *
 *   a. THREE LEVELS OF CONTAINER for one list of questions - an uppercase
 *      micro-label, then a bordered card, then bordered rows inside it. Now:
 *      ONE level. A section is a title on a rule, and the content sits flush
 *      underneath it. Nothing is boxed inside a box.
 *
 *   b. THE SELECTED STATE READ AS A FOCUS RING. "Yes" was a blue OUTLINE, which
 *      is the same visual language as keyboard focus, so a chosen answer looked
 *      like an accident. Selection is now a SOLID FILL with white text, and
 *      focus is a ring OUTSIDE the control. The two can never be confused.
 *
 *   c. TWO DEAD GREY INPUTS in the first position on the form. Receipt # and
 *      Client are not editable and never were, so they are no longer inputs at
 *      all - they are metadata in the dialog header, where read-only identity
 *      belongs. Details is now the two fields a person actually fills in.
 *
 *   d. A CANYON between label and control. The quantity inputs floated at the
 *      far right of a wide row with nothing tying them to their label. Rows are
 *      now a 2-column grid on a shared right edge, every control ends on the
 *      same axis, and each number carries its UNIT (cartons / pallets / SKUs /
 *      units) so the row reads as a sentence.
 *
 *   e. THE NESTED BLOCK WAS INVISIBLE. A 2px pale rail on white did not read as
 *      containment. It is now a tinted panel with a solid accent edge, set
 *      hard against the question that owns it.
 *
 *   f. NO TYPOGRAPHIC RANGE. Everything sat at 12-13px in one or two weights,
 *      so nothing led the eye. There is now a real scale - 20 / 15 / 13 / 12 /
 *      11 at 400/500/600 - and headings are tightened to 1.25 while body stays
 *      at 1.5.
 *
 *   g. THE EMPTY STATE WAS BACKWARDS - a column header for an empty table, with
 *      "no extra work" underneath it. Headers now appear only when there are
 *      rows; an empty section is a single dashed panel with its own call to
 *      action inside it.
 *
 *   PLUS two things that are new rather than fixed, because they are what the
 *   form is for:
 *      - a LIVE DURATION chip on the Times section, because the gap between
 *        start and finish is the billable number and nobody should be doing
 *        that subtraction in their head;
 *      - a PROGRESS READOUT in the footer ("2 questions unanswered"), because
 *        with the quantities collapsed the form no longer shows its own length.
 * ---------------------------------------------------------------------------
 *
 * v1.1.0  -  the tick became its own column; progressive disclosure on the
 * Yes/No questions; first design pass.
 *
 * CONFIRMED AGAINST LIVE CANARY7 (browser probe, 16 Sep 2026) - do not
 * re-derive, and do not change these without re-probing:
 *
 *   * THE GRID IS AG GRID, AND THERE IS NO REACHABLE GRID API.
 *     window.agGrid is an HTMLCollection of elements named "agGrid", not the
 *     library. <ag-grid-angular> carries __ag_grid_instance, but it is a NUMBER
 *     (an internal grid id), not the component; __ngContext__ is likewise a
 *     number and window.ng is undefined in this prod build. So there is no
 *     api.setColumnDefs() available and a REAL extra column cannot be added.
 *     The column is therefore drawn inside the EXISTING first cell instead.
 *
 *   * THE FIRST COLUMN IS col-id="0" - 86px wide, holding C7's <square-cell>
 *     "..." row menu. Its header cell holds C7's select-all checkbox and an
 *     EMPTY .ag-header-cell-text. We insert our own lane as the first child of
 *     both and never touch, move or restyle C7's.
 *
 *   * THIS GRID HAS NO COLUMN SEPARATORS. .ag-cell's right border is 1px
 *     TRANSPARENT, .ag-header-cell's is 0px, and neither has a ::before or
 *     ::after. The only hairline anywhere is the 1px rgb(226,226,226) on
 *     .ag-row and .ag-header bottom. Our lane's divider uses that colour.
 *
 *   * EVERY COLUMN RENDERS - this grid does not virtualise horizontally; all 21
 *     col-ids are present in every .ag-row. So receipt_num and
 *     company.company_code can be read straight off the row that was clicked.
 *     Rows carry row-id / row-index; both are positional and change on sort, so
 *     NOTHING here is keyed on them. The receipt number is the only key.
 *
 *   * THE GRID DISCRIMINATOR is a header cell with col-id="receipt_num".
 *     A workbench can hold several grids at once (Item, Item Group, Company
 *     Integration and more than one Receipt Enquiry tab were all open during the
 *     probe), so "the visible ag-grid" is not good enough.
 *
 *   * RECEIPT LOOKUP:
 *       GET index.php?r=receiving/receipt-header&receipt_num=<num>
 *           &expand=company,receiptDetails,receiptDetails.item
 *     Returns an ARRAY. receipt_num is an EXACT filter (not a prefix match).
 *     Gives id, company.company_code, receipt_date and every line item - the
 *     line items are what the discrepancy rows offer as suggestions.
 *
 *   * USER LIST (the Receiver search bar):
 *       GET index.php?r=configuration/user&per-page=500&page=1
 *     The list ignores id= and fields= filters and comes back whole (~130KB),
 *     so it is fetched ONCE and cached in sessionStorage, exactly as
 *     malpa-receiving.user.js does. Matching is done client-side.
 *
 *   * WHO IS LOGGED IN: localStorage.username ("Zaynne Varcoe" on the probe
 *     machine) and localStorage.token. Used for submitted_by and to default the
 *     Receiver field. Neither is invented if absent - the field just starts
 *     empty.
 *
 * ASSUMED (not confirmed - flag if wrong)
 *   - The server contract (modes list / get / save / ticket) is the one in
 *     proxy/receivallog_route.py in this repo. Change both ends together.
 *
 * NOT DONE ON PURPOSE
 *   - No write of any kind to Canary7. Every C7 call here is a GET.
 * ========================================================================== */

(function () {
  'use strict';

  /* ===========================================================================
   * CONFIG
   * ======================================================================== */

  const TAG     = '[Receival Log]';
  const VERSION = '1.11.0';                // keep in step with @version

  // ---- THE MALPA SERVER ---------------------------------------------------
  // canary7-proxy on the VM (proxy/receivallog_route.py). Nothing secret: it
  // knows who is asking from the operator's own Canary7 bearer.
  const PROXY = 'http://192.168.1.27:8790';
  // The internal site (wms.internalsoft.com's Workers). Never a host from the page or storage:
  // the operator's Canary7 bearer goes there, so only these two can be chosen.
  const SITES = {
    production: 'https://wms-internalsoft-com.jordan-4c9.workers.dev',
    staging: 'https://wms-internalsoft-com-staging.jordan-4c9.workers.dev',
  };
  function siteBase() {
    let pick = null;
    try { pick = localStorage.getItem('malpa.receivallog.site'); } catch (_) {}
    return pick === 'staging' ? SITES.staging : SITES.production;
  }

  // ---- CANARY7 ------------------------------------------------------------
  // Lifted verbatim from malpa-transfer / malpa-receiving.
  const API_ROOT     = 'https://stgauth.canary7.com';
  const API_BASE     = API_ROOT + '/index.php?r=';
  const WAREHOUSE_ID = 10;

  const ROUTES = {
    receiptHeader: 'receiving/receipt-header',
    users:         'configuration/user',
    // GET index.php?r=configuration/item&company_id=N&fields=… - the client's
    // whole catalogue, not just what this receipt declared. Probed 17 Sep 2026:
    // `fields` is honoured (4 keys back instead of 30), and Ecoy's entire
    // catalogue is 400 rows, so one page of 500 covers a typical client.
    items:         'configuration/item',
  };

  // Items are fetched per company, so the cache key carries the company id.
  /* THE KEY CARRIES A VERSION.
   *
   * v1.9.1 and earlier cached a catalogue truncated at 400 items. Without a
   * version in the key, upgrading the script would have kept serving that short
   * list out of sessionStorage until the tab was closed - so the fix would have
   * looked like it had not worked, which is the worst possible outcome for a
   * fix to a bug that already looked like this one. */
  const ITEM_CACHE_PREFIX = 'rcl_items_v2_';
  /* CANARY7 CAPS per-page AT 400, whatever you ask for.
   *
   * This asked for 500 and stopped paging as soon as a page came back with
   * fewer rows than it requested - which was the FIRST page, every time. Any
   * client with more than 400 items only ever had their first 400 offered, so
   * Bprimal (800+) showed a wall of AL0A85N... codes and matched nothing the
   * operator typed. Probed on company 49, 8 Oct 2026: page 1 and page 2 both
   * return exactly 400.
   *
   * The page size is now taken from what the server actually returns rather
   * than from what we asked for, so a change to the cap cannot resurrect this. */
  const ITEM_PAGE  = 400;
  const ITEM_PAGES = 15;           // 6000 items, then we stop asking

  const RECEIPT_EXPAND = 'company,receiptDetails,receiptDetails.item';

  // The workbench route. Necessary, never sufficient - the grid discriminator
  // below is what actually decides whether we inject.
  const ROUTE_RE = /^#\/workbench(?:[/?#;].*)?$/i;

  // The cell the column is drawn in, and the columns it reads.
  const COL_ANCHOR  = '0';
  const COL_RECEIPT = 'receipt_num';
  const COL_COMPANY = 'company.company_code';

  // The width of our lane inside C7's 86px first cell. 46 leaves 40 for the
  // "..." menu, which is the widest the menu ever needs.
  const LANE_W = 46;

  // The extra-work dropdown, from the spreadsheet. Pallet Disposal is a real
  // rate-card line (receivals.receival_ratecard.pallet_disposal, 30 clients).
  const WORK_TYPES = ['Adhoc Work', 'Labels', 'Labels and Bags', 'Pallet Disposal'];

  // ---- RATE CARD ------------------------------------------------------------
  // receivals.receival_ratecard, from the Malpa server (GET /receivallog/ratecard),
  // in the shape Metabase card 824 used to answer with. The form uses it to hide
  // rows this client is not charged for, so the floor is not asked to count
  // things nobody bills.
  /* CLIENTS WHO ARE COUNTED ANYWAY.
   *
   * Bprimal and Pure Snug are the two clients with no per-unit receival fees at
   * all - billed on the clock - so the rules above would leave them with no
   * quantity rows whatsoever. The floor still counts their cartons, pallets and
   * multi-sku units: the numbers justify the hours, and they are the only record
   * of what actually arrived.
   *
   * Listed by field, not by "show everything", so it stays obvious what each
   * client is asked for and a fourth row cannot appear by accident. A row that
   * the rate card already surfaces does not need to be listed here. */
  const ALWAYS_COUNT = {
    'BPRIMAL':   ['carton_qty_0_14', 'carton_qty_14_25', 'pallet_qty', 'multi_sku_total_qty'],
    'PURE SNUG': ['carton_qty_0_14', 'carton_qty_14_25', 'pallet_qty', 'multi_sku_total_qty'],
  };

  const RATE_CARD_URL     = PROXY + '/receivallog/ratecard';
  const RATE_CACHE_KEY    = 'rcl_rates';

  // Session cache key for the user list. Our own key - malpa-receiving owns
  // 'mrc_users' and we do not share a cache with another script.
  const USER_CACHE_KEY = 'rcl_users';


  const TOAST_MS = 6000;

  // Every id this script owns. Unique 'rcl' prefix, no exceptions.
  const IDS = {
    style:    'rcl-style',
    backdrop: 'rcl-backdrop',
    modal:    'rcl-modal',
    title:    'rcl-title',
    pill:     'rcl-pill',
    close:    'rcl-close',
    body:     'rcl-body',
    errors:   'rcl-errors',
    msg:      'rcl-msg',
    progress: 'rcl-progress',
    duration: 'rcl-duration',
    submit:   'rcl-submit',        // now "Save"
    zdt:      'rcl-zdt',
    cancel:   'rcl-cancel',        // now "Close"
    saved:    'rcl-saved',
    crash:    'rcl-crash',
    toast:    'rcl-toast',
    laneHead: 'rcl-lane-head-el',
    rateNote: 'rcl-rate-note',
    items:    'rcl-items',
    workList: 'rcl-work-list',
    discList: 'rcl-disc-list',
    whoList:  'rcl-who-list',
    workEmpty:'rcl-work-empty',
    discEmpty:'rcl-disc-empty',
    whoEmpty: 'rcl-who-empty',
    workHead: 'rcl-work-head',
    discHead: 'rcl-disc-head',
    whoHead:  'rcl-who-head',
  };

  /* ===========================================================================
   * THE DESIGN SYSTEM  -  what the numbers below mean and why they are those
   *
   *  PALETTE. One ink ramp, one accent, two status hues. The ink ramp is a cool
   *  near-black (#0d1321) down through #6b7683, never pure black and never pure
   *  grey - a slight blue cast is what stops a dense form looking like a fax.
   *  The accent is a single deep blue (#2545d3): saturated enough to carry a
   *  filled selected state at 4.5:1 on white, dark enough that white text on it
   *  passes AA. Green and red appear ONLY for saved and for errors; nothing
   *  decorative is ever coloured.
   *
   *  TYPE. 23 / 18 / 15 / 14 / 12 at 400, 500 and 600 - five sizes, three
   *  weights, no exceptions. Headings run at 1.25 line-height so they read as
   *  objects; body runs at 1.5 so it reads as prose. Numerals are tabular
   *  everywhere a number can be compared down a column. (Up one step from
   *  v1.2.0's 20/15/13/12/11 - the floor was 11px, which is too small to read
   *  quickly across a warehouse office desk.)
   *
   *  SPACE. 4 / 8 / 12 / 16 / 20 / 28. Section gap is 28, the gap inside a
   *  section is 16, and the gap inside a row is 12. Three tiers, so the eye can
   *  tell a new section from a new row without reading anything.
   *
   *  SIZE. Every control is 44px tall. Buttons, inputs, selects, the segmented
   *  control - all 44. A form where the controls disagree about their own
   *  height is the single loudest signal of something thrown together.
   *
   *  RADIUS. 8 on controls, 10 on panels, 14 on the dialog. Always increasing
   *  outward, never the reverse, or the corners visibly fight.
   *
   *  ELEVATION. Exactly two shadows: the dialog, and the suggestion popover.
   *  Nothing else is lifted. Depth means "this floats above the page", and if
   *  four things claim it, none of them do.
   *
   *  STATE. Every interactive element defines rest / hover / focus-visible /
   *  active / disabled, and they are visually distinct from each other. Focus
   *  is ALWAYS an outer ring; selection is ALWAYS a fill. See the v1.2.0 note.
   * ======================================================================== */

  const CSS = [
    /* ---- the Billed lane in the grid ------------------------------------ */
    // Its own values, not the dialog's tokens: the grid is outside the dialog
    // and cannot inherit from it.
    //
    // THE DIVIDER COLOUR IS #e2e2e2 BECAUSE THAT IS THIS GRID'S HAIRLINE
    // [PROBE, 16 Sep 2026]: .ag-row and .ag-header both carry
    // border-bottom: 1px rgb(226,226,226). An earlier draft claimed #dde2eb -
    // that was invented and is RETRACTED.
    //
    // A VERTICAL RULE IS NEW TO THIS GRID, deliberately. The same probe found
    // NO column separators anywhere - columns here are separated by spacing
    // alone - so ours is the one vertical line on the screen, which is what
    // makes the Billed column read as a column. If a future Canary7 build
    // starts drawing separators, drop ours rather than having two.
    '.rcl-lane{position:relative;display:inline-flex;align-items:center;',
    'justify-content:center;width:' + LANE_W + 'px;box-sizing:border-box;',
    'vertical-align:middle;padding-right:1px}',
    '.rcl-lane::after{content:"";position:absolute;right:0;top:-10px;bottom:-10px;',
    'width:1px;background:#e2e2e2;pointer-events:none}',
    '.rcl-lane-head{font:600 12px/1 Inter,Roboto,Arial,sans-serif;color:#6b7683;',
    'letter-spacing:.4px;text-transform:uppercase}',
    '.rcl-box{display:inline-flex;align-items:center;justify-content:center;',
    'width:18px;height:18px;padding:0;box-sizing:border-box;cursor:pointer;',
    'border:1.5px solid #9aa2af;border-radius:5px;background:#fff;color:#fff;',
    'font:600 12px/1 Inter,Roboto,Arial,sans-serif;',
    'transition:border-color 120ms ease,background-color 120ms ease,box-shadow 120ms ease}',
    '.rcl-box:hover{border-color:#2545d3;box-shadow:0 0 0 3px rgba(37,69,211,.12)}',
    '.rcl-box:focus-visible{outline:2px solid #2545d3;outline-offset:2px}',
    '.rcl-box.rcl-on{background:#0d7a44;border-color:#0d7a44}',
    // LOGGED, NOT BILLED: the same tick, hollow and grey. Read at a glance the
    // difference is presence-of-colour, which survives a sunlit warehouse screen
    // better than a difference of shape would.
    '.rcl-box.rcl-logged{background:#fff;border-color:#9aa2af;color:#6b7684}',
    // The hourly-rate note. Amber like the unknown tick: not an error, just a
    // fact about this client that changes what the operator should care about.
    '#rcl-rate-note{margin:0 0 18px;padding:12px 14px;border-radius:10px;',
    'border:1px solid #e6c87a;background:#fdf6e3;color:#6b5420;font-size:14px;line-height:1.5}',
    '.rcl-box.rcl-pending{opacity:.4;cursor:progress}',
    // amber, not red: nothing is broken on this row - we just cannot say yet
    '.rcl-box.rcl-unknown{border-color:#b7791f;background:#fdf6e6;color:#8a5a00;',
    'font-weight:700}',
    '.rcl-lane-bad{color:#8a5a00}',

    /* ---- tokens + dialog shell -------------------------------------------- */
    '#rcl-backdrop{position:fixed;inset:0;background:rgba(13,19,33,.48);z-index:2147483646}',
    '#rcl-modal{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);',
    'display:flex;flex-direction:column;width:min(840px,94vw);max-height:90vh;',
    'background:var(--rcl-bg);color:var(--rcl-ink);border-radius:14px;',
    'box-shadow:0 32px 64px -12px rgba(13,19,33,.32),0 0 0 1px rgba(13,19,33,.06);',
    'z-index:2147483647;overflow:hidden;',
    'font-family:Inter,Roboto,"Segoe UI",system-ui,Arial,sans-serif;',
    'font-size:15px;line-height:1.5;-webkit-font-smoothing:antialiased;',
    '--rcl-bg:#fff;--rcl-sunken:#f6f7f9;',
    '--rcl-ink:#0d1321;--rcl-ink-2:#39414f;--rcl-ink-3:#6b7683;--rcl-ink-4:#9aa2af;',
    '--rcl-line:#e6e8ec;--rcl-line-2:#d3d7de;',
    '--rcl-accent:#2545d3;--rcl-accent-2:#1c37a8;--rcl-accent-tint:#f0f3ff;',
    '--rcl-accent-edge:#c3cdf7;',
    '--rcl-ok:#0d7a44;--rcl-ok-tint:#e8f6ee;',
    '--rcl-bad:#b3261e;--rcl-bad-tint:#fdf1f0;--rcl-bad-edge:#f3c9c6;',
    '--rcl-ring:0 0 0 3px rgba(37,69,211,.18)}',

    /* ---- header ------------------------------------------------------------ */
    '.rcl-hd{flex:0 0 auto;padding:22px 26px 18px;border-bottom:1px solid var(--rcl-line)}',
    '.rcl-hd-top{display:flex;align-items:center;gap:12px}',
    '#rcl-title{flex:1 1 auto;margin:0;font-size:23px;font-weight:600;line-height:1.25;',
    'letter-spacing:-.015em;color:var(--rcl-ink)}',
    '#rcl-pill{flex:0 0 auto;display:inline-flex;align-items:center;height:26px;padding:0 11px;',
    'border-radius:13px;font-size:12px;font-weight:600;letter-spacing:.3px;',
    'background:var(--rcl-sunken);color:var(--rcl-ink-3)}',
    '.rcl-pill-on{background:var(--rcl-ok-tint);color:var(--rcl-ok)}',
    '#rcl-close{flex:0 0 auto;width:36px;height:36px;padding:0;display:inline-flex;',
    'align-items:center;justify-content:center;background:transparent;border:0;border-radius:8px;',
    'color:var(--rcl-ink-3);font-size:23px;line-height:1;cursor:pointer;',
    'transition:background-color 120ms ease,color 120ms ease}',
    '#rcl-close:hover{background:var(--rcl-sunken);color:var(--rcl-ink)}',
    '#rcl-close:focus-visible{outline:2px solid var(--rcl-accent);outline-offset:2px}',
    // IDENTITY, IN THE HEADING FACE. The receipt number and the client are what
    // this record IS, so they are set at heading weight in the heading family -
    // not as small mono metadata, which is how v1.2.0 had them.
    '.rcl-meta{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:5px;',
    'font-size:18px;font-weight:600;line-height:1.3;letter-spacing:-.01em;color:var(--rcl-ink)}',
    '.rcl-meta-v{color:var(--rcl-ink)}',
    '.rcl-dot{width:4px;height:4px;border-radius:50%;background:var(--rcl-line-2)}',

    /* ---- body + sections ---------------------------------------------------- */
    '#rcl-body{flex:1 1 auto;overflow-y:auto;padding:0 26px 26px;overscroll-behavior:contain;',
    'scrollbar-width:thin;scrollbar-color:var(--rcl-line-2) transparent}',
    '#rcl-body::-webkit-scrollbar{width:10px}',
    '#rcl-body::-webkit-scrollbar-thumb{background:var(--rcl-line-2);border-radius:5px;',
    'border:3px solid var(--rcl-bg)}',
    '.rcl-sec{margin-top:28px}',
    '.rcl-sec-hd{display:flex;align-items:baseline;gap:12px;',
    'padding-bottom:8px;margin-bottom:16px;border-bottom:1px solid var(--rcl-line)}',
    '.rcl-sec-t{flex:0 0 auto;margin:0;font-size:18px;font-weight:600;line-height:1.25;',
    'letter-spacing:-.01em;color:var(--rcl-ink)}',
    '.rcl-sec-n{flex:1 1 auto;text-align:right;font-size:12px;font-weight:400;',
    'color:var(--rcl-ink-3)}',

    /* ---- fields -------------------------------------------------------------- */
    '.rcl-two{display:grid;grid-template-columns:220px 1fr;gap:18px;align-items:start}',
    '.rcl-f{position:relative}',
    '.rcl-l{display:block;margin-bottom:6px;font-size:14px;font-weight:500;',
    'color:var(--rcl-ink-2)}',
    '.rcl-req{margin-left:3px;color:var(--rcl-bad)}',
    '.rcl-i{width:100%;height:44px;box-sizing:border-box;padding:0 13px;',
    'font:400 15px/1 Inter,Roboto,Arial,sans-serif;color:var(--rcl-ink);background:var(--rcl-bg);',
    'border:1px solid var(--rcl-line-2);border-radius:8px;',
    'transition:border-color 120ms ease,box-shadow 120ms ease}',
    '.rcl-i::placeholder{color:var(--rcl-ink-4)}',
    '.rcl-i:hover{border-color:#b6bcc6}',
    '.rcl-i:focus{outline:none;border-color:var(--rcl-accent);box-shadow:var(--rcl-ring)}',
    '.rcl-i[aria-invalid="true"]{border-color:var(--rcl-bad)}',
    '.rcl-i[aria-invalid="true"]:focus{box-shadow:0 0 0 3px rgba(179,38,30,.16)}',
    'select.rcl-i{cursor:pointer}',
    '.rcl-ta{width:100%;min-height:84px;box-sizing:border-box;padding:11px 13px;resize:vertical;',
    'font:400 15px/1.5 Inter,Roboto,Arial,sans-serif;color:var(--rcl-ink);',
    'border:1px solid var(--rcl-line-2);border-radius:8px}',
    '.rcl-ta::placeholder{color:var(--rcl-ink-4)}',
    '.rcl-ta:focus{outline:none;border-color:var(--rcl-accent);box-shadow:var(--rcl-ring)}',
    '.rcl-err{margin-top:6px;font-size:14px;line-height:1.4;color:var(--rcl-bad)}',
    '.rcl-hint{margin-top:2px;font-size:12px;line-height:1.4;color:var(--rcl-ink-3)}',

    // a number with its unit welded on: the unit is inside the field's border,
    // so the pair reads as one control rather than a box next to a word
    '.rcl-num{position:relative;display:inline-flex;align-items:center;width:148px}',
    '.rcl-num .rcl-i{padding-right:62px;text-align:right;',
    'font-variant-numeric:tabular-nums;-moz-appearance:textfield}',
    '.rcl-num .rcl-i::-webkit-outer-spin-button,.rcl-num .rcl-i::-webkit-inner-spin-button',
    '{-webkit-appearance:none;margin:0}',
    '.rcl-unit{position:absolute;right:13px;font-size:12px;color:var(--rcl-ink-3);',
    'pointer-events:none;user-select:none}',

    /* ---- the questions --------------------------------------------------------- */
    '.rcl-q{display:flex;align-items:center;gap:20px;min-height:60px;padding:9px 0;',
    'border-top:1px solid var(--rcl-line)}',
    '.rcl-q:first-child{border-top:0;padding-top:0}',
    '.rcl-q-t{flex:1 1 auto;min-width:0}',
    '.rcl-q-n{font-size:15px;font-weight:500;color:var(--rcl-ink)}',
    '.rcl-q-s{margin-top:2px;font-size:12px;color:var(--rcl-ink-3)}',
    // SELECTION IS A FILL, FOCUS IS A RING, AND THE RING IS KEYBOARD-ONLY.
    // v1.2.0 painted the ring on every focus, so a mouse click left an outline
    // sitting around the filled segment and the fill looked bordered and wrong.
    // The segment also fills its whole track now - the old inset gap read as a
    // rendering fault rather than as a control.
    '.rcl-seg{flex:0 0 auto;display:inline-flex;gap:0;padding:3px;',
    'background:var(--rcl-sunken);border:1px solid var(--rcl-line-2);border-radius:10px}',
    '.rcl-seg-o{position:relative;display:inline-flex;align-items:center;justify-content:center;',
    'width:62px;height:38px;border-radius:7px;cursor:pointer;user-select:none;',
    'font-size:14px;font-weight:500;color:var(--rcl-ink-3);',
    'transition:background-color 120ms ease,color 120ms ease}',
    '.rcl-seg-o input{position:absolute;width:1px;height:1px;margin:0;opacity:0}',
    '.rcl-seg-o:hover{color:var(--rcl-ink)}',
    '.rcl-seg-on{color:#fff;font-weight:600}',
    '.rcl-seg-on:hover{color:#fff}',
    '.rcl-seg-yes.rcl-seg-on{background:var(--rcl-accent)}',
    '.rcl-seg-no.rcl-seg-on{background:var(--rcl-ink-2)}',
    '.rcl-seg-focus{outline:2px solid var(--rcl-accent);outline-offset:3px}',
    // the dependent panel, welded to the question above it. NO ANIMATION - the
    // report was "the elements take a long time to load after clicking yes",
    // and the answer to that is never a transition.
    '.rcl-kids{margin:0 0 12px;padding:16px 18px;background:var(--rcl-accent-tint);',
    'border-left:3px solid var(--rcl-accent-edge);border-radius:0 10px 10px 0}',
    '.rcl-kid{display:grid;grid-template-columns:1fr 148px;gap:14px;align-items:center;',
    'margin-bottom:12px}',
    '.rcl-kid:last-child{margin-bottom:0}',
    '.rcl-kid-l{font-size:15px;color:var(--rcl-ink-2)}',
    '.rcl-kid .rcl-i{background:var(--rcl-bg)}',
    '.rcl-kid-wide{grid-template-columns:1fr}',
    // a select needs room for its longest option ("40FT Container") plus the
    // native chevron; the number track is sized for digits and is too tight
    '.rcl-kid-sel{grid-template-columns:1fr 200px}',
    '.rcl-hidden{display:none}',
    /* THE hidden ATTRIBUTE DOES NOT WIN ON ITS OWN.
     *
     * [hidden]{display:none} comes from the UA stylesheet, and .rcl-q sets
     * display:flex while .rcl-kid sets display:grid - author rules, so they beat
     * it. Setting el.hidden = true on those two therefore set the attribute and
     * changed nothing on screen, which is exactly how the rate-card rules came
     * out looking inert. Restated here at author level. */
    '.rcl-q[hidden],.rcl-kid[hidden]{display:none}',

    /* ---- repeaters ---------------------------------------------------------------- */
    '.rcl-rh{display:grid;gap:14px;margin-bottom:8px;',
    'font-size:12px;font-weight:600;letter-spacing:.4px;text-transform:uppercase;',
    'color:var(--rcl-ink-3)}',
    '.rcl-r{display:grid;gap:14px;align-items:center;margin-bottom:12px}',
    '.rcl-work{grid-template-columns:1fr 148px 40px}',
    '.rcl-disc{grid-template-columns:1fr 148px 78px 40px}',
    // person | start | finish | that person's own hours | remove
    '.rcl-who{grid-template-columns:1fr 132px 132px 76px 40px}',
    '.rcl-c{display:flex;align-items:center;justify-content:center;height:44px}',
    '.rcl-c input{width:19px;height:19px;margin:0;cursor:pointer;accent-color:var(--rcl-accent)}',
    '.rcl-x{width:40px;height:40px;padding:0;display:inline-flex;align-items:center;',
    'justify-content:center;background:transparent;border:0;border-radius:8px;',
    'color:var(--rcl-ink-4);font-size:18px;line-height:1;cursor:pointer;',
    'transition:background-color 120ms ease,color 120ms ease}',
    '.rcl-x:hover{background:var(--rcl-bad-tint);color:var(--rcl-bad)}',
    '.rcl-x:focus-visible{outline:2px solid var(--rcl-accent);outline-offset:2px}',
    '.rcl-add{display:inline-flex;align-items:center;gap:8px;height:40px;padding:0 16px;',
    'background:var(--rcl-bg);border:1px solid var(--rcl-line-2);border-radius:8px;',
    'color:var(--rcl-ink-2);font:500 14px/1 Inter,Roboto,Arial,sans-serif;cursor:pointer;',
    'transition:border-color 120ms ease,color 120ms ease,background-color 120ms ease}',
    '.rcl-add:hover{border-color:var(--rcl-accent);color:var(--rcl-accent);',
    'background:var(--rcl-accent-tint)}',
    '.rcl-add:focus-visible{outline:2px solid var(--rcl-accent);outline-offset:2px}',
    '.rcl-add-p{font-size:18px;line-height:1;font-weight:400}',
    '.rcl-none{display:flex;flex-direction:column;align-items:center;gap:12px;',
    'padding:22px;background:var(--rcl-sunken);border:1px dashed var(--rcl-line-2);',
    'border-radius:10px;text-align:center}',
    '.rcl-none-t{font-size:14px;color:var(--rcl-ink-3)}',
    // each row's own hours, read-only, beside that row's times
    '.rcl-mins{display:flex;align-items:center;justify-content:flex-end;height:44px;',
    'font-size:14px;font-weight:500;font-variant-numeric:tabular-nums;color:var(--rcl-ink-2)}',
    '.rcl-mins-bad{color:var(--rcl-bad)}',

    /* ---- receiver suggestions ------------------------------------------------------- */
    '.rcl-sugg{position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:5;',
    'max-height:250px;overflow-y:auto;padding:4px;background:var(--rcl-bg);',
    'border:1px solid var(--rcl-line-2);border-radius:10px;',
    'box-shadow:0 16px 32px -8px rgba(13,19,33,.24)}',
    '.rcl-s-i{padding:9px 11px;border-radius:6px;cursor:pointer}',
    '.rcl-s-n{font-size:15px;color:var(--rcl-ink)}',
    '.rcl-s-u{margin-top:1px;font-size:12px;color:var(--rcl-ink-3)}',
    '.rcl-s-i:hover,.rcl-s-on{background:var(--rcl-accent-tint)}',
    // the typeahead is a grid cell in a Times row, so it needs its own
    // positioning context or the panel escapes to the section
    '.rcl-cell{position:relative}',

    /* ---- the accumulated total -------------------------------------------------------- */
    '#rcl-duration{display:inline-flex;align-items:center;height:26px;padding:0 11px;',
    'border-radius:13px;background:var(--rcl-sunken);color:var(--rcl-ink-2);',
    'font-size:14px;font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:.2px}',
    '.rcl-dur-on{background:var(--rcl-accent-tint);color:var(--rcl-accent-2)}',
    '.rcl-dur-bad{background:var(--rcl-bad-tint);color:var(--rcl-bad)}',

    /* ---- errors + status ------------------------------------------------------------- */
    '#rcl-errors{margin-top:24px;padding:16px 18px;background:var(--rcl-bad-tint);',
    'border:1px solid var(--rcl-bad-edge);border-radius:10px;color:var(--rcl-bad)}',
    '.rcl-errors-t{font-size:14px;font-weight:600;margin-bottom:6px}',
    '.rcl-errors-l{margin:0;padding-left:20px;font-size:14px;line-height:1.7}',
    '#rcl-msg{margin-top:20px;font-size:14px;line-height:1.5;white-space:pre-wrap}',
    '.rcl-tone-error{color:var(--rcl-bad)}',
    '.rcl-tone-warn{color:#96600a}',
    '.rcl-tone-ok{color:var(--rcl-ok)}',
    '.rcl-tone-mute{color:var(--rcl-ink-3)}',

    /* ---- footer -------------------------------------------------------------------- */
    '.rcl-ft{flex:0 0 auto;display:flex;align-items:center;gap:16px;padding:16px 26px;',
    'background:var(--rcl-sunken);border-top:1px solid var(--rcl-line)}',
    '#rcl-progress{flex:0 0 auto;font-size:14px;color:var(--rcl-ink-3)}',
    '.rcl-saved{flex:1 1 auto;font-size:13px;color:var(--rcl-ok);',
    'font-variant-numeric:tabular-nums}',
    // Submit ZDT is a real action, not a second Save - it leaves the building.
    // Outlined in the accent rather than filled, so the eye still lands on Save.
    '.rcl-btn-zdt{background:var(--rcl-bg);border-color:var(--rcl-accent);',
    'color:var(--rcl-accent);font-weight:600}',
    '.rcl-btn-zdt:hover:not([disabled]){background:var(--rcl-accent-tint)}',
    '.rcl-btn{height:44px;min-width:112px;padding:0 22px;border:1px solid transparent;',
    'border-radius:8px;font:500 15px/1 Inter,Roboto,Arial,sans-serif;cursor:pointer;',
    'transition:background-color 120ms ease,border-color 120ms ease,box-shadow 120ms ease}',
    '.rcl-btn:focus-visible{outline:2px solid var(--rcl-accent);outline-offset:2px}',
    '.rcl-btn[disabled]{cursor:default;opacity:.6}',
    '.rcl-btn-2{background:var(--rcl-bg);border-color:var(--rcl-line-2);color:var(--rcl-ink-2)}',
    '.rcl-btn-2:hover:not([disabled]){border-color:#b6bcc6;color:var(--rcl-ink)}',
    '.rcl-btn-1{background:var(--rcl-accent);color:#fff;',
    'box-shadow:0 1px 2px rgba(13,19,33,.16)}',
    '.rcl-btn-1:hover:not([disabled]){background:var(--rcl-accent-2)}',
    '.rcl-btn-1:active:not([disabled]){background:var(--rcl-accent-2);box-shadow:none}',

    /* ---- toast + crash ---------------------------------------------------------------- */
    '#rcl-toast{position:fixed;top:16px;right:16px;z-index:2147483647;cursor:pointer;',
    'width:min(380px,calc(100vw - 32px));box-sizing:border-box;padding:14px 16px;',
    'background:#e8f6ee;border:1px solid #bce3cd;border-left:3px solid #0d7a44;',
    'border-radius:0 10px 10px 0;color:#0d7a44;',
    'box-shadow:0 16px 32px -8px rgba(13,19,33,.24);',
    'font-family:Inter,Roboto,Arial,sans-serif}',
    '.rcl-t-h{font-size:15px;font-weight:600}',
    '.rcl-t-b{margin-top:4px;font-size:14px;line-height:1.6;opacity:.9}',
    '#rcl-crash{position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;',
    'padding:14px;background:#fdf1f0;border:2px solid #f3c9c6;border-radius:12px;',
    'color:#b3261e;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;',
    'max-height:45vh;overflow:auto}',

    /* ---- motion is opt-out ------------------------------------------------------------- */
    '@media (prefers-reduced-motion: reduce){',
    '.rcl-box,.rcl-i,.rcl-seg-o,.rcl-x,.rcl-add,.rcl-btn,#rcl-close{transition:none}}',
  ].join('');

  /* ===========================================================================
   * LOGGING
   * ======================================================================== */

  function log()  { try { console.log.apply(console, [TAG].concat([].slice.call(arguments))); } catch (_) {} }
  function warn() { try { console.warn.apply(console, [TAG].concat([].slice.call(arguments))); } catch (_) {} }

  /* ===========================================================================
   * AUTH  -  lifted verbatim from malpa-transfer.user.js
   * ======================================================================== */

  function getToken() {
    for (const store of [localStorage, sessionStorage]) {
      try {
        for (const key of ['access_token', 'token', 'id_token', 'auth_token']) {
          const v = store.getItem(key);
          if (v && v.length > 20) return v.replace(/^Bearer\s+/i, '').replace(/^"|"$/g, '');
        }
      } catch (_) {}
    }
    return null;
  }

  function mkHeaders() {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: 'Bearer ' + getToken(),
      'x-warehouse-id': String(WAREHOUSE_ID),
      'x-reference-id': String(Math.floor(Math.random() * 1e9)),
    };
  }

  function currentUserName() {
    try {
      const v = localStorage.getItem('username');
      return v && v.trim() ? v.trim() : null;
    } catch (_) { return null; }
  }

  /* ===========================================================================
   * CANARY7 READS  -  every call here is a GET
   * ======================================================================== */

  function buildQuery(params) {
    const out = [];
    Object.keys(params || {}).forEach(function (k) {
      const v = params[k];
      if (v === null || v === undefined || v === '') return;
      out.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)).replace(/%2C/g, ','));
    });
    return out.join('&');
  }

  function apiUrl(route, params) {
    const q = buildQuery(params);
    return API_BASE + route + (q ? '&' + q : '');
  }

  async function apiGet(url) {
    const res = await fetch(url, { method: 'GET', headers: mkHeaders() });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch (_) { body = text; }
    if (!res.ok) {
      const e = new Error('HTTP ' + res.status);
      e.status = res.status;
      e.body = body;
      throw e;
    }
    return body;
  }

  function asArray(body) {
    if (Array.isArray(body)) return body;
    if (body && Array.isArray(body.items)) return body.items;
    if (body && typeof body === 'object') return [body];
    return [];
  }

  /* A RECEIPT NUMBER IS NOT UNIQUE ACROSS CLIENTS.
   *
   * Clients number their own receipts, so "3" exists for Probioform AND for
   * BB Love Oils. This used to take the first row the API returned, which meant
   * clicking Probioform's receipt 3 could open BB Love Oils' - wrong company,
   * wrong items, wrong everything, and no sign anything was amiss.
   *
   * The grid row knows which client the operator clicked, so the pair is what is
   * matched. per-page is 50 rather than 5 because a shared number can have more
   * than five holders across the fleet. */
  async function fetchReceipt(receiptNum, companyCode) {
    const body = await apiGet(apiUrl(ROUTES.receiptHeader, {
      receipt_num: receiptNum,
      expand: RECEIPT_EXPAND,
      'per-page': 50,
    }));
    const rows = asArray(body);
    const want = String(companyCode || '').trim().toLowerCase();

    const sameNum = rows.filter(function (r) {
      return String(r.receipt_num) === String(receiptNum);
    });
    if (want) {
      for (let i = 0; i < sameNum.length; i++) {
        const code = sameNum[i].company && sameNum[i].company.company_code;
        if (String(code || '').trim().toLowerCase() === want) return sameNum[i];
      }
      // Asked for a client and that client's receipt is not here. Returning
      // somebody else's would be worse than returning nothing.
      if (sameNum.length) {
        warn('receipt ' + receiptNum + ' exists, but not for ' + companyCode +
             ' - refusing to open another client\'s receipt');
      }
      return null;
    }
    return sameNum[0] || rows[0] || null;
  }

  let _users = null;

  function readUserCache() {
    if (_users) return _users;
    try {
      const raw = sessionStorage.getItem(USER_CACHE_KEY);
      if (raw) { _users = JSON.parse(raw); return _users; }
    } catch (_) {}
    return null;
  }

  async function fetchUsers() {
    const cached = readUserCache();
    if (cached) return cached;
    try {
      const body = await apiGet(apiUrl(ROUTES.users, { 'per-page': 500, page: 1 }));
      const list = asArray(body)
        .filter(function (u) { return u && u.id != null && u.status !== 0; })
        .map(function (u) {
          return { id: u.id, name: u.name || u.username || ('User ' + u.id), username: u.username || '' };
        });
      _users = list;
      try { sessionStorage.setItem(USER_CACHE_KEY, JSON.stringify(list)); } catch (_) {}
      return list;
    } catch (e) {
      warn('user list unavailable:', e.message);
      _users = [];                      // do not retry on every keystroke
      return _users;
    }
  }

  /* ---- the client's item catalogue ------------------------------------------
   *
   * The discrepancy rows used to suggest only what the receipt declared, which
   * is backwards: the rows that matter most are the ones for stock that did NOT
   * arrive, or that arrived and was never declared. So the whole catalogue is
   * offered, with this receipt's own lines ranked first.
   *
   * Fetched once per company and cached for the session. ~400 rows for a real
   * client, four fields each, which is small enough to filter on every keystroke
   * without asking Canary7 anything. */
  const _items = {};

  async function fetchItems(companyId) {
    if (!companyId) return [];
    const key = String(companyId);
    if (_items[key]) return _items[key];
    try {
      const raw = sessionStorage.getItem(ITEM_CACHE_PREFIX + key);
      if (raw) { _items[key] = JSON.parse(raw); return _items[key]; }
    } catch (_) {}

    const list = [];
    const seen = {};
    let pageSize = 0;              // what the server gives, not what we ask for
    let truncated = false;
    try {
      for (let page = 1; page <= ITEM_PAGES; page++) {
        const body = await apiGet(apiUrl(ROUTES.items, {
          company_id: companyId,
          fields: 'id,item_code,description,status',
          'per-page': ITEM_PAGE,
          page: page,
        }));
        const rows = asArray(body);
        rows.forEach(function (it) {
          if (!it || !it.item_code || it.status === 0) return;
          const code = String(it.item_code);
          if (seen[code]) return;
          seen[code] = 1;
          list.push({ code: code, desc: it.description || '' });
        });
        if (!rows.length) break;                        // ran out
        if (!pageSize) pageSize = rows.length;          // the real page size
        if (rows.length < pageSize) break;              // a short page is the last
        if (page === ITEM_PAGES) truncated = true;      // hit our own ceiling
      }
    } catch (e) {
      warn('item list unavailable:', e.message);
      // Whatever arrived before the failure is still better than nothing, and
      // caching it stops a retry on every keystroke.
    }
    // A catalogue cut short is worth saying out loud: the operator would
    // otherwise just find that some items cannot be typed, with no reason given.
    if (truncated) warn('item list for company ' + key + ' hit the ' +
      (ITEM_PAGE * ITEM_PAGES) + ' item ceiling and may be incomplete');
    log('items for company ' + key + ':', list.length);
    _items[key] = list;
    try { sessionStorage.setItem(ITEM_CACHE_PREFIX + key, JSON.stringify(list)); } catch (_) {}
    return list;
  }

  /* MATCHES FROM THE FIRST CHARACTER TYPED, and narrows as more arrives. Every
   * token must appear somewhere in the code or the description, in any order, so
   * "50 moist" finds "ECOY-MOIST-50". Ranked: exact code, code prefix, any
   * word-start, then anywhere - and anything on this receipt is lifted above an
   * equally good match that is not. */
  function matchItems(list, query, onReceipt) {
    const q = String(query || '').trim().toLowerCase();
    const near = onReceipt || {};
    if (!q) {
      const first = list.filter(function (i) { return near[i.code]; });
      return (first.length ? first : list).slice(0, 8);
    }
    const tokens = q.split(/\s+/).filter(Boolean);
    const esc = function (s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
    const word = new RegExp('\\b' + esc(q));
    const scored = [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      const code = it.code.toLowerCase();
      const hay = code + ' ' + it.desc.toLowerCase();
      let ok = true;
      for (let t = 0; t < tokens.length; t++) {
        if (hay.indexOf(tokens[t]) === -1) { ok = false; break; }
      }
      if (!ok) continue;
      let score = 40;
      if (code === q) score = 0;
      else if (code.indexOf(q) === 0) score = 10;
      else if (word.test(hay)) score = 20;
      else if (hay.indexOf(q) !== -1) score = 30;
      if (near[it.code]) score -= 5;          // declared on this receipt
      scored.push({ it: it, score: score });
    }
    scored.sort(function (a, b) {
      if (a.score !== b.score) return a.score - b.score;
      return a.it.code.localeCompare(b.it.code);
    });
    return scored.slice(0, 8).map(function (s) { return s.it; });
  }

  /* Smart partial match. Every query token must appear somewhere in the name or
   * username, in any order, so "var zay" finds "Zaynne Varcoe". Ranked: exact,
   * then prefix, then word-start, then anywhere. */
  function matchUsers(list, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return list.slice(0, 8);
    const tokens = q.split(/\s+/).filter(Boolean);
    const scored = [];
    for (let i = 0; i < list.length; i++) {
      const u = list[i];
      const hay = (u.name + ' ' + u.username).toLowerCase();
      let ok = true;
      for (let t = 0; t < tokens.length; t++) {
        if (hay.indexOf(tokens[t]) === -1) { ok = false; break; }
      }
      if (!ok) continue;
      const name = u.name.toLowerCase();
      let score = 40;
      if (name === q) score = 0;
      else if (name.indexOf(q) === 0) score = 10;
      else if (new RegExp('\\b' + q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(hay)) score = 20;
      else if (hay.indexOf(q) !== -1) score = 30;
      scored.push({ u: u, score: score });
    }
    scored.sort(function (a, b) {
      if (a.score !== b.score) return a.score - b.score;
      return a.u.name.localeCompare(b.u.name);
    });
    return scored.slice(0, 8).map(function (s) { return s.u; });
  }

  /* ===========================================================================
   * RATE CARD  -  receivals.receival_ratecard, from the Malpa server
   *
   * WHY THE FORM READS IT. Every client is on a different rate card, and the
   * form was asking every client's receival for every line on it. Counting
   * 14-25kg cartons for a client who has no 14-25kg rate is work that cannot be
   * billed and a number nobody will ever look at - and worse, it buries the two
   * fields that DO bill under six that do not.
   *
   * The rules below are the rate card's, not the form's: a row appears when
   * there is a fee behind it.
   * ======================================================================== */

  function rateCardConfigured() {
    return RATE_CARD_URL.indexOf('http') === 0;
  }

  /* The server answers as card 824 did: columns and rows, rows being ARRAYS. Mapped by column
   * NAME rather than by position, so adding a fee to the view cannot silently
   * shift every rate by one. (malpa-pack reads card 581 by position; it gets
   * away with it on two columns, and this one has eighteen.) */
  function rowsToRates(payload) {
    const d = (payload && (payload.data || payload)) || {};
    const cols = d.cols || [];
    const rows = d.rows || [];
    const at = {};
    cols.forEach(function (c, i) { if (c && c.name) at[c.name] = i; });
    if (at.company_code === undefined) {
      throw new Error('the rate card came back with no company_code column');
    }
    const num = function (r, name) {
      const i = at[name];
      if (i === undefined) return null;
      const v = r[i];
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return isFinite(n) ? n : null;
    };
    const out = {};
    rows.forEach(function (r) {
      const code = String(r[at.company_code] || '').trim();
      if (!code) return;
      out[code.toUpperCase()] = {
        company_code:              code,
        carton_receival_less_14kg: num(r, 'carton_receival_less_14kg'),
        carton_receival_more_14kg: num(r, 'carton_receival_more_14kg'),
        pallet_receival:           num(r, 'pallet_receival'),
        restack_pallet:            num(r, 'restack_pallet'),
        carton_sort_fee_item:      num(r, 'carton_sort_fee_item'),
        carton_sort_fee_sku:       num(r, 'carton_sort_fee_sku'),
        pallet_disposal:           num(r, 'pallet_disposal'),
        adhoc_labour:              num(r, 'adhoc_labour'),
      };
    });
    return out;
  }

  function fetchRates() {
    return serverRequest('GET', '/receivallog/ratecard', null, 20000)
      .then(function (body) {
        try { return rowsToRates(body); }
        catch (e) { throw new Error('rate card unreadable: ' + e.message); }
      });
  }

  /* THE RULES, as one pure function so they can be tested without a DOM.
   *
   * `rate` is one company's row, or null when the client is not on the card at
   * all - and THAT case shows everything. A client missing from the rate card is
   * far more likely to be a gap in the card than a client who genuinely gets
   * nothing counted, and hiding a row silently loses billable work, while
   * showing a spare one costs a glance. */
  function ratePlan(rate) {
    const has = function (v) { return v !== null && v !== undefined; };

    if (!rate) {
      return {
        found: false, hourly: false, note: null,
        questions: { container_delivery: true, carton_receival: true,
                     pallet_receival: true, multi_sku_cartons: true },
        kids: { carton_qty_0_14: true, carton_qty_14_25: true,
                pallet_qty: true, restack_pallet_qty: true,
                multi_sku_total_qty: true, multi_sku_count: true,
                container_type: true, unpack_type: true },
      };
    }

    const c14     = has(rate.carton_receival_less_14kg);
    const c25     = has(rate.carton_receival_more_14kg);
    const pallet  = has(rate.pallet_receival);
    const restack = has(rate.restack_pallet);
    const sortItem = has(rate.carton_sort_fee_item);
    const sortSku  = has(rate.carton_sort_fee_sku);

    const carton = c14 || c25;
    const multi  = sortItem || sortSku;
    // Neither cartons nor pallets are counted for this client, so there is no
    // per-unit receival rate at all - the work is billed on the clock.
    const hourly = !carton && !pallet;

    const kids = {
      container_type: true,
      unpack_type: true,
      carton_qty_0_14:  c14,
      carton_qty_14_25: c25,
      pallet_qty:       pallet,
      restack_pallet_qty: restack,
      // The two sort fees are charged per item OR per sku, never both (27 and
      // 23 of 59 clients, no overlap), so each fee surfaces only its own row.
      multi_sku_total_qty: sortItem,
      multi_sku_count:     sortSku,
    };
    const questions = {
      container_delivery: true,          // never rate-gated: it is a fact about the delivery
      carton_receival: carton,
      pallet_receival: pallet,
      multi_sku_cartons: multi,
    };

    /* The counted-anyway clients. Forcing a KID on also forces its question on -
     * a row inside a question that cannot be opened would be invisible, which is
     * the exact bug this feature is meant to be the opposite of. */
    const forced = ALWAYS_COUNT[String(rate.company_code || '').trim().toUpperCase()] || [];
    forced.forEach(function (key) {
      kids[key] = true;
      QUESTIONS.forEach(function (q) {
        if (q.kids.some(function (k) { return k.key === key; })) questions[q.key] = true;
      });
    });

    return {
      found: true,
      hourly: hourly,
      counted: forced.length > 0,
      note: hourly
        ? 'Client is Billed at an Hourly Rate'
        : null,
      questions: questions,
      kids: kids,
    };
  }

  /* ===========================================================================
   * THE MALPA SERVER  -  canary7-proxy /receivallog (proxy/receivallog_route.py)
   *
   * One POST, four modes - list / get / save / ticket - with the replies the
   * Retool workflow used to give, so nothing past this point changed in 1.10.0.
   * Who is asking is the operator's own Canary7 bearer: the server reads it back
   * from Canary7 and records the name Canary7 gives.
   * ======================================================================== */

  /* A reply the server refused, as a sentence for the operator. */
  function serverError(res) {
    let body = null;
    try { body = JSON.parse(res.responseText); } catch (_) {}
    const said = body && (body.error || body.not_configured);
    if (res.status === 401) return 'your Canary7 session was not recognised - sign in to Canary7 again';
    if (res.status === 503 && body && body.not_configured) {
      return 'the Malpa server is not set up for receival logs yet (' + body.not_configured + ') - tell the office';
    }
    return 'the Malpa server answered ' + res.status + (said ? ': ' + said : '');
  }

  function serverRequest(method, path, payload, timeout) {
    return new Promise(function (resolve, reject) {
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
        method: method,
        url: PROXY + path,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + token,
          'x-warehouse-id': String(WAREHOUSE_ID),
        },
        data: payload === null ? undefined : JSON.stringify(payload),
        timeout: timeout || 20000,
        onload: function (res) {
          if (res.status < 200 || res.status >= 300) {
            reject(new Error(serverError(res)));
            return;
          }
          try { resolve(JSON.parse(res.responseText)); }
          catch (e) { reject(new Error('the Malpa server sent a reply that could not be read')); }
        },
        onerror:   function () { reject(new Error('the Malpa server could not be reached (are you on the warehouse network?)')); },
        ontimeout: function () { reject(new Error('the Malpa server did not answer in time')); },
      });
    });
  }

  /* ASK THE SITE TO SOFT ALLOCATE THIS RECEIPT'S STOCK (v1.11.0). Resolves with
   * the site's answer ({ queued, already, items, message }); rejects with a
   * sentence for the operator. Never throws into the caller's ticket path. */
  function allocateReceipt(rec) {
    return new Promise(function (resolve, reject) {
      if (typeof GM_xmlhttpRequest !== 'function') {
        reject(new Error('GM_xmlhttpRequest is unavailable'));
        return;
      }
      const token = getToken();
      if (!token) {
        reject(new Error('not signed in to Canary7 in this browser'));
        return;
      }
      GM_xmlhttpRequest({
        method: 'POST',
        url: siteBase() + '/api/receivals/allocate',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: 'Bearer ' + token,
        },
        data: JSON.stringify({
          receiptNum: rec.receipt_num,
          companyCode: rec.company_code,
          warehouseId: WAREHOUSE_ID,
        }),
        timeout: 30000,
        onload: function (res) {
          let body = null;
          try { body = JSON.parse(res.responseText); } catch (_) {}
          if (res.status >= 200 && res.status < 300 && body && body.ok) {
            resolve(body);
            return;
          }
          reject(new Error((body && body.message) || ('the site answered ' + res.status)));
        },
        onerror:   function () { reject(new Error('the site could not be reached')); },
        ontimeout: function () { reject(new Error('the site did not answer in time')); },
      });
    });
  }

  function serverCall(payload) {
    // A Zendesk ticket is two or three calls from the server to Zendesk: give it longer.
    return serverRequest('POST', '/receivallog', payload, payload && payload.mode === 'ticket' ? 60000 : 20000);
  }

  /* ===========================================================================
   * STATE
   * ======================================================================== */

  /* ONE LIST, FETCHED ONCE.
   *
   * v1.4 asked Retool which of the receipts currently on screen were billed,
   * and cached each answer for 60s. That needed a debounce, a TTL and an
   * in-flight set - and the debounce is what the v1.4.3 mutation loop starved,
   * so the lookup never ran and nothing ever ticked. There is nothing to starve
   * here: one call fills `billed`, and the column paints straight from it.
   *
   * The table holds one row per billed receipt, so the whole list is a few
   * thousand short strings at worst. If it ever gets big enough to matter, give
   * the list mode a date window - not a per-screenful cache. */
  /* TWO SETS, BECAUSE THEY ARE TWO DIFFERENT FACTS.
   *
   *   logged  - the form has been filled in and saved. Work was recorded.
   *   billed  - the receival log has reached the client, which only Submit ZDT
   *             does. This is the one that means money.
   *
   * Save used to tick the box, so a receipt nobody had told the client about
   * looked identical to one that had been sent. Billed is a subset of logged:
   * the ticket is raised from a saved record, always.
   *
   * BILLED NEVER GOES BACKWARDS. Editing a record after the ticket has gone
   * leaves the row billed - the ticket exists, and un-ticking it would say the
   * client had not been told when they had. */
  const State = {
    logged: null,          // Set of receipt numbers, or null = not loaded yet
    billed: null,          // Subset of the above: those with a Zendesk ticket
    loading: false,
    open: null,
    opener: null,
    statusError: null,     // why the last load failed, if it did
    rates: null,           // company_code (upper) -> rate row, or null = not loaded
    ratesError: null,
  };

  /* The rate card, fetched once per session and cached. It changes when a
   * contract changes, which is not something that happens mid-shift, so a stale
   * read within one session is not a risk worth a request per form. */
  async function loadRates(reason) {
    if (State.rates) return State.rates;
    try {
      const raw = sessionStorage.getItem(RATE_CACHE_KEY);
      if (raw) { State.rates = JSON.parse(raw); return State.rates; }
    } catch (_) {}
    try {
      State.rates = await fetchRates();
      State.ratesError = null;
      log('rate card loaded:', Object.keys(State.rates).length, 'clients',
          reason ? '(' + reason + ')' : '');
      try { sessionStorage.setItem(RATE_CACHE_KEY, JSON.stringify(State.rates)); } catch (_) {}
    } catch (e) {
      // NOT FATAL, AND NOT A REASON TO HIDE ANYTHING. Without the card every
      // row surfaces, which is exactly how the form behaved before this existed.
      warn('rate card unavailable:', e.message);
      State.ratesError = e.message || 'the rate card could not be read';
      State.rates = null;
    }
    return State.rates;
  }

  function rateFor(companyCode) {
    if (!State.rates || !companyCode) return null;
    return State.rates[String(companyCode).trim().toUpperCase()] || null;
  }

  /* WHAT IDENTIFIES A RECEIVAL LOG.
   *
   * NOT the receipt number. Clients number their own receipts, so "3" belongs to
   * Probioform and to BB Love Oils at the same time. Keyed on the number alone,
   * logging one ticked the other's row on the grid, and saving one OVERWROTE the
   * other's record - the same key, the same row in the table.
   *
   * A workflow from before this split returns bare numbers; those are kept under
   * a receipt-only key and still match, so an older webhook keeps working rather
   * than reporting every receipt as unlogged. */
  const KEY_SEP = '\u241f';
  function keyOf(receiptNum, companyCode) {
    return String(receiptNum) + KEY_SEP + String(companyCode || '').trim().toUpperCase();
  }

  function inSet(set, receiptNum, companyCode) {
    if (!set) return false;
    return set.has(keyOf(receiptNum, companyCode)) || set.has(String(receiptNum));
  }

  // 'billed' | 'logged' | 'none'. One value, so the painter cannot be handed a
  // pair that contradicts itself.
  function statusOf(receiptNum, companyCode) {
    if (inSet(State.billed, receiptNum, companyCode)) return 'billed';
    if (inSet(State.logged, receiptNum, companyCode)) return 'logged';
    return 'none';
  }

  function isBilled(receiptNum, companyCode) {
    return statusOf(receiptNum, companyCode) === 'billed';
  }

  /* The whole billed list, in one call. Called on page load, after a save, and
   * when the operator clicks the column header. Nothing else triggers it. */
  async function loadBilled(reason) {
    if (State.loading) return false;
    State.loading = true;
    try {
      const out = await serverCall({ mode: 'list' });

      /* A REPLY WITHOUT A billed ARRAY IS A FAILURE, NOT AN EMPTY LIST.
       * This is the v1.4.0 bug: Retool returns data to the caller ONLY through
       * a Response block, and with a plain code block at the end the webhook
       * answered with its own run payload. Reading `out.billed` as undefined
       * and falling back to [] marked every receipt "not billed" in silence. */
      if (!out || !Array.isArray(out.billed)) {
        throw new Error('the Malpa server did not return a billed list');
      }

      const toKeys = function (list) {
        return new Set((list || []).map(function (e) {
          // {r, c} from a current workflow; a bare receipt number from an old one.
          if (e && typeof e === 'object') return keyOf(e.r, e.c);
          return String(e);
        }));
      };
      State.billed = toKeys(out.billed);
      // A workflow from before the split returns no `logged` key at all. Falling
      // back to the billed list keeps that install working exactly as it did,
      // rather than showing every receipt as never logged.
      State.logged = toKeys(Array.isArray(out.logged) ? out.logged : out.billed);
      State.statusError = null;
      log('billed list loaded:', State.logged.size, 'logged,',
          State.billed.size, 'billed', reason ? '(' + reason + ')' : '');
      return true;
    } catch (e) {
      warn('billed list failed:', e.message);
      State.statusError = e.message || 'the lookup failed';
      return true;                       // repaint, so the column shows it
    } finally {
      State.loading = false;
    }
  }

  function reloadBilled(reason) {
    loadBilled(reason).then(function () { try { watch(); } catch (_) {} });
  }

  /* ===========================================================================
   * DOM PRIMITIVES  -  createElement + textContent only, never innerHTML
   * ======================================================================== */

  let uid = 0;
  function nextId(prefix) { uid += 1; return 'rcl-' + prefix + '-' + uid; }

  function mk(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function injectCss() {
    if (document.getElementById(IDS.style)) return;
    const s = document.createElement('style');
    s.id = IDS.style;
    s.textContent = CSS;
    const head = document.head || document.documentElement || document.body;
    if (head) head.appendChild(s);
  }

  function paintCrash(err) {
    try {
      const box = document.getElementById(IDS.crash) || document.createElement('div');
      box.id = IDS.crash;
      box.textContent = TAG + ' ' + VERSION + '\n' +
        (err && err.message ? err.message : String(err)) + '\n\n' +
        (err && err.stack ? err.stack : '(no stack)');
      if (!box.parentNode) (document.body || document.documentElement).appendChild(box);
    } catch (_) {}
  }

  let toastTimer = null;

  function removeToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    const t = document.getElementById(IDS.toast);
    if (t && t.remove) t.remove();
  }

  function showToast(title, lines) {
    removeToast();
    const box = mk('div');
    box.id = IDS.toast;
    box.setAttribute('role', 'status');
    box.appendChild(mk('div', 'rcl-t-h', title));
    if (lines && lines.length) {
      const d = mk('div', 'rcl-t-b');
      lines.forEach(function (l) { d.appendChild(mk('div', null, l)); });
      box.appendChild(d);
    }
    box.addEventListener('click', removeToast);
    (document.body || document.documentElement).appendChild(box);
    toastTimer = setTimeout(removeToast, TOAST_MS);
  }

  /* ===========================================================================
   * THE BILLED COLUMN
   * ======================================================================== */

  function onRoute() {
    try {
      let h = String(location.hash || '').trim();
      if (!h) return false;
      if (h.charAt(0) !== '#') h = '#' + h;
      return ROUTE_RE.test(h);
    } catch (_) { return false; }
  }

  function isVisible(el) {
    try {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch (_) { return false; }
  }

  function findGrids(doc) {
    const out = [];
    let all;
    try { all = (doc || document).querySelectorAll('.ag-root-wrapper'); } catch (_) { return out; }
    for (let i = 0; i < all.length; i++) {
      const g = all[i];
      if (!isVisible(g)) continue;
      if (!g.querySelector('.ag-header-cell[col-id="' + COL_RECEIPT + '"]')) continue;
      out.push(g);
    }
    return out;
  }

  function cellText(row, colId) {
    const c = row.querySelector('.ag-cell[col-id="' + colId.replace(/"/g, '\\"') + '"]');
    return c ? String(c.textContent || '').trim() : '';
  }

  /* THREE STATES IN ONE BOX, because there is one box's worth of room: the lane
   * is 46px inside C7's 86px cell and the rest is the "..." menu at its
   * narrowest. Two separate columns would need a grid API this page does not
   * give us, and two half-size ticks on a handheld are worse than one clear one.
   *
   *   none    empty box
   *   logged  grey tick   - the form is filled in, the client has not been told
   *   billed  solid tick  - the receival log has gone to the client
   */
  function paintBox(box, state, unknown) {
    const receipt = box.dataset.rclReceipt || 'this receipt';
    // Tolerate the old boolean signature: some callers passed `billed` directly.
    if (state === true) state = 'billed';
    else if (state === false) state = 'none';
    const billed = state === 'billed';
    const logged = state === 'logged';

    /* IDEMPOTENT ON PURPOSE - THIS IS A MUTATION-LOOP GUARD, NOT A MICRO-
     * OPTIMISATION. The tick lives inside C7's own grid cell, so every write
     * here is a mutation the observer sees. Writing unconditionally meant
     * scan -> repaint -> mutation -> scan -> repaint, forever, which re-armed
     * the status debounce on every frame so the lookup never ran. */
    const want = (unknown ? 'unknown:' + State.statusError : state) + '|' + receipt;
    if (box.dataset.rclState === want) return;
    box.dataset.rclState = want;

    box.classList.remove('rcl-on', 'rcl-logged', 'rcl-unknown');

    // UNKNOWN IS NOT THE SAME AS NOT BILLED, and must not look like it.
    if (unknown) {
      box.textContent = '?';
      box.classList.add('rcl-unknown');
      box.setAttribute('aria-checked', 'mixed');
      box.setAttribute('aria-label', 'Billed status unavailable for ' + receipt);
      box.title = 'Billed status unavailable — ' + State.statusError +
        '\nThe form still opens, and submitting still works.';
      return;
    }

    box.textContent = (billed || logged) ? '✓' : '';
    if (billed) box.classList.add('rcl-on');
    if (logged) box.classList.add('rcl-logged');

    // 'mixed' for logged is not a fudge: the row IS partly done. A screen reader
    // saying "checked" for a receipt the client has not been told about would be
    // the same lie the solid tick used to tell.
    box.setAttribute('aria-checked', billed ? 'true' : (logged ? 'mixed' : 'false'));
    box.setAttribute('aria-label',
      (billed ? 'Billed. Open the receival log for '
              : logged ? 'Logged but not billed. Open the receival log for '
                       : 'Not logged. Fill in the receival log for ') + receipt);
    box.title = billed
      ? 'Billed — the receival log has gone to the client'
      : logged
        ? 'Logged, not billed — saved, but no ticket has been sent yet'
        : 'Not logged — fill in the receival log';
  }

  function makeLane(extraClass) {
    return mk('span', 'rcl-lane' + (extraClass ? ' ' + extraClass : ''));
  }

  function injectHeader(grid) {
    const h = grid.querySelector('.ag-header-cell[col-id="' + COL_ANCHOR + '"]');
    if (!h) return;
    if (h.querySelector('.rcl-lane')) return;
    const lane = makeLane('rcl-lane-head');
    lane.textContent = 'Finished';
    lane.id = IDS.laneHead;
    // The header is the refresh control: someone else may have billed a receipt
    // on another machine since this page loaded.
    lane.setAttribute('role', 'button');
    lane.setAttribute('tabindex', '0');
    lane.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      reloadBilled('header click');
    }, true);
    if (h.firstChild) h.insertBefore(lane, h.firstChild);
    else h.appendChild(lane);
  }

  function injectRows(grid) {
    const rows = grid.querySelectorAll('.ag-center-cols-container .ag-row');
    const seen = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const anchor = row.querySelector('.ag-cell[col-id="' + COL_ANCHOR + '"]');
      if (!anchor) continue;
      const receipt = cellText(row, COL_RECEIPT);
      if (!receipt) continue;
      seen.push(receipt);

      let lane = anchor.querySelector('.rcl-lane');
      let box;
      if (!lane) {
        lane = makeLane(null);
        box = mk('button', 'rcl-box');
        box.setAttribute('type', 'button');
        box.setAttribute('role', 'checkbox');
        // CAPTURE-PHASE GUARD. The cell and the row both listen for clicks
        // (row select, and C7's own "..." menu lives in this cell), so the
        // event is stopped before it can reach either.
        box.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
          openForm(box.dataset.rclReceipt, box.dataset.rclCompany, box);
        }, true);
        box.addEventListener('mousedown', function (ev) { ev.stopPropagation(); }, true);
        box.addEventListener('keydown', function (ev) {
          if (ev.key === ' ' || ev.key === 'Enter') {
            ev.preventDefault();
            ev.stopPropagation();
            openForm(box.dataset.rclReceipt, box.dataset.rclCompany, box);
          }
        }, true);
        lane.appendChild(box);
        if (anchor.firstChild) anchor.insertBefore(lane, anchor.firstChild);
        else anchor.appendChild(lane);
      } else {
        box = lane.querySelector('.rcl-box');
      }
      if (!box) continue;

      // Every write below is conditional for the same reason paintBox is: an
      // unconditional write is a mutation, and a mutation starts another scan.
      if (box.dataset.rclReceipt !== receipt) box.dataset.rclReceipt = receipt;
      const company = cellText(row, COL_COMPANY);
      if (box.dataset.rclCompany !== company) box.dataset.rclCompany = company;

      const loaded = State.billed !== null;
      const unknown = !loaded && !!State.statusError;
      const pending = !loaded && !unknown;
      if (box.classList.contains('rcl-pending') !== pending) {
        box.classList.toggle('rcl-pending', pending);
      }
      paintBox(box, loaded ? statusOf(receipt, company) : 'none', unknown);
    }
    return seen;
  }

  function removeInjected() {
    const lanes = document.querySelectorAll('.rcl-lane');
    for (let i = 0; i < lanes.length; i++) if (lanes[i].remove) lanes[i].remove();
  }

  function watch() {
    if (!onRoute()) { removeInjected(); return false; }
    const grids = findGrids(document);
    if (!grids.length) { removeInjected(); return false; }
    let all = [];
    for (let i = 0; i < grids.length; i++) {
      injectHeader(grids[i]);
      all = all.concat(injectRows(grids[i]));
    }
    const head = document.getElementById(IDS.laneHead);
    if (head) {
      // Idempotent for the same reason paintBox is: an unconditional write
      // here is a mutation, and a mutation starts another scan.
      const wantHead = State.statusError ? 'bad:' + State.statusError : 'ok';
      if (head.dataset.rclState !== wantHead) {
        head.dataset.rclState = wantHead;
        if (State.statusError) {
          head.textContent = 'Billed ?';
          head.classList.add('rcl-lane-bad');
          head.title = 'Billed status unavailable \u2014 ' + State.statusError;
        } else {
          head.textContent = 'Finished';
          head.classList.remove('rcl-lane-bad');
          head.title = 'Click to re-check which receipts are billed';
        }
      }
    }
    return true;
  }

  /* ===========================================================================
   * THE FORM
   * ======================================================================== */

  const CONTAINER_TYPES = ['40FT Container', '20FT Container'];
  const UNPACK_TYPES    = ['Palletised', 'Loose'];

  const QUESTIONS = [
    { key: 'container_delivery', label: 'Container delivery', kids: [
      { key: 'container_type', kind: 'select', label: 'Container type', options: CONTAINER_TYPES },
      { key: 'unpack_type',    kind: 'select', label: 'Unpack type',    options: UNPACK_TYPES },
    ] },
    { key: 'carton_receival', label: 'Carton receival',
      note: 'delivered on a multi sku pallet, or no pallet', kids: [
      { key: 'carton_qty_0_14',  kind: 'qty', label: 'Carton quantity, 0–14kg',  unit: 'cartons' },
      { key: 'carton_qty_14_25', kind: 'qty', label: 'Carton quantity, 14–25kg', unit: 'cartons' }, // gitleaks:allow (form field key)
    ] },
    { key: 'pallet_receival', label: 'Pallet receival', note: 'single sku pallet', kids: [
      { key: 'pallet_qty',         kind: 'qty', label: 'Pallet quantity', unit: 'pallets' },
      { key: 'restack_pallet_qty', kind: 'qty', label: 'Restack pallet',  unit: 'pallets',
        hint: 'single sku pallet, bad pallet' },
    ] },
    { key: 'multi_sku_cartons', label: 'Multi sku cartons', kids: [
      { key: 'multi_sku_total_qty', kind: 'qty', label: 'Total quantity in multi sku cartons', unit: 'units' },
      { key: 'multi_sku_count',     kind: 'qty', label: 'Number of skus in multi sku cartons', unit: 'skus' },
    ] },
  ];

  const KIDS = QUESTIONS.reduce(function (acc, q) {
    q.kids.forEach(function (k) { acc.push({ parent: q.key, spec: k }); });
    return acc;
  }, []);

  const F = {};          // live field handles for the open form

  function todayISO() {
    const d = new Date();
    const p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function toLocalInput(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
           'T' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function fromLocalInput(v) {
    if (!v) return null;
    const d = new Date(v);
    if (isNaN(d.getTime())) return null;
    return d.toISOString();
  }

  /* CANARY7 IS MYSQL, AND MYSQL HAS A ZERO DATE.
   *
   * A receipt header whose date was never set comes back as "0000-00-00", which
   * is a legal MySQL value and not a legal date anywhere else - Postgres rejects
   * it outright ("date/time field value out of range"), and the whole save fails
   * on a field the operator never touched and cannot see.
   *
   * Anything that is not a real YYYY-MM-DD is treated as no date at all, which
   * is what a zero date means. */
  function safeDate(v) {
    const s = String(v === null || v === undefined ? '' : v).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    if (s.indexOf('0000-') === 0) return null;
    const d = new Date(s + 'T00:00:00Z');
    if (isNaN(d.getTime())) return null;
    // Round-tripped, so 2026-02-31 is rejected rather than rolled into March.
    return d.toISOString().slice(0, 10) === s ? s : null;
  }

  function numOrNull(v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    if (!isFinite(n)) return null;
    return Math.round(n);
  }

  // minutes -> "1h 30m" / "45m" / "2h". The billable number, spelled out.
  function humanDuration(ms) {
    const mins = Math.round(ms / 60000);
    if (mins < 60) return mins + 'm';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? h + 'h ' + m + 'm' : h + 'h';
  }

  /* ---- field builders ------------------------------------------------------ */

  function input(type) {
    const i = document.createElement('input');
    i.type = type;
    i.className = 'rcl-i';
    i.id = nextId('i');
    return i;
  }

  /* A select with a blank first option. `keep` is an existing value that is not
   * in the list - a record saved before an option was renamed - and it is added
   * as an option rather than silently resetting the field to blank. Same rule as
   * the disclosure blocks: a change made later never eats data saved earlier. */
  function selectOf(options, keep) {
    const s = document.createElement('select');
    s.className = 'rcl-i';
    s.id = nextId('s');
    const blank = document.createElement('option');
    blank.value = '';
    blank.textContent = 'Select…';
    s.appendChild(blank);
    const all = options.slice();
    if (keep && all.indexOf(keep) === -1) all.push(keep);
    all.forEach(function (t) {
      const o = document.createElement('option');
      o.value = t;
      o.textContent = t;
      s.appendChild(o);
    });
    return s;
  }

  // a number and its unit inside one border
  function numberWithUnit(unit) {
    const wrap = mk('span', 'rcl-num');
    const i = input('number');
    i.step = '1';
    i.inputMode = 'numeric';
    wrap.appendChild(i);
    if (unit) {
      const u = mk('span', 'rcl-unit', unit);
      u.setAttribute('aria-hidden', 'true');
      wrap.appendChild(u);
    }
    return { wrap: wrap, input: i };
  }

  function attachError(wrap, control) {
    const err = mk('div', 'rcl-err');
    err.id = control.id + '-err';
    err.hidden = true;
    wrap.appendChild(err);
    control._rclErr = err;
    control.addEventListener('input', function () { clearFieldError(control); });
    return err;
  }

  function field(parent, labelText, control, opts) {
    const o = opts || {};
    const wrap = mk('div', 'rcl-f');
    const label = mk('label', 'rcl-l', labelText);
    label.setAttribute('for', control.id);
    if (o.required) {
      const star = mk('span', 'rcl-req', '*');
      star.setAttribute('aria-hidden', 'true');
      label.appendChild(star);
      control.setAttribute('aria-required', 'true');
    }
    wrap.appendChild(label);
    wrap.appendChild(control);
    attachError(wrap, control);
    parent.appendChild(wrap);
    return wrap;
  }

  function clearFieldError(control) {
    if (!control || !control._rclErr) return;
    control.removeAttribute('aria-invalid');
    control._rclErr.hidden = true;
    control._rclErr.textContent = '';
    const described = String(control.getAttribute('aria-describedby') || '')
      .split(/\s+/).filter(function (x) { return x && x !== control._rclErr.id; });
    if (described.length) control.setAttribute('aria-describedby', described.join(' '));
    else control.removeAttribute('aria-describedby');
  }

  function setFieldError(control, msg) {
    if (!control || !control._rclErr) return;
    control.setAttribute('aria-invalid', 'true');
    control._rclErr.textContent = msg;
    control._rclErr.hidden = false;
    const described = String(control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    if (described.indexOf(control._rclErr.id) === -1) described.push(control._rclErr.id);
    control.setAttribute('aria-describedby', described.join(' '));
  }

  /* Yes/No. Native radios underneath - arrow keys, form semantics and screen
   * reader announcement all come free. SELECTION IS A FILL; focus is an outer
   * ring on the segment. The two are never the same treatment. */
  function segmented(onChange) {
    const group = mk('div', 'rcl-seg');
    group.setAttribute('role', 'radiogroup');
    const name = nextId('yn');
    const opts = [];

    const paint = function () {
      opts.forEach(function (o) {
        if (o.radio.checked) o.label.classList.add('rcl-seg-on');
        else o.label.classList.remove('rcl-seg-on');
      });
    };

    [['yes', 'Yes'], ['no', 'No']].forEach(function (pair) {
      const label = mk('label', 'rcl-seg-o rcl-seg-' + pair[0]);
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = name;
      radio.value = pair[0];
      radio.addEventListener('change', function () { paint(); if (onChange) onChange(); });
      // KEYBOARD FOCUS ONLY. The radio is visually hidden, so the ring has to be
      // painted on the label - but painting it on every focus meant a mouse
      // click left an outline around the filled segment, which is the "doesn't
      // fill properly" report. :focus-visible answers false for a pointer
      // focus; the try/catch is for engines that do not know the selector, and
      // there the ring simply never appears rather than always appearing.
      radio.addEventListener('focus', function () {
        let keyboard = true;
        try { keyboard = radio.matches(':focus-visible'); } catch (_) { keyboard = false; }
        if (keyboard) label.classList.add('rcl-seg-focus');
      });
      radio.addEventListener('blur',  function () { label.classList.remove('rcl-seg-focus'); });
      label.appendChild(radio);
      label.appendChild(mk('span', null, pair[1]));
      group.appendChild(label);
      opts.push({ radio: radio, label: label });
    });

    return {
      el: group,
      get: function () { return opts[0].radio.checked ? true : (opts[1].radio.checked ? false : null); },
      set: function (v) { opts[0].radio.checked = v === true; opts[1].radio.checked = v === false; paint(); },
      label: function (t) { group.setAttribute('aria-label', t); },
    };
  }

  /* ---- progressive disclosure ---------------------------------------------- */

  function childHasValue(spec) {
    const f = F[spec.key];
    return !!f && String(f.value || '').trim() !== '';
  }

  function applyDisclosure() {
    QUESTIONS.forEach(function (q) {
      const block = F['_kids_' + q.key];
      if (!block) return;
      // A question this client is not charged for stays shut whatever is in it.
      if (F._plan && F._plan.questions[q.key] === false) {
        block.classList.add('rcl-hidden');
        block.setAttribute('aria-hidden', 'true');
        return;
      }
      const answered = F[q.key] ? F[q.key].get() : null;
      const show = answered === true || q.kids.some(childHasValue);
      if (show) block.classList.remove('rcl-hidden');
      else block.classList.add('rcl-hidden');
      block.setAttribute('aria-hidden', show ? 'false' : 'true');
      if (F[q.key]) F[q.key].el.setAttribute('aria-expanded', show ? 'true' : 'false');
    });
    updateProgress();
  }

  function clearChildren(q) {
    q.kids.forEach(function (k) {
      const f = F[k.spec ? k.spec.key : k.key];
      if (!f) return;
      f.value = '';
      clearFieldError(f);
    });
  }

  function updateProgress() {
    const el = document.getElementById(IDS.progress);
    if (!el) return;
    // Only questions this client is actually asked. A hidden question can never
    // be answered, so counting it would leave the footer permanently nagging.
    const left = QUESTIONS.filter(function (q) {
      if (F._plan && F._plan.questions[q.key] === false) return false;
      return F[q.key] && F[q.key].get() === null;
    }).length;
    el.textContent = left === 0
      ? 'All questions answered'
      : left + (left === 1 ? ' question unanswered' : ' questions unanswered');
  }

  /* THE ACCUMULATED TOTAL. Two people on a container for two hours each is four
   * hours of labour, so the rows ADD - this is not the wall-clock span from the
   * earliest start to the latest finish, and it is not meant to be. */
  function updateTotals() {
    if (!F._whoList) return;
    const rows = F._whoList.querySelectorAll('.rcl-who');
    let total = 0;
    let anyBad = false;
    for (let i = 0; i < rows.length; i++) {
      const mins = rowMinutes(rows[i]);
      const cell = rows[i].querySelector('.rcl-mins');
      if (cell) {
        cell.classList.remove('rcl-mins-bad');
        if (mins === null) cell.textContent = '—';
        else if (mins < 0) { cell.textContent = 'ends first'; cell.classList.add('rcl-mins-bad'); anyBad = true; }
        else cell.textContent = humanDuration(mins * 60000);
      }
      if (mins !== null && mins > 0) total += mins;
    }
    const chip = document.getElementById(IDS.duration);
    if (!chip) return;
    chip.classList.remove('rcl-dur-bad', 'rcl-dur-on');
    if (anyBad) { chip.textContent = 'Check the times'; chip.classList.add('rcl-dur-bad'); return; }
    if (!total) { chip.textContent = 'Total —'; return; }
    chip.textContent = 'Total ' + humanDuration(total * 60000);
    chip.classList.add('rcl-dur-on');
  }

  // Minutes worked on one row, or null when either time is missing. Negative
  // when finish is before start, which the caller reports rather than hides.
  function rowMinutes(row) {
    const start = row.querySelector('.rcl-t-start');
    const finish = row.querySelector('.rcl-t-finish');
    if (!start || !finish || !start.value || !finish.value) return null;
    const a = hhmmToMinutes(start.value);
    const b = hhmmToMinutes(finish.value);
    if (a === null || b === null) return null;
    return b - a;
  }

  function hhmmToMinutes(v) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(v || ''));
    if (!m) return null;
    const h = Number(m[1]), mi = Number(m[2]);
    if (!isFinite(h) || !isFinite(mi)) return null;
    return h * 60 + mi;
  }

  // A time on the log date, as an instant. The log date is the one date on the
  // form, which is exactly why the rows only ask for a time.
  function instantOn(dateStr, hhmm) {
    if (!dateStr || !hhmm) return null;
    const d = new Date(dateStr + 'T' + (String(hhmm).length === 5 ? hhmm : hhmm.slice(0, 5)) + ':00');
    if (isNaN(d.getTime())) return null;
    return d.toISOString();
  }

  function minutesToHHMM(mins) {
    if (mins === null || mins === undefined) return '';
    const p = function (x) { return String(x).padStart(2, '0'); };
    return p(Math.floor(mins / 60)) + ':' + p(mins % 60);
  }

  // An instant back to the "HH:MM" its row wants, in local time.
  function isoToHHMM(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const p = function (x) { return String(x).padStart(2, '0'); };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function buildQuestions(parent) {
    QUESTIONS.forEach(function (q) {
      const line = mk('div', 'rcl-q');
      const text = mk('div', 'rcl-q-t');
      text.appendChild(mk('div', 'rcl-q-n', q.label));
      if (q.note) text.appendChild(mk('div', 'rcl-q-s', q.note));

      const seg = segmented(function () {
        if (seg.get() !== true) clearChildren(q);
        applyDisclosure();
      });
      seg.label(q.label);
      line.appendChild(text);
      line.appendChild(seg.el);
      parent.appendChild(line);

      const kids = mk('div', 'rcl-kids');
      kids.id = nextId('kids');
      kids.setAttribute('role', 'group');
      kids.setAttribute('aria-label', q.label + ' detail');
      q.kids.forEach(function (k) {
        const kid = mk('div', 'rcl-kid' + (k.wide ? ' rcl-kid-wide' : ''));
        const left = mk('div', 'rcl-kid-l');
        const kLabel = mk('label', null, k.label);
        left.appendChild(kLabel);
        if (k.hint) left.appendChild(mk('div', 'rcl-hint', k.hint));
        let control;
        if (k.kind === 'select') {
          control = selectOf(k.options);
          kid.classList.add('rcl-kid-sel');
          kid.appendChild(left);
          kid.appendChild(control);
        } else if (k.kind === 'text') {
          control = input('text');
          control.placeholder = k.placeholder || '';
          kid.appendChild(left);
          kid.appendChild(control);
        } else {
          const n = numberWithUnit(k.unit);
          control = n.input;
          control.min = '0';
          kid.appendChild(left);
          kid.appendChild(n.wrap);
        }
        kLabel.setAttribute('for', control.id);
        attachError(left, control);
        kids.appendChild(kid);
        F[k.key] = control;
      });
      parent.appendChild(kids);

      F[q.key] = seg;
      F['_q_' + q.key] = line;          // the question row, for rate gating
      F['_kids_' + q.key] = kids;
      seg.el.setAttribute('aria-controls', kids.id);
    });
  }

  /* HIDE WHAT THIS CLIENT IS NOT CHARGED FOR.
   *
   * Applied once, when the form opens and the company is known. Separate from
   * applyDisclosure(), which is about what the OPERATOR has answered - this is
   * about what the CONTRACT bills, and the two must not overwrite each other.
   *
   * A hidden question is not an unanswered one: it is removed from the progress
   * count, and the footer would otherwise read "2 questions unanswered" for
   * questions nobody can see. */
  function applyRatePlan() {
    const plan = ratePlan(rateFor(F._companyCode));
    F._plan = plan;

    QUESTIONS.forEach(function (q) {
      const on = plan.questions[q.key] !== false;
      const line = F['_q_' + q.key];
      if (line) { line.hidden = !on; line.classList.toggle('rcl-offrate', !on); }
      const kids = F['_kids_' + q.key];
      if (kids && !on) kids.classList.add('rcl-hidden');

      q.kids.forEach(function (k) {
        const f = F[k.key];
        if (!f) return;
        const kid = f.closest ? f.closest('.rcl-kid') : null;
        if (kid) kid.hidden = !on || plan.kids[k.key] === false;
      });
    });

    /* SAY WHY THE FORM LOOKS THE WAY IT DOES.
     *
     * Silence here is indistinguishable from the rules not working - which is
     * how an unset API key and a missing client both presented: a full form and
     * no explanation anywhere except the console. */
    const note = document.getElementById(IDS.rateNote);
    if (note) {
      const why = plan.note
        || (State.ratesError
              ? 'Rate card unavailable (' + State.ratesError + ') — showing every section.'
              : (!plan.found && F._companyCode
                   ? F._companyCode + ' is not on the rate card — showing every section.'
                   : ''));
      note.textContent = why;
      note.hidden = !why;
    }
    log('rate plan for', F._companyCode, plan.found ? plan.questions : '(no rate card row)');
    applyDisclosure();
  }

  /* ---- repeaters ------------------------------------------------------------ */

  function syncRepeater(list) {
    const has = list.children.length > 0;
    if (list._rclEmpty) list._rclEmpty.hidden = has;
    if (list._rclHead)  list._rclHead.hidden = !has;
    if (list._rclAdd)   list._rclAdd.hidden = !has;
  }

  function addWorkRow(list, value, focus) {
    const row = mk('div', 'rcl-r rcl-work');
    const sel = selectOf(WORK_TYPES, value && value.type);
    sel.setAttribute('aria-label', 'Work type');
    const n = numberWithUnit(null);
    n.input.min = '0';
    n.input.setAttribute('aria-label', 'Quantity');
    const del = mk('button', 'rcl-x', '×');
    del.setAttribute('type', 'button');
    del.setAttribute('aria-label', 'Remove this work row');
    del.title = 'Remove';
    del.addEventListener('click', function () {
      const parent = row.parentNode;
      row.remove();
      if (parent) syncRepeater(parent);
    });
    if (value) {
      sel.value = value.type || '';
      n.input.value = (value.quantity === null || value.quantity === undefined) ? '' : value.quantity;
    }
    row.appendChild(sel);
    row.appendChild(n.wrap);
    row.appendChild(del);
    list.appendChild(row);
    syncRepeater(list);
    if (focus) sel.focus();
    return row;
  }

  function readWorkRows(list) {
    const out = [];
    const rows = list.querySelectorAll('.rcl-work');
    for (let i = 0; i < rows.length; i++) {
      const sel = rows[i].querySelector('select');
      const qty = rows[i].querySelector('input[type="number"]');
      const type = sel ? sel.value : '';
      const q = numOrNull(qty ? qty.value : '');
      if (!type && q === null) continue;
      out.push({ type: type || null, quantity: q });
    }
    return out;
  }

  /* ---- who worked it, and for how long ------------------------------------- */

  function addWhoRow(list, value, focus) {
    const row = mk('div', 'rcl-r rcl-who');

    const cell = mk('div', 'rcl-cell');            // the typeahead's own context
    const who = input('text');
    who.placeholder = 'Start typing a name';
    who.autocomplete = 'off';
    who.setAttribute('aria-label', 'Receiver');
    cell.appendChild(who);
    const err = mk('div', 'rcl-err');
    err.id = who.id + '-err';
    err.hidden = true;
    cell.appendChild(err);
    who._rclErr = err;
    wireReceiver(cell, who);

    const start = input('time');
    start.classList.add('rcl-t-start');
    start.setAttribute('aria-label', 'Start time');
    const finish = input('time');
    finish.classList.add('rcl-t-finish');
    finish.setAttribute('aria-label', 'Finish time');
    [start, finish].forEach(function (t) {
      t.step = '60';
      t.addEventListener('input', function () { clearFieldError(t); updateTotals(); });
    });

    const mins = mk('div', 'rcl-mins', '—');

    const del = mk('button', 'rcl-x', '×');
    del.setAttribute('type', 'button');
    del.setAttribute('aria-label', 'Remove this receiver');
    del.title = 'Remove';
    del.addEventListener('click', function () {
      const parent = row.parentNode;
      row.remove();
      if (parent) syncRepeater(parent);
      updateTotals();
    });

    if (value) {
      who.value = value.name || '';
      who.dataset.rclUserId = value.user_id == null ? '' : String(value.user_id);
      start.value = value.start_time ? isoToHHMM(value.start_time) : (value.start || '');
      finish.value = value.finish_time ? isoToHHMM(value.finish_time) : (value.finish || '');
    }

    row.appendChild(cell);
    row.appendChild(start);
    row.appendChild(finish);
    row.appendChild(mins);
    row.appendChild(del);
    list.appendChild(row);
    syncRepeater(list);
    updateTotals();
    if (focus) who.focus();
    return row;
  }

  function readWhoRows(list) {
    const out = [];
    const rows = list.querySelectorAll('.rcl-who');
    const date = F.log_date ? F.log_date.value : null;
    for (let i = 0; i < rows.length; i++) {
      const who = rows[i].querySelector('input[type="text"]');
      const start = rows[i].querySelector('.rcl-t-start');
      const finish = rows[i].querySelector('.rcl-t-finish');
      const name = who ? String(who.value || '').trim() : '';
      const s = start ? start.value : '';
      const f = finish ? finish.value : '';
      if (!name && !s && !f) continue;
      const mins = rowMinutes(rows[i]);
      out.push({
        user_id: (who && who.dataset.rclUserId) ? Number(who.dataset.rclUserId) : null,
        name: name || null,
        start_time: instantOn(date, s),
        finish_time: instantOn(date, f),
        minutes: (mins !== null && mins >= 0) ? mins : null,
      });
    }
    return out;
  }

  function addDiscRow(list, value, focus) {
    const row = mk('div', 'rcl-r rcl-disc');
    // .rcl-cell is position:relative, and the popover is position:absolute with
    // top:100% - so the input MUST sit in one or the panel anchors itself to the
    // dialog instead and renders where nobody can see it. The receiver bar has
    // always done this; the item bar did not, and that is why it looked dead.
    const itemCell = mk('div', 'rcl-cell');
    const item = input('text');
    item.setAttribute('aria-label', 'Item');
    item.placeholder = 'Start typing an item code or name';
    item.autocomplete = 'off';
    itemCell.appendChild(item);
    const n = numberWithUnit('units');
    n.input.setAttribute('aria-label', 'Quantity');
    const cWrap = mk('div', 'rcl-c');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.id = nextId('v');
    chk.setAttribute('aria-label', 'Verified');
    cWrap.appendChild(chk);
    const del = mk('button', 'rcl-x', '×');
    del.setAttribute('type', 'button');
    del.setAttribute('aria-label', 'Remove this discrepancy row');
    del.title = 'Remove';
    del.addEventListener('click', function () {
      const parent = row.parentNode;
      row.remove();
      if (parent) syncRepeater(parent);
    });
    if (value) {
      item.value = value.item || value.item_code || '';
      n.input.value = (value.quantity === null || value.quantity === undefined) ? '' : value.quantity;
      chk.checked = !!value.verified;
    }
    row.appendChild(itemCell);
    row.appendChild(n.wrap);
    row.appendChild(cWrap);
    row.appendChild(del);
    list.appendChild(row);
    wireItem(itemCell, item);
    syncRepeater(list);
    if (focus) item.focus();
    return row;
  }

  function readDiscRows(list) {
    const out = [];
    const rows = list.querySelectorAll('.rcl-disc');
    for (let i = 0; i < rows.length; i++) {
      const item = rows[i].querySelector('input[type="text"]');
      const qty  = rows[i].querySelector('input[type="number"]');
      const chk  = rows[i].querySelector('input[type="checkbox"]');
      const text = item ? String(item.value || '').trim() : '';
      const q = numOrNull(qty ? qty.value : '');
      if (!text && q === null) continue;
      out.push({
        item: text || null,
        item_code: text ? text.split(' ')[0] : null,
        quantity: q,
        verified: !!(chk && chk.checked),
      });
    }
    return out;
  }

  /* ---- the item search bar ----------------------------------------------------
   *
   * The same popover as the receiver bar, and NOT a <datalist>: datalist matching
   * is prefix-only in some engines and substring in others, it cannot show a
   * description under the code, and it cannot rank. Free text still submits -
   * the operator is allowed to describe something the catalogue does not have. */
  function wireItem(row, fieldEl) {
    let list = [];
    let panel = null;
    let cursor = -1;
    let hits = [];

    const close = function () {
      if (panel && panel.remove) panel.remove();
      panel = null;
      cursor = -1;
      fieldEl.setAttribute('aria-expanded', 'false');
    };

    const choose = function (it) {
      fieldEl.value = it.code;
      fieldEl.dataset.rclItemDesc = it.desc || '';
      close();
    };

    const render = function (next) {
      close();
      hits = next;
      if (!hits.length) return;
      panel = mk('div', 'rcl-sugg');
      panel.setAttribute('role', 'listbox');
      hits.forEach(function (it) {
        const el = mk('div', 'rcl-s-i');
        el.setAttribute('role', 'option');
        el.appendChild(mk('div', 'rcl-s-n', it.code));
        if (it.desc) el.appendChild(mk('div', 'rcl-s-u', it.desc));
        el.addEventListener('mousedown', function (ev) { ev.preventDefault(); choose(it); });
        panel.appendChild(el);
      });
      row.appendChild(panel);
      fieldEl.setAttribute('aria-expanded', 'true');
    };

    const mark = function () {
      if (!panel) return;
      const els = panel.querySelectorAll('.rcl-s-i');
      for (let i = 0; i < els.length; i++) {
        if (i === cursor) { els[i].classList.add('rcl-s-on'); els[i].setAttribute('aria-selected', 'true'); }
        else { els[i].classList.remove('rcl-s-on'); els[i].removeAttribute('aria-selected'); }
      }
    };

    fieldEl.setAttribute('role', 'combobox');
    fieldEl.setAttribute('aria-autocomplete', 'list');
    fieldEl.setAttribute('aria-expanded', 'false');

    /* THE CATALOGUE RESOLVES LATE, AND RESOLVES AGAIN IF IT HAS TO.
     *
     * A row can be built before the receipt has loaded, and then F._companyId is
     * still null and there is nothing to fetch. Asking again while the list is
     * empty costs nothing - fetchItems caches per company, so at most one real
     * request is made - and it means the field starts working the moment the
     * company is known instead of staying mute until the dialog is reopened. */
    let want = null;
    const ensure = function () {
      if (list.length || !F._companyId) return Promise.resolve(list);
      if (want) return want;
      want = fetchItems(F._companyId).then(function (l) { list = l; want = null; return l; });
      return want;
    };
    ensure();

    const show = function () {
      render(matchItems(list, fieldEl.value, F._onReceipt));
      if (list.length) return;
      // Re-render only if the operator is still in this field. A list that
      // arrives after they have moved on must not pop a panel open behind them.
      ensure().then(function () {
        if (list.length && document.activeElement === fieldEl) show();
      });
    };

    fieldEl.addEventListener('input', function () {
      fieldEl.dataset.rclItemDesc = '';
      show();
    });
    fieldEl.addEventListener('focus', show);
    fieldEl.addEventListener('blur', function () { setTimeout(close, 120); });
    fieldEl.addEventListener('keydown', function (ev) {
      if (!panel) return;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); cursor = Math.min(cursor + 1, hits.length - 1); mark(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); cursor = Math.max(cursor - 1, 0); mark(); }
      else if (ev.key === 'Enter') {
        if (cursor >= 0 && hits[cursor]) { ev.preventDefault(); ev.stopPropagation(); choose(hits[cursor]); }
      } else if (ev.key === 'Escape') { ev.stopPropagation(); close(); }
    });
  }

  /* ---- the receiver search bar ----------------------------------------------- */

  function wireReceiver(row, fieldEl) {
    let list = [];
    let panel = null;
    let cursor = -1;
    let hits = [];

    const close = function () {
      if (panel && panel.remove) panel.remove();
      panel = null;
      cursor = -1;
      fieldEl.setAttribute('aria-expanded', 'false');
    };

    const choose = function (u) {
      fieldEl.value = u.name;
      fieldEl.dataset.rclUserId = String(u.id);
      clearFieldError(fieldEl);
      close();
    };

    const render = function (next) {
      close();
      hits = next;
      if (!hits.length) return;
      panel = mk('div', 'rcl-sugg');
      panel.setAttribute('role', 'listbox');
      hits.forEach(function (u) {
        const it = mk('div', 'rcl-s-i');
        it.setAttribute('role', 'option');
        it.appendChild(mk('div', 'rcl-s-n', u.name));
        if (u.username) it.appendChild(mk('div', 'rcl-s-u', u.username));
        it.addEventListener('mousedown', function (ev) { ev.preventDefault(); choose(u); });
        panel.appendChild(it);
      });
      row.appendChild(panel);
      fieldEl.setAttribute('aria-expanded', 'true');
    };

    const mark = function () {
      if (!panel) return;
      const items = panel.querySelectorAll('.rcl-s-i');
      for (let i = 0; i < items.length; i++) {
        if (i === cursor) { items[i].classList.add('rcl-s-on'); items[i].setAttribute('aria-selected', 'true'); }
        else { items[i].classList.remove('rcl-s-on'); items[i].removeAttribute('aria-selected'); }
      }
    };

    fieldEl.setAttribute('role', 'combobox');
    fieldEl.setAttribute('aria-autocomplete', 'list');
    fieldEl.setAttribute('aria-expanded', 'false');

    fetchUsers().then(function (l) { list = l; });

    fieldEl.addEventListener('input', function () {
      fieldEl.dataset.rclUserId = '';
      clearFieldError(fieldEl);
      render(matchUsers(list, fieldEl.value));
    });
    fieldEl.addEventListener('focus', function () {
      if (fieldEl.value) render(matchUsers(list, fieldEl.value));
    });
    fieldEl.addEventListener('blur', function () { setTimeout(close, 120); });
    fieldEl.addEventListener('keydown', function (ev) {
      if (!panel) return;
      if (ev.key === 'ArrowDown') { ev.preventDefault(); cursor = Math.min(cursor + 1, hits.length - 1); mark(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); cursor = Math.max(cursor - 1, 0); mark(); }
      else if (ev.key === 'Enter') {
        if (cursor >= 0 && hits[cursor]) { ev.preventDefault(); ev.stopPropagation(); choose(hits[cursor]); }
      } else if (ev.key === 'Escape') { ev.stopPropagation(); close(); }
    });
  }

  /* ---- dialog chrome ---------------------------------------------------------- */

  function setMsg(text, tone) {
    const m = document.getElementById(IDS.msg);
    if (!m) return;
    m.className = 'rcl-tone-' + (tone || 'mute');
    m.textContent = text || '';
  }

  function setBusy(on) {
    const s = document.getElementById(IDS.submit);
    const c = document.getElementById(IDS.cancel);
    if (s) { s.disabled = !!on; s.setAttribute('aria-busy', on ? 'true' : 'false'); }
    if (c) c.disabled = !!on;
  }

  function focusables() {
    const modal = document.getElementById(IDS.modal);
    if (!modal) return [];
    const list = modal.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), ' +
      'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const el = list[i];
      // Skip anything inside a collapsed question block, or explicitly hidden.
      // Tested on class and the hidden attribute rather than offsetParent,
      // which is null for everything inside a position:fixed dialog in some
      // engines and for everything at all in a headless DOM.
      if (el.hidden) continue;
      if (el.closest && (el.closest('.rcl-hidden') || el.closest('[hidden]'))) continue;
      out.push(el);
    }
    return out;
  }

  function onKeydown(ev) {
    if (!document.getElementById(IDS.modal)) return;
    if (ev.key === 'Escape') { ev.stopPropagation(); closeForm(); return; }
    if (ev.key !== 'Tab') return;
    const f = focusables();
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
  }

  function closeForm() {
    const opener = State.opener;
    State.open = null;
    State.opener = null;
    try { document.removeEventListener('keydown', onKeydown, true); } catch (_) {}
    ['backdrop', 'modal', 'items'].forEach(function (k) {
      const e = document.getElementById(IDS[k]);
      if (e && e.remove) e.remove();
    });
    Object.keys(F).forEach(function (k) { delete F[k]; });
    try { if (opener && opener.focus) opener.focus(); } catch (_) {}
  }

  function section(parent, title, note) {
    const sec = mk('section', 'rcl-sec');
    const hd = mk('div', 'rcl-sec-hd');
    hd.appendChild(mk('h3', 'rcl-sec-t', title));
    if (note) {
      const n = mk('div', 'rcl-sec-n');
      if (typeof note === 'string') n.textContent = note;
      else n.appendChild(note);
      hd.appendChild(n);
    }
    sec.appendChild(hd);
    const body = mk('div');
    sec.appendChild(body);
    parent.appendChild(sec);
    return body;
  }

  function buildModal(receiptNum, companyCode) {
    const backdrop = mk('div');
    backdrop.id = IDS.backdrop;
    backdrop.addEventListener('click', function () { closeForm(); });

    const modal = mk('div');
    modal.id = IDS.modal;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', IDS.title);

    /* ---- header: identity lives here, not in dead form fields --------------- */
    const hd = mk('div', 'rcl-hd');
    const top = mk('div', 'rcl-hd-top');
    const title = mk('h2', null, 'Receipt log');
    title.id = IDS.title;
    top.appendChild(title);
    const pill = mk('span', null, 'Not logged');
    pill.id = IDS.pill;
    top.appendChild(pill);
    const close = mk('button', null, '×');
    close.id = IDS.close;
    close.setAttribute('type', 'button');
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', function () { closeForm(); });
    top.appendChild(close);
    hd.appendChild(top);

    const meta = mk('div', 'rcl-meta');
    meta.appendChild(mk('span', 'rcl-meta-mono', receiptNum));
    const clientWrap = mk('span', null);
    clientWrap.id = 'rcl-meta-client';
    hd.appendChild(meta);
    F._meta = meta;
    F._metaClient = null;
    modal.appendChild(hd);

    /* ---- body --------------------------------------------------------------- */
    const body = mk('div');
    body.id = IDS.body;
    // One listener for the whole form rather than one per control: Save no
    // longer closes the dialog, so "is what I am looking at saved?" has to have
    // an answer on screen.
    body.addEventListener('input', markDirty, true);
    body.addEventListener('change', markDirty, true);
    modal.appendChild(body);

    // RECEIVER IS NOT HERE ANY MORE - it moved into Times, where each person
    // brings their own hours. One receiver field beside a list of receivers
    // would be two answers to one question.
    const details = section(body, 'Details');
    const two = mk('div', 'rcl-two');
    two.style.gridTemplateColumns = '220px 1fr';

    F.log_date = input('date');
    F.log_date.value = todayISO();
    // The rows hold times; the instants are built against this date, so changing
    // it moves every row with it.
    F.log_date.addEventListener('input', updateTotals);
    field(two, 'Date worked', F.log_date, { required: true });
    two.appendChild(mk('div'));                    // the second track stays empty

    details.appendChild(two);

    const recv = section(body, 'Receival', 'quantities appear when you answer Yes');
    // Sits above the questions, because when it is showing it explains why most
    // of them are not.
    const rateNote = mk('div');
    rateNote.id = IDS.rateNote;
    rateNote.hidden = true;
    rateNote.setAttribute('role', 'note');
    recv.appendChild(rateNote);
    buildQuestions(recv);

    /* ---- extra work --------------------------------------------------------- */
    const work = section(body, 'Extra work');
    const workHead = mk('div', 'rcl-rh rcl-work');
    workHead.id = IDS.workHead;
    workHead.appendChild(mk('span', null, 'Type'));
    workHead.appendChild(mk('span', null, 'Quantity'));
    workHead.appendChild(mk('span', null, ''));
    work.appendChild(workHead);
    const workList = mk('div');
    workList.id = IDS.workList;
    work.appendChild(workList);
    const workNone = mk('div', 'rcl-none');
    workNone.id = IDS.workEmpty;
    workNone.appendChild(mk('div', 'rcl-none-t', 'No extra work on this receipt'));
    const workAdd1 = mk('button', 'rcl-add');
    workAdd1.setAttribute('type', 'button');
    workAdd1.appendChild(mk('span', 'rcl-add-p', '+'));
    workAdd1.appendChild(mk('span', null, 'Add work'));
    workAdd1.addEventListener('click', function () { addWorkRow(workList, null, true); });
    workNone.appendChild(workAdd1);
    work.appendChild(workNone);
    const workAdd2 = mk('button', 'rcl-add');
    workAdd2.setAttribute('type', 'button');
    workAdd2.appendChild(mk('span', 'rcl-add-p', '+'));
    workAdd2.appendChild(mk('span', null, 'Add work'));
    workAdd2.addEventListener('click', function () { addWorkRow(workList, null, true); });
    work.appendChild(workAdd2);
    workList._rclEmpty = workNone;
    workList._rclHead = workHead;
    workList._rclAdd = workAdd2;

    /* ---- discrepancies ------------------------------------------------------ */
    const disc = section(body, 'Discrepancies');
    const discHead = mk('div', 'rcl-rh rcl-disc');
    discHead.id = IDS.discHead;
    discHead.appendChild(mk('span', null, 'Item'));
    discHead.appendChild(mk('span', null, 'Quantity'));
    discHead.appendChild(mk('span', null, 'Verified'));
    discHead.appendChild(mk('span', null, ''));
    disc.appendChild(discHead);
    const discList = mk('div');
    discList.id = IDS.discList;
    disc.appendChild(discList);
    const discNone = mk('div', 'rcl-none');
    discNone.id = IDS.discEmpty;
    discNone.appendChild(mk('div', 'rcl-none-t', 'Nothing off on this receipt'));
    const discAdd1 = mk('button', 'rcl-add');
    discAdd1.setAttribute('type', 'button');
    discAdd1.appendChild(mk('span', 'rcl-add-p', '+'));
    discAdd1.appendChild(mk('span', null, 'Add discrepancy'));
    discAdd1.addEventListener('click', function () { addDiscRow(discList, null, true); });
    discNone.appendChild(discAdd1);
    disc.appendChild(discNone);
    const discAdd2 = mk('button', 'rcl-add');
    discAdd2.setAttribute('type', 'button');
    discAdd2.appendChild(mk('span', 'rcl-add-p', '+'));
    discAdd2.appendChild(mk('span', null, 'Add discrepancy'));
    discAdd2.addEventListener('click', function () { addDiscRow(discList, null, true); });
    disc.appendChild(discAdd2);
    discList._rclEmpty = discNone;
    discList._rclHead = discHead;
    discList._rclAdd = discAdd2;

    /* ---- who worked it, and for how long -------------------------------------
     * One row per person. The section header carries the ACCUMULATED total
     * across every row, which is the labour figure that bills. */
    const durChip = mk('span', null, 'Total —');
    durChip.id = IDS.duration;
    const times = section(body, 'Receivers', durChip);
    const whoHead = mk('div', 'rcl-rh rcl-who');
    whoHead.id = IDS.whoHead;
    whoHead.appendChild(mk('span', null, 'Receiver'));
    whoHead.appendChild(mk('span', null, 'Start'));
    whoHead.appendChild(mk('span', null, 'Finish'));
    whoHead.appendChild(mk('span', null, ''));
    whoHead.appendChild(mk('span', null, ''));
    times.appendChild(whoHead);
    const whoList = mk('div');
    whoList.id = IDS.whoList;
    times.appendChild(whoList);
    const whoNone = mk('div', 'rcl-none');
    whoNone.id = IDS.whoEmpty;
    whoNone.appendChild(mk('div', 'rcl-none-t', 'Nobody on this receipt yet'));
    const whoAdd1 = mk('button', 'rcl-add');
    whoAdd1.setAttribute('type', 'button');
    whoAdd1.appendChild(mk('span', 'rcl-add-p', '+'));
    whoAdd1.appendChild(mk('span', null, 'Add receiver'));
    whoAdd1.addEventListener('click', function () { addWhoRow(whoList, null, true); });
    whoNone.appendChild(whoAdd1);
    times.appendChild(whoNone);
    const whoAdd2 = mk('button', 'rcl-add');
    whoAdd2.setAttribute('type', 'button');
    whoAdd2.appendChild(mk('span', 'rcl-add-p', '+'));
    whoAdd2.appendChild(mk('span', null, 'Add receiver'));
    whoAdd2.addEventListener('click', function () { addWhoRow(whoList, null, true); });
    times.appendChild(whoAdd2);
    whoList._rclEmpty = whoNone;
    whoList._rclHead = whoHead;
    whoList._rclAdd = whoAdd2;
    F._whoList = whoList;

    const notes = section(body, 'Notes');
    F.notes = document.createElement('textarea');
    F.notes.className = 'rcl-ta';
    F.notes.id = nextId('n');
    F.notes.placeholder = 'Anything the boxes above do not cover';
    F.notes.setAttribute('aria-label', 'Notes');
    notes.appendChild(F.notes);

    const errors = mk('div');
    errors.id = IDS.errors;
    errors.setAttribute('role', 'alert');
    errors.hidden = true;
    body.appendChild(errors);

    const msg = mk('div');
    msg.id = IDS.msg;
    msg.className = 'rcl-tone-mute';
    msg.setAttribute('role', 'status');
    body.appendChild(msg);

    /* ---- footer ------------------------------------------------------------- */
    const ft = mk('div', 'rcl-ft');
    const prog = mk('div', null, '');
    prog.id = IDS.progress;
    ft.appendChild(prog);
    const savedAt = mk('div', 'rcl-saved');
    savedAt.id = IDS.saved;
    savedAt.hidden = true;
    ft.appendChild(savedAt);

    // Close, not Cancel: Save no longer closes the dialog, so this button is
    // "I am done here", not "discard".
    const cancel = mk('button', 'rcl-btn rcl-btn-2', 'Close');
    cancel.id = IDS.cancel;
    cancel.setAttribute('type', 'button');
    cancel.addEventListener('click', function () { closeForm(); });

    const submit = mk('button', 'rcl-btn rcl-btn-1', 'Save');
    submit.id = IDS.submit;
    submit.setAttribute('type', 'button');
    submit.addEventListener('click', function () { onSave(); });

    const zdt = mk('button', 'rcl-btn rcl-btn-zdt');
    zdt.id = IDS.zdt;
    zdt.setAttribute('type', 'button');
    zdt.appendChild(mk('span', null, 'Submit ZDT'));
    zdt.title = 'Save, then send the receipt log to the client in Zendesk';
    zdt.addEventListener('click', function () { onSubmitZdt(); });

    ft.appendChild(cancel);
    ft.appendChild(submit);
    ft.appendChild(zdt);
    modal.appendChild(ft);

    // No <datalist> any more - wireItem() renders its own ranked popover, which
    // a datalist cannot do. IDS.items is kept so the teardown, which removes it
    // by id, still cleans up after a script left over from an older version.

    document.body.appendChild(backdrop);
    document.body.appendChild(modal);

    F._workList = workList;
    F._discList = discList;
    F._receiptNum = receiptNum;
    F._companyCode = companyCode || null;

    setMeta(receiptNum, companyCode);
    syncRepeater(workList);
    syncRepeater(discList);
    syncRepeater(whoList);
    applyDisclosure();
    updateTotals();
    return modal;
  }

  /* Receipt number and client, bold, in the heading face. This is the identity
   * of the record, not metadata about it - and the RECEIPT DATE is gone: it is
   * on the grid row the operator clicked from, and it is not the date this form
   * is about (that is "Date worked", which they fill in). */
  function setMeta(receiptNum, companyCode) {
    const meta = F._meta;
    if (!meta) return;
    while (meta.firstChild) meta.removeChild(meta.firstChild);
    meta.appendChild(mk('span', 'rcl-meta-v', receiptNum));
    if (companyCode) {
      meta.appendChild(mk('span', 'rcl-dot'));
      meta.appendChild(mk('span', 'rcl-meta-v', companyCode));
    }
  }

  function setPill(text, on) {
    const p = document.getElementById(IDS.pill);
    if (!p) return;
    p.textContent = text;
    if (on) p.classList.add('rcl-pill-on');
    else p.classList.remove('rcl-pill-on');
  }

  function fillFromRecord(rec) {
    if (!rec) return;
    if (rec.log_date) F.log_date.value = String(rec.log_date).slice(0, 10);

    // receivers is the current shape. A record written before v1.3.0 has only
    // the single receiver_name / start_time / finish_time, so it is promoted
    // into one row rather than being dropped on the floor.
    const people = (rec.receivers && rec.receivers.length) ? rec.receivers
      : ((rec.receiver_name || rec.start_time || rec.finish_time) ? [{
          user_id: rec.receiver_user_id, name: rec.receiver_name,
          start_time: rec.start_time, finish_time: rec.finish_time,
        }] : []);
    people.forEach(function (p) { addWhoRow(F._whoList, p, false); });

    QUESTIONS.forEach(function (q) {
      const v = rec[q.key];
      F[q.key].set(v === true ? true : (v === false ? false : null));
    });
    KIDS.forEach(function (k) {
      const v = rec[k.spec.key];
      const f = F[k.spec.key];
      if (v === null || v === undefined) { f.value = ''; return; }
      // A saved value that is no longer on the list would silently reset the
      // select to blank and be lost on the next save. Put it back on the list.
      if (k.spec.kind === 'select' && f.tagName === 'SELECT') {
        let known = false;
        for (let i = 0; i < f.options.length; i++) if (f.options[i].value === String(v)) known = true;
        if (!known) {
          const o = document.createElement('option');
          o.value = String(v);
          o.textContent = String(v);
          f.appendChild(o);
        }
      }
      f.value = v;
    });
    (rec.extra_work || []).forEach(function (w) { addWorkRow(F._workList, w, false); });
    (rec.discrepancies || []).forEach(function (d) { addDiscRow(F._discList, d, false); });
    F.notes.value = rec.notes || '';
    // The ticket this receipt already went out on, if Submit ZDT opened it.
    F._ticketId = rec.zd_ticket_id || null;
    applyDisclosure();
    updateTotals();
  }

  /* What this receipt declared. NOT the list of suggestions any more - the whole
   * catalogue is that - but the set that gets lifted to the top of it, because a
   * discrepancy is usually about something the receipt named. */
  function fillItemSuggestions(receipt) {
    const near = {};
    ((receipt && receipt.receiptDetails) || []).forEach(function (d) {
      const it = d && d.item;
      if (it && it.item_code) near[String(it.item_code)] = 1;
    });
    F._onReceipt = near;

    // Warm the catalogue while the operator is still reading the form, so the
    // first keystroke in a discrepancy row has something to match against.
    fetchItems(F._companyId);
  }

  async function openForm(receiptNum, companyCode, opener) {
    if (!receiptNum) return;
    if (State.open) return;
    try {
      injectCss();
      State.open = receiptNum;
      State.opener = opener || null;
      buildModal(receiptNum, companyCode);

      /* GATE BEFORE THE DIALOG IS SEEN, not after the receipt lookup returns.
       *
       * The client is already known - the grid row carries company.company_code
       * and it arrives here as an argument - and the rate card was fetched at
       * page load. So the correct form can be built straight away, instead of
       * painting every row and snatching half of them back a moment later.
       *
       * Skipped only while the card genuinely is not in yet (a cold cache, once
       * per tab): gating on a card we do not have would claim the client is not
       * on it. The pass after the receipt lands then does the work. */
      if (State.rates || State.ratesError) applyRatePlan();

      document.addEventListener('keydown', onKeydown, true);
      setBusy(true);
      setMsg('Loading…', 'mute');

      const results = await Promise.all([
        fetchReceipt(receiptNum, companyCode).catch(function (e) { warn('receipt lookup', e.message); return null; }),
        serverCall({ mode: 'get', receipt_num: receiptNum, company_code: companyCode || null })
          .catch(function (e) { return { error: e.message }; }),
        // Usually already cached from page load; awaited here so the form never
        // paints every row and then takes half of them away as the card lands.
        loadRates('form open'),
      ]);
      if (State.open !== receiptNum) return;     // closed while loading

      const receipt = results[0];
      const got = results[1];

      if (receipt) {
        F._companyCode = (receipt.company && receipt.company.company_code) || companyCode || null;
        F._receiptId = receipt.id;
        F._receiptDate = safeDate(receipt.receipt_date);
        F._companyId = receipt.company_id || (receipt.company && receipt.company.id) || null;
        // The team keeps the Zendesk ticket number in the receipt header's
        // Source City. If it is there, Submit ZDT comments on that ticket
        // instead of opening another one.
        F._sourceCity = (receipt.source_city && String(receipt.source_city).trim()) || null;
        setMeta(receiptNum, F._companyCode);
        fillItemSuggestions(receipt);
        // Now the client is known, so the rate card can say which rows apply.
        applyRatePlan();
      } else {
        F._receiptId = null;
        F._receiptDate = null;
        F._companyId = null;
        F._sourceCity = null;
      }

      if (got && got.error) {
        setMsg('Saved record could not be loaded: ' + got.error +
               '\nYou can still fill this in and submit.', 'warn');
      } else if (got && !('record' in got)) {
        // Same failure as above, seen from the other side: a reply that does
        // not carry a `record` key at all did not come from our workflow.
        setMsg('The Malpa server replied, but not with a receival log.' +
               '\nYou can still fill this in and submit.', 'warn');
      } else if (got && got.record) {
        fillFromRecord(got.record);
        F._existing = true;
        // The record itself says whether it has been billed - it carries the
        // ticket id - so this does not depend on the list having loaded.
        setPill(got.record.zd_ticket_id ? 'Billed' : 'Logged', true);
        setMsg('Editing the record submitted ' +
          (got.record.updated_at ? String(got.record.updated_at).slice(0, 16).replace('T', ' ') : 'earlier') +
          (got.record.submitted_by ? ' by ' + got.record.submitted_by : '') + '.', 'ok');
      } else {
        F._existing = false;
        setPill('Not logged', false);
        setMsg('');
        // Open with one row already there, pre-named to whoever is signed in.
        // Most receipts are worked by one person, so the common case is now
        // two times and nothing else; anyone else is a click away.
        const me = currentUserName();
        addWhoRow(F._whoList, me ? { name: me } : null, false);
      }

      setBusy(false);
      applyDisclosure();
      updateTotals();
      try { F.log_date.focus(); } catch (_) {}
    } catch (err) {
      warn('open failed', err);
      paintCrash(err);
      setBusy(false);
      setMsg('Could not open the form: ' + (err && err.message ? err.message : String(err)), 'error');
    }
  }

  /* ---- validate + submit ------------------------------------------------------ */

  function renderErrors(problems) {
    const box = document.getElementById(IDS.errors);
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    if (!problems.length) { box.hidden = true; return; }
    box.hidden = false;
    box.appendChild(mk('div', 'rcl-errors-t',
      problems.length === 1 ? 'One thing to fix' : problems.length + ' things to fix'));
    const ul = mk('ul', 'rcl-errors-l');
    problems.forEach(function (p) { ul.appendChild(mk('li', null, p.msg)); });
    box.appendChild(ul);
  }

  function validate() {
    const problems = [];
    const controls = [F.log_date]
      .concat(KIDS.map(function (k) { return F[k.spec.key]; }))
      .concat([].slice.call(F._whoList.querySelectorAll('.rcl-who input')));
    controls.forEach(clearFieldError);

    const flag = function (key, control, msg) {
      problems.push({ key: key, msg: msg });
      if (control) setFieldError(control, msg);
    };

    if (!F.log_date.value) flag('log_date', F.log_date, 'Pick the date this receival was worked.');

    // At least one person, and every row that exists has to be complete.
    const whoRows = F._whoList.querySelectorAll('.rcl-who');
    if (!whoRows.length) {
      problems.push({ key: '_whoAdd', msg: 'Add at least one receiver and their hours.' });
    }
    for (let i = 0; i < whoRows.length; i++) {
      const row = whoRows[i];
      const who = row.querySelector('input[type="text"]');
      const start = row.querySelector('.rcl-t-start');
      const finish = row.querySelector('.rcl-t-finish');
      const n = i + 1;
      if (!String(who.value || '').trim()) flag('_who' + i, who, 'Receiver ' + n + ' has no name.');
      if (!start.value)  flag('_who' + i, start,  'Receiver ' + n + ' has no start time.');
      if (!finish.value) flag('_who' + i, finish, 'Receiver ' + n + ' has no finish time.');
      const mins = rowMinutes(row);
      if (mins !== null && mins < 0) {
        flag('_who' + i, finish, 'Receiver ' + n + ' finishes before they start.');
      }
    }

    KIDS.forEach(function (k) {
      if (k.spec.kind !== 'qty') return;
      const f = F[k.spec.key];
      if (!f || f.value === '') return;
      const n = Number(f.value);
      if (!isFinite(n) || n < 0) flag(k.spec.key, f, k.spec.label + ' must be zero or more.');
    });

    const work = readWorkRows(F._workList);
    for (let i = 0; i < work.length; i++) {
      if (!work[i].type) { problems.push({ key: 'extra_work', msg: 'An extra-work row has a quantity but no type.' }); break; }
    }

    renderErrors(problems);
    return problems;
  }

  function collect() {
    const people = readWhoRows(F._whoList);

    // The single-value columns are still written so that every query already
    // pointed at this table keeps working: the first row's person, the earliest
    // start, the latest finish. total_minutes is the ACCUMULATION across rows,
    // which is a different number from finish - start whenever two people
    // overlap, and it is the one that bills.
    const starts  = people.map(function (p) { return p.start_time; }).filter(Boolean).sort();
    const finishes = people.map(function (p) { return p.finish_time; }).filter(Boolean).sort();
    const total = people.reduce(function (a, p) { return a + (p.minutes || 0); }, 0);

    const rec = {
      receipt_num:  F._receiptNum,
      receipt_id:   F._receiptId || null,
      company_code: F._companyCode || null,
      receipt_date: safeDate(F._receiptDate),
      log_date:     F.log_date.value || null,
      receivers:    people,
      total_minutes: total || null,
      receiver_user_id: people.length ? people[0].user_id : null,
      receiver_name:    people.length ? people[0].name : null,
      extra_work:    readWorkRows(F._workList),
      discrepancies: readDiscRows(F._discList),
      start_time:  starts.length ? starts[0] : null,
      finish_time: finishes.length ? finishes[finishes.length - 1] : null,
      notes: String(F.notes.value || '').trim() || null,
      // Carried on every save so the ticket survives a reopen. Source City wins
      // when the team has filled it in; this is what covers the case where our
      // own Submit ZDT opened the ticket and Canary7 knows nothing about it.
      zd_ticket_id: F._ticketId ? String(F._ticketId) : null,
      submitted_by: currentUserName(),
    };
    QUESTIONS.forEach(function (q) { rec[q.key] = F[q.key].get(); });
    KIDS.forEach(function (k) {
      const f = F[k.spec.key];
      rec[k.spec.key] = k.spec.kind === 'qty'
        ? numOrNull(f.value)
        : (String(f.value || '').trim() || null);
    });
    return rec;
  }

  function setBusy2(on) {
    const z = document.getElementById(IDS.zdt);
    if (z) { z.disabled = !!on; z.setAttribute('aria-busy', on ? 'true' : 'false'); }
    setBusy(on);
  }

  function markSaved() {
    F._dirty = false;
    const el = document.getElementById(IDS.saved);
    if (!el) return;
    const d = new Date();
    const p = function (x) { return String(x).padStart(2, '0'); };
    el.textContent = 'Saved ' + p(d.getHours()) + ':' + p(d.getMinutes());
    el.hidden = false;
  }

  function markDirty() {
    F._dirty = true;
    const el = document.getElementById(IDS.saved);
    if (el) el.hidden = true;
  }

  /* SAVE. It no longer closes the dialog - the operator usually wants to look at
   * what they just entered, and then send it to the client, without reopening
   * anything. The row behind the dialog ticks immediately. */
  async function onSave(opts) {
    const quiet = opts && opts.quiet;
    const problems = validate();
    if (problems.length) {
      setMsg('', 'mute');
      const box = document.getElementById(IDS.errors);
      if (box && box.scrollIntoView) box.scrollIntoView({ block: 'nearest' });
      const ctl = F[problems[0].key];
      if (ctl && ctl.focus) { try { ctl.focus(); } catch (_) {} }
      return false;
    }
    const rec = collect();
    setBusy2(true);
    if (!quiet) setMsg('Saving…', 'mute');
    try {
      const out = await serverCall({ mode: 'save', record: rec });
      if (out && out.ok === false) throw new Error(out.error || 'the Malpa server refused the record');
      // SAVING LOGS IT. It does not bill it - nobody has told the client
      // anything yet. Submit ZDT is what moves the row to billed.
      if (State.logged) State.logged.add(keyOf(rec.receipt_num, rec.company_code));
      setPill(isBilled(rec.receipt_num, rec.company_code) ? 'Billed' : 'Logged', true);
      markSaved();
      try { watch(); } catch (_) {}        // the row behind ticks straight away
      setBusy2(false);
      if (!quiet) setMsg('', 'mute');
      return true;
    } catch (err) {
      warn('save failed', err);
      setBusy2(false);
      setMsg('Not saved: ' + (err && err.message ? err.message : String(err)) +
             '\nNothing was written. Fix it and save again.', 'error');
      return false;
    }
  }

  /* ---- the Zendesk ticket ------------------------------------------------- */

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function yn(v) { return v === true ? 'Yes' : (v === false ? 'No' : '—'); }
  function num(v) { return (v === null || v === undefined || v === '') ? '—' : String(v); }

  /* THE RECEIPT LOG, AS THE CLIENT SEES IT.
   *
   * Deliberately NOT the whole record. The paper form the team photographs today
   * is sent with the time taken cut off, and that is a decision about what the
   * client is owed, not an accident of cropping - so the labour never enters
   * this function at all. Receiver NAMES stay, exactly as they appear on the
   * paper form; start, finish, per-person minutes and the total do not.
   *
   * Inline styles only, and only simple ones: Zendesk sanitises comment HTML,
   * and a <style> block or a class would not survive. */
  function ticketHtml(rec) {
    /* EVERY CELL SETS ITS OWN COLOUR AND BACKGROUND.
     *
     * A cell that sets `background` but not `color` inherits the surrounding
     * text colour, and a Zendesk agent on the dark theme then gets near-white
     * text on a near-white background - which is exactly how the first real
     * ticket went out. Nothing here inherits: every cell carries both. */
    const FONT  = 'font-family:Arial,Helvetica,sans-serif;';
    const EDGE  = 'border:1px solid #d5dae1;';
    const TABLE = 'border-collapse:collapse;width:560px;max-width:100%;' + FONT +
                  'font-size:13px;line-height:1.45;';
    const LABEL = EDGE + 'padding:8px 12px;background:#f7f8fa;color:#4a5566;' +
                  'text-align:left;vertical-align:top;width:58%;';
    const VALUE = EDGE + 'padding:8px 12px;background:#ffffff;color:#1a2029;' +
                  'text-align:left;vertical-align:top;font-weight:bold;';
    const TITLE = EDGE + 'padding:9px 12px;background:#1f2a37;color:#ffffff;' +
                  'font-weight:bold;font-size:13px;letter-spacing:.04em;' +
                  'text-transform:uppercase;text-align:left;';
    const GROUP = EDGE + 'padding:7px 12px;background:#eef1f5;color:#3b4757;' +
                  'font-weight:bold;text-align:left;';
    const COL   = EDGE + 'padding:8px 12px;background:#eef1f5;color:#3b4757;' +
                  'font-weight:bold;text-align:left;';

    const out = [];
    const line = function (label, value) {
      out.push('<tr><td style="' + LABEL + '">' + esc(label) + '</td>' +
               '<td style="' + VALUE + '">' + esc(value) + '</td></tr>');
    };
    const group = function (label) {
      out.push('<tr><td colspan="2" style="' + GROUP + '">' + esc(label) + '</td></tr>');
    };

    /* ONE NAME PER PERSON, however many rows they have.
     *
     * Someone who comes back to a receipt after lunch gets a second row, and a
     * third if they come back again - that is the point of the repeater, and the
     * record keeps every one of them because the labour is the sum of the rows.
     * The client is being told WHO received their stock, not how many sittings
     * it took, so "Nga Parai, Nga Parai, Nga Parai" is noise that also leaks the
     * shape of the day. Matched on the trimmed, case-folded name so a re-typed
     * "nga parai" collapses into the picked one; the first spelling wins. */
    const seenWho = {};
    const people = (rec.receivers || [])
      .map(function (r) { return r.name; })
      .filter(function (n) {
        if (!n) return false;
        const k = String(n).trim().toLowerCase();
        if (!k || seenWho[k]) return false;
        seenWho[k] = 1;
        return true;
      })
      .join(', ');

    out.push('<tr><td colspan="2" style="' + TITLE + '">Receipt Log</td></tr>');
    line('Date', rec.log_date || '—');
    line('Received by', people || '—');
    line('Receipt #', rec.receipt_num);
    // NO CLIENT ROW: the client is the one reading it.
    // NO NOTES EITHER, and that is deliberate rather than an omission - Notes is
    // where the team writes things about the receipt for the team.

    /* Only the sections that happened. A run of "No" rows tells the client
     * nothing and buries the two numbers they actually want. */
    if (rec.container_delivery) {
      group('Container delivery');
      line('Container type', rec.container_type || '—');
      line('Unpack type', rec.unpack_type || '—');
    }
    if (rec.carton_receival) {
      group('Carton receival');
      line('Cartons 0–14kg', num(rec.carton_qty_0_14));
      line('Cartons 14–25kg', num(rec.carton_qty_14_25));
    }
    if (rec.pallet_receival) {
      group('Pallet receival');
      line('Pallets', num(rec.pallet_qty));
      line('Restacked pallets', num(rec.restack_pallet_qty));
    }
    if (rec.multi_sku_cartons) {
      group('Multi-SKU cartons');
      // NOT "Total units": the offline test forbids the word "total" anywhere in
      // a client-facing body, because that is how a labour total would sneak in.
      line('Units in those cartons', num(rec.multi_sku_total_qty));
      line('SKUs across those cartons', num(rec.multi_sku_count));
    }

    let h = '<table cellspacing="0" cellpadding="0" style="' + TABLE + '">' +
            out.join('') + '</table>';

    const d = rec.discrepancies || [];
    if (d.length) {
      h += '<div style="height:18px"></div>';
      h += '<table cellspacing="0" cellpadding="0" style="' + TABLE + '">';
      h += '<tr><td colspan="3" style="' + TITLE + '">Discrepancies</td></tr>';
      h += '<tr><td style="' + COL + '">Item</td>' +
           '<td style="' + COL + 'text-align:right;width:22%">Quantity</td>' +
           '<td style="' + COL + 'text-align:center;width:24%">Crosschecked</td></tr>';
      d.forEach(function (x) {
        h += '<tr><td style="' + VALUE + 'font-weight:normal">' + esc(x.item || '') + '</td>' +
             '<td style="' + VALUE + 'text-align:right">' + esc(num(x.quantity)) + '</td>' +
             '<td style="' + VALUE + 'text-align:center;font-weight:normal">' +
             (x.verified ? 'Yes' : 'No') + '</td></tr>';
      });
      h += '</table>';
    }
    return h;
  }

  /* The macro wording, verbatim from tickets 43124 and 43489, with ONE change:
   * "Please see attached Receipt Log" becomes "below", because the log is now
   * an HTML table in the comment rather than a photograph attached to it. */
  function ticketBody(rec) {
    const has = (rec.discrepancies || []).length > 0;
    const lead = has
      ? esc(rec.receipt_num) + ' Has been Processed with some discrepancies from the declared items and quantities.'
      : esc(rec.receipt_num) + ' Has been Processed with no Issues.';
    const see = has
      ? 'Please see the Receipt Log for this receipt below, which contains the differences.'
      : 'Please see the Receipt Log for this receipt below.';
    const tail = has
      ? 'All stock processed from this receipt is now available and ready to be allocated to orders.'
      : 'All stock from this receipt is now available and ready to be allocated to orders.';

    // NO GREETING HERE. "Hi Tia," needs the requester's first name, and the
    // requester is resolved server-side from zd_company_requester - the browser
    // never learns who the client contact is, and does not need to.
    return '<p>' + lead + '</p>' +
           '<p>' + see + '</p>' +
           ticketHtml(rec) +
           '<p>' + tail + '</p>' +
           '<p>Kind regards.</p>';
  }

  function ticketSubject(rec) {
    const has = (rec.discrepancies || []).length > 0;
    return 'Receipt ' + rec.receipt_num + (has ? ' Partially Processed' : ' Fully Processed');
  }

  /* SUBMIT ZDT. Saves first, always - a ticket that does not match the record is
   * worse than no ticket. Zendesk is reached through the Malpa server, never
   * from here: a Zendesk token in a userscript is a token on every handheld and
   * in the repo, and it can read every ticket in the org. */
  async function onSubmitZdt() {
    if (!await onSave({ quiet: true })) return;

    const rec = collect();
    setBusy2(true);
    setMsg('Sending to Zendesk…', 'mute');
    try {
      const out = await serverCall({
        mode: 'ticket',
        receipt_num: rec.receipt_num,
        company_code: rec.company_code,
        company_id: F._companyId || null,
        // WHICH TICKET THIS GOES ON, in order of trust:
        //   1. Source City on the receipt header - what the team fills in when
        //      the client raised the ticket first. Read with the operator's own
        //      Canary7 session when the form opened.
        //   2. The ticket a previous Submit ZDT opened for THIS receipt, saved
        //      on the record. Without it, a receipt sent as "no discrepancies"
        //      and then corrected opened a second, unrelated ticket - which is
        //      the client reading two half-stories instead of one thread.
        existing_ticket_id: F._sourceCity || (F._ticketId ? String(F._ticketId) : null),
        subject: ticketSubject(rec),
        html_body: ticketBody(rec),
        has_discrepancies: (rec.discrepancies || []).length > 0,
      });

      if (!out || out.ok === false) {
        throw new Error((out && out.error) || 'Zendesk rejected the ticket');
      }
      if (!out.ticket_id) {
        throw new Error('Zendesk did not send back a ticket number');
      }

      const verb = out.commented ? 'Comment added to' : 'Ticket';
      setMsg(verb + ' #' + out.ticket_id + ' — ' + ticketSubject(rec), 'ok');

      // THIS is the moment it is billed: the client has been told.
      if (State.billed) State.billed.add(keyOf(rec.receipt_num, rec.company_code));
      if (State.logged) State.logged.add(keyOf(rec.receipt_num, rec.company_code));
      setPill('Billed', true);
      try { watch(); } catch (_) {}        // the row behind goes solid

      // REMEMBER THE TICKET, AND WRITE IT DOWN. Holding it in F alone would lose
      // it the moment the dialog closed, and the next submit would open a second
      // ticket for the same receipt. Saved quietly: the record is already saved,
      // this is one column, and a failure here must not read as a failed ticket.
      const isNew = !F._ticketId || String(F._ticketId) !== String(out.ticket_id);
      F._ticketId = out.ticket_id;
      if (isNew) {
        // Awaited, not fired and forgotten: onSave toggles the same busy flag,
        // and a save still in flight would switch the buttons back on underneath
        // the one we turn off next.
        try { await onSave({ quiet: true }); } catch (e) { warn('ticket id not saved', e); }
      }
      setBusy2(false);
      showToast(out.commented ? 'Comment added' : 'Ticket raised', [
        '#' + out.ticket_id,
        'Receipt ' + rec.receipt_num,
        rec.company_code ? 'Client ' + rec.company_code : null,
      ].filter(Boolean));

      // THE CLIENT HAS JUST BEEN TOLD THE STOCK IS READY TO ALLOCATE: allocate it.
      // After the ticket, and apart from it - a refusal here says so under the
      // form and changes nothing about the ticket or the log.
      const sent = verb + ' #' + out.ticket_id + ' — ' + ticketSubject(rec);
      try {
        const alloc = await allocateReceipt(rec);
        setMsg(sent + '\n' + alloc.message, 'ok');
      } catch (e) {
        warn('soft allocation not started', e);
        setMsg(sent + '\nSoft allocation not started: ' + (e && e.message ? e.message : String(e)) +
               '\nRun it from Tools > Soft Allocation on the site.', 'warn');
      }
    } catch (err) {
      warn('zendesk failed', err);
      setBusy2(false);
      setMsg('No ticket sent: ' + (err && err.message ? err.message : String(err)) +
             '\nThe receival log is saved either way.', 'error');
    }
  }

  /* ===========================================================================
   * BOOT
   * ======================================================================== */

  function appRoot() {
    try {
      return document.querySelector('app-dashboard') ||
             document.querySelector('div.app-body') ||
             document.body || null;
    } catch (_) { return null; }
  }

  let observer = null;
  let rafPending = false;

  /* IS THIS MUTATION OURS?
   *
   * THIS IS THE FIX FOR "the elements take a long time to load after clicking
   * yes". appRoot() falls back to document.body when C7's own shell element is
   * not matched, and the dialog is appended to document.body - so every change
   * the FORM made was a mutation inside the observed tree, and every one of them
   * ran watch() over every ag-grid on the page. Revealing a block, typing a
   * character, ticking a box: a full grid rescan each time. Nothing about the
   * grid changed in any of those cases. */
  function isOurs(node) {
    let n = node;
    for (let i = 0; i < 40 && n; i++) {
      if (n.id === IDS.modal || n.id === IDS.backdrop ||
          n.id === IDS.toast || n.id === IDS.crash || n.id === IDS.style) return true;
      // The Billed lane sits INSIDE one of C7's grid cells, so checking the
      // dialog alone was not enough: a repaint of a tick read as a C7 change
      // and kicked off another scan. The lane is ours wherever it lives.
      if (n.classList && n.classList.contains('rcl-lane')) return true;
      n = n.parentNode;
    }
    return false;
  }

  function onMutations(records) {
    // While the dialog is open the grid behind it is not changing, and the only
    // thing generating mutations is the form.
    if (State.open) return;
    for (let i = 0; i < records.length; i++) {
      if (!isOurs(records[i].target)) { scheduleScan(); return; }
    }
  }

  function scheduleScan() {
    if (rafPending) return;
    rafPending = true;
    const raf = (typeof requestAnimationFrame === 'function')
      ? requestAnimationFrame
      : function (f) { return setTimeout(f, 16); };
    raf(function () {
      rafPending = false;
      try { watch(); } catch (err) { warn('scan failed', err); }
    });
  }

  function startObserver() {
    if (observer) return false;
    if (typeof MutationObserver !== 'function') return false;
    const root = appRoot();
    if (!root) return false;
    try {
      observer = new MutationObserver(onMutations);
      observer.observe(root, { childList: true, subtree: true });
      return true;
    } catch (err) {
      warn('observer failed', err);
      observer = null;
      return false;
    }
  }

  function boot(attempt) {
    const root = appRoot();
    if (!root) {
      if ((attempt || 0) < 200) setTimeout(function () { boot((attempt || 0) + 1); }, 300);
      return;
    }
    injectCss();
    try { watch(); } catch (err) { warn('initial watch failed', err); }
    startObserver();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('hashchange', function () { try { watch(); } catch (_) {} });
    }
    // The safety-net poll, for a grid render the observer somehow misses. It
    // stands down while the dialog is open for the same reason the observer
    // does: nothing behind the dialog is moving.
    try {
      setInterval(function () {
        if (State.open) return;
        try { watch(); } catch (_) {}
      }, 1500);
    } catch (_) {}
    reloadBilled('page load');
    // Warm the rate card now, so opening a form does not wait on it.
    loadRates('page load');
    log('booted', VERSION, PROXY);
  }

  try {
    if (document.readyState === 'loading' && typeof document.addEventListener === 'function') {
      document.addEventListener('DOMContentLoaded', function () { boot(0); });
    } else {
      boot(0);
    }
  } catch (err) {
    warn('boot failed', err);
    paintCrash(err);
  }

  /* ===========================================================================
   * DEBUG HANDLE  -  window.__malpaReceivalLog
   * ======================================================================== */

  const H = {
    version: VERSION,
    config: { apiBase: API_BASE, warehouseId: WAREHOUSE_ID, workTypes: WORK_TYPES,
              containerTypes: CONTAINER_TYPES, unpackTypes: UNPACK_TYPES,
              ids: IDS, laneWidth: LANE_W },
    State: State,
    F: F,
    watch: watch,
    findGrids: findGrids,
    injectRows: injectRows,
    injectHeader: injectHeader,
    cellText: cellText,
    matchUsers: matchUsers,
    fetchUsers: fetchUsers,
    fetchReceipt: fetchReceipt,
    serverCall: serverCall,
    allocateReceipt: allocateReceipt,
    siteBase: siteBase,
    loadBilled: loadBilled,
    reloadBilled: reloadBilled,
    isBilled: isBilled,
    openForm: openForm,
    closeForm: closeForm,
    collect: function () { return collect(); },
    onSave: onSave,
    onSubmitZdt: onSubmitZdt,
    keyOf: keyOf,
    statusOf: statusOf,
    fetchReceipt: fetchReceipt,
    safeDate: safeDate,
    fetchItems: fetchItems,
    matchItems: matchItems,
    fetchRates: fetchRates,
    loadRates: loadRates,
    rowsToRates: rowsToRates,
    ratePlan: ratePlan,
    rateFor: rateFor,
    applyRatePlan: applyRatePlan,
    ticketHtml: ticketHtml,
    ticketBody: ticketBody,
    ticketSubject: ticketSubject,
    validate: function () { return validate(); },
    applyDisclosure: applyDisclosure,
    updateTotals: updateTotals,
    updateProgress: updateProgress,
    humanDuration: humanDuration,
    toLocalInput: toLocalInput,
    fromLocalInput: fromLocalInput,
    instantOn: instantOn,
    isoToHHMM: isoToHHMM,
    hhmmToMinutes: hhmmToMinutes,
    rowMinutes: rowMinutes,
    numOrNull: numOrNull,
    readWorkRows: readWorkRows,
    readDiscRows: readDiscRows,
    readWhoRows: readWhoRows,
    selectOf: selectOf,
    addWhoRow: addWhoRow,
    isOurs: isOurs,
    onMutations: onMutations,
    QUESTIONS: QUESTIONS,
    KIDS: KIDS,
  };
  try { window.__malpaReceivalLog = H; } catch (_) {}

})();