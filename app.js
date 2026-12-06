/**
 * Humble Home Orders — standalone app.
 *
 * Extracted 2026-12-03 from the draft on branch
 * `order-automation-receipt-reminder` in code4lifestyle/humblehome
 * (livora/src/app: order-request.model.ts, order-request.service.ts,
 * whatsapp.util.ts, order-request + staff-orders components).
 * Rebuilt as a plain static app (no framework, no build step) with the
 * same behaviour: same fields, same validation, same HH-1001 numbering,
 * same WhatsApp message texts, same 2 MB receipt-photo limit.
 *
 * Numbers (confirmed by Sameer, 2026-12-03):
 * - Team WhatsApp for orders: +971 52 230 7573 (digits 971522307573)
 * - Deadline reminder: ONLY +971 55 485 0711 (digits 971554850711),
 *   the Humble Home website phone. NOT the customer, NOT the team number.
 * - Reminder date = deadline minus 2 days.
 * - Delivery rule — PERMANENT (confirmed by Sameer, 2026-12-03, and
 *   locked in again 2026-12-04): deadline is ALWAYS sale date + 7 days,
 *   NEVER 10 days. Reminder = deadline − 2 days = sale date + 5 days.
 *   (Paper receipts: Invoice 1244 Naveed 21/11 sofa bed AED 5250;
 *   LPO 1234 2/12 sofa bed 230x180; Invoice 1197 pillow covers AED 250.) If a receipt shows a
 *   written delivery date, that written date is used instead and the
 *   difference from the 7-day date is shown — never silently overridden.
 *
 * Honest limits (kept from the draft, do not claim otherwise):
 * - A wa.me link only opens WhatsApp with text ready. The person still
 *   taps Send. It cannot attach the receipt photo by itself.
 * - The 2-day reminder is scheduled in a queue on the staff page, and
 *   sends itself automatically once the setup in
 *   SETUP-AUTOMATIC-REMINDERS.md is done (Firestore store + Vercel
 *   Cron + WhatsApp Cloud API template). Until that setup is done the
 *   queue is the fallback: staff tap Send on the due day. (Correction,
 *   Sameer 2026-12-03: uploading a receipt sends NOTHING to
 *   +971 55 485 0711. The ONLY message to that number is the reminder,
 *   due 2 days before the deadline, with ALL the order information in
 *   it. The queue below makes that rule true: no reminder link exists
 *   anywhere until the due date, and the reminder text carries every
 *   order field.)
 * - Orders + receipt photos live in this browser's localStorage only
 *   until the shared store is set up (see SETUP-AUTOMATIC-REMINDERS.md).
 *   Receipt photos are never sent to the shared store (1 MB limit).
 * - The staff page has NO login in this draft — protect it before live.
 *
 * Receipt OCR (added 2026-12-03, Sameer's "only upload the receipt"):
 * staff uploads a receipt photo and Tesseract.js (CDN, in the browser)
 * reads it — sale date, invoice number, customer, item, amounts — and
 * shows the values for staff to check and correct BEFORE anything is
 * sent. Handwritten paper receipts do NOT read perfectly: printed
 * headers/dates/numbers read best, handwriting is often misread, so
 * the review step is mandatory and low-confidence / empty fields are
 * highlighted. If the OCR library cannot load (offline), the staff page
 * falls back to typing the details by hand.
 */
'use strict';

var STORAGE_KEY = 'humblehome.order-requests.v1';
var MAX_REQUESTS = 50;
var FIRST_ORDER_NUMBER = 1001;
var REMINDER_DAYS_BEFORE_DEADLINE = 2;
var DELIVERY_DAYS_FROM_SALE = 7; // PERMANENT rule (Sameer 2026-12-04): deadline is ALWAYS sale + 7 days, NEVER 10 days
var MAX_PHOTO_BYTES = 10 * 1024 * 1024; // photos over this are rejected; smaller ones are shrunk to 1600 px before upload

var TEAM_WHATSAPP_DIGITS = '971522307573'; // +971 52 230 7573
var REMINDER_WHATSAPP_DIGITS = '971554850711'; // +971 55 485 0711 ONLY

var STATUSES = [
  { id: 'new', label: 'New — waiting for team' },
  { id: 'quotation', label: 'Quotation sent' },
  { id: 'approved', label: 'Approved — production can start' },
  { id: 'in-production', label: 'In production' },
  { id: 'delivered', label: 'Delivered & installed' },
];

var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/* ---------- helpers ---------- */

function toDateInput(date) {
  return date.getFullYear() + '-' +
    String(date.getMonth() + 1).padStart(2, '0') + '-' +
    String(date.getDate()).padStart(2, '0');
}

function reminderDateFor(deadline) {
  if (!deadline) { return undefined; }
  var date = new Date(deadline + 'T12:00:00');
  if (Number.isNaN(date.getTime())) { return undefined; }
  date.setDate(date.getDate() - REMINDER_DAYS_BEFORE_DEADLINE);
  return toDateInput(date);
}

/* Deadline = sale date + 7 days. Reminder = deadline − 2 days = sale + 5. */
function addDays(isoDate, days) {
  if (!isoDate) { return undefined; }
  var date = new Date(isoDate + 'T12:00:00');
  if (Number.isNaN(date.getTime())) { return undefined; }
  date.setDate(date.getDate() + days);
  return toDateInput(date);
}

function deadlineForSaleDate(saleDate) {
  return addDays(saleDate, DELIVERY_DAYS_FROM_SALE);
}

function reminderDateForSaleDate(saleDate) {
  return addDays(saleDate, DELIVERY_DAYS_FROM_SALE - REMINDER_DAYS_BEFORE_DEADLINE);
}

function daysBetween(a, b) {
  if (!a || !b) { return undefined; }
  var da = new Date(a + 'T12:00:00');
  var db = new Date(b + 'T12:00:00');
  if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) { return undefined; }
  return Math.round((db.getTime() - da.getTime()) / 86400000);
}

/* Human-readable note for how an order's deadline was set. */
function deadlineNote(order) {
  if (!order.deadline) { return ''; }
  if (order.deadlineSource === 'written' && order.saleDate) {
    var ruleDate = deadlineForSaleDate(order.saleDate);
    var diff = daysBetween(ruleDate, order.deadline);
    if (diff === 0) { return 'Written delivery date on the receipt — same as the 7-day rule.'; }
    if (diff > 0) {
      return 'Written delivery date on the receipt — ' + diff + ' day' + (diff === 1 ? '' : 's') +
        ' after the 7-day deadline (' + ruleDate + '). Written date used.';
    }
    return 'Written delivery date on the receipt — ' + (-diff) + ' day' + (diff === -1 ? '' : 's') +
      ' before the 7-day deadline (' + ruleDate + '). Written date used.';
  }
  if (order.deadlineSource === '7-day' && order.saleDate) {
    return 'Sale date ' + order.saleDate + ' + 7 days.';
  }
  if (order.deadlineSource === 'manual') { return 'Set by hand (not from the sale date).'; }
  return '';
}


/* ---------- professional date picker ----------
 * Replaces the plain native <input type="date"> everywhere (staff
 * sale / written / deadline dates, OCR review dates, customer
 * free-visit date). One shared calendar popup, Humble Home style:
 * tap the calendar button (or the field) and a calendar opens with
 * month navigation (‹ ›), today highlighted in gold outline, the
 * chosen date filled gold, days from the next/previous month shown
 * faint. Typing still works as a fallback — DD/MM/YYYY, 21 Nov 2026
 * or 2026-11-21 are all accepted; a date that cannot be read is
 * ignored and the field goes back to the last good date.
 * The value the app works with is always the ISO date (YYYY-MM-DD)
 * in a hidden input carrying the original class (sale-date-input,
 * ocr-sale-date, order-visit, …), so every existing reader —
 * deadline = sale + 7 days, reminder = sale + 5 days — works
 * exactly as before, unchanged. The visible field only shows the
 * date nicely ("21 Nov 2026"). No external library, no build step. */
var DP_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];
var DP_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
var DP_MONTH_INDEX = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function dpValidDate(y, m, d) {
  if (!y || !m || !d || y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) { return undefined; }
  var dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() + 1 !== m || dt.getDate() !== d) { return undefined; }
  return y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

function formatDisplayDate(iso) {
  if (!iso) { return ''; }
  var p = String(iso).split('-');
  if (p.length !== 3) { return ''; }
  var dt = new Date(+p[0], +p[1] - 1, +p[2]);
  if (Number.isNaN(dt.getTime()) || dt.getDate() !== +p[2]) { return ''; }
  return dt.getDate() + ' ' + DP_MONTHS_SHORT[dt.getMonth()] + ' ' + dt.getFullYear();
}

function parseTypedDate(str) {
  var s = String(str || '').trim().toLowerCase();
  if (!s) { return undefined; }
  var m;
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) { return dpValidDate(+m[1], +m[2], +m[3]); }
  m = /^(\d{1,2})[\/\-. ](\d{1,2})[\/\-. ](\d{2,4})$/.exec(s);
  if (m) {
    var y = +m[3]; if (y < 100) { y += 2000; }
    return dpValidDate(y, +m[2], +m[1]);
  }
  m = /^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/.exec(s);
  if (m && DP_MONTH_INDEX[m[2].slice(0, 3)]) {
    return dpValidDate(+m[3], DP_MONTH_INDEX[m[2].slice(0, 3)], +m[1]);
  }
  m = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})$/.exec(s);
  if (m && DP_MONTH_INDEX[m[1].slice(0, 3)]) {
    return dpValidDate(+m[3], DP_MONTH_INDEX[m[1].slice(0, 3)], +m[2]);
  }
  return undefined;
}

/* One date field: hidden ISO input (original class — the app reads
 * this) + visible display input + calendar button. */
function datePickerInput(cls, isoValue, extra) {
  /* A missing OCR date keeps its red highlight — on the visible
   * display field, not just the hidden ISO input. */
  var displayCls = 'dp-display' + (String(cls).indexOf('ocr-missing') !== -1 ? ' ocr-missing' : '');
  return '<span class="dp-wrap">' +
    '<input type="hidden" class="' + cls + '" value="' + esc(isoValue || '') + '"' + (extra || '') + '>' +
    '<input type="text" class="' + displayCls + '" value="' + esc(formatDisplayDate(isoValue)) + '" placeholder="DD/MM/YYYY" inputmode="numeric" autocomplete="off">' +
    '<button type="button" class="dp-toggle" aria-label="Choose a date">&#128197;</button>' +
    '</span>';
}

var dpPopup = null, dpHidden = null, dpDisplay = null, dpYear = 0, dpMonth = 0;

function dpClose() {
  if (dpPopup) { dpPopup.hidden = true; }
  dpHidden = null; dpDisplay = null;
}

function dpRender() {
  if (!dpPopup || !dpHidden) { return; }
  var todayIso = toDateInput(new Date());
  var selected = dpHidden.value || '';
  var first = new Date(dpYear, dpMonth - 1, 1);
  var offset = (first.getDay() + 6) % 7; /* Monday first */
  var days = new Date(dpYear, dpMonth, 0).getDate();
  var prevDays = new Date(dpYear, dpMonth - 1, 0).getDate();
  var html = '<div class="dp-head">' +
    '<button type="button" class="dp-nav" data-dp-nav="-1" aria-label="Previous month">&#8249;</button>' +
    '<strong>' + DP_MONTHS[dpMonth - 1] + ' ' + dpYear + '</strong>' +
    '<button type="button" class="dp-nav" data-dp-nav="1" aria-label="Next month">&#8250;</button></div>' +
    '<div class="dp-week"><span>Mo</span><span>Tu</span><span>We</span><span>Th</span><span>Fr</span><span>Sa</span><span>Su</span></div>' +
    '<div class="dp-days">';
  for (var i = 0; i < 42; i++) {
    var d, m = dpMonth, y = dpYear, other = false;
    if (i < offset) { d = prevDays - offset + 1 + i; m = dpMonth - 1; other = true; }
    else if (i >= offset + days) { d = i - offset - days + 1; m = dpMonth + 1; other = true; }
    else { d = i - offset + 1; }
    if (m < 1) { m = 12; y = dpYear - 1; }
    if (m > 12) { m = 1; y = dpYear + 1; }
    var iso = dpValidDate(y, m, d);
    var cls = 'dp-day' + (other ? ' dp-other' : '') +
      (iso === todayIso ? ' dp-today' : '') + (iso === selected ? ' dp-selected' : '');
    html += '<button type="button" class="' + cls + '" data-dp-day="' + (iso || '') + '">' + d + '</button>';
  }
  html += '</div><div class="dp-foot"><button type="button" class="dp-today-btn">Today</button>' +
    '<span class="dp-hint">Or type the date — DD/MM/YYYY</span></div>';
  dpPopup.innerHTML = html;
  var navs = dpPopup.querySelectorAll ? dpPopup.querySelectorAll('[data-dp-nav]') : [];
  for (var n = 0; n < navs.length; n++) {
    (function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        dpMonth += parseInt(btn.getAttribute('data-dp-nav'), 10);
        if (dpMonth < 1) { dpMonth = 12; dpYear--; }
        if (dpMonth > 12) { dpMonth = 1; dpYear++; }
        dpRender();
      });
    })(navs[n]);
  }
  var daysBtns = dpPopup.querySelectorAll ? dpPopup.querySelectorAll('[data-dp-day]') : [];
  for (var k = 0; k < daysBtns.length; k++) {
    (function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        var iso = btn.getAttribute('data-dp-day');
        if (iso) { dpPick(iso); }
      });
    })(daysBtns[k]);
  }
  var todayBtn = dpPopup.querySelector ? dpPopup.querySelector('.dp-today-btn') : null;
  if (todayBtn) {
    todayBtn.addEventListener('click', function (e) { e.stopPropagation(); dpPick(toDateInput(new Date())); });
  }
}

function dpPick(iso) {
  if (dpHidden) { dpHidden.value = iso; }
  if (dpDisplay) { dpDisplay.value = formatDisplayDate(iso); }
  dpClose();
}

