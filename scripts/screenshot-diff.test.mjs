// screenshot_page({diff: true}): the PNG codec in server/src/png-diff.ts and the report it
// builds. Pure, no daemon. The live check against a real Firefox capture is
// scripts/probe-screenshot-diff.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { crop, decodePng, diffImages, diffReport, encodePng } from "../server/dist/png-diff.js";

function solid(width, height, [r, g, b, a = 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([r, g, b, a], i * 4);
  return { width, height, data };
}

function paint(img, x0, y0, w, h, rgba) {
  const out = { ...img, data: new Uint8Array(img.data) };
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) out.data.set(rgba, (y * img.width + x) * 4);
  return out;
}

// An encoder that applies a chosen PNG filter to every row (RGB, colour type 2), so the
// decoder's Sub/Up/Average/Paeth paths are exercised the way real encoders use them.
function encodeFiltered(img, filter) {
  const ch = 3, stride = img.width * ch;
  const rows = [];
  let prev = new Uint8Array(stride);
  for (let y = 0; y < img.height; y++) {
    const cur = new Uint8Array(stride);
    for (let x = 0; x < img.width; x++) cur.set(img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3), x * ch);
    const line = new Uint8Array(stride + 1);
    line[0] = filter;
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[i + 1] = (cur[i] - pred) & 0xff;
    }
    rows.push(line);
    prev = cur;
  }
  // Re-use encodePng's chunk framing by swapping its IDAT: simplest is to build the file here.
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const v of buf) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length); h.write(type, 4, "latin1"); const t = Buffer.alloc(4); t.writeUInt32BE(crc(Buffer.concat([h.subarray(4), body]))); return Buffer.concat([h, body, t]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}

function gradient(width, height) {
  const img = solid(width, height, [0, 0, 0]);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) img.data.set([(x * 7) & 255, (y * 13) & 255, (x * y) & 255, 255], (y * width + x) * 4);
  return img;
}

test("encode -> decode round-trips RGBA exactly", () => {
  const img = gradient(37, 21);
  const back = decodePng(encodePng(img));
  assert.equal(back.width, 37);
  assert.equal(back.height, 21);
  assert.deepEqual(Buffer.from(back.data), Buffer.from(img.data));
});

for (const [filter, name] of [[0, "None"], [1, "Sub"], [2, "Up"], [3, "Average"], [4, "Paeth"]]) {
  test(`decodes RGB rows filtered with ${name}`, () => {
    const img = gradient(19, 11);
    const back = decodePng(encodeFiltered(img, filter));
    assert.deepEqual(Buffer.from(back.data), Buffer.from(img.data));
  });
}

test("refuses what it can't read instead of guessing", () => {
  assert.throws(() => decodePng(Buffer.from("not a png at all")), /not a PNG/);
  const png = encodePng(solid(2, 2, [1, 2, 3]));
  const sixteenBit = Buffer.from(png);
  sixteenBit[8 + 8 + 8] = 16; // IHDR bit depth
  assert.throws(() => decodePng(sixteenBit), /unsupported PNG/);
});

test("diff finds the changed box and ignores small antialias noise", () => {
  const a = solid(100, 80, [255, 255, 255]);
  const noisy = paint(a, 0, 0, 100, 80, [250, 250, 250, 255]); // every pixel moved by 5
  assert.equal(diffImages(a, noisy).changedPixels, 0);
  const b = paint(a, 10, 20, 30, 5, [200, 0, 0, 255]);
  const d = diffImages(a, b);
  assert.equal(d.changedPixels, 150);
  assert.deepEqual(d.box, { x: 10, y: 20, width: 30, height: 5 });
});

test("crop takes exactly the region", () => {
  const img = gradient(20, 20);
  const c = crop(img, { x: 3, y: 4, width: 5, height: 2 });
  assert.equal(c.width, 5);
  assert.equal(c.height, 2);
  assert.deepEqual(Array.from(c.data.subarray(0, 4)), Array.from(img.data.subarray((4 * 20 + 3) * 4, (4 * 20 + 3) * 4 + 4)));
});

test("report: baseline, unchanged (no image), small change (cropped), big change (whole), resize", () => {
  const base = solid(200, 100, [255, 255, 255]);
  const raw = encodePng(base);
  const first = diffReport(undefined, { img: base, at: 1000 }, raw);
  assert.match(first.text, /baseline stored/);
  assert.equal(first.png, raw);

  const same = diffReport({ img: base, at: 1000 }, { img: base, at: 3000 }, raw);
  assert.match(same.text, /no visible change since the last diff capture 2\.0s ago/);
  assert.equal(same.png, null);

  const small = paint(base, 50, 40, 10, 10, [0, 0, 255, 255]);
  const r = diffReport({ img: base, at: 0 }, { img: small, at: 500 }, encodePng(small));
  assert.match(r.text, /0\.50% of pixels changed/);
  assert.match(r.text, /box x=50 y=40 10x10/);
  const shown = decodePng(r.png);
  assert.equal(shown.width, 10 + 2 * 24);
  assert.equal(shown.height, 10 + 2 * 24);

  const big = paint(base, 0, 0, 200, 90, [0, 0, 0, 255]);
  const rawBig = encodePng(big);
  const rb = diffReport({ img: base, at: 0 }, { img: big, at: 1 }, rawBig);
  assert.match(rb.text, /whole capture shown/);
  assert.equal(rb.png, rawBig);

  const resized = solid(150, 100, [255, 255, 255]);
  const rr = diffReport({ img: base, at: 0 }, { img: resized, at: 1 }, encodePng(resized));
  assert.match(rr.text, /viewport size changed/);
  assert.ok(rr.png);
});
