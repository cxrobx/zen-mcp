/**
 * Screenshot diff for screenshot_page({diff: true}): a minimal PNG codec on node:zlib plus a
 * per-pixel compare, so the server takes no image dependency. It reads what Firefox's
 * tabs.captureTab writes: 8-bit RGB or RGBA, not interlaced. Anything else is refused by name
 * rather than guessed at.
 */
import { deflateSync, inflateSync } from "node:zlib";

export interface Rgba {
  width: number;
  height: number;
  /** width * height * 4 bytes, RGBA. */
  data: Uint8Array;
}

export interface DiffResult {
  changedPixels: number;
  totalPixels: number;
  /** changedPixels / totalPixels, 0..1. */
  ratio: number;
  /** Bounding box of every changed pixel, in image pixels; null when nothing changed. */
  box: { x: number; y: number; width: number; height: number } | null;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function decodePng(buf: Buffer): Rgba {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      bitDepth = body[8]!;
      colorType = body[9]!;
      interlace = body[12]!;
    } else if (type === "IDAT") {
      idat.push(body);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(`unsupported PNG (bit depth ${bitDepth}, colour type ${colorType}, interlace ${interlace}); only 8-bit RGB/RGBA, non-interlaced`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error("truncated PNG data");
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart]!;
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i]!;
      const a = i >= channels ? cur[i - channels]! : 0;
      const b = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      let v: number;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error(`bad PNG filter ${filter}`);
      }
      cur[i] = v & 0xff;
    }
    for (let px = 0; px < width; px++) {
      const o = (y * width + px) * 4;
      const s = px * channels;
      out[o] = cur[s]!;
      out[o + 1] = cur[s + 1]!;
      out[o + 2] = cur[s + 2]!;
      out[o + 3] = channels === 4 ? cur[s + 3]! : 255;
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, data: out };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
  return Buffer.concat([head, body, crc]);
}

export function encodePng(img: Rgba): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = img.width * 4;
  const raw = Buffer.alloc((stride + 1) * img.height);
  for (let y = 0; y < img.height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(img.data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * A pixel counts as changed when any channel moved by more than `threshold` (0-255). The
 * default 24 ignores sub-pixel text antialiasing and the odd dithered gradient, which a
 * lossless capture of an unchanged page still never produces, while a real change - a
 * toast, a colour swap, a new row - moves channels by far more.
 */
export function diffImages(a: Rgba, b: Rgba, threshold = 24): DiffResult {
  if (a.width !== b.width || a.height !== b.height) throw new Error("images differ in size");
  let changed = 0;
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  for (let y = 0; y < a.height; y++) {
    for (let x = 0; x < a.width; x++) {
      const o = (y * a.width + x) * 4;
      const A = a.data, B = b.data;
      if (
        Math.abs(A[o]! - B[o]!) > threshold ||
        Math.abs(A[o + 1]! - B[o + 1]!) > threshold ||
        Math.abs(A[o + 2]! - B[o + 2]!) > threshold ||
        Math.abs(A[o + 3]! - B[o + 3]!) > threshold
      ) {
        changed++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  const total = a.width * a.height;
  return {
    changedPixels: changed,
    totalPixels: total,
    ratio: total ? changed / total : 0,
    box: changed ? { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 } : null,
  };
}

export function crop(img: Rgba, box: { x: number; y: number; width: number; height: number }): Rgba {
  const x0 = Math.max(0, Math.floor(box.x));
  const y0 = Math.max(0, Math.floor(box.y));
  const w = Math.max(1, Math.min(img.width - x0, Math.ceil(box.width)));
  const h = Math.max(1, Math.min(img.height - y0, Math.ceil(box.height)));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const src = ((y0 + y) * img.width + x0) * 4;
    out.set(img.data.subarray(src, src + w * 4), y * w * 4);
  }
  return { width: w, height: h, data: out };
}

/** The changed box grown by `pad` px on every side, clamped to the image. */
export function padBox(
  box: { x: number; y: number; width: number; height: number },
  pad: number,
  img: { width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  return {
    x,
    y,
    width: Math.min(img.width, box.x + box.width + pad) - x,
    height: Math.min(img.height, box.y + box.height + pad) - y,
  };
}

export interface DiffCapture {
  img: Rgba;
  at: number;
}

export interface DiffReport {
  text: string;
  /** PNG to show, or null when nothing visible changed (the point: no image to read). */
  png: Buffer | null;
}

/** Past this share of the viewport, the crop is the whole screen anyway: show it all. */
const FULL_VIEW_RATIO = 0.5;
const CROP_PAD = 24;

/**
 * Compare a capture against this tab's previous diff capture. First capture: the baseline,
 * shown whole. Same size: a changed share + box, and only the changed region (padded) as the
 * image, or no image at all when nothing moved. A different size (window resized, zoom) can't
 * be compared pixel for pixel, so it says that and shows the whole capture.
 */
export function diffReport(prev: DiffCapture | undefined, cur: DiffCapture, raw: Buffer): DiffReport {
  if (!prev) {
    return { text: "baseline stored for diff (first diff capture of this tab); act, then call screenshot_page with diff: true again to see what changed", png: raw };
  }
  const ago = `${((cur.at - prev.at) / 1000).toFixed(1)}s`;
  if (prev.img.width !== cur.img.width || prev.img.height !== cur.img.height) {
    return {
      text: `viewport size changed since the last diff capture ${ago} ago (${prev.img.width}x${prev.img.height} -> ${cur.img.width}x${cur.img.height}), so no pixel diff; whole capture shown, now the new baseline`,
      png: raw,
    };
  }
  const d = diffImages(prev.img, cur.img);
  if (!d.box) {
    return { text: `no visible change since the last diff capture ${ago} ago (no image returned)`, png: null };
  }
  const pct = (d.ratio * 100).toFixed(d.ratio < 0.01 ? 2 : 1);
  const where = `box x=${d.box.x} y=${d.box.y} ${d.box.width}x${d.box.height} px of ${cur.img.width}x${cur.img.height}`;
  const boxShare = (d.box.width * d.box.height) / d.totalPixels;
  if (boxShare >= FULL_VIEW_RATIO) {
    return { text: `${pct}% of pixels changed since ${ago} ago, ${where}; change spans most of the view, whole capture shown`, png: raw };
  }
  const region = padBox(d.box, CROP_PAD, cur.img);
  return {
    text: `${pct}% of pixels changed since ${ago} ago, ${where}; image is that region (+${CROP_PAD}px), at x=${region.x} y=${region.y}`,
    png: encodePng(crop(cur.img, region)),
  };
}
