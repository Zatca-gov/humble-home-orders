'use strict';
/* Date picker + single staff upload + permanent sale + 7 days rule.
 * Run: npm test   (node --test tests/)
 *
 * Sameer, 2026-12-04:
 * 1. The delivery deadline is ALWAYS sale date + 7 days, NEVER 10 days.
 *    Reminder stays sale + 5 days (deadline − 2 days). A written
 *    delivery date on a receipt can still override it, with the
 *    difference shown — but the default/auto rule is always +7.
 * 2. Only ONE receipt upload: the big one at the top of the staff page
 *    (#/orders), for staff only. The second upload (one on every order
 *    card) was removed. Customers never upload a receipt.
 * 3. Dates use a professional calendar picker (month navigation, today
 *    highlighted, chosen date filled gold, typing DD/MM/YYYY as a
 *    fallback) instead of the plain native date field.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadApp() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  function el() {
    return { hidden: false, value: '', textContent: '', innerHTML: '',
      classList: { toggle: function () {}, add: function () {}, remove: function () {} },
      addEventListener: function () {}, removeEventListener: function () {},
      querySelector: function () { return null; }, querySelectorAll: function () { return []; },
      appendChild: function () {}, setAttribute: function () {}, style: {} };
  }
  const sb = { console: console, setTimeout: setTimeout, clearTimeout: clearTimeout,
    document: { getElementById: function () { return el(); },
      createElement: function () { return el(); }, head: { appendChild: function () {} } },
    window: { addEventListener: function () {} },
    localStorage: { getItem: function () { return null; }, setItem: function () {} },
    fetch: function () { return Promise.reject(new Error('no network in tests')); },
    location: { hash: '' }, navigator: {} };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  return sb;
}
const app = loadApp();
const appJs = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

test('PERMANENT rule: deadline is ALWAYS sale + 7 days, never 10 — 21/11/2026 → 28/11/2026', () => {
  assert.equal(app.DELIVERY_DAYS_FROM_SALE, 7);
  assert.equal(app.deadlineForSaleDate('2026-11-21'), '2026-11-28');
  assert.equal(app.reminderDateForSaleDate('2026-11-21'), '2026-11-26');
  // not +10: 21/11 + 10 would be 01/12 — the deadline must never be that
  assert.notEqual(app.deadlineForSaleDate('2026-11-21'), '2026-12-01');
  // another receipt: LPO 1234, sale 02/12/2026 → deadline 09/12/2026, reminder 07/12/2026
  assert.equal(app.deadlineForSaleDate('2026-12-02'), '2026-12-09');
  assert.equal(app.reminderDateForSaleDate('2026-12-02'), '2026-12-07');
  // month / year boundary still +7
  assert.equal(app.deadlineForSaleDate('2026-12-28'), '2027-01-04');
});

test('date picker: typing accepts DD/MM/YYYY, DD-MM-YY, "21 Nov 2026", "Nov 21, 2026" and ISO', () => {
  assert.equal(app.parseTypedDate('21/11/2026'), '2026-11-21');
  assert.equal(app.parseTypedDate('21-11-26'), '2026-11-21');
  assert.equal(app.parseTypedDate('21.11.2026'), '2026-11-21');
  assert.equal(app.parseTypedDate('21 Nov 2026'), '2026-11-21');
  assert.equal(app.parseTypedDate('21 November 2026'), '2026-11-21');
  assert.equal(app.parseTypedDate('Nov 21, 2026'), '2026-11-21');
  assert.equal(app.parseTypedDate('2026-11-21'), '2026-11-21');
});

test('date picker: impossible or unreadable dates are rejected, never stored as a wrong date', () => {
  assert.equal(app.parseTypedDate('31/02/2026'), undefined);
  assert.equal(app.parseTypedDate('32/11/2026'), undefined);
  assert.equal(app.parseTypedDate('21/13/2026'), undefined);
  assert.equal(app.parseTypedDate('hello'), undefined);
  assert.equal(app.parseTypedDate(''), undefined);
});

test('date picker: display shows the date nicely — 2026-11-21 reads "21 Nov 2026"', () => {
  assert.equal(app.formatDisplayDate('2026-11-21'), '21 Nov 2026');
  assert.equal(app.formatDisplayDate('2026-12-09'), '9 Dec 2026');
  assert.equal(app.formatDisplayDate(''), '');
  assert.equal(app.formatDisplayDate('not-a-date'), '');
});

test('date picker: a field keeps the ISO value the app reads, with a calendar button and no native date input', () => {
  const html = app.datePickerInput('sale-date-input', '2026-11-21');
  assert.match(html, /type="hidden" class="sale-date-input" value="2026-11-21"/);
  assert.match(html, /value="21 Nov 2026"/);
  assert.match(html, /dp-toggle/);
  assert.match(html, /placeholder="DD\/MM\/YYYY"/);
  assert.doesNotMatch(html, /type="date"/);
});

test('OCR review date fields use the calendar picker, not a native date input', () => {
  const parsed = app.parseReceiptText('Date: 21/11/26\nNO. 1244\nCust.Name NAVEED\n');
  const html = app.ocrReviewHTML(parsed, false, '');
  assert.match(html, /dp-display/);
  assert.match(html, /dp-toggle/);
  assert.doesNotMatch(html, /type="date"/);
  // the hidden ISO inputs still carry the original classes the app reads
  assert.match(html, /class="ocr-sale-date"/);
  assert.match(html, /value="2026-11-21"/);
});

test('single staff upload: the per-order upload is gone — no second upload anywhere', () => {
  assert.doesNotMatch(appJs, /photo-input/);
  assert.doesNotMatch(appJs, /upload-drop-small/);
  assert.doesNotMatch(appJs, /startOrderOcr/);
  assert.doesNotMatch(appJs, /ocrPanelForOrder/);
  // exactly two file inputs, both in the ONE staff upload at the top of
  // #/orders: the gallery picker and the phone camera capture input.
  // Both feed the same read + review flow; there is still no second
  // upload location and no per-order upload.
  const fileInputs = (indexHtml.match(/type="file"/g) || []).length;
  assert.equal(fileInputs, 2);
  assert.match(indexHtml, /id="new-receipt-photo"/);
  assert.match(indexHtml, /id="new-receipt-camera"/);
  assert.match(indexHtml, /capture="environment"/);
  // simple UI: one prominent upload button, no long explanatory text
  assert.match(indexHtml, /Upload receipt photo/);
  assert.doesNotMatch(indexHtml, /Honest limits/);
});

test('customer page has no upload at all — only the staff page uploads receipts', () => {
  // the customer order form has no file input and no receipt upload wording
  const orderPage = indexHtml.split('<!-- Staff page -->')[0];
  assert.doesNotMatch(orderPage, /type="file"/);
  assert.doesNotMatch(orderPage, /upload.*receipt/i);
});
