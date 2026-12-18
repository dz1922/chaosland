/**
 * Synthetic, fictional broker screens for V6 (no real holdings). Two levels:
 * 1. `simulateB2`: symbol-level simulation (no pixels), below;
 * 2. the real-pixel pipeline at the end of this file: PNG bytes, real pixel degradations and a
 *    deterministic B2 image transcriber that reads only the pixels.
 *
 * Symbol level: a deterministic "B2 transcriber"
 * degrades them the way spike 2b observed real models do: uncertain glyphs become `?` and the cell
 * is marked illegible; an over-confident model under JPEG noise copies look-alike letters but still
 * claims the cell is legible; a crop drops the last row; tiny fonts lose small-print cells first.
 */
import { deflateSync, inflateSync } from "node:zlib";
import { addDecimal, type Decimal, divDecimal, mulDecimal, roundDecimal, subDecimal, sumDecimals } from "@chaosland/kernel";
import type { B2PageTranscription, Cell, PositionField, ScreenMarket, SummaryField, TranscribedPosition } from "../src/index.js";

const D = (s: string) => s as Decimal;

export type TruthRow = {
  readonly name: string;
  readonly market: ScreenMarket;
  readonly smallFont: boolean;
  /** Display strings exactly as the fictional app shows them. */
  readonly cells: Record<PositionField, string>;
};

export type TruthScreen = {
  readonly broker: string;
  readonly account: string;
  readonly accountType: string;
  readonly summary: Partial<Record<SummaryField, string>>;
  readonly rows: readonly TruthRow[];
  /** Row indices per page; rows may repeat across pages (§8-P overlap when scrolling). */
  readonly pages: readonly (readonly number[])[];
  /** Which page shows the summary header. */
  readonly summaryOnPage: number;
};

