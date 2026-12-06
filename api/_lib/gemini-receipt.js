'use strict';
/**
 * FREE receipt reader — Gemini Flash (free API tier) as the primary
 * reader for handwritten receipts, Tesseract.js (in the browser) as
 * the fallback. Server-side only: the API key never leaves the
 * server, and the browser calls POST /api/receipts/read instead.
 *
 * FREE ONLY — decided by Sameer 2026-12-05. No Document AI, no paid
 * API, no billing account, no $5 prepay, no Google AI Pro / Premium
 * subscription. The key comes from Google AI Studio
 * (aistudio.google.com > Get API key): free, no card. The model is
 * Gemini Flash, which has a free API tier. Paid models are REFUSED
 * by this code on purpose: if GEMINI_MODEL names a Pro/Ultra model
 * the read fails with a plain error instead of silently spending
 * money. If the free-tier quota is hit (HTTP 429) the caller must
 * fall back to Tesseract and flag the receipt for a staff check —
 * never switch to a paid model.
 *
 * Free-tier limits to watch (Google publishes them per account at
 * aistudio.google.com — the published figures for Flash models
 * vary by account, e.g. roughly 20 requests/day for Flash and
 * 500/day for Flash-Lite, resetting at midnight Pacific). Humble
 * Home reads a few receipts a day, so it is far under any
 * published cap — but the cap can change, and a 429 is handled as
 * "quota hit, use Tesseract", not as an error to retry forever.
 *
 * Privacy note: on the free tier Google may use prompts to improve
 * its products (Google's own terms). Receipts carry customer names
 * and phone numbers — that is the trade-off of the free tier, and
 * staff should know it. The paid tier (not used here) would not
 * train on prompts.
 *
 * Env vars (Vercel > Settings > Environment Variables, Production
 * + Preview, never in the repo, never in chat):
 *   GEMINI_API_KEY — free key from Google AI Studio.
 *   GEMINI_MODEL   — optional, Flash only. Default gemini-3.8-flash.
 *     Allowed: gemini-3.8-flash, gemini-3.6-flash, gemini-3.5-flash,
 *     gemini-3.5-flash-lite, gemini-3.1-flash-lite.
 *     NOTE (2026-12-06): gemini-2.5-flash was retired 1 Dec 2026 —
 *     new projects get HTTP 404 "no longer available to new users"
 *     for it, which is exactly the failure seen live. Google names
 *     gemini-3.8-flash / gemini-3.5-flash-lite as the replacements.
 *     There is NO model called gemini-3-flash (only the preview
 *     gemini-3-flash-preview) — do not use that name.
 *     Anything with "pro" or "ultra" in it is refused.
 *
 * The model is asked for JSON only, one object, with the fields
 * below. A missing value must come back as null — NEVER invent one.
 * The fields are then validated the same strict way the Tesseract
 * parser validates them (see app.js parseReceiptText): a date must
 * be a real calendar date, two-digit years only 24–27 are trusted,
 * amounts must be numbers, the invoice number digits only.
 */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_MODEL = 'gemini-3.8-flash';
const FREE_FLASH_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];

function geminiModel() {
  const raw = String(process.env.GEMINI_MODEL || '').trim();
  if (!raw) { return DEFAULT_MODEL; }
  const lower = raw.toLowerCase();
  if (/pro|ultra/.test(lower)) {
    throw new Error('Paid Gemini model refused: "' + raw + '" is not a free Flash model. Use a Flash model only — no billing, no Premium.');
  }
  if (FREE_FLASH_MODELS.indexOf(lower) === -1) {
    throw new Error('Unknown Gemini model "' + raw + '". Use a free Flash model only: ' + FREE_FLASH_MODELS.join(', '));
  }
  return lower;
}

function geminiConfigured() {
  return Boolean(process.env.GEMINI_API_KEY);
}

/** The exact prompt sent with every receipt photo.
 * Tightened 2026-12-07 for the known failure points on the real
 * receipts — Inv 1197's item codes (11032-12, 11032-010) were read
 * as the colour, and amounts/dates were misread when the model
 * guessed instead of re-reading. */
