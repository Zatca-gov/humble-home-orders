'use strict';
/**
 * POST /api/receipts/read — read one receipt photo with Gemini
 * Flash (FREE tier). Body: { imageBase64, mimeType }.
 *
 * Server-side only so the Gemini key never reaches the browser.
 * The browser calls this FIRST; on any failure (no key, quota hit,
 * Gemini error) it falls back to in-browser Tesseract.js — the
 * response tells it which, with `fallback: 'tesseract'`.
 * A 429 means the free-tier quota for today is used up: the
 * browser must NOT retry in a loop, and must NEVER switch to a
 * paid model. Staff check the read in the review panel either way.
 *
 * Open like /api/orders (the staff page has no login yet — see
 * README). The key is not in the response, and the photo is not
 * stored: it is read and forgotten.
 */
const { geminiConfigured, readReceiptWithGemini, isQuotaError } = require('../_lib/gemini-receipt');

const MAX_BASE64_BYTES = 4 * 1024 * 1024; // photos are shrunk to 1600 px in the browser before upload, so ~300 KB

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === 'object') { resolve(req.body); return; }
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!geminiConfigured()) {
    return res.status(503).json({
      configured: false, source: 'gemini-flash', fallback: 'tesseract',
      error: 'Gemini is not configured (GEMINI_API_KEY missing). Use Tesseract in the browser instead.',
    });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return res.status(400).json({ error: 'Body must be JSON { imageBase64, mimeType }' });
  }
  const imageBase64 = body && body.imageBase64;
  if (typeof imageBase64 !== 'string' || !imageBase64 || imageBase64.length > MAX_BASE64_BYTES) {
    return res.status(400).json({ error: 'Send { imageBase64, mimeType } — a photo under 3 MB.' });
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(imageBase64)) {
    return res.status(400).json({ error: 'imageBase64 is not valid base64.' });
  }
  try {
    const result = await readReceiptWithGemini({
      imageBase64: imageBase64.replace(/\s/g, ''),
      mimeType: body.mimeType || 'image/jpeg',
    });
    return res.status(200).json({
      configured: true, source: result.source, model: result.model,
      modelFallback: Boolean(result.modelFallback),
      parsed: result.parsed, rawText: result.rawText,
    });
  } catch (e) {
    const quota = isQuotaError(e);
    // Surface Gemini's own error detail (first ~500 chars, captured
    // in e.detail by readReceiptWithGemini) so a failure tells us
    // the real reason — never the API key, never any secret.
    return res.status(quota && e.status === 429 ? 429 : 503).json({
      configured: true, source: 'gemini-flash', fallback: 'tesseract',
      quotaHit: quota,
      error: String(e && e.message ? e.message : e),
      detail: e && e.detail ? e.detail : undefined,
    });
  }
};