function dpOpen(hidden, display) {
  if (!hidden || !display || typeof document === 'undefined' || !document.body) { return false; }
  if (!dpPopup) {
    dpPopup = document.createElement('div');
    dpPopup.className = 'dp-cal';
    dpPopup.hidden = true;
    document.body.appendChild(dpPopup);
  }
  dpHidden = hidden; dpDisplay = display;
  var base = hidden.value ? new Date(hidden.value + 'T12:00:00') : new Date();
  if (Number.isNaN(base.getTime())) { base = new Date(); }
  dpYear = base.getFullYear(); dpMonth = base.getMonth() + 1;
  dpRender();
  try {
    var rect = display.getBoundingClientRect ? display.getBoundingClientRect() : null;
    if (rect) {
      dpPopup.style.position = 'fixed';
      dpPopup.style.left = Math.max(8, Math.min(rect.left, (window.innerWidth || 800) - 320)) + 'px';
      var top = rect.bottom + 6;
      if (top + 320 > (window.innerHeight || 800)) { top = Math.max(8, rect.top - 326); }
      dpPopup.style.top = top + 'px';
      dpPopup.style.zIndex = '50';
    }
  } catch (e) { /* popup still opens, just unpositioned */ }
  dpPopup.hidden = false;
  return true;
}

/* Typing fallback: on leaving the display field, a readable date is
 * kept (and the hidden ISO updated); anything unreadable reverts
 * to the last good date instead of storing a wrong one. */
function dpCommitTyped(display) {
  if (!display || !display.parentNode || !display.parentNode.querySelector) { return; }
  var hidden = display.parentNode.querySelector('input[type="hidden"]');
  if (!hidden) { return; }
  var raw = display.value.trim();
  if (!raw) { hidden.value = ''; display.value = ''; return; }
  var iso = parseTypedDate(raw);
  if (iso) { hidden.value = iso; display.value = formatDisplayDate(iso); }
  else { display.value = formatDisplayDate(hidden.value); }
}

function dpClosest(el, cls) {
  var node = el;
  while (node) {
    if (node.classList && node.classList.contains && node.classList.contains(cls)) { return node; }
    if (node.className && typeof node.className === 'string' && node.className.split(' ').indexOf(cls) !== -1) { return node; }
    node = node.parentNode;
  }
  return null;
}

var dpBound = false;
function bindDatePicker() {
  if (dpBound || typeof document === 'undefined' || !document.addEventListener) { return; }
  dpBound = true;
  document.addEventListener('click', function (e) {
    var t = e.target || {};
    var toggle = dpClosest(t, 'dp-toggle');
    if (toggle) {
      var wrap = dpClosest(toggle, 'dp-wrap');
      if (wrap && wrap.querySelector) {
        var hidden = wrap.querySelector('input[type="hidden"]');
        var display = wrap.querySelector('.dp-display');
        if (hidden && display) {
          if (dpPopup && !dpPopup.hidden && dpHidden === hidden) { dpClose(); }
          else { dpOpen(hidden, display); }
        }
      }
      return;
    }
    var display = dpClosest(t, 'dp-display');
    if (display) {
      var wrap2 = dpClosest(display, 'dp-wrap');
      if (wrap2 && wrap2.querySelector) {
        var h2 = wrap2.querySelector('input[type="hidden"]');
        if (h2) { dpOpen(h2, display); }
      }
      return;
    }
    if (dpPopup && !dpPopup.hidden && !dpClosest(t, 'dp-cal')) { dpClose(); }
  });
  document.addEventListener('focusout', function (e) {
    var t = e.target || {};
    if (t.classList && t.classList.contains && t.classList.contains('dp-display')) { dpCommitTyped(t); }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { dpClose(); }
    if (e.key === 'Enter' && e.target && e.target.classList && e.target.classList.contains &&
        e.target.classList.contains('dp-display')) {
      dpCommitTyped(e.target);
      dpClose();
    }
  });
}

/* ---------- receipt OCR: Gemini Flash (free) first, Tesseract.js fallback ----------
 * Staff uploads a receipt photo; the server reads it with Gemini
 * Flash on the FREE API tier (POST /api/receipts/read — key stays
 * on the server, no billing, no Premium, no paid model, ever).
 * If Gemini is not configured, or its free-tier quota is hit
 * (HTTP 429), the read falls back to Tesseract.js in the browser —
 * never to a paid model. parseReceiptText() pulls out the fields.
 * Nothing is applied until staff check and correct the values in
 * the review panel and tap "Use these details" — and the manual
 * fields below the panel ALWAYS stay visible and editable, so staff
 * can type or fix any field by hand whether the read worked or not.
 * If neither reader works (offline), the flow falls back to those
 * manual fields entirely.
 *
 * Handwriting limit (stated in the UI and README, do not claim more):
 * these are handwritten paper receipts. Printed headers, dates and
 * numbers read best; handwriting is often misread. Sameer will tell
 * the team to write clearly on the receipts so the auto-read works
 * better — even then, every value must be checked before sending.
 *
 * Tuned 2026-12-04/05 for the Humble Home Tax Invoice layout (Inv 1244),
 * the MSMA LPO (Order 1234) and the Doobiz invoice (Inv 1197), tested
 * against real Tesseract 5.3.4 reads of all three photos — see
 * tests/receipt-ocr.test.js. What the tuning does, and does NOT do:
 * - THREE passes run and merge field by field: the photo as taken
 *   (PSM 6), the cleaned photo (2x upscale, grey, contrast — PSM 6),
 *   and the photo as taken again with PSM 11 (sparse text). The PSM 11
 *   pass is what finds the item when PSM 6 misses it, and the invoice
 *   number on Inv 1197. Preprocessing variants (thresholding, 3x
 *   upscale, region crops, digit whitelists) were all measured on the
 *   real photos and did NOT help — the handwriting itself is the
 *   limit, not the cleaning.
 * - Amounts are "high" confidence ONLY when they corroborate each
 *   other (total = advance + balance, or total = line total + VAT).
 *   A lone garbled read used to be marked "high" — Inv 1197's
 *   advance came back as 1150 instead of 150, Inv 1244's total as
 *   255 / 595 instead of 5250. An uncorroborated amount is now
 *   always "check this", so staff never trust a wrong number.
 * - The customer name is read ONLY from the same line as the
 *   "Cust.Name" label: the old regex ran onto the next line, so a
 *   blank name box came back as "Date" (Inv 1197) or "Lx custmob".
 *   A value that is itself a form label is rejected the same way.
 * - On the LPO the item comes from the "Model" row first ("Suda
 *   Bed" still counts as Sofa Bed), because the right-hand checklist
 *   also lists Sofa / Bed as labels and a bare "Bed" from there must
 *   never become the item. Colour / fabric reject label words too
 *   ("Leg" from the Leg Height row is not a fabric).
 * - Tesseract runs with page-segmentation mode 6 (one uniform text
 *   block — this form reads better that way than the default mode 3)
 *   and the photo is first upscaled 2x, greyscaled and contrast-
 *   stretched in the browser, which helped the item and totals read.
 * - The invoice number is read through a small repair, not taken
 *   raw: "No. | 244" (leading 1 read as a pipe), "NO. 1 244"
 *   (digits split by a space) and "N0. 1244" (O read as zero) all
 *   come back as 1244 — but only as "check this", never "high", so
 *   staff verify it against the paper receipt. The TRN
 *   (105104322000003), phones and amounts can never become the
 *   invoice number, and the review field is now labelled "Receipt
 *   no. (on the paper receipt — not the HH order no.)" because the
 *   app order number (HH-1001…) is a different number from the
 *   paper receipt number.
 * - The parser no longer takes the FIRST number after a label: on
 *   this invoice "Advance70%" and "Balance30%" sit on one line, so
 *   the value is the LAST number before the next label, and a
 *   "5" read as "S" or "0" as "O" in an amount (e.g. "S250" for
 *   5250) is repaired — but only inside an amount, never in names.
 * - The item is matched fuzzily ("SOP IBRD" still counts as Sofa
 *   Bed) and only in the table area below the customer block, so the
 *   printed header "And Curtains Trading" can no longer be mistaken
 *   for the item, and a phone is only taken from right after
 *   "Cust.Mob" — the old fallback once grabbed the printed shop
 *   number 0552669224 as the customer's phone. A wrong number is
 *   worse than no number, so a garbled handwritten phone now comes
 *   back empty for staff to type.
 * - Amounts cross-check each other: total = advance + balance, and
 *   total = line total + VAT. A missing amount is filled in from the
 *   other two only when they agree, and is always marked "check
 *   this" (derived, not read).
 * - This is NOT training: Tesseract itself is unchanged, no model
 *   was retrained. Handwritten name, phone and amounts on a tilted
 *   or faint photo still misread — on Inv 1244 the date, the phone
 *   and the name all still need staff to type or fix them. The
 *   review step stays mandatory.
 */
var TESSERACT_SCRIPT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
var TESSERACT_WORKER_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/worker.min.js';
var TESSERACT_CORE_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js-core@5/tesseract-core.wasm.js';
var TESSERACT_LANG_URL = 'https://tessdata.projectnaptha.com/4.0.0';

function parseReceiptDate(day, month, year) {
  var d = parseInt(day, 10), m = parseInt(month, 10), y = parseInt(year, 10);
  if (y < 100) {
    /* Two-digit years on these receipts are current business only.
     * A garbled read like "211022" must never become 21/10/2022,
     * and a genuinely old date would be a stale receipt — so only
     * 24–27 are trusted. Four-digit years keep the wider range. */
    if (y < 24 || y > 27) { return undefined; }
    y += 2000;
  }
  if (d < 1 || d > 31 || m < 1 || m > 12 || y < 2000 || y > 2100) { return undefined; }
  var iso = y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  var check = new Date(iso + 'T12:00:00');
  if (Number.isNaN(check.getTime()) || check.getDate() !== d || check.getMonth() + 1 !== m) { return undefined; }
  return iso;
}

/* Dates in DD/MM/YY, DD/MM/YYYY or D/M/YYYY (also with - or .).
 * A date is the written delivery date only when "deliver" appears just
 * before it; the first other date is the sale date.
 * Fallback: this invoice's date is handwritten, so the slashes often
 * vanish in the read ("21/11/26" comes back as a bare "211126").
 * A bare 6-digit run right after a Date label is accepted as DDMMYY
 * only when the year is recent (24–27) — a garbled run like "211022"
 * (year 22) is rejected rather than trusted as a wrong date. */