function geminiReceiptPrompt() {
  return [
    'Read this Humble Home paper receipt photo and return JSON only, no other text.',
    'Fields (use null for anything you cannot read — never guess or invent a value):',
    'receiptNo: the invoice/order number printed as NO. on the receipt (digits only, e.g. "1244").',
    'saleDate: the receipt date at the TOP of the receipt, next to Date / NO. — NOT a delivery date (e.g. "21/11/2026").',
    'deliveryDate: the written delivery date if the receipt shows one, else null.',
    'customerName: the name in the Cust.Name box, else null.',
    'customerPhone: the mobile in the Cust.Mob box, exactly as printed, digits and spaces only (e.g. "050 447 3027").',
    'item: the item name AND any codes printed with it in the item table, e.g. "Sofa Bed 200" or "Pillow Cover 11032-12, 11032-010". Codes like 11032-12 are part of the ITEM — never put them in colour.',
    'size: the size/dimension if shown, e.g. "230x180", else null.',
    'colour: ONLY a colour name or code if the receipt labels it as a colour (e.g. "5058-15" on the LPO colour row). Never put an item code here.',
    'fabric: the fabric name if shown, e.g. "Alnassaj" or "AL-nassage", else null.',
    'total: the Total AED amount as a number. advance: the Advance amount. balance: the Balance amount.',
    'Check the three amounts before answering: total MUST equal advance + balance (e.g. 5250 = 3600 + 1650). If they do not add up, re-read the three numbers from the totals box — the Total is the biggest number there. Do not invent a number to make them add up; if one still cannot be read, return null for it.',
    'Example: {"receiptNo":"1244","saleDate":"21/11/2026","deliveryDate":null,"customerName":"NAVEED","customerPhone":"050-447 3027","item":"Sofa Bed 200","size":null,"colour":null,"fabric":null,"total":5250,"advance":3600,"balance":1650}',
  ].join('\n');
}

function parseReceiptDate(day, month, year) {
  const d = parseInt(day, 10), m = parseInt(month, 10);
  let y = parseInt(year, 10);
  if (Number.isNaN(d) || Number.isNaN(m) || Number.isNaN(y)) { return undefined; }
  if (y < 100) {
    // Two-digit years on these receipts are current business only.
    // Same rule as app.js parseReceiptText: only 24–27 are trusted.
    if (y < 24 || y > 27) { return undefined; }
    y += 2000;
  }
  if (d < 1 || d > 31 || m < 1 || m > 12 || y < 2000 || y > 2100) { return undefined; }
  const iso = y + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
  const check = new Date(iso + 'T12:00:00');
  if (Number.isNaN(check.getTime()) || check.getDate() !== d || check.getMonth() + 1 !== m) { return undefined; }
  return iso;
}

/** Normalise a date the model returned (DD/MM/YYYY, DD-MM-YY, ISO…). */
function normaliseDate(value) {
  if (value === null || value === undefined || value === '') { return undefined; }
  const s = String(value).trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (m) { return parseReceiptDate(m[3], m[2], m[1]); }
  m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/.exec(s);
  if (m) { return parseReceiptDate(m[1], m[2], m[3]); }
  return undefined;
}

function normaliseAmount(value) {
  if (value === null || value === undefined || value === '') { return undefined; }
  const n = typeof value === 'number' ? value : parseFloat(String(value).replace(/[^0-9.]/g, ''));
  if (Number.isNaN(n) || n < 0) { return undefined; }
  return n;
}

function normaliseText(value) {
  if (value === null || value === undefined) { return undefined; }
  const s = String(value).trim();
  return s ? s : undefined;
}

function addDays(iso, days) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Deadline rule (Sameer, permanent): sale + 7 days; a written
 * delivery date on the receipt overrides it. Reminder = deadline
 * − 2 days. */
function deadlineFromDates(saleDate, deliveryDate) {
  if (deliveryDate) {
    return { deadline: deliveryDate, deadlineSource: 'written', reminderDate: addDays(deliveryDate, -2) };
  }
  if (saleDate) {
    const deadline = addDays(saleDate, 7);
    return { deadline, deadlineSource: '7-day', reminderDate: addDays(deadline, -2) };
  }
  return { deadline: undefined, deadlineSource: undefined, reminderDate: undefined };
}