function round(d: Decimal, dp: number): Decimal {
  const r = roundDecimal(d, dp, "half-up");
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

function div(a: Decimal, b: Decimal): Decimal {
  const r = divDecimal(a, b, { scale: 12, rounding: "half-even" });
  if (!r.ok) throw new Error(r.error.message);
  return r.value;
}

/** Formats a canonical decimal as an app would: fixed decimals, thousands commas, optional sign. */
export function display(d: Decimal, dp: number, opts: { sign?: boolean; percent?: boolean } = {}): string {
  const r = round(d, dp);
  const neg = r.startsWith("-");
  const abs = neg ? r.slice(1) : r;
  const [int = "0", frac = ""] = abs.split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const body = dp > 0 ? `${grouped}.${frac.padEnd(dp, "0")}` : grouped;
  const sign = neg ? "-" : opts.sign && r !== "0" ? "+" : "";
  return `${sign}${body}${opts.percent ? "%" : ""}`;
}

type Holding = { name: string; qty: string; price: string; cost: string; available: string; smallFont?: boolean };

/** Fictional HKD account: real public listing names, invented quantities and prices. */
const HOLDINGS: readonly Holding[] = [
  { name: "腾讯控股", qty: "300", price: "385.2", cost: "352.8", available: "300" },
  { name: "阿里巴巴-W", qty: "1200", price: "82.35", cost: "95.1", available: "1000" },
  { name: "美团-W", qty: "500", price: "128.9", cost: "141.3", available: "500" },
  { name: "盈富基金", qty: "4000", price: "19.86", cost: "18.42", available: "4000", smallFont: true },
  { name: "小米集团-W", qty: "2000", price: "15.62", cost: "12.08", available: "2000" },
  { name: "南方恒生科技", qty: "6000", price: "4.312", cost: "4.85", available: "6000", smallFont: true },
  { name: "友邦保险", qty: "800", price: "61.45", cost: "66", available: "800" },
  { name: "香港交易所", qty: "100", price: "298.6", cost: "301.2", available: "0" },
];

export function buildHkScreen(): TruthScreen {
  const cash = D("25431.27");
  const base = HOLDINGS.map((h) => {
    const qty = D(h.qty);
    const price = D(h.price);
    const cost = D(h.cost);
    const mv = round(mulDecimal(qty, price), 2);
    const pnl = round(subDecimal(mv, mulDecimal(cost, qty)), 2);
    const pnlPct = round(div(mulDecimal(pnl, D("100")), mulDecimal(cost, qty)), 2);
    return { h, qty, price, cost, mv, pnl, pnlPct };
  });
  const totalMv = sumDecimals(base.map((b) => b.mv));
  const totalAssets = addDecimal(totalMv, cash);
  const totalPnl = sumDecimals(base.map((b) => b.pnl));
  const rows: TruthRow[] = base.map((b) => ({
    name: b.h.name,
    market: "HK",
    smallFont: b.h.smallFont === true,
    cells: {
      qty: display(b.qty, 0),
      available: display(D(b.h.available), 0),
      cost: display(b.cost, 3),
      price: display(b.price, 3),
      marketValue: display(b.mv, 2),
      pnl: display(b.pnl, 2, { sign: true }),
      pnlPct: display(b.pnlPct, 2, { sign: true, percent: true }),
      weight: display(round(div(mulDecimal(b.mv, D("100")), totalAssets), 2), 2, { percent: true }),
    },
  }));
  return {
    broker: "示例证券",
    account: "****8848",
    accountType: "港币账户",
    summary: {
      totalAssets: display(totalAssets, 2),
      totalMarketValue: display(totalMv, 2),
      cash: display(cash, 2),
      unrealizedPnl: display(totalPnl, 2, { sign: true }),
      todayPnl: "+1,204.50",
      buyingPower: "38,120.00",
    },
    rows,
    pages: [
      [0, 1, 2, 3, 4],
      [4, 5, 6, 7],
    ],
    summaryOnPage: 0,
  };
}

export type Degradation = "clear" | "blur" | "compress" | "crop" | "small40" | "small28" | "unreadable";

export const DEGRADATIONS: readonly Degradation[] = ["clear", "blur", "compress", "crop", "small40", "small28", "unreadable"];

/** mulberry32: tiny deterministic PRNG so every run degrades the same cells. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LOOKALIKE: Record<string, string> = { "0": "O", "1": "l", "5": "S", "8": "B", "6": "b", "2": "Z" };

function questionize(raw: string, rnd: () => number): string {
  const digits = [...raw].map((c, i) => (/\d/.test(c) ? i : -1)).filter((i) => i >= 0);
  if (digits.length === 0) return "?";
  const chars = [...raw];
  const n = 1 + Math.floor(rnd() * Math.min(2, digits.length));
  for (let k = 0; k < n; k += 1) {
    const idx = digits[Math.floor(rnd() * digits.length)] as number;
    chars[idx] = "?";
  }
  return chars.join("");
}

function lookalike(raw: string): string | null {
  const chars = [...raw];
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const sub = LOOKALIKE[chars[i] as string];
    if (sub) {
      chars[i] = sub;
      return chars.join("");
    }
  }
  return null;
}

/** What happened to one cell, for scoring. */
export type CellFate = "exact" | "illegible" | "lookalike";

export type SimulatedPage = {
  readonly transcription: B2PageTranscription;
  /** truth row index per transcribed position (same order). */
  readonly truthRowOf: readonly number[];
  readonly fates: ReadonlyMap<string, CellFate>;
};

function cellOf(raw: string, legible: boolean): Cell {
  return { raw, parsed: null, decimals: null, source: "screen", legible };
}

function sha(level: string, page: number): string {
  // Fake but well-formed content hashes (one per simulated image).
  const hex = Buffer.from(`${level}:${page}`).toString("hex");
  return hex.padEnd(64, "0").slice(0, 64);
}

export const SIM_EXTRACTED_AT = "2026-12-17T08:30:00.000Z";

/**
 * Deterministic B2 transcription of every page under a degradation level. Fates are keyed
 * `${pageNo}:${rowIndex}:${field}` and `${pageNo}:summary:${field}`.
 */
export function simulateB2(screen: TruthScreen, level: Degradation, seed = 7): SimulatedPage[] {
  const rnd = prng(seed + level.length * 101);
  const out: SimulatedPage[] = [];
  screen.pages.forEach((rowIdxs, p) => {
    const pageNo = p + 1;
    const fates = new Map<string, CellFate>();
    const visible = level === "crop" && p === screen.pages.length - 1 ? rowIdxs.slice(0, -1) : rowIdxs;

    const fateFor = (smallFont: boolean): CellFate => {
      const r = rnd();
      switch (level) {
        case "clear":
        case "crop":
          return "exact";
        case "blur":
          return r < 0.25 ? "illegible" : "exact";
        case "compress":
          return r < 0.15 ? "lookalike" : r < 0.25 ? "illegible" : "exact";
        case "small40":
          return smallFont || r < 0.2 ? "illegible" : "exact";
        case "small28":
          return smallFont || r < 0.7 ? "illegible" : "exact";
        case "unreadable":
          return "illegible";
      }
    };

    const degrade = (key: string, raw: string, smallFont: boolean): Cell => {
      let fate = fateFor(smallFont);
      let text = raw;
      if (fate === "lookalike") {
        const l = lookalike(raw);
        if (l === null) fate = "exact";
        else text = l;
      }
      if (fate === "illegible") text = questionize(raw, rnd);
      fates.set(key, fate);
      // Over-confident model: look-alike letters are still claimed legible (parser must reject them).
      return cellOf(text, fate !== "illegible");
    };

    const positions: TranscribedPosition[] = visible.map((ri, rowIndex) => {
      const truth = screen.rows[ri];
      if (!truth) throw new Error("bad fixture");
      const nameFate = level === "unreadable" ? "illegible" : fateFor(truth.smallFont && level !== "blur");
      const nameLegible = nameFate !== "illegible";
      fates.set(`${pageNo}:${rowIndex}:name`, nameLegible ? "exact" : "illegible");
      const fields: Partial<Record<PositionField, Cell>> = {};
      for (const [field, raw] of Object.entries(truth.cells) as [PositionField, string][]) {
        fields[field] = degrade(`${pageNo}:${rowIndex}:${field}`, raw, false);
      }
      return {
        market: truth.market,
        nameShown: nameLegible ? truth.name : questionize(truth.name, rnd),
        nameLegible,
        currency: null,
        fields,
      };
    });

    const summary: Partial<Record<SummaryField, Cell>> = {};
    if (p === screen.summaryOnPage) {
      for (const [field, raw] of Object.entries(screen.summary) as [SummaryField, string][]) {
        summary[field] = degrade(`${pageNo}:summary:${field}`, raw, false);
      }
    }

    const unreadableFlag = level === "unreadable" && p === 0;
    out.push({
      truthRowOf: visible,
      fates,
      transcription: {
        source: {
          kind: "screenshot",
          fileSha256: sha(level, pageNo),
          extractedAt: SIM_EXTRACTED_AT as B2PageTranscription["source"]["extractedAt"],
          model: "sim-b2",
          promptVersion: "b2-v1",
        },
        account: {
          brokerShown: screen.broker,
          accountShown: level === "small40" || level === "small28" ? "****88?8" : screen.account,
          accountTypeShown: screen.accountType,
          currencyShown: "港币",
        },
        summary: unreadableFlag ? {} : summary,
        positions: unreadableFlag ? [] : positions,
        ...(unreadableFlag ? { pageUnreadable: true } : {}),
      },
    });
  });
  return out;
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// Real-pixel pipeline (zero external dependencies): fictional screen → PNG bytes → pixel degradation
// → PNG bytes → BlobStore → deterministic B2 image transcriber → B2PageTranscription.
//
// The transcriber reads ONLY the PNG pixels. It knows the fictional app's fixed layout (where each
// column sits, like a model that knows the app) and a bitmap font atlas, never the values. Each glyph
// slot is sampled into a 5×7 ink grid and matched by normalized cross-correlation; anything short of
// a high-confidence, high-margin, high-contrast match is written as `?` and the cell is reported
// `legible: false` — the B2 contract: never guess.
//
// Scope note (honest): this exercises real PNG bytes and real pixel degradations end to end through the
// deterministic transcription → parse → validate → merge pipeline. It is NOT the external multimodal
// model (Claude Vision); that real-image transcription eval runs by hand / nightly once the desktop
// vision call is wired in.
// ════════════════════════════════════════════════════════════════════════════════════════════════

export type GrayImage = { readonly width: number; readonly height: number; readonly data: Uint8Array };

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function u32(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const body = new Uint8Array(typeBytes.length + data.length);
  body.set(typeBytes, 0);
  body.set(data, typeBytes.length);
  const out = new Uint8Array(12 + data.length);
  out.set(u32(data.length), 0);
  out.set(body, 4);
  out.set(u32(crc32(body)), 8 + data.length);
  return out;
}

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

/** Encodes an 8-bit image as a real PNG: grayscale (color type 0) or RGB (color type 2, light blue tint). */
export function encodePng(img: GrayImage, color: "gray" | "rgb" = "rgb"): Uint8Array {
  const channels = color === "rgb" ? 3 : 1;
  const stride = img.width * channels + 1;
  const raw = new Uint8Array(stride * img.height);
  for (let y = 0; y < img.height; y += 1) {
    raw[y * stride] = 0; // filter: None
    for (let x = 0; x < img.width; x += 1) {
      const v = img.data[y * img.width + x] as number;
      const o = y * stride + 1 + x * channels;
      if (channels === 1) raw[o] = v;
      else {
        raw[o] = v;
        raw[o + 1] = v;
        raw[o + 2] = Math.min(255, v + 6);
      }
    }
  }
  const ihdr = new Uint8Array(13);
  ihdr.set(u32(img.width), 0);
  ihdr.set(u32(img.height), 4);
  ihdr[8] = 8;
  ihdr[9] = color === "rgb" ? 2 : 0;
  const parts = [
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decodes an 8-bit grayscale / RGB / RGBA PNG (all five scanline filters) to luminance. Verifies every CRC. */
export function decodePng(bytes: Uint8Array): GrayImage {
  for (let i = 0; i < 8; i += 1) if (bytes[i] !== PNG_SIGNATURE[i]) throw new Error("not a PNG");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idat: Uint8Array[] = [];
  while (off < bytes.length) {
    const len = view.getUint32(off);
    const type = String.fromCharCode(...bytes.subarray(off + 4, off + 8));
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (crc32(bytes.subarray(off + 4, off + 8 + len)) !== view.getUint32(off + 8 + len)) throw new Error("PNG CRC mismatch");
    if (type === "IHDR") {
      width = view.getUint32(off + 8);
      height = view.getUint32(off + 12);
      if (data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error("unsupported PNG");
      colorType = data[9] as number;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  if (channels === 0 || width === 0 || height === 0) throw new Error("unsupported PNG");
  const inflated = new Uint8Array(inflateSync(Buffer.concat(idat)));
  const stride = width * channels;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const raw = inflated[y * (stride + 1) + 1 + x] as number;
      const a = x >= channels ? (pixels[y * stride + x - channels] as number) : 0;
      const b = y > 0 ? (pixels[(y - 1) * stride + x] as number) : 0;
      const c = x >= channels && y > 0 ? (pixels[(y - 1) * stride + x - channels] as number) : 0;
      const pred = filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
      pixels[y * stride + x] = (raw + pred) & 0xff;
    }
  }
  const data = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    if (channels === 1) data[i] = pixels[i] as number;
    else {
      const r = pixels[i * channels] as number;
      const g = pixels[i * channels + 1] as number;
      const bl = pixels[i * channels + 2] as number;
      data[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * bl);
    }
  }
  return { width, height, data };
}

// ── Bitmap font: hand-drawn 5×7 digits/punctuation; deterministic pseudo-glyphs for the CJK names ──

const GLYPH_W = 5;
const GLYPH_H = 7;
const HAND_GLYPHS: Record<string, string> = {
  "0": "01110100011001110101110011000101110",
  "1": "00100011000010000100001000010001110",
  "2": "01110100010000100010001000100011111",
  "3": "11111000100010000010000011000101110",
  "4": "00010001100101010010111110001000010",
  "5": "11111100001111000001000011000101110",
  "6": "00110010001000011110100011000101110",
  "7": "11111000010001000100010000100001000",
  "8": "01110100011000101110100011000101110",
  "9": "01110100011000101111000010001001100",
  ".": "00000000000000000000000000110001100",
  ",": "00000000000000000000011000010001000",
  "+": "00000001000010011111001000010000000",
  "-": "00000000000000011111000000000000000",
  "%": "11000110010001000100010001001100011",
  "*": "00000101010111011111011101010100000",
  W: "10001100011000110101101011010101010",
  S: "01111100001000001110000010000111110",
};

function hamming(a: Uint8Array, b: Uint8Array): number {
  let d = 0;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) d += 1;
  return d;
}

function buildAtlas(extraChars: Iterable<string>): Map<string, Uint8Array> {
  const atlas = new Map<string, Uint8Array>();
  for (const [ch, bits] of Object.entries(HAND_GLYPHS))
    atlas.set(
      ch,
      Uint8Array.from(bits, (b) => (b === "1" ? 1 : 0)),
    );
  for (const ch of [...new Set(extraChars)].sort()) {
    if (atlas.has(ch) || ch.trim() === "") continue;
    const rnd = prng(ch.codePointAt(0) ?? 1);
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const g = Uint8Array.from({ length: GLYPH_W * GLYPH_H }, () => (rnd() < 0.5 ? 1 : 0));
      const ink = g.reduce((n, v) => n + v, 0);
      if (ink < 13 || ink > 22) continue;
      if ([...atlas.values()].every((o) => hamming(o, g) >= 9)) {
        atlas.set(ch, g);
        break;
      }
    }
    if (!atlas.has(ch)) throw new Error(`no glyph for ${ch}`);
  }
  return atlas;
}

// ── Fixed layout of the fictional broker app (pixels at 100%) ──

type ColumnSpec = { readonly x: number; readonly slots: number; readonly scale: number };
const NORMAL = 4;
const SMALL = 3;
const ROW_TOP = 160;
const ROW_H = 48;
const GLYPH_TOP = 8;
export const PNG_PAGE_WIDTH = 2000;

const ACCOUNT_LINE: Record<"broker" | "account" | "accountType", ColumnSpec> = {
  broker: { x: 16, slots: 6, scale: NORMAL },
  account: { x: 184, slots: 9, scale: NORMAL },
  accountType: { x: 424, slots: 6, scale: NORMAL },
};
const ACCOUNT_Y = 16;

const SUMMARY_LAYOUT: ReadonlyArray<readonly [SummaryField, number, number]> = [
  ["totalAssets", 16, 64],
  ["totalMarketValue", 352, 64],
  ["cash", 688, 64],
  ["unrealizedPnl", 16, 104],
  ["todayPnl", 352, 104],
  ["buyingPower", 688, 104],
];
const SUMMARY_SLOTS = 13;

const COLUMNS: ReadonlyArray<readonly [PositionField | "name", ColumnSpec]> = [
  ["name", { x: 16, slots: 8, scale: NORMAL }],
  ["qty", { x: 232, slots: 7, scale: NORMAL }],
  ["available", { x: 424, slots: 7, scale: NORMAL }],
  ["cost", { x: 616, slots: 8, scale: NORMAL }],
  ["price", { x: 832, slots: 8, scale: NORMAL }],
  ["marketValue", { x: 1048, slots: 11, scale: NORMAL }],
  ["pnl", { x: 1336, slots: 11, scale: NORMAL }],
  // Percent columns use the app's small print: the first to go when the screenshot is scaled down.
  ["pnlPct", { x: 1624, slots: 8, scale: SMALL }],
  ["weight", { x: 1792, slots: 7, scale: SMALL }],
];

function pageHeight(rows: number): number {
  return Math.ceil((ROW_TOP + rows * ROW_H + 16) / 200) * 200;
}

function screenChars(screen: TruthScreen): string[] {
  const chars: string[] = [];
  for (const r of screen.rows) chars.push(...r.name, ...Object.values(r.cells).join(""));
  chars.push(...screen.broker, ...screen.account, ...screen.accountType, ...Object.values(screen.summary).join(""));
  return chars;
}

function drawText(
  img: { width: number; data: Uint8Array },
  atlas: Map<string, Uint8Array>,
  text: string,
  x: number,
  y: number,
  spec: { slots: number; scale: number },
): void {
  const chars = [...text];
  if (chars.length > spec.slots) throw new Error(`text too long for its column: ${text}`);
  chars.forEach((ch, k) => {
    const g = atlas.get(ch);
    if (!g) throw new Error(`no glyph for ${ch}`);
    const x0 = x + k * (GLYPH_W + 1) * spec.scale;
    for (let gy = 0; gy < GLYPH_H; gy += 1) {
      for (let gx = 0; gx < GLYPH_W; gx += 1) {
        if (g[gy * GLYPH_W + gx] !== 1) continue;
        for (let dy = 0; dy < spec.scale; dy += 1) {
          for (let dx = 0; dx < spec.scale; dx += 1) {
            img.data[(y + gy * spec.scale + dy) * img.width + x0 + gx * spec.scale + dx] = 30;
          }
        }
      }
    }
  });
}

export type RenderedPage = {
  readonly image: GrayImage;
  readonly rowIdxs: readonly number[];
  readonly cellRects: readonly Rect[];
};
export type Rect = { readonly x: number; readonly y: number; readonly w: number; readonly h: number };

function slotRect(x: number, y: number, spec: { slots: number; scale: number }): Rect {
  return { x, y, w: ((GLYPH_W + 1) * spec.slots - 1) * spec.scale, h: GLYPH_H * spec.scale };
}

/** Renders one page of the fictional app as a white canvas with dark bitmap text (100% scale). */
export function renderScreenPage(screen: TruthScreen, pageIndex: number): RenderedPage {
  const atlas = buildAtlas(screenChars(screen));
  const rowIdxs = screen.pages[pageIndex];
  if (!rowIdxs) throw new Error("no such page");
  const width = PNG_PAGE_WIDTH;
  const height = pageHeight(rowIdxs.length);
  const img = { width, height, data: new Uint8Array(width * height).fill(255) };
  const rects: Rect[] = [];
  drawText(img, atlas, screen.broker, ACCOUNT_LINE.broker.x, ACCOUNT_Y + GLYPH_TOP, ACCOUNT_LINE.broker);
  drawText(img, atlas, screen.account, ACCOUNT_LINE.account.x, ACCOUNT_Y + GLYPH_TOP, ACCOUNT_LINE.account);
  drawText(img, atlas, screen.accountType, ACCOUNT_LINE.accountType.x, ACCOUNT_Y + GLYPH_TOP, ACCOUNT_LINE.accountType);
  if (pageIndex === screen.summaryOnPage) {
    for (const [field, x, y] of SUMMARY_LAYOUT) {
      const text = screen.summary[field];
      if (text === undefined) continue;
      const spec = { slots: SUMMARY_SLOTS, scale: NORMAL };
      drawText(img, atlas, text, x, y + GLYPH_TOP, spec);
      rects.push(slotRect(x, y + GLYPH_TOP, spec));
    }
  }
  rowIdxs.forEach((ri, i) => {
    const truth = screen.rows[ri];
    if (!truth) throw new Error("bad fixture");
    const y = ROW_TOP + i * ROW_H + GLYPH_TOP;
    for (const [col, spec] of COLUMNS) {
      drawText(img, atlas, col === "name" ? truth.name : truth.cells[col], spec.x, y, spec);
      rects.push(slotRect(spec.x, y, spec));
    }
  });
  return { image: img, rowIdxs, cellRects: rects };
}

// ── Pixel degradations ──

function boxBlurPass(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const n = 2 * r + 1;
  for (let y = 0; y < h; y += 1) {
    let acc = 0;
    for (let k = -r; k <= r; k += 1) acc += src[y * w + Math.min(w - 1, Math.max(0, k))] as number;
    for (let x = 0; x < w; x += 1) {
      tmp[y * w + x] = acc / n;
      acc += (src[y * w + Math.min(w - 1, x + r + 1)] as number) - (src[y * w + Math.max(0, x - r)] as number);
    }
  }
  for (let x = 0; x < w; x += 1) {
    let acc = 0;
    for (let k = -r; k <= r; k += 1) acc += tmp[Math.min(h - 1, Math.max(0, k)) * w + x] as number;
    for (let y = 0; y < h; y += 1) {
      out[y * w + x] = acc / n;
      acc += (tmp[Math.min(h - 1, y + r + 1) * w + x] as number) - (tmp[Math.max(0, y - r) * w + x] as number);
    }
  }
  return out;
}

/** Gaussian blur approximated by three box passes (σ ≈ r·√((n²−1)/4)… close enough for degradation). */
function gaussianBlur(img: GrayImage, r: number): Float32Array {
  let f = Float32Array.from(img.data);
  for (let i = 0; i < 3; i += 1) f = boxBlurPass(f, img.width, img.height, r);
  return f;
}

function toImage(width: number, height: number, f: Float32Array): GrayImage {
  const data = new Uint8Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = Math.max(0, Math.min(255, Math.round(f[i] as number)));
  return { width, height, data };
}

/** Area-average resampling along one axis: `len` source samples → `outLen` samples. */
function resample1d(read: (p: number) => number, len: number, outLen: number, write: (i: number, v: number) => void): void {
  const s = len / outLen;
  for (let i = 0; i < outLen; i += 1) {
    const a = i * s;
    const b = (i + 1) * s;
    let acc = 0;
    for (let p = Math.floor(a); p < Math.ceil(b); p += 1) acc += (Math.min(b, p + 1) - Math.max(a, p)) * read(p);
    write(i, acc / s);
  }
}

/** Area-average downscaling (what a real "scale to 40%" does). */
export function downscale(img: GrayImage, factor: number): GrayImage {
  const w2 = Math.round(img.width * factor);
  const h2 = Math.round(img.height * factor);
  const horiz = new Float32Array(w2 * img.height);
  for (let y = 0; y < img.height; y += 1) {
    resample1d(
      (p) => img.data[y * img.width + p] as number,
      img.width,
      w2,
      (i, v) => {
        horiz[y * w2 + i] = v;
      },
    );
  }
  const out = new Float32Array(w2 * h2);
  for (let x = 0; x < w2; x += 1) {
    resample1d(
      (p) => horiz[p * w2 + x] as number,
      img.height,
      h2,
      (i, v) => {
        out[i * w2 + x] = v;
      },
    );
  }
  return toImage(w2, h2, out);
}

export type PixelDegradation = Degradation;

/**
 * Applies one real pixel degradation to page `pageIndex` of `pageCount`:
 * - `clear`: untouched;
 * - `blur`: light Gaussian blur everywhere + strong Gaussian blur over ~25% of the text cells;
 * - `compress`: 2× down/up-sampling, 8-level quantization, and JPEG-like 8×8 DC-only blocks with
 *   noise over ~20% of the text cells (lossy compression artifacts);
 * - `crop`: the last row's pixel band is cut off the last page;
 * - `small40` / `small28`: the whole screenshot scaled to 40% / 28% (area averaging);
 * - `unreadable`: heavy blur over the whole image.
 */
export function degradePixels(
  rendered: RenderedPage,
  level: PixelDegradation,
  pageIndex: number,
  pageCount: number,
  seed = 11,
): GrayImage {
  const img = rendered.image;
  const rnd = prng(seed * 31 + pageIndex * 7 + level.length);
  const pickCells = (share: number) => rendered.cellRects.filter(() => rnd() < share);
  switch (level) {
    case "clear":
      return img;
    case "blur": {
      const light = gaussianBlur(img, 1);
      const heavy = gaussianBlur(img, 7);
      for (const r of pickCells(0.25)) {
        for (let y = r.y - 4; y < r.y + r.h + 4; y += 1) {
          for (let x = r.x - 4; x < r.x + r.w + 4; x += 1) light[y * img.width + x] = heavy[y * img.width + x] as number;
        }
      }
      return toImage(img.width, img.height, light);
    }
    case "compress": {
      const f = new Float32Array(img.width * img.height);
      for (let y = 0; y < img.height; y += 2) {
        for (let x = 0; x < img.width; x += 2) {
          const i = y * img.width + x;
          const m =
            ((img.data[i] as number) +
              (img.data[i + 1] as number) +
              (img.data[i + img.width] as number) +
              (img.data[i + img.width + 1] as number)) /
            4;
          const q = Math.round(m / 36.43) * 36.43; // 8 grey levels
          f[i] = q;
          f[i + 1] = q;
          f[i + img.width] = q;
          f[i + img.width + 1] = q;
        }
      }
      for (const r of pickCells(0.2)) {
        for (let by = r.y - (r.y % 8); by < r.y + r.h; by += 8) {
          for (let bx = r.x - (r.x % 8); bx < r.x + r.w; bx += 8) {
            let acc = 0;
            for (let y = by; y < by + 8; y += 1) for (let x = bx; x < bx + 8; x += 1) acc += f[y * img.width + x] as number;
            const dc = acc / 64;
            for (let y = by; y < by + 8; y += 1) {
              for (let x = bx; x < bx + 8; x += 1) f[y * img.width + x] = dc + (rnd() - 0.5) * 120;
            }
          }
        }
      }
      return toImage(img.width, img.height, f);
    }
    case "crop": {
      if (pageIndex !== pageCount - 1) return img;
      const keep = ROW_TOP + (rendered.rowIdxs.length - 1) * ROW_H;
      return { width: img.width, height: keep, data: img.data.slice(0, keep * img.width) };
    }
    case "small40":
      return downscale(img, 0.4);
    case "small28":
      return downscale(img, 0.28);
    case "unreadable":
      return toImage(img.width, img.height, gaussianBlur(img, 14));
  }
}

// ── Deterministic B2 image transcriber ──

/** Thresholds of the evaluator: below any of them a glyph is written as `?`. */
export const B2_PIXEL_THRESHOLDS = {
  /** Slot counts as empty only when practically white. */
  blankInk: 0.08,
  /** Darkest feature of a glyph must be at least this inked. */
  minPeakInk: 0.6,
  /** Correlation with the best template. */
  minScore: 0.9,
  /** Lead over the second-best template. */
  minMargin: 0.15,
  /** Page counts as unreadable when its darkest pixel is lighter than this ink level. */
  pageMinPeakInk: 0.5,
} as const;

function areaInk(img: GrayImage, x0: number, y0: number, x1: number, y1: number): number {
  let acc = 0;
  let area = 0;
  for (let y = Math.floor(y0); y < Math.ceil(y1); y += 1) {
    if (y < 0 || y >= img.height) continue;
    const wy = Math.min(y1, y + 1) - Math.max(y0, y);
    for (let x = Math.floor(x0); x < Math.ceil(x1); x += 1) {
      if (x < 0 || x >= img.width) continue;
      const wx = Math.min(x1, x + 1) - Math.max(x0, x);
      acc += wx * wy * (255 - (img.data[y * img.width + x] as number));
      area += wx * wy;
    }
  }
  return area === 0 ? 0 : acc / area / 225;
}

function ncc(v: Float64Array, t: Uint8Array): number {
  let mv = 0;
  let mt = 0;
  for (let i = 0; i < v.length; i += 1) {
    mv += v[i] as number;
    mt += t[i] as number;
  }
  mv /= v.length;
  mt /= v.length;
  let num = 0;
  let dv = 0;
  let dt = 0;
  for (let i = 0; i < v.length; i += 1) {
    const a = (v[i] as number) - mv;
    const b = (t[i] as number) - mt;
    num += a * b;
    dv += a * a;
    dt += b * b;
  }
  return dv === 0 || dt === 0 ? 0 : num / Math.sqrt(dv * dt);
}

type ReadText = { readonly text: string | null; readonly legible: boolean };

function readSlots(
  img: GrayImage,
  atlas: Map<string, Uint8Array>,
  f: number,
  x: number,
  y: number,
  spec: { slots: number; scale: number },
): ReadText {
  const out: string[] = [];
  const s = spec.scale * f;
  for (let k = 0; k < spec.slots; k += 1) {
    const x0 = (x + k * (GLYPH_W + 1) * spec.scale) * f;
    const y0 = y * f;
    const v = new Float64Array(GLYPH_W * GLYPH_H);
    let peak = 0;
    let visible = true;
    for (let gy = 0; gy < GLYPH_H; gy += 1) {
      for (let gx = 0; gx < GLYPH_W; gx += 1) {
        if (y0 + (gy + 1) * s > img.height + 1e-9) visible = false;
        const ink = Math.max(0, Math.min(1, areaInk(img, x0 + gx * s, y0 + gy * s, x0 + (gx + 1) * s, y0 + (gy + 1) * s)));
        v[gy * GLYPH_W + gx] = ink;
        peak = Math.max(peak, ink);
      }
    }
    if (!visible) {
      out.push("?");
      continue;
    }
    if (peak < B2_PIXEL_THRESHOLDS.blankInk) {
      out.push(" ");
      continue;
    }
    let best = -1;
    let second = -1;
    let bestCh = "?";
    for (const [ch, t] of atlas) {
      const score = ncc(v, t);
      if (score > best) {
        second = best;
        best = score;
        bestCh = ch;
      } else if (score > second) second = score;
    }
    const sure =
      peak >= B2_PIXEL_THRESHOLDS.minPeakInk &&
      best >= B2_PIXEL_THRESHOLDS.minScore &&
      best - second >= B2_PIXEL_THRESHOLDS.minMargin;
    out.push(sure ? bestCh : "?");
  }
  const text = out.join("").trimEnd();
  if (text.length === 0) return { text: null, legible: true };
  return { text, legible: !text.includes("?") };
}

export type PngTranscription = {
  readonly transcription: B2PageTranscription;
  /** Number of table rows the transcriber found in the image. */
  readonly rowsFound: number;
};

/**
 * Deterministic B2 transcription of one screenshot from its PNG bytes alone. Every uncertain glyph is
 * `?` and its cell `legible: false`; a page whose ink is washed out is reported `pageUnreadable`.
 */
export function transcribePngB2(bytes: Uint8Array, fileSha256: string, atlasChars: Iterable<string>): PngTranscription {
  const img = decodePng(bytes);
  const atlas = buildAtlas(atlasChars);
  const f = img.width / PNG_PAGE_WIDTH;
  const source = {
    kind: "screenshot" as const,
    fileSha256,
    extractedAt: SIM_EXTRACTED_AT as B2PageTranscription["source"]["extractedAt"],
    model: "png-b2-eval",
    promptVersion: "b2-v1",
  };
  let peak = 0;
  for (const p of img.data) peak = Math.max(peak, (255 - p) / 225);
  if (peak < B2_PIXEL_THRESHOLDS.pageMinPeakInk) {
    return {
      rowsFound: 0,
      transcription: {
        source,
        account: { brokerShown: null, accountShown: null, accountTypeShown: null, currencyShown: null },
        summary: {},
        positions: [],
        pageUnreadable: true,
      },
    };
  }
  const line = (key: keyof typeof ACCOUNT_LINE) =>
    readSlots(img, atlas, f, ACCOUNT_LINE[key].x, ACCOUNT_Y + GLYPH_TOP, ACCOUNT_LINE[key]).text;
  const summary: Partial<Record<SummaryField, Cell>> = {};
  for (const [field, x, y] of SUMMARY_LAYOUT) {
    const r = readSlots(img, atlas, f, x, y + GLYPH_TOP, { slots: SUMMARY_SLOTS, scale: NORMAL });
    if (r.text !== null) summary[field] = cellOf(r.text, r.legible);
  }
  const positions: TranscribedPosition[] = [];
  for (let i = 0; ; i += 1) {
    const top = ROW_TOP + i * ROW_H;
    if (top * f >= img.height) break;
    const name = readSlots(img, atlas, f, COLUMNS[0]?.[1].x ?? 0, top + GLYPH_TOP, { slots: 8, scale: NORMAL });
    const cells = COLUMNS.slice(1).map(([col, spec]) => [col, readSlots(img, atlas, f, spec.x, top + GLYPH_TOP, spec)] as const);
    if (name.text === null && cells.every(([, r]) => r.text === null)) break;
    const fields: Partial<Record<PositionField, Cell>> = {};
    for (const [col, r] of cells) fields[col as PositionField] = cellOf(r.text ?? "?", r.text === null ? false : r.legible);
    positions.push({
      market: "HK",
      nameShown: name.text ?? "?",
      nameLegible: name.text !== null && name.legible,
      currency: null,
      fields,
    });
  }
  return {
    rowsFound: positions.length,
    transcription: {
      source,
      account: {
        brokerShown: line("broker"),
        accountShown: line("account"),
        accountTypeShown: line("accountType"),
        currencyShown: null,
      },
      summary,
      positions,
    },
  };
}

/** Every character the fictional app can display (the transcriber's font atlas). */
export function atlasCharsOf(screen: TruthScreen): string[] {
  return screenChars(screen);
}