function findReceiptDates(text) {
  var re = /(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/g, m;
  var saleDate, deliveryDate;
  while ((m = re.exec(text)) !== null) {
    var iso = parseReceiptDate(m[1], m[2], m[3]);
    if (!iso) { continue; }
    var before = text.slice(Math.max(0, m.index - 30), m.index).toLowerCase();
    if (before.indexOf('deliver') !== -1) {
      if (!deliveryDate) { deliveryDate = iso; }
    } else if (!saleDate) {
      saleDate = iso;
    }
  }
  if (!saleDate) {
    var dm = /(?:date|pate|dote)\s*:?\s*[-.]?\s*(\d{2})(\d{2})(\d{2})\b/i.exec(text);
    if (dm) {
      var yy = parseInt(dm[3], 10);
      if (yy >= 24 && yy <= 27) { saleDate = parseReceiptDate(dm[1], dm[2], dm[3]); }
    }
  }
  return { saleDate: saleDate, deliveryDate: deliveryDate };
}

/* Small edit distance, for matching a handwritten item word the reader
 * garbled ("SOP" for Sofa, "IBRD" for Bed). */
function levenshtein(a, b) {
  a = String(a).toLowerCase(); b = String(b).toLowerCase();
  var prev = [], cur = [], i, j;
  for (j = 0; j <= b.length; j++) { prev[j] = j; }
  for (i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    var tmp = prev; prev = cur; cur = tmp;
  }
  return prev[b.length];
}

/* Fuzzy item match in the receipt table area (below the customer
 * block, so the printed header "And Curtains Trading" is never the
 * item). Each word of a known item must match some word in the area
 * within 2 edits; the whole item must be within 3 edits in total.
 * Returns {label, end} or null. */
function fuzzyFindItem(area) {
  var known = [
    { label: 'Pillow Cover', tokens: ['pillow', 'cover'] },
    { label: 'Sofa Bed', tokens: ['sofa', 'bed'] },
    { label: 'Sofa', tokens: ['sofa'] },
    { label: 'Curtains', tokens: ['curtain'] },
    { label: 'Marble', tokens: ['marble'] },
    { label: 'Bed', tokens: ['bed'] },
  ];
  var words = [], wm = /[A-Za-z]{2,}/g, w;
  while ((w = wm.exec(area)) !== null) { words.push({ word: w[0], index: w.index }); }
  if (!words.length) { return null; }
  var best = null;
  for (var k = 0; k < known.length; k++) {
    var total = 0, ok = true, lastEnd = 0, firstPos = 999, lastPos = -1;
    for (var t = 0; t < known[k].tokens.length; t++) {
      var dmin = 99, end = 0, pos = -1, first2 = false;
      for (var i = 0; i < words.length; i++) {
        var d = levenshtein(known[k].tokens[t], words[i].word);
        var wFirst2 = words[i].word.slice(0, 2).toLowerCase() === known[k].tokens[t].slice(0, 2);
        /* On a tie, prefer a word that shares the token's first two
         * letters: the stray "SF" ties with the real "SOP" for Sofa,
         * and only "SOP" is the item. */
        if (d < dmin || (d === dmin && wFirst2 && !first2)) {
          dmin = d; end = words[i].index + words[i].word.length; pos = i;
          first2 = wFirst2;
        }
      }
      if (dmin > 2) { ok = false; break; }
      /* The anchor word must really be the item, not a lookalike:
       * in a two-word item ("Sofa Bed") the first word only needs
       * its first two letters ("SOP" counts for Sofa, the garbage
       * word "saa" does not). A one-word item on its own is held
       * to more: exact, a prefix, or first two + last letter —
       * so the stray word "Ber" does not become a Bed. */
      if (known[k].tokens.length === 1) {
        var wl = words[pos].word.toLowerCase();
        var strict = wl === known[k].tokens[t] || wl.indexOf(known[k].tokens[t]) === 0 ||
          (known[k].tokens[t].indexOf(wl) === 0 && wl.length >= 4) ||
          (first2 && wl.charAt(wl.length - 1) === known[k].tokens[t].charAt(known[k].tokens[t].length - 1));
        if (!strict) { ok = false; break; }
      } else if (t === 0 && !first2) { ok = false; break; }
      total += dmin; lastEnd = end;
      if (pos < firstPos) { firstPos = pos; }
      if (pos > lastPos) { lastPos = pos; }
    }
    var limit = known[k].tokens.length > 1 ? 4 : 2;
    /* A two-word item must have its words near each other ("SOP"
     * next to "IBRD"), and it beats a one-word match even when the
     * one-word match is closer — "BBD" alone is not a Bed. Sparse
     * text (PSM 11) puts each word on its own line, so the pair can
     * be up to 12 words apart — "Sofa" in the item list, "Bed" in
     * the Model value below it — and still be the same item. The
     * span is returned so the caller can mark a scattered pair as
     * "check this" rather than certain. */
    if (known[k].tokens.length > 1 && lastPos - firstPos > 12) { ok = false; }
    if (ok && total <= limit) {
      var rank = known[k].tokens.length * 100 - total;
      if (!best || rank > best.rank) {
        best = { label: known[k].label, score: total, end: lastEnd, rank: rank, span: lastPos - firstPos };
      }
    }
  }
  return best;
}

function normalizePhoneDigits(raw) {
  if (!raw) { return ''; }
  var digits = String(raw).replace(/\D/g, '');
  if (digits.indexOf('00971') === 0) { digits = digits.slice(2); }
  else if (digits.charAt(0) === '0' && digits.length === 10) { digits = '971' + digits.slice(1); }
  else if (digits.charAt(0) === '5' && digits.length === 9) { digits = '971' + digits; }
  return digits;
}

function phoneDisplay(digits) {
  if (!digits) { return ''; }
  if (digits.indexOf('971') === 0 && digits.length === 12) {
    return '+971 ' + digits.slice(3, 5) + ' ' + digits.slice(5, 8) + ' ' + digits.slice(8);
  }
  return '+' + digits;
}

/* Letters Tesseract commonly reads in place of digits inside an
 * amount on this invoice ("S250" for 5250, "SOOO" for 5000). Applied
 * ONLY to a token that already contains a digit — never to a word
 * like "MUDASIR", which the repair would turn into "MUDA51R". */
function repairAmountToken(tok) {
  var t = String(tok || '').replace(/[.,:;]+$/, '');
  if (!/\d/.test(t) || /%/.test(t)) { return undefined; }
  t = t.replace(/[Ss]/g, '5').replace(/[Oo]/g, '0').replace(/[lI|]/g, '1');
  if (!/^[0-9][0-9,]*(?:\.[0-9]{1,2})?$/.test(t)) { return undefined; }
  return parseFloat(t.replace(/,/g, ''));
}

/* Amount tokens on one line, in order, skipping percent numbers.
 * Single-digit scraps ("0", "5") from a garbled line are not
 * amounts on these receipts — amounts are at least AED 10. */
function amountTokensOnLine(line) {
  var out = [];
  String(line || '').split(/\s+/).forEach(function (tok) {
    var n = repairAmountToken(tok);
    if (n !== undefined && n >= 10) { out.push(n); }
  });
  return out;
}

/* Lines from a label, stopping at the next label, at a new section
 * (ORDER POLICY, SUB TOTAL, Signature… — "48 HOURS" in the policy
 * once became the Balance), or after 3 lines. A value that wrapped
 * onto the next line is still found; a value from the line below
 * (e.g. SUB TOTAL under Balance) is not taken. */
function amountLines(text, labelRe, nextLabelRe) {
  var m = labelRe.exec(text);
  if (!m) { return []; }
  var start = m.index + m[0].length;
  var rest = text.slice(start, start + 200);
  if (nextLabelRe) {
    var nm = nextLabelRe.exec(rest);
    if (nm) { rest = rest.slice(0, nm.index); }
  }
  var lines = rest.split('\n').slice(0, 3);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    if (/ORDER POLICY|SUB\s*TOTAL|Total\s*AED|Signature|Receiver/i.test(lines[i]) && i > 0) { break; }
    out.push(lines[i]);
  }
  return out;
}

/* First amount after a label, skipping a "70%"-style percent. */
function moneyAfter(text, labelRe) {
  var lines = amountLines(text, labelRe, null);
  for (var i = 0; i < lines.length; i++) {
    var toks = amountTokensOnLine(lines[i]);
    if (toks.length) { return toks[0]; }
  }
  return undefined;
}

/* Last amount in the stretch from a label up to the next label,
 * on the SAME line only. On this invoice Advance and Balance share
 * one line ("Advance70% 3600 Balance30% 1650"), so the FIRST number
 * after "Advance" is the 70% — the value is the last amount on
 * that line. Reading onto the next line once took the Advance value
 * (3600, wrapped as "360") for the Balance, so the next line is
 * never read here. */
function moneyInSegment(text, labelRe, nextLabelRe) {
  var lines = amountLines(text, labelRe, nextLabelRe);
  if (!lines.length) { return undefined; }
  var toks = amountTokensOnLine(lines[0]);
  return toks.length ? toks[toks.length - 1] : undefined;
}

function ocrField(value, confidence) {
  if (value === undefined || value === null || value === '') { return null; }
  return { value: value, confidence: confidence || 'low' };
}

/* Receipt/invoice number: the printed "NO. 1244" at the top left of
 * the Humble Home Tax Invoice, or "Order No. 1234" on the LPO.
 * This is the PAPER receipt number — it is NOT the app's order
 * number (HH-1001, HH-1002…), NOT the TRN (105104322000003), NOT
 * a phone number, and NOT an amount. Tesseract garbles just this
 * spot in three ways seen on real reads of Inv 1244, so the digits
 * after the label are read through a small repair:
 *   "No. | 244" — the leading "1" read as a pipe: repaired to 1244
 *   "NO. 1 244" — the digits split by a space: joined to 1244
 *   "N0. 1244" — the O read as a zero in the label itself
 * A number repaired this way is only "check this" confidence, never
 * "high", so staff verify it against the paper receipt. A clean
 * 4-digit read stays "high". A 3-digit candidate is kept only as
 * "low" and loses to a clean 4-digit read later in the text.
 * A digit run that continues past the window (the 15-digit TRN,
 * split or not) is rejected, never cut short and trusted. */
function digitsAfterInvoiceLabel(after) {
  var line = String(after || '').split('\n')[0];
  var m = /^\s*([|Il1]?\s*\d[\d\s|Il]{0,6})/.exec(line);
  if (!m) { return null; }
  /* The run must end, not run on: if the next character is another
   * digit, this is a longer number (e.g. the TRN) cut short. */
  if (/^\d/.test(line.slice(m[0].length))) { return null; }
  var raw = m[1].replace(/\s+$/, '');
  /* A trailing pipe/letter is the next word, not a digit: on Inv
   * 1197 "NO. 1197 INVOICE" came back as 11971, the I of INVOICE
   * read as a 1. A letter only stands for a digit at the very start
   * of the run (the leading 1 read as a pipe, "No. | 244") or
   * between digits ("12I4") — never as the last character when the
   * next word starts right after it. */
  if (/[|Il]$/.test(raw) && /^[A-Za-z]/.test(line.slice(m[0].length))) {
    raw = raw.slice(0, -1).replace(/\s+$/, '');
  }
  var digits = raw.replace(/\s/g, '').replace(/[|Il]/g, '1');
  if (!/^\d{3,6}$/.test(digits)) { return null; }
  /* Repaired only when a pipe/letter stood in for a digit, or the
   * digits were split by a space inside the number — never for the
   * plain space after the number. */
  return { value: digits, repaired: /[|Il]/.test(raw) || /\s/.test(raw) };
}