function field(value, confidence) {
  return value === undefined ? null : { value, confidence };
}

/**
 * Parse the model's reply into the same shape app.js parseReceiptText
 * returns, so the staff review panel can render it unchanged.
 * The reply must be JSON (the request asks for responseMimeType
 * application/json); a fenced ```json block is unwrapped, anything
 * else is rejected — a model that answers in prose is not trusted.
 * Missing values stay null ("not found — type it" in the panel).
 * Confidence is 'low' (check this) for every read value, except
 * amounts that corroborate each other (total = advance + balance),
 * which are 'high' — the same rule the Tesseract parser uses.
 */
function parseGeminiReceiptJson(replyText) {
  const raw = String(replyText || '').trim();
  if (!raw) { throw new Error('Gemini returned an empty reply.'); }
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(raw);
  const jsonText = fenced ? fenced[1] : raw;
  let data;
  try {
    data = JSON.parse(jsonText);
  } catch (e) {
    throw new Error('Gemini did not return JSON — the read cannot be trusted. Use Tesseract or type the details by hand.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Gemini did not return a receipt object.');
  }
  const receiptNo = normaliseText(data.receiptNo);
  const saleDate = normaliseDate(data.saleDate);
  const deliveryDate = normaliseDate(data.deliveryDate);
  const customerName = normaliseText(data.customerName);
  const phoneDigits = normaliseText(data.customerPhone);
  const itemBase = normaliseText(data.item);
  const size = normaliseText(data.size);
  const item = itemBase && size && itemBase.indexOf(size) === -1 ? itemBase + ' ' + size : itemBase;
  const total = normaliseAmount(data.total);
  const advance = normaliseAmount(data.advance);
  const balance = normaliseAmount(data.balance);
  const amountsAgree = total !== undefined && advance !== undefined && balance !== undefined && total === advance + balance;
  const amountConf = amountsAgree ? 'high' : 'low';
  const service = /curtain/i.test(item || '') ? 'curtains' : (/marble/i.test(item || '') ? 'marble' : 'furniture');
  const dl = deadlineFromDates(saleDate, deliveryDate);
  return {
    invoiceNo: field(receiptNo && /^\d+$/.test(receiptNo) ? receiptNo : undefined, 'low'),
    saleDate: field(saleDate, 'low'),
    deliveryDate: field(deliveryDate, 'low'),
    customerName: field(customerName, 'low'),
    customerPhone: phoneDigits ? { value: phoneDigits, digits: phoneDigits, confidence: 'low' } : null,
    item: field(item, 'low'),
    total: field(total, amountConf),
    advance: field(advance, amountConf),
    balance: field(balance, amountConf),
    colour: field(normaliseText(data.colour), 'low'),
    fabric: field(normaliseText(data.fabric), 'low'),
    service,
    deadline: dl.deadline,
    deadlineSource: dl.deadlineSource,
    reminderDate: dl.reminderDate,
    rawText: raw,
  };
}

/** True for errors that mean "free-tier quota hit / key problem" —
 * the caller falls back to Tesseract, never to a paid model. */
function isQuotaError(err) {
  if (!err) { return false; }
  if (err.code === 'quota' || err.code === 'not-configured') { return true; }
  const status = err.status || 0;
  if (status === 429) { return true; }
  if (status === 403 && /quota|exceed|rate/i.test(String(err.message || ''))) { return true; }
  return false;
}

const LITE_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

/**
 * Read one receipt photo with Gemini Flash (free tier).
 * imageBase64: the photo as base64 (no data: prefix). mimeType:
 * e.g. image/jpeg. fetchImpl is injectable for tests.
 * Returns { parsed, rawText, model, source: 'gemini-flash',
 * modelFallback: true when the lite model answered instead }.
 * Throws an Error with .code 'not-configured' (no key), 'quota'
 * (429 / quota 403 — fall back to Tesseract), or 'gemini-error'.
 *
 * Speed / reliability, 2026-12-07: gemini-3.8-flash was returning
 * HTTP 503 "high demand / UNAVAILABLE" live and taking 17–38s to
 * fail, which sent every read to the slow Tesseract fallback. So
 * on a 503 (overloaded) or 429 (quota) the read is retried ONCE
 * with the free Flash-Lite model (gemini-3.5-flash-lite — same free
 * tier, its own higher quota, lighter and usually faster). Still
 * free only: a Pro/Ultra model is never tried, and if Lite also
 * fails the original error is thrown so the caller falls back to
 * Tesseract as before.
 */
