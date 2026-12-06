'use strict';
/* Gemini Flash (FREE tier) receipt reader tests.
 * Run: npm test   (node --test tests/)
 *
 * These test the SERVER reader only — no network, no key, no
 * billing. readReceiptWithGemini is tested with a stubbed fetch
 * that returns a canned Gemini reply. The three known receipts
 * are the same values the Tesseract parser tests pin:
 *   Inv 1244: 21/11/2026, NAVEED, Sofa Bed 200, 5250 / 3600 / 1650
 *   LPO 1234: 2/12/2026, written delivery 7/12/2026, Sofa Bed 230x180
 *   Inv 1197: total 250, advance 150, balance 100
 * A missing value must come back as null — never invented.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseGeminiReceiptJson, deadlineFromDates, isQuotaError,
  readReceiptWithGemini, geminiModel, geminiConfigured,
} = require('../api/_lib/gemini-receipt');

function val(parsed, key) {
  const f = parsed[key];
  return f ? f.value : undefined;
}

const GEMINI_1244 = JSON.stringify({
  receiptNo: '1244', saleDate: '21/11/2026', deliveryDate: null,
  customerName: 'NAVEED', customerPhone: '050-447 3027',
  item: 'Sofa Bed 200', size: null, colour: null, fabric: null,
  total: 5250, advance: 3600, balance: 1650,
});
const GEMINI_LPO = JSON.stringify({
  receiptNo: '1234', saleDate: '2/12/2026', deliveryDate: '7/12/2026',
  customerName: null, customerPhone: '0586996112',
  item: 'Sofa Bed', size: '230x180', colour: '5058-15', fabric: 'AL-nassage',
  total: null, advance: null, balance: null,
});
const GEMINI_1197 = JSON.stringify({
  receiptNo: '1197', saleDate: '27-1-2026', deliveryDate: null,
  customerName: null, customerPhone: '058 8186713',
  item: 'Pillow Cover', size: null, colour: null, fabric: null,
  total: 250, advance: 150, balance: 100,
});

test('Inv 1244 as Gemini JSON parses fully (fields, deadline sale + 7, reminder sale + 5)', () => {
  const p = parseGeminiReceiptJson(GEMINI_1244);
  assert.equal(val(p, 'invoiceNo'), '1244');
  assert.equal(val(p, 'saleDate'), '2026-11-21');
  assert.equal(val(p, 'deliveryDate'), undefined);
  assert.equal(val(p, 'customerName'), 'NAVEED');
  assert.equal(val(p, 'customerPhone'), '050-447 3027');
  assert.equal(val(p, 'item'), 'Sofa Bed 200');
  assert.equal(val(p, 'total'), 5250);
  assert.equal(val(p, 'advance'), 3600);
  assert.equal(val(p, 'balance'), 1650);
  assert.equal(p.deadline, '2026-11-28');
  assert.equal(p.deadlineSource, '7-day');
  assert.equal(p.reminderDate, '2026-11-26');
  // amounts corroborate (5250 = 3600 + 1650) so they are high
  assert.equal(p.total.confidence, 'high');
  assert.equal(p.advance.confidence, 'high');
  assert.equal(p.balance.confidence, 'high');
  // names are handwritten: always check-this, never high
  assert.equal(p.customerName.confidence, 'low');
});

test('LPO 1234: written delivery date overrides sale + 7, size joins the item', () => {
  const p = parseGeminiReceiptJson(GEMINI_LPO);
  assert.equal(val(p, 'invoiceNo'), '1234');
  assert.equal(val(p, 'saleDate'), '2026-12-02');
  assert.equal(val(p, 'deliveryDate'), '2026-12-07');
  assert.equal(p.deadline, '2026-12-07');
  assert.equal(p.deadlineSource, 'written');
  assert.equal(p.reminderDate, '2026-12-05');
  assert.equal(val(p, 'customerName'), undefined);
  assert.equal(val(p, 'customerPhone'), '0586996112');
  assert.equal(val(p, 'item'), 'Sofa Bed 230x180');
  assert.equal(val(p, 'colour'), '5058-15');
  assert.equal(val(p, 'fabric'), 'AL-nassage');
  // missing amounts stay missing — never invented
  assert.equal(val(p, 'total'), undefined);
  assert.equal(val(p, 'advance'), undefined);
  assert.equal(val(p, 'balance'), undefined);
});

test('Inv 1197: amounts parse, deadline sale + 7 (27 Jan -> 3 Feb)', () => {
  const p = parseGeminiReceiptJson(GEMINI_1197);
  assert.equal(val(p, 'invoiceNo'), '1197');
  assert.equal(val(p, 'saleDate'), '2026-01-27');
  assert.equal(val(p, 'item'), 'Pillow Cover');
  assert.equal(val(p, 'total'), 250);
  assert.equal(val(p, 'advance'), 150);
  assert.equal(val(p, 'balance'), 100);
  assert.equal(p.deadline, '2026-02-03');
  assert.equal(p.deadlineSource, '7-day');
  assert.equal(p.reminderDate, '2026-02-01');
});

test('never invent: nulls stay null, a non-JSON reply is rejected, a bad date is dropped', () => {
  const empty = parseGeminiReceiptJson(JSON.stringify({
    receiptNo: null, saleDate: null, deliveryDate: null, customerName: null,
    customerPhone: null, item: null, size: null, colour: null, fabric: null,
    total: null, advance: null, balance: null,
  }));
  assert.equal(val(empty, 'invoiceNo'), undefined);
  assert.equal(val(empty, 'saleDate'), undefined);
  assert.equal(val(empty, 'total'), undefined);
  assert.equal(empty.deadline, undefined);
  assert.throws(() => parseGeminiReceiptJson('The receipt says Sofa Bed 200 and total 5250.'),
    /did not return JSON/);
  assert.throws(() => parseGeminiReceiptJson('```json\nnot json\n```'), /did not return JSON/);
  // fenced JSON is accepted
  const fenced = parseGeminiReceiptJson('```json\n' + GEMINI_1244 + '\n```');
  assert.equal(val(fenced, 'invoiceNo'), '1244');
  // an impossible / stale two-digit year is dropped, not trusted
  const badYear = parseGeminiReceiptJson(JSON.stringify({
    receiptNo: '9999', saleDate: '21/10/22', deliveryDate: null, customerName: 'TEST',
    customerPhone: null, item: 'Sofa', size: null, colour: null, fabric: null,
    total: 100, advance: null, balance: null,
  }));
  assert.equal(val(badYear, 'saleDate'), undefined);
  assert.equal(badYear.deadline, undefined);
  // a non-digit receipt number is dropped, not trusted
  const badNo = parseGeminiReceiptJson(JSON.stringify({
    receiptNo: 'NO-1244', saleDate: '21/11/2026', deliveryDate: null, customerName: null,
    customerPhone: null, item: 'Sofa', size: null, colour: null, fabric: null,
    total: null, advance: null, balance: null,
  }));
  assert.equal(val(badNo, 'invoiceNo'), undefined);
});

test('deadline rule: written wins, else sale + 7, reminder deadline - 2', () => {
  assert.deepEqual(deadlineFromDates('2026-11-21', undefined),
    { deadline: '2026-11-28', deadlineSource: '7-day', reminderDate: '2026-11-26' });
  assert.deepEqual(deadlineFromDates('2026-12-02', '2026-12-07'),
    { deadline: '2026-12-07', deadlineSource: 'written', reminderDate: '2026-12-05' });
  assert.deepEqual(deadlineFromDates(undefined, undefined),
    { deadline: undefined, deadlineSource: undefined, reminderDate: undefined });
});

test('paid models are refused, free Flash models are allowed, no key means not configured', () => {
  const prevModel = process.env.GEMINI_MODEL;
  const prevKey = process.env.GEMINI_API_KEY;
  try {
    delete process.env.GEMINI_MODEL;
    assert.equal(geminiModel(), 'gemini-3.8-flash');
    process.env.GEMINI_MODEL = 'gemini-3.5-flash-lite';
    assert.equal(geminiModel(), 'gemini-3.5-flash-lite');
    process.env.GEMINI_MODEL = 'gemini-3-pro';
    assert.throws(() => geminiModel(), /Paid Gemini model refused/);
    process.env.GEMINI_MODEL = 'gemini-2.5-pro';
    assert.throws(() => geminiModel(), /Paid Gemini model refused/);
    process.env.GEMINI_MODEL = 'gemini-unknown';
    assert.throws(() => geminiModel(), /free Flash model only/);
    delete process.env.GEMINI_API_KEY;
    assert.equal(geminiConfigured(), false);
    process.env.GEMINI_API_KEY = 'test-key';
    assert.equal(geminiConfigured(), true);
  } finally {
    if (prevModel === undefined) { delete process.env.GEMINI_MODEL; } else { process.env.GEMINI_MODEL = prevModel; }
    if (prevKey === undefined) { delete process.env.GEMINI_API_KEY; } else { process.env.GEMINI_API_KEY = prevKey; }
  }
});

test('retired 2.5 models and the non-existent gemini-3-flash are refused', () => {
  const prevModel = process.env.GEMINI_MODEL;
  try {
    // gemini-2.5-flash was retired 1 Dec 2026 — new projects get HTTP 404 for it.
    process.env.GEMINI_MODEL = 'gemini-2.5-flash';
    assert.throws(() => geminiModel(), /free Flash model only/);
    process.env.GEMINI_MODEL = 'gemini-2.5-flash-lite';
    assert.throws(() => geminiModel(), /free Flash model only/);
    // There is no model called gemini-3-flash (only gemini-3-flash-preview).
    process.env.GEMINI_MODEL = 'gemini-3-flash';
    assert.throws(() => geminiModel(), /free Flash model only/);
    process.env.GEMINI_MODEL = 'gemini-3.8-flash';
    assert.equal(geminiModel(), 'gemini-3.8-flash');
  } finally {
    if (prevModel === undefined) { delete process.env.GEMINI_MODEL; } else { process.env.GEMINI_MODEL = prevModel; }
  }
});

test('quota errors are detected (429 / quota 403); other errors are not', () => {
  assert.equal(isQuotaError({ code: 'quota' }), true);
  assert.equal(isQuotaError({ status: 429 }), true);
  assert.equal(isQuotaError({ status: 403, message: 'Quota exceeded for quota metric' }), true);
  assert.equal(isQuotaError({ status: 403, message: 'API key not valid' }), false);
  assert.equal(isQuotaError({ status: 500 }), false);
  assert.equal(isQuotaError(null), false);
});

test('readReceiptWithGemini: stubbed Gemini reply parses, no key fails as not-configured, 429 fails as quota', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevModel = process.env.GEMINI_MODEL;
  try {
    process.env.GEMINI_API_KEY = 'test-free-key';
    delete process.env.GEMINI_MODEL;
    const okFetch = async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: GEMINI_1244 }] } }],
      }),
    });
    const out = await readReceiptWithGemini({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', fetchImpl: okFetch });
    assert.equal(out.source, 'gemini-flash');
    assert.equal(out.model, 'gemini-3.8-flash');
    assert.equal(out.parsed.invoiceNo.value, '1244');
    assert.equal(out.parsed.deadline, '2026-11-28');

    const quotaFetch = async () => ({ ok: false, status: 429, text: async () => 'quota' });
    await assert.rejects(
      () => readReceiptWithGemini({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', fetchImpl: quotaFetch }),
      (e) => { assert.equal(e.code, 'quota'); return true; }
    );

    delete process.env.GEMINI_API_KEY;
    await assert.rejects(
      () => readReceiptWithGemini({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', fetchImpl: okFetch }),
      (e) => { assert.equal(e.code, 'not-configured'); return true; }
    );
  } finally {
    if (prevKey === undefined) { delete process.env.GEMINI_API_KEY; } else { process.env.GEMINI_API_KEY = prevKey; }
    if (prevModel === undefined) { delete process.env.GEMINI_MODEL; } else { process.env.GEMINI_MODEL = prevModel; }
  }
});

test('readReceiptWithGemini: 503 overload on 3.8-flash retries free Flash-Lite once and returns its read', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevModel = process.env.GEMINI_MODEL;
  try {
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.GEMINI_MODEL;
    const seen = [];
    const flakyFetch = async (url) => {
      seen.push(url);
      if (url.indexOf('gemini-3.8-flash') !== -1) {
        return { ok: false, status: 503, text: async () => '{"error":{"status":"UNAVAILABLE"}}' };
      }
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: GEMINI_1244 }] } }] }) };
    };
    const out = await readReceiptWithGemini({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', fetchImpl: flakyFetch });
    assert.equal(out.model, 'gemini-3.5-flash-lite');
    assert.equal(out.modelFallback, true);
    assert.equal(out.parsed.invoiceNo.value, '1244');
    assert.equal(seen.length, 2);
    assert.ok(seen[1].indexOf('gemini-3.5-flash-lite') !== -1, 'second call must go to the lite model');
  } finally {
    if (prevKey === undefined) { delete process.env.GEMINI_API_KEY; } else { process.env.GEMINI_API_KEY = prevKey; }
    if (prevModel === undefined) { delete process.env.GEMINI_MODEL; } else { process.env.GEMINI_MODEL = prevModel; }
  }
});

test('readReceiptWithGemini: 429 quota on primary also retries Lite; if Lite fails too the original error is thrown', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevModel = process.env.GEMINI_MODEL;
  try {
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.GEMINI_MODEL;
    const calls = [];
    const alwaysFail = async (url) => {
      calls.push(url);
      return { ok: false, status: 429, text: async () => 'quota' };
    };
    await assert.rejects(
      () => readReceiptWithGemini({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', fetchImpl: alwaysFail }),
      (e) => { assert.equal(e.code, 'quota'); assert.equal(e.status, 429); return true; }
    );
    assert.equal(calls.length, 2, 'primary + one lite retry, never a loop');
    assert.ok(calls[1].indexOf('gemini-3.5-flash-lite') !== -1);
  } finally {
    if (prevKey === undefined) { delete process.env.GEMINI_API_KEY; } else { process.env.GEMINI_API_KEY = prevKey; }
    if (prevModel === undefined) { delete process.env.GEMINI_MODEL; } else { process.env.GEMINI_MODEL = prevModel; }
  }
});

test('readReceiptWithGemini: when the primary model already IS Lite, a 503 is not retried', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevModel = process.env.GEMINI_MODEL;
  try {
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.GEMINI_MODEL = 'gemini-3.5-flash-lite';
    let calls = 0;
    const failFetch = async () => { calls += 1; return { ok: false, status: 503, text: async () => 'overloaded' }; };
    await assert.rejects(
      () => readReceiptWithGemini({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', fetchImpl: failFetch }),
      (e) => { assert.equal(e.status, 503); return true; }
    );
    assert.equal(calls, 1);
  } finally {
    if (prevKey === undefined) { delete process.env.GEMINI_API_KEY; } else { process.env.GEMINI_API_KEY = prevKey; }
    if (prevModel === undefined) { delete process.env.GEMINI_MODEL; } else { process.env.GEMINI_MODEL = prevModel; }
  }
});

test('prompt pins the known failure points: item codes are not colour, amounts must add up, sale date is the top date', () => {
  const { geminiReceiptPrompt } = require('../api/_lib/gemini-receipt');
  const p = geminiReceiptPrompt();
  assert.ok(p.indexOf('11032-12') !== -1, 'item-code example must be in the prompt');
  assert.ok(p.indexOf('never put them in colour') !== -1);
  assert.ok(p.indexOf('total MUST equal advance + balance') !== -1);
  assert.ok(p.indexOf('NOT a delivery date') !== -1);
});

test('readReceiptWithGemini: a hung primary model times out and the Lite retry answers', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const prevModel = process.env.GEMINI_MODEL;
  try {
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.GEMINI_MODEL;
    const hangingFetch = (url, opts) => {
      if (url.indexOf('gemini-3.8-flash') !== -1) {
        // Never answers on its own; aborts when the signal fires.
        return new Promise((resolve, reject) => {
          const sig = opts && opts.signal;
          if (sig) { sig.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }); }
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: GEMINI_1244 }] } }] }) });
    };
    const t0 = Date.now();
    const out = await readReceiptWithGemini({ imageBase64: 'aGVsbG8=', mimeType: 'image/jpeg', fetchImpl: hangingFetch, timeoutMs: 50 });
    assert.ok(Date.now() - t0 < 5000, 'must fail fast, not hang for minutes');
    assert.equal(out.model, 'gemini-3.5-flash-lite');
    assert.equal(out.modelFallback, true);
    assert.equal(out.parsed.invoiceNo.value, '1244');
  } finally {
    if (prevKey === undefined) { delete process.env.GEMINI_API_KEY; } else { process.env.GEMINI_API_KEY = prevKey; }
    if (prevModel === undefined) { delete process.env.GEMINI_MODEL; } else { process.env.GEMINI_MODEL = prevModel; }
  }
});