function extractInvoiceNo(text) {
  var labelRe = /(?:Order\s+)?N[O0]\.?\s*[:#]?/gi, lm;
  var best = null;
  while ((lm = labelRe.exec(text)) !== null) {
    /* "TRN NO:" is the tax number — never the invoice number. */
    if (/TRN/i.test(text.slice(Math.max(0, lm.index - 20), lm.index))) { continue; }
    var got = digitsAfterInvoiceLabel(text.slice(lm.index + lm[0].length, lm.index + lm[0].length + 14));
    if (!got) { continue; }
    var conf = got.repaired ? 'low' : (got.value.length === 4 ? 'high' : 'low');
    var cand = { value: got.value, confidence: conf };
    if (!best) { best = cand; }
    else if (conf === 'high' && best.confidence !== 'high') { best = cand; }
    if (best.confidence === 'high') { break; }
  }
  return best;
}

function parseReceiptText(text) {
  text = String(text || '');
  var dates = findReceiptDates(text);

  var inv = extractInvoiceNo(text);
  var invoiceNo = inv ? inv.value : undefined;
  var invoiceConf = inv ? inv.confidence : 'low';

  var customerName, nameConf;
  /* The name is read ONLY from the same line as the "Cust.Name"
   * label. The old regex let \s* run onto the next line, so a blank
   * name box came back as the next line's words — "Date" on Inv
   * 1197, "Lx custmob" on a garbled read. A captured value that is
   * itself a form label is rejected the same way. */
  var nameLabelM = /(?:Cust\.?\s*Name|Customer\s*Name)/i.exec(text);
  if (nameLabelM) {
    var nameLine = text.slice(nameLabelM.index).split('\n')[0];
    var nameAfter = nameLine.slice(nameLabelM[0].length).replace(/^[\s.:;\-|]+/, '');
    var nameCap = /^([A-Za-z][A-Za-z .'\-]{1,30})/.exec(nameAfter);
    if (nameCap) {
      var rawName = nameCap[1].replace(/[.\s]+$/, '').trim();
      /* The LPO writes a phone number in the Customer Name box — that is
       * a phone, not a name. The name on these receipts is handwritten,
       * so it is ALWAYS "check this", even when it looks clean: on Inv
       * 1244 "NAVEED" came back as "NAV ERD" / "NAV BO" / "NUNIT". */
      if (/^[A-Z]/.test(rawName) && !/^\d[\d\s\-]*$/.test(rawName) && rawName.replace(/[^A-Za-z]/g, '').length >= 3 &&
          !/^(cust|mob|date|total|invoice|tax|delivery|signature|order|policy|amount|rate|description|fabric|colour|color)\b/i.test(rawName)) {
        customerName = rawName; nameConf = 'low';
      }
    }
  }

  var customerPhone = '', phoneConf = 'low';
  var phoneM = /(?:Cust\.?\s*Mob(?:ile)?|Customer\s*Name|Mob\.?)\s*[:.]?\s*([0-9][0-9\s\-.]{6,16})/i.exec(text);
  if (phoneM) {
    customerPhone = normalizePhoneDigits(phoneM[1]);
    phoneConf = 'high';
  } else {
    /* Only look right after "Cust.Mob" — never scan the whole page.
     * The old whole-page scan grabbed a printed shop number
     * (0552669224) as the customer's phone. If the handwritten phone
     * is garbled there is nothing to take: leave it empty for staff
     * to type, rather than a wrong number. */
    var mobAt = text.search(/Cust\.?\s*Mob/i);
    if (mobAt !== -1) {
      var window = text.slice(mobAt, mobAt + 120);
      var pm = /0?5\d[\d\s\-]{7,13}/.exec(window);
      if (pm) {
        var d = normalizePhoneDigits(pm[0]);
        if (d.length === 12) { customerPhone = d; phoneConf = 'low'; }
      }
    }
  }

  /* LPO form: the item is on the "Model" row ("Sofa Bed."), and the
   * right-hand checklist also lists the words Sofa / Bed as labels —
   * a bare "Bed" from that checklist must never become the item.
   * So the Model row wins first, matched loosely (the label makes it
   * a strong anchor: "Suda Bed" still counts as Sofa Bed). */
  var item = '', itemConf = 'low', itemEnd = -1;
  var modelM = /Model\s*[:.]?\s*([^\n]{1,40})/i.exec(text);
  if (modelM) {
    /* The value must be on the SAME line as the label: on a garbled
     * read the Model value wraps onto the next line, and the next
     * line ("| Ss Ra Bed,") is the checklist, not the model — taking
     * it once made the item a bare "Bed". A line with nothing but
     * punctuation after the label is skipped the same way. */
    var modelLine = text.slice(modelM.index).split('\n')[0];
    var modelValue = modelLine.replace(/^.*?Model\s*[:.]?\s*/i, '').replace(/^[\s|]+/, '').trim();
    var modelKnown = [
      { label: 'Pillow Cover', tokens: ['pillow', 'cover'] },
      { label: 'Sofa Bed', tokens: ['sofa', 'bed'] },
      { label: 'Sofa', tokens: ['sofa'] },
      { label: 'Curtains', tokens: ['curtain'] },
      { label: 'Marble', tokens: ['marble'] },
      { label: 'Bed', tokens: ['bed'] },
    ];
    var modelWords = modelValue.match(/[A-Za-z]{2,}/g) || [];
    if (modelWords.length) {
    for (var mk = 0; mk < modelKnown.length && !item; mk++) {
      var mTotal = 0, mOk = true;
      for (var mt = 0; mt < modelKnown[mk].tokens.length; mt++) {
        var md = 99;
        for (var mi = 0; mi < modelWords.length; mi++) {
          md = Math.min(md, levenshtein(modelKnown[mk].tokens[mt], modelWords[mi]));
        }
        if (md > 2) { mOk = false; break; }
        mTotal += md;
      }
      /* A one-word item only counts when the Model value is (nearly)
       * just that word — "Ss Ra Bed" is three words, so its "Bed"
       * is a checklist word, not the model. */
      if (mOk && modelKnown[mk].tokens.length === 1 && modelWords.length > 2) { mOk = false; }
      if (mOk && mTotal <= 4) {
        item = modelKnown[mk].label; itemConf = 'low';
        var mAfter = text.slice(modelM.index + modelM[0].length, modelM.index + modelM[0].length + 80);
        var mDim = /(\d{2,3}\s*x\s*\d{2,3})/.exec(mAfter) || /\b(\d{3})\b/.exec(mAfter);
        if (mDim) { item += ' ' + mDim[1].replace(/\s/g, ''); }
      }
    }
    }
  }

  /* Item: only in the table area below the customer block, matched
   * fuzzily so a garbled read still counts ("SOP IBRD" = Sofa Bed).
   * The printed header "And Curtains Trading" is above that block
   * and is never the item — and the area ends at the Delivery /
   * totals block, so "MARBLE DISCLAIMER" at the foot of the page
   * can never be the item either. */
  var tableAt = text.search(/Cust\.?\s*Mob/i);
  if (tableAt === -1) { tableAt = text.search(/Cust/i); }
  /* On a garbled read even "Cust.Mob" comes back misspelt ("cuatMob",
   * "custob:"), so fall back to 20% down the page: the printed
   * header with "And Curtains Trading" is in the top fifth, the
   * table is below it. */
  if (tableAt === -1) { tableAt = Math.floor(text.length * 0.2); }
  var tableArea = text.slice(tableAt);
  var tableEnd = tableArea.search(/\n\s*Delivery\b|ORDER POLICY|SUB\s*TOTAL|Total\s*AED/i);
  if (tableEnd !== -1) { tableArea = tableArea.slice(0, tableEnd); }
  var fuzzy = item ? null : fuzzyFindItem(tableArea);
  if (fuzzy) {
    item = fuzzy.label;
    /* A two-word item ("Sofa Bed") matched exactly, words close
     * together, is the item row itself. A single word ("Bed") also
     * matches the LPO's right-hand checklist, so it is only ever
     * "check this" — the wrapped-Model case once came back as a
     * confident "Bed". A scattered pair (words far apart in sparse
     * text) is likewise only "check this": it may be the item, but
     * the reader did not see the two words together. */
    itemConf = (fuzzy.score === 0 && fuzzy.label.indexOf(' ') !== -1 && fuzzy.span <= 6) ? 'high' : 'low'; itemEnd = fuzzy.end;
    /* A size after the item counts only on the SAME line: on Inv
     * 1197 the "250" of the TOTAL line below once became part of
     * the item ("Pillow Cover 250"). */
    var after = tableArea.slice(itemEnd, itemEnd + 45).split('\n')[0];
    var dim = /(\d{2,3}\s*x\s*\d{2,3})/.exec(after) || /\b(\d{3})\b/.exec(after);
    if (dim) { item += ' ' + dim[1].replace(/\s/g, ''); }
  } else if (!item) {
    var itemPatterns = [
      { re: /pillow\s*cover/i, label: 'Pillow Cover' },
      { re: /sofa\s*bed/i, label: 'Sofa Bed' },
      { re: /sofa/i, label: 'Sofa' },
      { re: /curtain/i, label: 'Curtains' },
      { re: /marble/i, label: 'Marble' },
      { re: /\bbed\b/i, label: 'Bed' },
    ];
    for (var i = 0; i < itemPatterns.length; i++) {
      var im = itemPatterns[i].re.exec(tableArea);
      if (im) {
        item = itemPatterns[i].label;
        var after2 = tableArea.slice(im.index + im[0].length, im.index + im[0].length + 45).split('\n')[0];
        var dim2 = /(\d{2,3}\s*x\s*\d{2,3})/.exec(after2) || /\b(\d{3})\b/.exec(after2);
        if (dim2) { item += ' ' + dim2[1].replace(/\s/g, ''); }
        /* A two-word phrase ("Sofa Bed", "Pillow Cover") is the item
         * row itself, so it can be trusted. A single word ("Bed",
         * "Sofa") also matches the LPO's right-hand checklist, so
         * it is only ever "check this". */
        itemConf = itemPatterns[i].re.source.indexOf('\\s') !== -1 ? 'high' : 'low';
        break;
      }
    }
  }

  /* Colour / fabric are only taken when the value is not itself
   * another form label: on the LPO the "Fabric" read once came back
   * as "Leg" (from the Leg Height row) — a label word is never a
   * fabric, and never a colour. */
  var LABEL_WORDS = /^(leg|wood|steel|bush|cushions?|paint|mdf|foam|sofa|bed|chaise|lounge|night|table|side|model|order|number|dimension|size|colou?r|fabric|type)$/i;
  var colourM = /Colou?r\s*[:.]?\s*([A-Za-z0-9\-]{3,20})/i.exec(text);
  var fabricM = /Fabric\s*[:.]?\s*([A-Za-z\-]{3,20})/i.exec(text);
  var colourVal = (colourM && !LABEL_WORDS.test(colourM[1])) ? colourM[1] : undefined;
  var fabricVal = (fabricM && !LABEL_WORDS.test(fabricM[1])) ? fabricM[1] : undefined;

  /* Amounts on this invoice, in the order they appear on the page:
   * line TOTAL (5000), VAT 5% (250), SUB TOTAL / Total AED (5250),
   * Advance 70% (3600), Balance 30% (1650). Advance and Balance
   * share one line, so their value is the last number before the
   * next label — the first number after "Advance" is the 70%. */
  var lineTotal = moneyInSegment(text, /\bTOTAL\b/i, /VAT/i);
  var vat = moneyInSegment(text, /VAT/i, /SUB\s*TOTAL|Total\s*AED/i);
  var total = moneyAfter(text, /Total\s*AED/i);
  if (total === undefined) { total = moneyAfter(text, /SUB\s*TOTAL/i); }
  /* No bare "TOTAL" fallback: on a garbled read the first TOTAL on
   * the page is the table's line total, and its tail is the next
   * label ("Advance70%") — that once returned 70 as the total. A
   * missing total is left for the cross-check below, or for staff. */
  var advance = moneyInSegment(text, /Advance/i, /Balance/i);
  var balance = moneyInSegment(text, /Balance/i, null);

  /* Cross-check: a missing amount is filled in from the other two
   * only when they agree (total = advance + balance, or total =
   * line total + VAT) and both are real amounts (>= 100 — a garbled
   * "1" or "50" must never invent a total). Derived values are
   * marked "check this" — they were calculated, not read. */
  var derived = {};
  /* Amounts are "high" confidence ONLY when they corroborate each
   * other (total = advance + balance, or total = line total + VAT).
   * A lone garbled read used to be marked "high" — on Inv 1197 the
   * advance came back as 1150 instead of 150, on Inv 1244 the total
   * as 255 / 595 instead of 5250. An uncorroborated amount is now
   * always "check this", so staff never trust a wrong number. */
  function saneAmount(n) { return n !== undefined && n >= 100; }
  if (total === undefined && saneAmount(advance) && saneAmount(balance)) {
    total = advance + balance; derived.total = true;
  }
  if (total === undefined && saneAmount(lineTotal) && saneAmount(vat)) {
    total = lineTotal + vat; derived.total = true;
  }
  if (advance === undefined && saneAmount(total) && saneAmount(balance) && total > balance) {
    advance = total - balance; derived.advance = true;
  }
  if (balance === undefined && saneAmount(total) && saneAmount(advance) && total > advance) {
    balance = total - advance; derived.balance = true;
  }
  /* Corroboration is checked AFTER the fill above, so a total derived
   * from advance + balance still counts as agreement for the two
   * values that were actually read — only the derived one stays low. */
  var amountsAgree = (saneAmount(total) && saneAmount(advance) && saneAmount(balance) && total === advance + balance) ||
    (saneAmount(total) && saneAmount(lineTotal) && saneAmount(vat) && total === lineTotal + vat);
  function amountConf(which) {
    if (which === undefined) { return 'low'; }
    if (derived[which]) { return 'low'; }
    return amountsAgree ? 'high' : 'low';
  }

  var service = 'furniture';
  if (/curtain/i.test(item)) { service = 'curtains'; }
  else if (/marble/i.test(item)) { service = 'marble'; }

  var deadline, deadlineSource;
  if (dates.deliveryDate) { deadline = dates.deliveryDate; deadlineSource = 'written'; }
  else if (dates.saleDate) { deadline = deadlineForSaleDate(dates.saleDate); deadlineSource = '7-day'; }

  return {
    invoiceNo: ocrField(invoiceNo, invoiceConf),
    saleDate: ocrField(dates.saleDate, dates.saleDate ? 'high' : 'low'),
    deliveryDate: ocrField(dates.deliveryDate, dates.deliveryDate ? 'high' : 'low'),
    customerName: ocrField(customerName, nameConf),
    customerPhone: customerPhone
      ? { value: phoneDisplay(customerPhone), digits: customerPhone, confidence: phoneConf }
      : null,
    item: ocrField(item, itemConf),
    total: ocrField(total, amountConf('total')),
    advance: ocrField(advance, amountConf('advance')),
    balance: ocrField(balance, amountConf('balance')),
    colour: ocrField(colourVal, 'low'),
    fabric: ocrField(fabricVal, 'low'),
    service: service,
    deadline: deadline,
    deadlineSource: deadlineSource,
    reminderDate: deadline ? reminderDateFor(deadline) : undefined,
    rawText: text,
  };
}

function parsedValue(f) { return f ? f.value : ''; }

var tesseractPromise = null;
function loadTesseract() {
  if (typeof window !== 'undefined' && window.Tesseract) { return Promise.resolve(window.Tesseract); }
  if (tesseractPromise) { return tesseractPromise; }
  tesseractPromise = new Promise(function (resolve, reject) {
    var script = document.createElement('script');
    script.src = TESSERACT_SCRIPT_URL;
    script.async = true;
    var done = false;
    var timer = setTimeout(function () {
      if (!done) { done = true; reject(new Error('The OCR library took too long to load. Check your internet connection and type the details by hand.')); }
    }, 20000);
    script.onload = function () {
      if (!done) { done = true; clearTimeout(timer); resolve(window.Tesseract); }
    };
    script.onerror = function () {
      if (!done) { done = true; clearTimeout(timer); reject(new Error('Could not load the OCR library — you may be offline. Type the details by hand below.')); }
    };
    document.head.appendChild(script);
  });
  tesseractPromise.catch(function () { tesseractPromise = null; });
  return tesseractPromise;
}

/* Pre-reads a receipt photo in the browser: upscale 2x, grey,
 * stretch the contrast. On the Inv 1244 photo this is what made
 * "Sofa Bed" and the totals readable at all (plain colour at 1x
 * gave neither). Returns a PNG Blob; on ANY failure it resolves
 * with the original file, so preprocessing can never break a read. */
function preprocessReceiptImage(file) {
  return new Promise(function (resolve) {
    try {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var scale = Math.min(2, 2200 / Math.max(img.naturalWidth, img.naturalHeight));
          if (scale < 1) { scale = 1; }
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(img.naturalWidth * scale);
          canvas.height = Math.round(img.naturalHeight * scale);
          var ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          var data = ctx.getImageData(0, 0, canvas.width, canvas.height);
          var px = data.data, i, min = 255, max = 0, g;
          for (i = 0; i < px.length; i += 4) {
            g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            if (g < min) { min = g; }
            if (g > max) { max = g; }
          }
          var range = Math.max(1, max - min);
          for (i = 0; i < px.length; i += 4) {
            g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            g = (g - min) / range * 255;
            g = Math.max(0, Math.min(255, (g - 128) * 1.3 + 128));
            px[i] = px[i + 1] = px[i + 2] = g;
          }
          ctx.putImageData(data, 0, 0);
          URL.revokeObjectURL(url);
          if (canvas.toBlob) {
            canvas.toBlob(function (blob) { resolve(blob || file); }, 'image/png');
          } else { resolve(file); }
        } catch (e) { URL.revokeObjectURL(url); resolve(file); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    } catch (e) { resolve(file); }
  });
}

/* Merges reads of the same photo, field by field. On Inv 1244
 * no single read is good on its own: the raw photo reads the
 * invoice number (1244) but not the item, while the cleaned photo
 * reads "Sofa Bed" but loses the invoice number, and the PSM 11
 * pass finds the item when both PSM 6 passes miss it. A field with
 * "high" confidence wins over "low"; a tie keeps the earlier
 * pass's read. The deadline is recomputed from the merged dates, and
 * the raw text of all passes is kept for the staff review panel. */
var MERGE_FIELDS = ['invoiceNo', 'saleDate', 'deliveryDate', 'customerName',
  'customerPhone', 'item', 'total', 'advance', 'balance', 'colour', 'fabric'];
function mergeParsedReceipts(a, b) {
  var out = {};
  MERGE_FIELDS.forEach(function (key) {
    var fa = a ? a[key] : null, fb = b ? b[key] : null;
    var va = fa && fa.value !== undefined && fa.value !== null && fa.value !== '' ? fa : null;
    var vb = fb && fb.value !== undefined && fb.value !== null && fb.value !== '' ? fb : null;
    if (va && !vb) { out[key] = va; }
    else if (vb && !va) { out[key] = vb; }
    else if (va && vb) {
      out[key] = (vb.confidence === 'high' && va.confidence !== 'high') ? vb : va;
    } else { out[key] = va || vb || null; }
  });
  var item = out.item ? out.item.value : '';
  var service = 'furniture';
  if (/curtain/i.test(item)) { service = 'curtains'; }
  else if (/marble/i.test(item)) { service = 'marble'; }
  var saleDate = out.saleDate ? out.saleDate.value : undefined;
  var deliveryDate = out.deliveryDate ? out.deliveryDate.value : undefined;
  var deadline, deadlineSource;
  if (deliveryDate) { deadline = deliveryDate; deadlineSource = 'written'; }
  else if (saleDate) { deadline = deadlineForSaleDate(saleDate); deadlineSource = '7-day'; }
  out.service = service;
  out.deadline = deadline;
  out.deadlineSource = deadlineSource;
  out.reminderDate = deadline ? reminderDateFor(deadline) : undefined;
  out.rawText = ((a && a.rawText) || '') +
    '\n--- Second read (photo cleaned: bigger, grey, more contrast) ---\n' +
    ((b && b.rawText) || '');
  return out;
}

/* Reads a receipt photo in the browser. Never throws a raw library
 * error at the caller — failures return as a rejected promise with a
 * plain message, and the staff page falls back to manual entry.
 * Tesseract settings for this form, measured on the three real
 * receipts (Inv 1244, LPO 1234, Inv 1197) with Tesseract 5.3.4:
 * page-segmentation mode 6 (one uniform text block — mode 3, the
 * default, read far less of these invoices) and preserved word spaces,
 * so "21/11/26" and "Sofa Bed" are less likely to run together.
 * THREE passes are run and merged field by field (see
 * mergeParsedReceipts): the photo as taken (PSM 6), the cleaned photo
 * (2x upscale, grey, contrast — PSM 6), and the photo as taken again
 * with PSM 11 (sparse text). The third pass is what finds the item
 * when PSM 6 misses it — "Sofa Bed" on Inv 1244 and on the LPO, and
 * the invoice number on Inv 1197 — while the first two passes hold
 * the invoice number and the amounts. If a later pass fails, the
 * earlier passes stand on their own. */
/* Shrinks a receipt photo before it is sent to the server (2026-12-07:
 * phone photos are 3–6 MB, and the old code sent the full photo — slow
 * to upload, and anything over 2 MB was rejected outright). The photo
 * is scaled down to at most 1600 px on its longest side and saved as
 * JPEG quality 0.82: on the two real test receipts that is still
 * plenty of resolution for the handwriting (1244 is 936×1322,
 * 1197 is 1200×1600 — both already under the cap, so they pass
 * through unchanged), while a 4032×3024 phone photo drops from
 * ~4 MB to ~300 KB. On ANY failure it resolves with the original
 * file, so shrinking can never break a read. */
var RECEIPT_MAX_EDGE = 1600;
function shrinkReceiptPhoto(file) {
  return new Promise(function (resolve) {
    try {
      if (!file || !file.type || file.type.indexOf('image/') !== 0) { resolve(file); return; }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var w = img.naturalWidth || 0, h = img.naturalHeight || 0;
          if (!w || !h) { URL.revokeObjectURL(url); resolve(file); return; }
          var scale = Math.min(1, RECEIPT_MAX_EDGE / Math.max(w, h));
          if (scale >= 1 && file.size <= 2 * 1024 * 1024) {
            URL.revokeObjectURL(url); resolve(file); return; // already small enough
          }
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(w * scale);
          canvas.height = Math.round(h * scale);
          var ctx = canvas.getContext('2d');
          if (!ctx) { URL.revokeObjectURL(url); resolve(file); return; }
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          URL.revokeObjectURL(url);
          if (canvas.toBlob) {
            canvas.toBlob(function (blob) {
              resolve(blob && blob.size > 0 ? blob : file);
            }, 'image/jpeg', 0.82);
          } else { resolve(file); }
        } catch (e) { URL.revokeObjectURL(url); resolve(file); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); resolve(file); };
      img.src = url;
    } catch (e) { resolve(file); }
  });
}

/* Reads a receipt photo with Gemini Flash (free tier) via the
 * server — the key never reaches the browser. Returns the same
 * shape as the Tesseract read ({text, parsed, confidence}), so the
 * review panel is unchanged. Any failure rejects, and the caller
 * falls back to Tesseract. */
function readReceiptViaGemini(file, onProgress) {
  if (onProgress) { onProgress(5); }
  return shrinkReceiptPhoto(file).then(function (small) {
    if (onProgress) { onProgress(15); }
    var sendFile = small || file;
    var sendType = sendFile.type || 'image/jpeg';
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var dataUrl = String(reader.result || '');
        var base64 = dataUrl.indexOf(',') !== -1 ? dataUrl.slice(dataUrl.indexOf(',') + 1) : '';
        if (!base64) { reject(new Error('Could not read the photo file.')); return; }
        if (onProgress) { onProgress(40); }
        fetch('/api/receipts/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ imageBase64: base64, mimeType: sendType }),
        }).then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }); })
          .then(function (out) {
            if (onProgress) { onProgress(90); }
            if (out.status !== 200 || !out.data || !out.data.parsed) {
              reject(new Error(out.data && out.data.error ? out.data.error : 'Gemini read failed.'));
              return;
            }
            var parsed = out.data.parsed;
            parsed.rawText = out.data.rawText || '';
            resolve({ text: parsed.rawText, confidence: null, parsed: parsed, source: 'Gemini Flash (free)' });
          }).catch(function (e) { reject(e); });
      };
      reader.onerror = function () { reject(new Error('Could not read the photo file.')); };
      reader.readAsDataURL(sendFile);
    });
  });
}