async function readReceiptWithGemini({ imageBase64, mimeType, fetchImpl, timeoutMs }) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    const e = new Error('Gemini is not configured (GEMINI_API_KEY missing). Use Tesseract in the browser instead.');
    e.code = 'not-configured';
    throw e;
  }
  const primaryModel = geminiModel();
  const fetchFn = fetchImpl || fetch;
  const body = JSON.stringify({
    contents: [{ parts: [
      { text: geminiReceiptPrompt() },
      { inline_data: { mime_type: mimeType || 'image/jpeg', data: imageBase64 } },
    ] }],
    generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 1024, temperature: 0 },
  });
  async function callModel(model) {
    const url = GEMINI_API_BASE + '/' + encodeURIComponent(model) + ':generateContent';
    let res;
    // Never hang forever: live on 2026-12-07 a read hung for 270s
    // with no reply at all. Abort at 50s so the caller gets the
    // lite retry / Tesseract fallback instead of an endless spinner.
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs || 50000) : null;
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body,
        signal: controller ? controller.signal : undefined,
      });
    } catch (e) {
      const timedOut = e && e.name === 'AbortError';
      const err = new Error(timedOut
        ? 'Gemini took too long to answer (over 50 seconds). Use Tesseract or type the details by hand.'
        : 'Could not reach Gemini: ' + String(e && e.message ? e.message : e));
      // A timeout is treated like an overload (503) so the lite
      // retry below gets a chance instead of failing outright.
      err.code = 'gemini-error';
      err.status = timedOut ? 503 : 0;
      throw err;
    } finally {
      if (timer) { clearTimeout(timer); }
    }
    if (!res.ok) {
      let detail = '';
      try { detail = await res.text(); } catch (e) { /* ignore */ }
      const err = new Error('Gemini read failed (HTTP ' + res.status + '). ' +
        (res.status === 429
          ? 'Free-tier quota hit for today — fall back to Tesseract and flag the receipt for a staff check.'
          : 'Use Tesseract or type the details by hand.'));
      err.status = res.status;
      err.code = res.status === 429 ? 'quota' : 'gemini-error';
      err.detail = detail ? detail.slice(0, 500) : undefined;
      throw err;
    }
    const responseBody = await res.json();
    const text = responseBody && responseBody.candidates && responseBody.candidates[0] &&
      responseBody.candidates[0].content && responseBody.candidates[0].content.parts &&
      responseBody.candidates[0].content.parts.map((p) => p.text || '').join('');
    if (!text) {
      const err = new Error('Gemini returned no text for this photo. Use Tesseract or type the details by hand.');
      err.code = 'gemini-error';
      throw err;
    }
    return { parsed: parseGeminiReceiptJson(text), rawText: text, model, source: 'gemini-flash' };
  }
  try {
    return await callModel(primaryModel);
  } catch (e) {
    // One free retry on the lighter model when the main model is
    // overloaded (503), its quota is hit (429), or it times out
    // (also reported as 503 — see callModel). Never when the
    // primary model already IS the lite model, and never on a
    // network error (fetch threw) or a bad reply.
    const retryable = (e.status === 503 || e.status === 429) && primaryModel !== LITE_FALLBACK_MODEL;
    if (!retryable) { throw e; }
    try {
      const lite = await callModel(LITE_FALLBACK_MODEL);
      lite.modelFallback = true;
      return lite;
    } catch (e2) {
      throw e; // report the original failure, not the retry's
    }
  }
}

module.exports = {
  DEFAULT_MODEL, FREE_FLASH_MODELS, GEMINI_API_BASE, LITE_FALLBACK_MODEL,
  geminiModel, geminiConfigured, geminiReceiptPrompt,
  parseGeminiReceiptJson, normaliseDate, normaliseAmount,
  deadlineFromDates, isQuotaError, readReceiptWithGemini,
};
