// chaosland app icon, drawn in plain Node (no image library): a deep-ink rounded square with a soft shadow, an open
// white ring and one warm dot sitting in the opening. Every size is drawn directly with distance fields (crisp edges at
// 16 px as well as 1024 px), written as PNG, then turned into `icon.icns` with macOS's own `iconutil`.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** RGBA (straight alpha, 8 bit) → PNG bytes. */
export function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const mix = (a, b, t) => a + (b - a) * t;
const hex = (h) => [Number.parseInt(h.slice(1, 3), 16), Number.parseInt(h.slice(3, 5), 16), Number.parseInt(h.slice(5, 7), 16)];

const TOP = hex("#243150");
const BOTTOM = hex("#0b1120");
const RING = hex("#f8fafc");
const DOT = hex("#f5b544");

function sdRoundRect(x, y, half, r) {
  const qx = Math.abs(x) - half + r;
  const qy = Math.abs(y) - half + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

// Arc with round ends, symmetric about +y (y up). `aperture`: half-angle of the drawn part.
function sdArc(x, y, aperture, ra, rb) {
  const sx = Math.sin(aperture);
  const sy = Math.cos(aperture);
  const px = Math.abs(x);
  if (sy * px > sx * y) return Math.hypot(px - sx * ra, y - sy * ra) - rb;
  return Math.abs(Math.hypot(px, y) - ra) - rb;
}

/** Straight-alpha "over". */
function over(dst, i, rgb, a) {
  if (a <= 0) return;
  const da = dst[i + 3] / 255;
  const oa = a + da * (1 - a);
  for (let c = 0; c < 3; c += 1) {
    dst[i + c] = Math.round((rgb[c] * a + dst[i + c] * da * (1 - a)) / (oa || 1));
  }
  dst[i + 3] = Math.round(oa * 255);
}

/** Draws the icon at `size` × `size` pixels. */
export function renderIcon(size) {
  const px = Buffer.alloc(size * size * 4);
  const k = 1024 / size; // design units per pixel
  const gapDir = Math.PI / 4; // the ring opens toward the upper right
  const rot = Math.PI / 2 - (gapDir + Math.PI);
  const cr = Math.cos(rot);
  const sr = Math.sin(rot);
  for (let py = 0; py < size; py += 1) {
    for (let pxx = 0; pxx < size; pxx += 1) {
      const i = (py * size + pxx) * 4;
      const x = (pxx + 0.5) * k - 512;
      const y = 512 - (py + 0.5) * k; // y up
      // Soft shadow under the body.
      const shadowD = sdRoundRect(x, y + 14, 412, 186);
      over(px, i, [0, 0, 0], 0.32 * clamp01(1 - (shadowD + 4) / 34) ** 2);
      // Body with a vertical gradient and a faint top light.
      const bodyD = sdRoundRect(x, y, 412, 186);
      const bodyA = clamp01(0.5 - bodyD / k);
      if (bodyA > 0) {
        const t = clamp01((412 - y) / 824);
        const light = 0.07 * clamp01(y / 412);
        const rgb = [0, 1, 2].map((c) => mix(TOP[c], BOTTOM[c], t) * (1 - light) + 255 * light);
        over(px, i, rgb, bodyA);
      }
      // Open ring.
      const rx = x * cr - y * sr;
      const ry = x * sr + y * cr;
      const ringD = sdArc(rx, ry, Math.PI - 0.7, 252, 44);
      over(px, i, RING, clamp01(0.5 - ringD / k) * bodyA);
      // Warm dot in the opening.
      const dx = x - Math.cos(gapDir) * 252;
      const dy = y - Math.sin(gapDir) * 252;
      const dotD = Math.hypot(dx, dy) - 56;
      over(px, i, DOT, clamp01(0.5 - dotD / k) * bodyA);
    }
  }
  return px;
}

/**
 * Draws the macOS menu-bar template icon at `size` × `size` pixels (18 px @1x, 36 px @2x).
 * Uses black RGB with anti-aliased alpha so macOS tints it for light/dark menu bars:
 * the same open ring + upper-right dot mark as `renderIcon`, optically weighted for small menu-bar sizes.
 */
export function renderTrayIcon(size) {
  const px = Buffer.alloc(size * size * 4);
  const k = 1024 / size;
  const gapDir = Math.PI / 4;
  const rot = Math.PI / 2 - (gapDir + Math.PI);
  const cr = Math.cos(rot);
  const sr = Math.sin(rot);
  for (let py = 0; py < size; py += 1) {
    for (let pxx = 0; pxx < size; pxx += 1) {
      const i = (py * size + pxx) * 4;
      const x = (pxx + 0.5) * k - 512;
      const y = 512 - (py + 0.5) * k;
      const rx = x * cr - y * sr;
      const ry = x * sr + y * cr;
      const ringD = sdArc(rx, ry, Math.PI - 0.8, 328, 74);
      const dx = x - Math.cos(gapDir) * 334;
      const dy = y - Math.sin(gapDir) * 334;
      const dotD = Math.hypot(dx, dy) - 84;
      const d = Math.min(ringD, dotD);
      const a = clamp01(0.5 - d / k);
      if (a > 0) {
        px[i] = 0;
        px[i + 1] = 0;
        px[i + 2] = 0;
        px[i + 3] = Math.round(a * 255);
      }
    }
  }
  return px;
}

const ICONSET = [
  ["icon_16x16.png", 16],
  ["icon_16x16@2x.png", 32],
  ["icon_32x32.png", 32],
  ["icon_32x32@2x.png", 64],
  ["icon_128x128.png", 128],
  ["icon_128x128@2x.png", 256],
  ["icon_256x256.png", 256],
  ["icon_256x256@2x.png", 512],
  ["icon_512x512.png", 512],
  ["icon_512x512@2x.png", 1024],
];

/** Writes `<workDir>/chaosland.iconset/*.png` and converts it to `outPath` (`.icns`) with `/usr/bin/iconutil`. */
export function buildIcns(workDir, outPath) {
  const iconset = join(workDir, "chaosland.iconset");
  mkdirSync(iconset, { recursive: true });
  const cache = new Map();
  for (const [name, size] of ICONSET) {
    if (!cache.has(size)) cache.set(size, encodePng(size, size, renderIcon(size)));
    writeFileSync(join(iconset, name), cache.get(size));
  }
  execFileSync("/usr/bin/iconutil", ["-c", "icns", "-o", outPath, iconset], { stdio: ["ignore", "ignore", "inherit"] });
  return { png1024: cache.get(1024) };
}