/* Reads a receipt photo: Gemini Flash (free) first when the server
 * has it configured, otherwise — or if Gemini fails or its free
 * quota is hit — Tesseract.js in the browser. Never a paid model. */
function runReceiptOcr(file, onProgress) {
  if (cloudStatus.gemini) {
    return readReceiptViaGemini(file, onProgress).catch(function () {
      return runReceiptOcrTesseract(file, onProgress);
    });
  }
  return runReceiptOcrTesseract(file, onProgress);
}

function runReceiptOcrTesseract(file, onProgress) {
  return loadTesseract().then(function (Tesseract) {
    if (!Tesseract || !Tesseract.recognize) {
      throw new Error('The OCR library loaded but cannot read photos in this browser. Type the details by hand below.');
    }
    var opts = {
      workerPath: TESSERACT_WORKER_URL,
      corePath: TESSERACT_CORE_URL,
      langPath: TESSERACT_LANG_URL,
      tessedit_pageseg_mode: '6',
      preserve_interword_spaces: '1',
    };
    function read(image, base, span, psm) {
      return Tesseract.recognize(image, 'eng', Object.assign({}, opts, {
        tessedit_pageseg_mode: psm || '6',
        logger: function (m) {
          if (onProgress && m && m.status === 'recognizing text' && typeof m.progress === 'number') {
            onProgress(Math.round(base + m.progress * span));
          }
        },
      })).then(function (result) {
        return result && result.data ? String(result.data.text || '') : '';
      });
    }
    return read(file, 0, 34).then(function (text1) {
      return preprocessReceiptImage(file).then(function (image) {
        return read(image, 34, 33).then(function (text2) {
          return read(file, 67, 33, '11').then(function (text3) {
            return { text1: text1, text2: text2, text3: text3 };
          }, function () { return { text1: text1, text2: text2, text3: '' }; });
        }, function () { return { text1: text1, text2: '', text3: '' }; });
      });
    });
  }).then(function (texts) {
    var text1 = texts.text1 || '', text2 = texts.text2 || '', text3 = texts.text3 || '';
    if (!text1.trim() && !text2.trim() && !text3.trim()) {
      throw new Error('No text could be read from this photo. Try a clearer, brighter photo — or type the details by hand below.');
    }
    var parsed = parseReceiptText(text1);
    if (text2.trim()) { parsed = mergeParsedReceipts(parsed, parseReceiptText(text2)); }
    if (text3.trim()) { parsed = mergeParsedReceipts(parsed, parseReceiptText(text3)); }
    return { text: parsed.rawText, confidence: null, parsed: parsed };
  });
}

function isDueForReminder(order, today) {
  today = today || toDateInput(new Date());
  var reminderDate = reminderDateFor(order.deadline);
  return !!reminderDate && reminderDate <= today && !order.reminderSentAt;
}

/* Reminder queue status. 'scheduled' = due date is still ahead — the
 * reminder text exists, but NO link to +971 55 485 0711 is shown for
 * it anywhere (no message can be sent before the due date). 'due' =
 * due date reached and not yet sent — the full text + link are shown.
 * 'sent' = staff marked it sent. 'none' = no deadline yet. */
function reminderStatusFor(order, today) {
  today = today || toDateInput(new Date());
  if (!order.deadline) { return 'none'; }
  if (order.reminderSentAt) { return 'sent'; }
  var due = reminderDateFor(order.deadline);
  if (!due) { return 'none'; }
  return due <= today ? 'due' : 'scheduled';
}

function reminderDueDate(order) { return reminderDateFor(order.deadline); }

function waLink(phoneDigits, message) {
  return 'https://wa.me/' + phoneDigits + '?text=' + encodeURIComponent(message);
}

function serviceLabel(service) {
  return service === 'furniture' ? 'Furniture' : service === 'curtains' ? 'Curtains' : 'Marble';
}

function orderMessage(order) {
  var lines = [
    'New Humble Home order',
    'Order: ' + order.id,
    'Date: ' + new Date(order.createdAt).toLocaleDateString('en-GB'),
    'Service: ' + serviceLabel(order.service),
    'Item: ' + order.item,
    'Name: ' + order.name,
    'Phone: ' + order.phone,
    'Email: ' + order.email,
    'Area: ' + order.area,
  ];
  if (order.preferredVisitDate) { lines.push('Free visit: ' + order.preferredVisitDate); }
  if (order.notes) { lines.push('Notes: ' + order.notes); }
  lines.push('Price: by quotation after the free visit. No payment taken yet.');
  return lines.join('\n');
}

function receiptMessage(order) {
  var deadlineLine;
  if (order.deadline) {
    deadlineLine = 'Delivery deadline: ' + order.deadline +
      (order.saleDate ? ' (sale date ' + order.saleDate + ' + 7 days' +
        (order.deadlineSource === 'written' ? ' — written delivery date on the receipt used instead' : '') + ')' : '');
  } else {
    deadlineLine = 'Delivery deadline: to be confirmed in your quotation.';
  }
  var lines = [
    'Humble Home — your order receipt',
    'Order: ' + order.id,
    'Date: ' + new Date(order.createdAt).toLocaleDateString('en-GB'),
    'Service: ' + serviceLabel(order.service),
    'Item: ' + order.item,
    'Name: ' + order.name,
    'Area: ' + order.area,
    'Price: by quotation after your free consultation visit.',
  ];
  if (order.receiptDetails) {
    var rd = order.receiptDetails;
    if (rd.invoiceNo) { lines.push('Receipt no: ' + rd.invoiceNo); }
    if (rd.total !== undefined && rd.total !== null) { lines.push('Total on your receipt: AED ' + rd.total); }
    if (rd.advance !== undefined && rd.advance !== null) { lines.push('Advance paid: AED ' + rd.advance); }
    if (rd.balance !== undefined && rd.balance !== null) { lines.push('Balance: AED ' + rd.balance); }
  }
  lines.push(deadlineLine);
  lines.push('We will call you to arrange the free visit. Thank you!');
  return lines.join('\n');
}

/* The reminder — the ONLY message ever sent to +971 55 485 0711,
 * due 2 days before the delivery deadline. It carries ALL the order
 * information: order number, sale date, deadline, customer name/phone,
 * item (with size), colour/fabric, total, advance, balance and the
 * receipt/invoice number. */
function reminderMessage(order) {
  var rd = order.receiptDetails || {};
  var lines = [
    'Humble Home — delivery reminder (2 days before the deadline)',
    'Order: ' + order.id,
  ];
  if (rd.invoiceNo) { lines.push('Receipt no: ' + rd.invoiceNo); }
  if (order.saleDate) { lines.push('Sale date: ' + order.saleDate); }
  lines.push('Delivery deadline: ' + (order.deadline || 'to be confirmed'));
  lines.push('Customer: ' + order.name + (order.phone ? ' — ' + order.phone : ''));
  lines.push('Item: ' + order.item);
  if (rd.colour) { lines.push('Colour: ' + rd.colour); }
  if (rd.fabric) { lines.push('Fabric: ' + rd.fabric); }
  lines.push('Service: ' + serviceLabel(order.service));
  if (order.area) { lines.push('Area: ' + order.area); }
  if (rd.total !== undefined && rd.total !== null) { lines.push('Total: AED ' + rd.total); }
  if (rd.advance !== undefined && rd.advance !== null) { lines.push('Advance paid: AED ' + rd.advance); }
  if (rd.balance !== undefined && rd.balance !== null) { lines.push('Balance: AED ' + rd.balance); }
  lines.push('Please check the order is ready for delivery and installation.');
  return lines.join('\n');
}

function teamOrderLink(order) { return waLink(TEAM_WHATSAPP_DIGITS, orderMessage(order)); }
function customerReceiptLink(order) { return waLink(order.phoneDigits, receiptMessage(order)); }
/* Reminder link — ONLY to +971 55 485 0711. No customer reminder link exists. */
function reminderLink(order) { return waLink(REMINDER_WHATSAPP_DIGITS, reminderMessage(order)); }

/* ---------- storage ---------- */

function isOrderRequest(o) {
  return !!o && typeof o === 'object' &&
    typeof o.id === 'string' && typeof o.number === 'number' &&
    typeof o.createdAt === 'string' && typeof o.service === 'string' &&
    typeof o.item === 'string' && typeof o.name === 'string' &&
    typeof o.phone === 'string' && typeof o.email === 'string' &&
    typeof o.area === 'string';
}

function loadOrders() {
  try {
    var stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(stored) ? stored.filter(isOrderRequest).slice(0, MAX_REQUESTS) : [];
  } catch (e) { return []; }
}

function saveOrders(orders) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(orders)); } catch (e) { /* storage full — photo too large */ }
  syncAllOrdersToCloud(orders);
}

/* ---------- shared store (cloud) ----------
 * Orders used to live in this browser's localStorage ONLY — a server
 * can never see them, so automatic sending was impossible. When the
 * shared store is set up (Firestore via /api/orders, see
 * SETUP-AUTOMATIC-REMINDERS.md), every save is also sent to the
 * server, and on load the browser merges the server's orders in, so
 * an order placed on a customer's phone appears on the team's
 * computer. Until it is set up (/api/config says cloudConfigured:
 * false), everything below is a no-op and localStorage is the only
 * store — the app keeps working exactly as before.
 * The receipt PHOTO is never sent to the server: Firestore documents
 * cap at 1 MB and photos can be 2 MB, so the photo stays in this
 * browser only. */
