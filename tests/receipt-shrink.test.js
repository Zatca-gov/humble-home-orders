'use strict';
/* Receipt photo shrink tests — shrinkReceiptPhoto (app.js).
 * Run: npm test   (node --test tests/)
 *
 * Phone photos are 3–6 MB; the old code sent the full photo and
 * rejected anything over 2 MB. shrinkReceiptPhoto scales to at
 * most 1600 px on the longest side as JPEG 0.82 before upload.
 * The two real test receipts (1244: 936x1322, 1197: 1200x1600)
 * are already under the cap, so they must pass through untouched.
 * No network, no canvas in Node — Image/canvas are stubbed here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadApp(imageSize, imageFails) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const canvasCalls = [];
  function el() {
    return { hidden: false, value: '', textContent: '', innerHTML: '',
      classList: { toggle: function () {}, add: function () {}, remove: function () {} },
      addEventListener: function () {}, removeEventListener: function () {},
      querySelector: function () { return null; }, querySelectorAll: function () { return []; },
      appendChild: function () {}, setAttribute: function () {}, style: {} };
  }
  function canvasEl() {
    const c = { width: 0, height: 0,
      getContext: function () { return { drawImage: function () {} }; },
      toBlob: function (cb, type, q) {
        canvasCalls.push({ width: c.width, height: c.height, type: type, quality: q });
        cb({ type: type || 'image/jpeg', size: 250000 });
      } };
    return c;
  }
  const sb = { console: console, setTimeout: setTimeout, clearTimeout: clearTimeout,
    document: { getElementById: function () { return el(); },
      createElement: function (tag) { return tag === 'canvas' ? canvasEl() : el(); },
      head: { appendChild: function () {} } },
    window: { addEventListener: function () {} },
    localStorage: { getItem: function () { return null; }, setItem: function () {} },
    fetch: function () { return Promise.reject(new Error('no network in tests')); },
    location: { hash: '' }, navigator: {},
    URL: { createObjectURL: function () { return 'blob:fake'; }, revokeObjectURL: function () {} },
    Image: function () {
      const img = { naturalWidth: imageSize.w, naturalHeight: imageSize.h, onload: null, onerror: null };
      Object.defineProperty(img, 'src', { set: function () {
        const self = this;
        setTimeout(function () { if (imageFails) { if (self.onerror) { self.onerror(); } } else if (self.onload) { self.onload(); } }, 0);
      } });
      return img;
    } };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  sb.__canvasCalls = canvasCalls;
  return sb;
}

test('a 4032x3024 phone photo is shrunk to 1600x1200 JPEG 0.82', async () => {
  const app = loadApp({ w: 4032, h: 3024 });
  const file = { type: 'image/jpeg', size: 4200000, name: 'receipt.jpg' };
  const out = await app.shrinkReceiptPhoto(file);
  assert.notEqual(out, file, 'must return the shrunk blob, not the original');
  assert.equal(out.type, 'image/jpeg');
  assert.equal(app.__canvasCalls.length, 1);
  assert.equal(app.__canvasCalls[0].width, 1600);
  assert.equal(app.__canvasCalls[0].height, 1200);
  assert.equal(app.__canvasCalls[0].quality, 0.82);
});

test('a small receipt photo (1200x1600, under 2 MB) passes through unchanged', async () => {
  const app = loadApp({ w: 1200, h: 1600 });
  const file = { type: 'image/jpeg', size: 180000, name: 'receipt.jpg' };
  const out = await app.shrinkReceiptPhoto(file);
  assert.equal(out, file);
  assert.equal(app.__canvasCalls.length, 0);
});

test('if the photo cannot be loaded, the original file is returned (never breaks the read)', async () => {
  const app = loadApp({ w: 4032, h: 3024 }, true);
  const file = { type: 'image/jpeg', size: 3000000, name: 'receipt.jpg' };
  assert.equal(await app.shrinkReceiptPhoto(file), file);
  assert.equal(app.__canvasCalls.length, 0);
});