var cloudStatus = { checked: false, enabled: false, auto: false, templateName: 'humble_home_delivery_reminder' };

function cloudOrderForSync(order) {
  var copy = Object.assign({}, order);
  delete copy.receiptPhoto; // photo stays local only (see above)
  return copy;
}

function syncAllOrdersToCloud(orders) {
  if (!cloudStatus.enabled) { return; }
  try {
    fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ orders: (orders || []).map(cloudOrderForSync) }),
      keepalive: true,
    }).catch(function () { /* localStorage is the fallback — a failed sync must not block the page */ });
  } catch (e) { /* same — never block on sync */ }
}

function fetchCloudStatus() {
  return fetch('/api/config', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (cfg) {
    cloudStatus = {
      checked: true,
      enabled: !!cfg.cloudConfigured,
      auto: !!cfg.autoReminders,
      gemini: !!cfg.geminiConfigured,
      drive: !!cfg.driveConfigured,
      templateName: cfg.templateName || 'humble_home_delivery_reminder',
    };
    return cloudStatus;
  }).catch(function () { cloudStatus.checked = true; return cloudStatus; });
}

function loadOrdersFromCloud() {
  if (!cloudStatus.enabled) { return Promise.resolve(loadOrders()); }
  return fetch('/api/orders', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (data) {
    var cloud = Array.isArray(data.orders) ? data.orders.filter(isOrderRequest) : [];
    if (!cloud.length) { return loadOrders(); }
    var local = loadOrders();
    var byId = {};
    local.forEach(function (o) { byId[o.id] = o; });
    cloud.forEach(function (o) {
      var existing = byId[o.id];
      if (!existing || (o.updatedAt || '') >= (existing.updatedAt || '')) { byId[o.id] = o; }
    });
    var merged = Object.keys(byId).map(function (k) { return byId[k]; })
      .sort(function (a, b) { return b.number - a.number; }).slice(0, MAX_REQUESTS);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(merged)); } catch (e) { /* storage full */ }
    return merged;
  }).catch(function () { return loadOrders(); });
}

function placeOrder(details) {
  var orders = loadOrders();
  var number = Math.max(FIRST_ORDER_NUMBER - 1, ...orders.map(function (o) { return o.number; })) + 1;
  var phone = details.phone.trim();
  var order = {
    id: 'HH-' + number,
    number: number,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'new',
    service: details.service,
    item: details.item.trim(),
    name: details.name.trim(),
    phone: phone,
    phoneDigits: phone.replace(/\D/g, ''),
    email: details.email.trim(),
    area: details.area.trim(),
    preferredVisitDate: (details.preferredVisitDate || '').trim() || undefined,
    notes: (details.notes || '').trim() || undefined,
  };
  orders = [order].concat(orders).slice(0, MAX_REQUESTS);
  saveOrders(orders);
  return order;
}

function updateOrder(id, patch) {
  var orders = loadOrders().map(function (o) {
    return o.id === id ? Object.assign({}, o, patch, { updatedAt: new Date().toISOString() }) : o;
  });
  saveOrders(orders);
  return orders.find(function (o) { return o.id === id; });
}

/* ---------- OCR review state ----------
 * newReceiptOcr — the walk-in receipt read, kept in memory only (not
 * localStorage): {status:'reading'|'done'|'failed', progress, text,
 * parsed, confidence, error}, plus the photo data URL. There is only
 * ONE receipt upload (the big one at the top of the staff page), so
 * there is no per-order OCR state any more.
 * The review panel NEVER sends anything by itself. Staff check the
 * values, correct any field, then tap "Use these details". The manual
 * fields on the card stay visible below the panel either way. */
var newReceiptOcr = null;

function ocrBadge(f) {
  if (!f) { return '<span class="ocr-badge missing">not found — type it</span>'; }
  if (f.confidence === 'high') { return '<span class="ocr-badge high">from receipt</span>'; }
  return '<span class="ocr-badge low">check this</span>';
}

function ocrReviewField(label, cls, type, f, extra) {
  var value = f ? f.value : '';
  var missing = !f ? ' ocr-missing' : '';
  if (type === 'date') {
    /* Professional calendar picker (hidden ISO input keeps the
     * original class, so readOcrReview() reads it unchanged). */
    return '<div class="ocr-field"><label>' + esc(label) + ' ' + ocrBadge(f) +
      datePickerInput(cls + missing, value, extra) + '</label></div>';
  }
  return '<div class="ocr-field"><label>' + esc(label) + ' ' + ocrBadge(f) +
    '<input type="' + type + '" class="' + cls + missing + '" value="' + esc(value) + '"' +
    (extra || '') + '></label></div>';
}

/* Shared review panel for a parsed receipt. `forNew` adds the
 * service/email/area fields a walk-in order needs. */
function ocrReviewHTML(parsed, forNew, confidenceNote) {
  /* When the photo barely read at all, say so plainly at the top —
   * staff should type from the photo, not trust the few values
   * that did come back. On the three real receipts the reader gets
   * about half the fields, and the handwritten date and phone
   * almost never read, so this banner is the normal case, not an
   * error. */
  var filled = ['saleDate', 'invoiceNo', 'customerName', 'customerPhone', 'item', 'total']
    .filter(function (k) { return parsed[k] && parsed[k].value !== undefined && parsed[k].value !== null && parsed[k].value !== ''; }).length;
  var html = '<div class="ocr-review">' +
    (confidenceNote ? '<p class="note">' + esc(confidenceNote) + '</p>' : '') +
    (filled <= 2
      ? '<p class="note"><strong>Only ' + filled + ' of the main details could be read from this photo.</strong> ' +
        'Handwriting on these receipts is hard for the reader — please type the missing details from the photo below. ' +
        'Nothing here is saved until you tap "Check done".</p>'
      : '') +
    '<h4>Check what was read — before anything is sent</h4>' +
    '<p class="note">Handwriting is not read perfectly. Check every value below and fix any that are wrong. ' +
    'Fields marked "check this" or "not found" need your eyes most. ' +
    'The manual fields below this panel stay there too — you can always type or fix any field by hand.</p>' +
    '<p class="note"><strong>Receipt no. is NOT the app order no.</strong> The app order is HH-1001, HH-1002… — ' +
    'this field is the number printed on the paper receipt (NO. 1244). Do not type the HH number here.</p>' +
    '<div class="ocr-grid">' +
    ocrReviewField('Sale date', 'ocr-sale-date', 'date', parsed.saleDate) +
    ocrReviewField('Written delivery date (if the receipt shows one)', 'ocr-delivery-date', 'date', parsed.deliveryDate) +
    ocrReviewField('Receipt no. (on the paper receipt — not the HH order no.)', 'ocr-invoice-no', 'text', parsed.invoiceNo) +
    ocrReviewField('Customer name', 'ocr-name', 'text', parsed.customerName) +
    ocrReviewField('Customer mobile', 'ocr-phone', 'tel', parsed.customerPhone) +
    ocrReviewField('Item', 'ocr-item', 'text', parsed.item) +
    ocrReviewField('Total (AED)', 'ocr-total', 'number', parsed.total) +
    ocrReviewField('Advance (AED)', 'ocr-advance', 'number', parsed.advance) +
    ocrReviewField('Balance (AED)', 'ocr-balance', 'number', parsed.balance);
  if (forNew) {
    html += '<div class="ocr-field"><label>Service <select class="ocr-service">' +
      '<option value="furniture"' + (parsed.service === 'furniture' ? ' selected' : '') + '>Furniture</option>' +
      '<option value="curtains"' + (parsed.service === 'curtains' ? ' selected' : '') + '>Curtains</option>' +
      '<option value="marble"' + (parsed.service === 'marble' ? ' selected' : '') + '>Marble</option>' +
      '</select></label></div>' +
      '<div class="ocr-field"><label>Email (optional — often not on the receipt) <input type="email" class="ocr-email" value=""></label></div>' +
      '<div class="ocr-field"><label>Area in Dubai (optional — often not on the receipt) <input type="text" class="ocr-area" value=""></label></div>';
  }
  html += '</div>' +
    (parsed.deadline
      ? '<p class="note">Deadline from this: <strong>' + esc(parsed.deadline) + '</strong>' +
        (parsed.deadlineSource === 'written' ? ' (written delivery date on the receipt)' : ' (sale date + 7 days)') +
        ' · Reminder due <strong>' + esc(parsed.reminderDate || '') + '</strong> (2 days before, only to +971 55 485 0711). ' +
        'Nothing is sent to that number now — the reminder is only due on that day.</p>'
      : '<p class="note">No sale date was read — add it by hand and the deadline fills in as sale + 7 days.</p>') +
    '<div class="actions">' +
    '<button type="button" class="btn-primary ocr-use">' + (forNew ? 'Check done — create this order' : 'Check done — use these details') + '</button> ' +
    '<button type="button" class="btn-outline ocr-skip">Skip — I will type it myself</button>' +
    '</div>' +
    '<details class="ocr-raw"><summary>What the reader actually saw (raw text)</summary><pre>' +
    esc(parsed.rawText || '') + '</pre></details>' +
    '</div>';
  return html;
}

function readOcrReview(panel) {
  function val(cls) {
    var el = panel.querySelector('.' + cls);
    return el ? el.value.trim() : '';
  }
  function num(cls) {
    var v = val(cls);
    if (!v) { return undefined; }
    var n = parseFloat(v);
    return Number.isNaN(n) ? undefined : n;
  }
  return {
    saleDate: val('ocr-sale-date') || undefined,
    deliveryDate: val('ocr-delivery-date') || undefined,
    invoiceNo: val('ocr-invoice-no') || undefined,
    name: val('ocr-name') || undefined,
    phone: val('ocr-phone') || undefined,
    item: val('ocr-item') || undefined,
    total: num('ocr-total'),
    advance: num('ocr-advance'),
    balance: num('ocr-balance'),
    service: val('ocr-service') || undefined,
    email: val('ocr-email') || undefined,
    area: val('ocr-area') || undefined,
  };
}

function receiptDetailsFrom(values, parsed) {
  return {
    invoiceNo: values.invoiceNo,
    total: values.total,
    advance: values.advance,
    balance: values.balance,
    colour: parsedValue(parsed.colour),
    fabric: parsedValue(parsed.fabric),
    ocrConfidence: parsed && parsed.ocrConfidence !== undefined ? parsed.ocrConfidence : null,
    reviewedAt: new Date().toISOString(),
  };
}

/* Applies reviewed OCR values to an existing order. Only fields the
 * staff left filled in are changed; empty fields leave the order as is. */
function applyOcrToOrder(orderId, values, parsed) {
  var order = loadOrders().find(function (o) { return o.id === orderId; });
  if (!order) { return null; }
  var patch = {};
  if (values.saleDate) { patch.saleDate = values.saleDate; }
  if (values.deliveryDate) {
    patch.writtenDeadline = values.deliveryDate;
    patch.deadline = values.deliveryDate;
    patch.deadlineSource = 'written';
  } else if (values.saleDate) {
    patch.deadline = deadlineForSaleDate(values.saleDate);
    patch.deadlineSource = '7-day';
    patch.writtenDeadline = undefined;
  }
  if (values.name) { patch.name = values.name; }
  if (values.phone) {
    var digits = normalizePhoneDigits(values.phone);
    if (digits) { patch.phone = phoneDisplay(digits); patch.phoneDigits = digits; }
  }
  if (values.item) { patch.item = values.item; }
  patch.receiptDetails = receiptDetailsFrom(values, parsed);
  patch.ocrReviewed = true;
  if (patch.deadline && patch.deadline !== order.deadline) { patch.reminderSentAt = undefined; }
  return updateOrder(orderId, patch);
}

/* Walk-in / paper-only order, created from a reviewed receipt photo.
 * Email and area are often not on the receipt, so they may stay empty —
 * the order is still valid; the customer WhatsApp link is only shown
 * when a phone number was read or typed. */
function createReceiptOrder(values, parsed, photoDataUrl, photoName) {
  var orders = loadOrders();
  var number = Math.max(FIRST_ORDER_NUMBER - 1, ...orders.map(function (o) { return o.number; })) + 1;
  var digits = normalizePhoneDigits(values.phone || '');
  var deadline = values.deliveryDate || (values.saleDate ? deadlineForSaleDate(values.saleDate) : undefined);
  var order = {
    id: 'HH-' + number,
    number: number,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'new',
    service: values.service || parsed.service || 'furniture',
    item: (values.item || '').trim() || 'Order from receipt',
    name: (values.name || '').trim(),
    phone: digits ? phoneDisplay(digits) : '',
    phoneDigits: digits,
    email: (values.email || '').trim(),
    area: (values.area || '').trim(),
    saleDate: values.saleDate || undefined,
    writtenDeadline: values.deliveryDate || undefined,
    deadline: deadline,
    deadlineSource: values.deliveryDate ? 'written' : (values.saleDate ? '7-day' : undefined),
    receiptPhoto: photoDataUrl || undefined,
    receiptPhotoName: photoName || undefined,
    receiptDetails: receiptDetailsFrom(values, parsed),
    ocrReviewed: true,
  };
  saveOrders([order].concat(orders).slice(0, MAX_REQUESTS));
  return order;
}

/* ---------- UI ---------- */

var toastTimer = null;
function toast(message) {
  var el = document.getElementById('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.hidden = true; }, 6000);
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function showPage() {
  var staff = location.hash === '#/orders';
  document.getElementById('page-order').hidden = staff;
  document.getElementById('page-orders').hidden = !staff;
  document.getElementById('nav-order').classList.toggle('active', !staff);
  document.getElementById('nav-orders').classList.toggle('active', staff);
  if (staff) { bindNewReceiptUpload(); renderNewReceiptPanel(); renderStaff(); }
}

function showReceipt(order) {
  document.getElementById('order-form-wrap').hidden = true;
  document.getElementById('order-receipt').hidden = false;
  document.getElementById('receipt-id').textContent = order.id;
  var rows = [
    ['Order number', order.id],
    ['Service', serviceLabel(order.service)],
    ['Item', order.item],
    ['Name', order.name],
    ['Area', order.area],
    ['Price', 'By quotation after your free consultation visit. No payment now.'],
    ['Delivery deadline', order.deadline
      ? order.deadline + (order.saleDate ? ' (sale date ' + order.saleDate + ' + 7 days)' : '')
      : 'To be confirmed in your quotation.'],
  ];
  document.getElementById('receipt-rows').innerHTML = rows.map(function (r) {
    return '<div><dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd></div>';
  }).join('');
  document.getElementById('receipt-text').textContent = receiptMessage(order);
  document.getElementById('receipt-team-link').href = teamOrderLink(order);
  document.getElementById('receipt-self-link').href = customerReceiptLink(order);
  document.getElementById('receipt-copy').onclick = function () {
    var done = function () { toast('Receipt copied. You can paste it anywhere.'); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(receiptMessage(order)).then(done, function () {
        toast('Copy did not work in this browser — the receipt is shown above.');
      });
    } else { toast('Copy did not work in this browser — the receipt is shown above.'); }
  };
  document.getElementById('receipt-new').onclick = function (e) {
    e.preventDefault();
    document.getElementById('order-form').reset();
    document.getElementById('order-form-wrap').hidden = false;
    document.getElementById('order-receipt').hidden = true;
  };
}

/* ---------- reminder queue ----------
 * One place for every saved order's reminder. Each order gets a
 * reminder due on deadline − 2 days (sale + 5 days when auto-calculated).
 * - Before the due date: "Scheduled" — due date shown, full text kept
 *   behind a details toggle, and NO wa.me link to +971 55 485 0711 is
 *   rendered anywhere for that order. Uploading a receipt, reviewing
 *   OCR or saving an order creates NO message to that number.
 * - On/after the due date: "DUE" — the full reminder text (all order
 *   information) is shown in full, with the one wa.me link to
 *   +971 55 485 0711 and a "Reminder sent" button.
 * - After staff mark it sent: "Sent" — no link is shown again.
 * The customer receipt flow is separate and untouched: on the customer
 * page the customer can still send their own receipt to their own
 * WhatsApp. Staff never send a receipt to a customer from this site —
 * the site is for the deadline reminder only (removed 2026-12-04 at
 * Sameer's instruction: "We don't need to share the receipt to the
 * customer… We use this website for only the reminder"). */
function renderReminderQueue(orders, today) {
  var box = document.getElementById('reminders-queue');
  if (!box) { return; }
  today = today || toDateInput(new Date());
  var withDeadline = orders.filter(function (o) { return !!o.deadline; });
  if (!withDeadline.length) {
    box.innerHTML = '<div class="queue"><h3>Reminder queue</h3>' +
      '<p class="note">No reminders yet — a reminder is scheduled for each order once its deadline is set (deadline − 2 days, only to +971 55 485 0711). Uploading a receipt sends nothing to that number.</p></div>';
    return;
  }
  var autoNote = !cloudStatus.checked ? '' :
    cloudStatus.auto
      ? '<strong>Automatic sending is ON</strong> — due reminders are sent by themselves at 09:00 PKT to +971 55 485 0711, no tap needed. The link below is only a fallback if the automatic send failed. '
      : 'Automatic sending is <strong>not set up yet</strong> — a link opens WhatsApp with the text ready and staff still tap Send. See SETUP-AUTOMATIC-REMINDERS.md for the WhatsApp Business API setup. ';
  var html = '<div class="queue"><h3>Reminder queue — only to +971 55 485 0711</h3>' +
    '<p class="note">' + autoNote +
    'Uploading a receipt sends nothing to this number. The ONLY message to it is the reminder below, on its due day (deadline − 2 days), with all the order information in it.</p>';
  withDeadline.forEach(function (order) {
    var status = reminderStatusFor(order, today);
    var due = reminderDueDate(order);
    var badge = status === 'due'
      ? '<span class="due-badge">Reminder DUE today</span>'
      : status === 'sent'
        ? '<span class="ocr-badge high">Reminder sent</span>'
        : '<span class="ocr-badge low">Scheduled</span>';
    html += '<div class="queue-item">' +
      '<p><strong>' + esc(order.id) + '</strong> — ' + esc(order.item) + ' · ' + esc(order.name) + '<br>' +
      'Deadline: <strong>' + esc(order.deadline) + '</strong> · Reminder due: <strong>' + esc(due || '') + '</strong> ' + badge +
      (status === 'sent' && order.reminderSentAt
        ? ' · Sent: ' + esc(new Date(order.reminderSentAt).toLocaleString('en-GB')) +
          (order.reminderSentVia === 'whatsapp-cloud-api-auto' ? ' (sent automatically by WhatsApp)' : ' (marked sent by staff)') : '') + '</p>';
    if (status === 'due') {
      html += '<pre class="reminder-text">' + esc(reminderMessage(order)) + '</pre>' +
        '<div class="actions">' +
        '<a class="btn-primary queue-reminder-link" href="' + esc(reminderLink(order)) +
        '" target="_blank" rel="noopener">Send reminder now — only to +971 55 485 0711</a> ' +
        '<button type="button" class="btn-outline queue-mark-reminder" data-order-id="' + esc(order.id) + '">Reminder sent</button>' +
        '</div>';
    } else if (status === 'scheduled') {
      html += '<details class="ocr-raw"><summary>Reminder text (ready — nothing is sent before ' + esc(due || '') + ')</summary><pre>' +
        esc(reminderMessage(order)) + '</pre></details>';
    }
    html += '</div>';
  });
  html += '</div>';
  box.innerHTML = html;
  var buttons = box.querySelectorAll ? box.querySelectorAll('.queue-mark-reminder') : [];
  for (var i = 0; i < buttons.length; i++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        updateOrder(btn.getAttribute('data-order-id'), { reminderSentAt: new Date().toISOString(), reminderSentVia: 'manual' });
        toast('Reminder marked as sent.');
        renderStaff();
      });
    })(buttons[i]);
  }
}

function renderStaff() {
  var orders = loadOrders();
  var list = document.getElementById('orders-list');
  document.getElementById('orders-empty').hidden = orders.length > 0;
  var due = orders.filter(function (o) { return isDueForReminder(o); });
  var banner = document.getElementById('due-banner');
  banner.hidden = due.length === 0;
  if (due.length) {
    banner.textContent = due.length + (due.length === 1 ? ' reminder is' : ' reminders are') +
      ' due today — 2 days before the deadline. Reminder goes ONLY to +971 55 485 0711.';
  }
  renderReminderQueue(orders);
  list.innerHTML = '';
  orders.forEach(function (order) {
    var reminderDate = reminderDateFor(order.deadline);
    var card = document.createElement('article');
    card.className = 'order-card';
    card.innerHTML =
      '<h3>' + esc(order.id) + ' — ' + esc(serviceLabel(order.service)) + '</h3>' +
      '<p><strong>' + esc(order.item) + '</strong><br>' +
      esc(order.name) + ' · ' + esc(order.phone) + ' · ' + esc(order.email) + '<br>' +
      'Area: ' + esc(order.area) +
      (order.preferredVisitDate ? ' · Free visit: ' + esc(order.preferredVisitDate) : '') + '<br>' +
      'Placed: ' + esc(new Date(order.createdAt).toLocaleDateString('en-GB')) + '</p>' +
      '<p>Status: <select class="status-select">' +
      STATUSES.map(function (s) {
        return '<option value="' + s.id + '"' + (s.id === order.status ? ' selected' : '') + '>' + esc(s.label) + '</option>';
      }).join('') + '</select></p>' +
      '<p>Sale date (on the receipt): ' +
      (order.saleDate ? '<strong>' + esc(order.saleDate) + '</strong>' : '<em>not set yet</em>') + '<br>' +
      'Deadline: ' +
      (order.deadline ? '<strong>' + esc(order.deadline) + '</strong>' : '<em>not set yet</em>') +
      (deadlineNote(order) ? ' · ' + esc(deadlineNote(order)) : '') +
      (reminderDate ? ' · Reminder due: <strong>' + esc(reminderDate) + '</strong> (deadline − 2 days, sale + 5 days when auto-calculated)' : '') +
      (isDueForReminder(order) ? ' · <span class="due-badge">Reminder due today</span>' : '') +
      (reminderStatusFor(order) === 'scheduled' ? ' · <em>Scheduled — nothing will be sent to +971 55 485 0711 before that day.</em>' : '') +
      (order.reminderSentAt ? ' · Reminder sent: ' + esc(new Date(order.reminderSentAt).toLocaleString('en-GB')) : '') + '</p>' +
      (order.receiptDetails
        ? '<p>On the receipt: ' +
          (order.receiptDetails.invoiceNo ? 'Receipt No. ' + esc(order.receiptDetails.invoiceNo) + ' (paper receipt — app order is ' + esc(order.id) + ') · ' : '') +
          (order.receiptDetails.total !== undefined && order.receiptDetails.total !== null ? 'Total AED ' + esc(order.receiptDetails.total) + ' · ' : '') +
          (order.receiptDetails.advance !== undefined && order.receiptDetails.advance !== null ? 'Advance AED ' + esc(order.receiptDetails.advance) + ' · ' : '') +
          (order.receiptDetails.balance !== undefined && order.receiptDetails.balance !== null ? 'Balance AED ' + esc(order.receiptDetails.balance) : '') +
          (order.ocrReviewed ? ' · <em>checked by staff</em>' : '') + '</p>'
        : '') +
      '<div class="staff-steps">' +
      (order.receiptPhoto ? '<p><img class="receipt-photo receipt-photo-large" src="' + esc(order.receiptPhoto) + '" alt="Receipt photo for ' + esc(order.id) + '"></p>' : '') +
      '<p class="note">Receipt photo: there is only ONE upload on this page — the big one at the top, for staff only. ' +
      'It creates a new order from the receipt (walk-in / paper-only orders). For this order, which was placed online, ' +
      'do NOT re-upload its receipt at the top — that would make a second order. Type the sale date by hand below instead.</p>' +
      '<label>1. Sale date, as shown on the receipt — tap the calendar, or type it: ' + datePickerInput('sale-date-input', order.saleDate || '') + '</label> ' +
      '<button type="button" class="btn-outline set-sale-date">Set sale date — deadline = sale + 7 days</button>' +
      '<label>2. Written delivery date on the receipt (optional — only if the receipt shows one): ' + datePickerInput('written-date-input', order.writtenDeadline || '') + '</label> ' +
      '<button type="button" class="btn-outline set-written-date">Use written date instead</button>' +
      '<p class="note">Deadline: set from the receipt only — the written delivery date on the receipt if there is one, otherwise sale date + 7 days, always. It is shown above and cannot be set by hand.</p>' +
      '<div class="actions">' +
      (order.receiptPhoto ? '<button type="button" class="btn-outline download-photo">Download receipt photo</button> ' : '') +
      (isDueForReminder(order)
        ? '<p class="note"><strong>Reminder is DUE today</strong> — this is the only message to +971 55 485 0711 for this order:</p>' +
          '<pre class="reminder-text">' + esc(reminderMessage(order)) + '</pre>' +
          '<a class="btn-outline reminder-link" href="' + esc(reminderLink(order)) + '" target="_blank" rel="noopener">Send 2-day reminder — only to +971 55 485 0711</a> ' +
          '<button type="button" class="btn-outline mark-reminder">Reminder sent</button>'
        : '') +
      '</div>' +
      '</div>';
    card.querySelector('.status-select').addEventListener('change', function (e) {
      updateOrder(order.id, { status: e.target.value });
      toast('Status for ' + order.id + ' updated.');
    });
    card.querySelector('.set-sale-date').addEventListener('click', function () {
      var value = card.querySelector('.sale-date-input').value;
      if (!value) { toast('Type the sale date as shown on the receipt first.'); return; }
      var deadline = deadlineForSaleDate(value);
      var patch = { saleDate: value, deadline: deadline, deadlineSource: '7-day', writtenDeadline: undefined, reminderSentAt: undefined };
      updateOrder(order.id, patch);
      toast('Sale date ' + value + ' set. Deadline auto-filled to ' + deadline + ' (sale + 7 days). Reminder is due ' + reminderDateFor(deadline) + ' (sale + 5 days).');
      renderStaff();
    });
    card.querySelector('.set-written-date').addEventListener('click', function () {
      var value = card.querySelector('.written-date-input').value;
      if (!value) { toast('Type the written delivery date from the receipt first.'); return; }
      var patch = { writtenDeadline: value, deadline: value, deadlineSource: 'written', reminderSentAt: undefined };
      updateOrder(order.id, patch);
      var note = order.saleDate ? ' The 7-day deadline would have been ' + deadlineForSaleDate(order.saleDate) + '.' : '';
      toast('Written delivery date ' + value + ' used as the deadline.' + note + ' Reminder is due ' + reminderDateFor(value) + '.');
      renderStaff();
    });
    var dl = card.querySelector('.download-photo');
    if (dl) {
      dl.addEventListener('click', function () {
        var a = document.createElement('a');
        a.href = order.receiptPhoto;
        a.download = order.receiptPhotoName || (order.id + '-receipt.jpg');
        a.click();
      });
    }
    var mr = card.querySelector('.mark-reminder');
    if (mr) {
      mr.addEventListener('click', function () {
        updateOrder(order.id, { reminderSentAt: new Date().toISOString() });
        toast('Reminder for ' + order.id + ' marked as sent.');
        renderStaff();
      });
    }
    list.appendChild(card);
  });
}

/* Walk-in / paper-only order: upload a receipt photo with no online
 * order behind it. Same OCR + review, then "create this order". The
 * manual fields in the review panel are editable, so staff can fill in
 * anything the read missed (email and area are often not on the receipt). */
function renderNewReceiptPanel() {
  var box = document.getElementById('new-receipt-review');
  var status = document.getElementById('new-receipt-status');
  var previewWrap = document.getElementById('new-receipt-preview-wrap');
  var preview = document.getElementById('new-receipt-preview');
  var progress = document.getElementById('new-receipt-progress');
  var fill = document.getElementById('new-receipt-progress-fill');
  if (!box) { return; }
  /* The photo itself, big and clear, stays visible above the review
   * so staff can compare what was read against the receipt. */
  if (previewWrap && preview) {
    if (newReceiptOcr && newReceiptOcr.photoDataUrl) {
      preview.src = newReceiptOcr.photoDataUrl;
      previewWrap.hidden = false;
    } else {
      previewWrap.hidden = true;
      preview.removeAttribute('src');
    }
  }
  if (progress && fill) {
    progress.hidden = !(newReceiptOcr && newReceiptOcr.status === 'reading');
    fill.style.width = (newReceiptOcr && newReceiptOcr.progress ? newReceiptOcr.progress : 0) + '%';
  }
  if (!newReceiptOcr) { box.innerHTML = ''; if (status) { status.hidden = true; } return; }
  if (status) {
    status.hidden = false;
    if (newReceiptOcr.status === 'reading') {
      status.textContent = 'Reading the receipt… ' + (newReceiptOcr.progress || 0) +
        '% — this can take 20–60 seconds.';
    } else if (newReceiptOcr.status === 'failed') {
      status.textContent = newReceiptOcr.error ||
        'Could not read the receipt. Type the details by hand in the review below.';
    } else {
      status.textContent = 'Receipt read. Check every value, fix what is wrong, then create the order.';
    }
  }
  if (newReceiptOcr.status === 'done' && newReceiptOcr.parsed) {
    box.innerHTML = ocrReviewHTML(newReceiptOcr.parsed, true,
      newReceiptOcr.confidence !== null && newReceiptOcr.confidence !== undefined
        ? 'Receipt read — reader confidence ' + newReceiptOcr.confidence + '%.' : 'Receipt read.');
    var use = box.querySelector('.ocr-use');
    if (use) {
      use.addEventListener('click', function () {
        var values = readOcrReview(box);
        if (!values.item && !values.name && !values.phone) {
          toast('Nothing was read that can be used — type the item and customer details by hand first.');
          return;
        }
        var order = createReceiptOrder(values, newReceiptOcr.parsed,
          newReceiptOcr.photoDataUrl, newReceiptOcr.photoName);
        if (newReceiptOcr.pendingId) { dismissDrivePending(newReceiptOcr.pendingId); }
        newReceiptOcr = null;
        renderNewReceiptPanel();
        renderStaff();
        toast('Order ' + order.id + ' created from the receipt' +
          (order.deadline ? '. Deadline is ' + order.deadline + ' (sale + 7 days).' : '.') +
          ' It is in the list below — you can still change any field by hand.');
      });
    }
    var skip = box.querySelector('.ocr-skip');
    if (skip) {
      skip.addEventListener('click', function () {
        newReceiptOcr = null;
        renderNewReceiptPanel();
        toast('Skipped the auto-read. Upload the photo again, or type the order in by hand.');
      });
    }
  } else if (newReceiptOcr.status === 'failed') {
    /* Read failed: still show the manual review panel, empty, so staff
     * can type everything by hand from the same photo. */
    box.innerHTML = ocrReviewHTML(parseReceiptText(''), true,
      'The auto-read did not work — type the details by hand below.');
    var use2 = box.querySelector('.ocr-use');
    if (use2) {
      use2.addEventListener('click', function () {
        var values = readOcrReview(box);
        if (!values.item && !values.name && !values.phone) {
          toast('Type the item and customer details first.');
          return;
        }
        var order = createReceiptOrder(values, parseReceiptText(''),
          newReceiptOcr.photoDataUrl, newReceiptOcr.photoName);
        newReceiptOcr = null;
        renderNewReceiptPanel();
        renderStaff();
        toast('Order ' + order.id + ' created. It is in the list below — you can still change any field by hand.');
      });
    }
    var skip2 = box.querySelector('.ocr-skip');
    if (skip2) {
      skip2.addEventListener('click', function () {
        newReceiptOcr = null;
        renderNewReceiptPanel();
      });
    }
  } else {
    box.innerHTML = '';
  }
}

/* ---------- Receipts from the Google Drive folder ----------
 * The daily job reads new photos from the ONE Drive folder
 * "Humble Home Receipts" with Gemini Flash (free) and stores each
 * read as a pending receipt. They are NOT orders and send nothing
 * until staff review one here — the same review panel as an
 * uploaded photo — and tap "Check done". Dismissing removes it
 * from the list (the photo stays in Drive). */
var drivePendingList = [];
function fetchDrivePending() {
  var box = document.getElementById('drive-receipts');
  if (!box || !cloudStatus.enabled) { return; }
  fetch('/api/receipts/pending', { cache: 'no-store' }).then(function (r) { return r.json(); })
    .then(function (data) {
      drivePendingList = Array.isArray(data.pending) ? data.pending : [];
      renderDrivePending();
    }).catch(function () { /* Drive list is optional — upload still works */ });
}
function renderDrivePending() {
  var box = document.getElementById('drive-receipts');
  if (!box) { return; }
  if (!drivePendingList.length) { box.innerHTML = ''; box.hidden = true; return; }
  box.hidden = false;
  var html = '<h3>2 — Receipts from Google Drive</h3>' +
    '<p class="note">Photos dropped in the “Humble Home Receipts” Drive folder, already read. ' +
    'Check one, fix anything wrong, then create the order — nothing here is an order yet.</p>';
  drivePendingList.forEach(function (p) {
    var parsed = p.parsed || {};
    var item = parsed.item && parsed.item.value ? parsed.item.value : '';
    var name = parsed.customerName && parsed.customerName.value ? parsed.customerName.value : '';
    html += '<div class="order-card"><p><strong>' + esc(p.fileName || p.id) + '</strong>' +
      (item ? '<br>' + esc(item) : '') + (name ? ' · ' + esc(name) : '') +
      (p.deadline ? '<br>Deadline: <strong>' + esc(p.deadline) + '</strong>' +
        (p.deadlineSource === 'written' ? ' (written delivery date)' : ' (sale + 7 days)') +
        ' · Reminder due ' + esc(p.reminderDate || '') : '<br><em>No sale date was read — check it by hand.</em>') +
      '</p><div class="actions">' +
      '<button type="button" class="btn-primary" data-drive-review="' + esc(p.id) + '">Review this receipt</button> ' +
      '<button type="button" class="btn-outline" data-drive-dismiss="' + esc(p.id) + '">Dismiss</button>' +
      '</div></div>';
  });
  box.innerHTML = html;
  box.querySelectorAll('[data-drive-review]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var p = drivePendingList.find(function (x) { return x.id === btn.getAttribute('data-drive-review'); });
      if (!p || !p.parsed) { return; }
      p.parsed.rawText = p.parsed.rawText || '';
      newReceiptOcr = {
        status: 'done', text: p.parsed.rawText, parsed: p.parsed, confidence: null,
        photoDataUrl: '', photoName: p.fileName || p.id, pendingId: p.id,
      };
      renderNewReceiptPanel();
      var card = document.getElementById('new-receipt-card');
      if (card && card.scrollIntoView) { card.scrollIntoView(); }
      toast('Receipt from Drive loaded below — check it, then create the order.');
    });
  });
  box.querySelectorAll('[data-drive-dismiss]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      dismissDrivePending(btn.getAttribute('data-drive-dismiss'));
    });
  });
}
function dismissDrivePending(id) {
  fetch('/api/receipts/pending', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: id, action: 'dismiss' }),
  }).catch(function () { /* list refreshes next time anyway */ })
    .then(function () { fetchDrivePending(); });
}

function startNewReceiptOcr(file, photoDataUrl) {
  newReceiptOcr = { status: 'reading', progress: 0, photoDataUrl: photoDataUrl, photoName: file.name };
  renderNewReceiptPanel();
  runReceiptOcr(file, function (pct) {
    if (newReceiptOcr) {
      newReceiptOcr.progress = pct;
      var status = document.getElementById('new-receipt-status');
      if (status) { status.textContent = 'Reading the receipt… ' + pct + '% — this can take 20–60 seconds.'; }
      var fill = document.getElementById('new-receipt-progress-fill');
      if (fill) { fill.style.width = pct + '%'; }
    }
  }).then(function (res) {
    res.parsed.rawText = res.text;
    res.parsed.ocrConfidence = res.confidence;
    newReceiptOcr = {
      status: 'done', text: res.text, parsed: res.parsed, confidence: res.confidence,
      photoDataUrl: photoDataUrl, photoName: file.name,
    };
    renderNewReceiptPanel();
    toast('Receipt read. Check the details below and fix anything wrong before creating the order.');
  }).catch(function (err) {
    newReceiptOcr = {
      status: 'failed',
      error: err && err.message ? err.message : 'Could not read the receipt.',
      photoDataUrl: photoDataUrl, photoName: file.name,
    };
    renderNewReceiptPanel();
    toast('Could not read the receipt automatically. Type the details by hand below — the manual fields are still there.');
  });
}

var newReceiptBound = false;
function bindNewReceiptUpload() {
  if (newReceiptBound) { return; }
  var input = document.getElementById('new-receipt-photo');
  if (!input || !input.addEventListener) { return; }
  newReceiptBound = true;
  function handleFile(file) {
    if (!file) { return; }
    if (!file.type.startsWith('image/')) { toast('Please choose a photo of the receipt.'); return; }
    if (file.size > MAX_PHOTO_BYTES) {
      toast('That photo is over 10 MB — please take a smaller photo or a screenshot of it.');
      return;
    }
    /* Big phone photos are shrunk to 1600 px before sending (see
     * shrinkReceiptPhoto), so a 3–6 MB photo uploads fast instead
     * of being rejected — the old 2 MB limit is gone. */
    var reader = new FileReader();
    reader.onload = function () {
      var dataUrl = String(reader.result || '');
      if (dataUrl) { startNewReceiptOcr(file, dataUrl); }
    };
    reader.onerror = function () { toast('Could not read that photo. Please try again.'); };
    reader.readAsDataURL(file);
  }
  input.addEventListener('change', function (e) {
    handleFile(e.target.files && e.target.files[0]);
    e.target.value = '';
  });
  /* Phone camera capture (Sameer 2026-12-06): a second file input with
   * capture="environment" opens the phone's rear camera directly.
   * It feeds the SAME handleFile as the gallery input, so the photo
   * goes through the same Gemini-first read, Tesseract fallback,
   * review panel, manual fields and sale + 7 deadline. No live
   * camera preview, and no camera permission is
   * requested until staff tap "Take photo with camera". On a desktop
   * the capture attribute is ignored and it just opens the picker. */
  var cameraInput = document.getElementById('new-receipt-camera');
  if (cameraInput) {
    cameraInput.addEventListener('change', function (e) {
      handleFile(e.target.files && e.target.files[0]);
      e.target.value = '';
    });
  }
  var cameraBtn = document.getElementById('new-receipt-camera-btn');
  if (cameraBtn && cameraInput) {
    cameraBtn.addEventListener('click', function () { cameraInput.click(); });
  }
  var galleryBtn = document.getElementById('new-receipt-gallery-btn');
  if (galleryBtn) {
    galleryBtn.addEventListener('click', function () { input.click(); });
  }
  var changeBtn = document.getElementById('new-receipt-change');
  if (changeBtn) {
    changeBtn.addEventListener('click', function () { input.click(); });
  }
  /* Drag and drop on the big upload button (desktop): dropping a
   * photo works exactly like tapping it. */
  var drop = document.getElementById('new-receipt-drop');
  if (drop) {
    drop.addEventListener('dragover', function (e) {
      e.preventDefault();
      drop.classList.add('drag-over');
    });
    drop.addEventListener('dragleave', function () { drop.classList.remove('drag-over'); });
    drop.addEventListener('drop', function (e) {
      e.preventDefault();
      drop.classList.remove('drag-over');
      var files = e.dataTransfer && e.dataTransfer.files;
      handleFile(files && files[0]);
    });
  }
}

/* ---------- order form ---------- */

document.getElementById('order-form').addEventListener('submit', function (e) {
  e.preventDefault();
  var service = document.getElementById('order-service').value;
  var item = document.getElementById('order-item').value;
  var name = document.getElementById('order-name').value;
  var phone = document.getElementById('order-phone').value;
  var email = document.getElementById('order-email').value;
  var area = document.getElementById('order-area').value;
  var visit = document.getElementById('order-visit').value;
  var notes = document.getElementById('order-notes').value;
  var valid = service && item.trim() && name.trim() &&
    phone.trim().length >= 7 && phone.trim().length <= 20 &&
    EMAIL_PATTERN.test(email.trim()) && area.trim();
  document.getElementById('order-error').hidden = !!valid;
  if (!valid) { return; }
  var order = placeOrder({
    service: service, item: item, name: name, phone: phone, email: email,
    area: area, preferredVisitDate: visit || undefined, notes: notes || undefined,
  });
  showReceipt(order);
  // Email copy to the team, same FormSubmit route the Humble Home contact
  // form uses. Fire-and-forget: a failed copy must not block the receipt.
  fetch('https://formsubmit.co/ajax/enquiry@humblehomefurniture.com', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      name: order.name, email: order.email, phone: order.phone,
      inquiry: 'New order ' + order.id + ' — ' + order.service + ': ' + order.item + '. Area: ' + order.area + '.',
      order: order.id, service: order.service, item: order.item, area: order.area,
      _subject: 'New Humble Home order ' + order.id,
      _replyto: order.email, _template: 'table', _captcha: 'false',
    }),
    keepalive: true,
  }).catch(function () { /* WhatsApp is the main route to the team. */ });
});

window.addEventListener('hashchange', showPage);
bindDatePicker();
bindNewReceiptUpload();
showPage();
// Shared store + automatic reminders: check /api/config, then pull
// any orders the team saved on another device. Until the cloud store
// is set up this is a no-op and the app works on localStorage alone.
fetchCloudStatus().then(function () {
  if (!cloudStatus.enabled) { return; }
  fetchDrivePending();
  return loadOrdersFromCloud();
}).then(function () { showPage(); }).catch(function () { /* localStorage fallback */ });
