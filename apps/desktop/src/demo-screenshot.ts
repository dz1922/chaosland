import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { Instant } from "@chaosland/kernel";
import type { B2PageTranscription, Cell, PositionField, TranscribedPosition } from "@chaosland/screenshot";

/**
 * Built-in, fully fictional sample screenshots for the demo ledger (演示模式「载入示例持仓截图」).
 * The pixels are a synthetic grey-scale mock-up (no real broker UI, no real account); the matching
 * transcription stands in for the local AI reader so the real blob store + validation + commit chain runs.
 * One cell on page 1 is deliberately marked illegible so the user sees「待确认」and fixes it.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([len, typed, crc]);
}

/** Minimal deterministic grey-scale PNG encoder. */
export function encodeGrayPng(width: number, height: number, pixel: (x: number, y: number) => number): Uint8Array {
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width + 1)] = 0;
    for (let x = 0; x < width; x += 1) raw[y * (width + 1) + 1 + x] = Math.max(0, Math.min(255, Math.round(pixel(x, y))));
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // grey-scale
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(
    Buffer.concat([
      signature,
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(raw, { level: 9 })),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

type SampleRow = {
  readonly name: string;
  readonly qty: string;
  readonly price: string;
  readonly marketValue: string;
  readonly qtyLegible?: boolean;
};

const PAGE_ROWS: Readonly<Record<1 | 2, readonly SampleRow[]>> = {
  1: [
    { name: "美团-W", qty: "500", price: "128.90", marketValue: "64,450.00" },
    // Deliberately unclear: the quantity's third digit is smudged, so the user must confirm it.
    { name: "小米集团-W", qty: "2,0?0", price: "15.62", marketValue: "31,240.00", qtyLegible: false },
    { name: "盈富基金", qty: "4,000", price: "19.86", marketValue: "79,440.00" },
  ],
  2: [
    // Repeated row from the bottom of page 1 (scroll overlap): merged automatically.
    { name: "盈富基金", qty: "4,000", price: "19.86", marketValue: "79,440.00" },
    { name: "友邦保险", qty: "800", price: "61.45", marketValue: "49,160.00" },
  ],
};

export const DEMO_SAMPLE_PAGES: readonly (1 | 2)[] = [1, 2];

function samplePixels(page: 1 | 2): Uint8Array {
  const width = 240;
  const height = 360;
  const rows = PAGE_ROWS[page].length;
  return encodeGrayPng(width, height, (x, y) => {
    if (y < 36) return 70; // header bar
    if (page === 1 && y >= 44 && y < 72) return x < 160 ? 210 : 235; // summary strip
    const top = page === 1 ? 84 : 48;
    const idx = Math.floor((y - top) / 56);
    const within = (y - top) % 56;
    if (y >= top && idx < rows && within < 44) {
      if (x > 12 && x < 92 && within > 10 && within < 22) return 120; // name block
      if (x > 120 && x < 228 && within > 10 && within < 18) return 150; // figures
      if (x > 120 && x < 200 && within > 26 && within < 34) return 170;
      return 248;
    }
    return 255;
  });
}

function cell(raw: string, legible = true): Cell {
  return { raw, parsed: null, decimals: null, source: "screen", legible };
}

export type DemoSamplePage = {
  readonly page: 1 | 2;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly transcription: B2PageTranscription;
};

export function buildDemoSamplePage(page: 1 | 2, extractedAt: Instant): DemoSamplePage {
  const bytes = samplePixels(page);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const positions: TranscribedPosition[] = PAGE_ROWS[page].map((row) => {
    const fields: Partial<Record<PositionField, Cell>> = {
      qty: cell(row.qty, row.qtyLegible !== false),
      price: cell(row.price),
      marketValue: cell(row.marketValue),
    };
    return { market: "HK", nameShown: row.name, nameLegible: true, currency: "HKD", fields };
  });
  const transcription: B2PageTranscription = {
    source: { kind: "screenshot", fileSha256: sha256, extractedAt, model: "演示样例识别", promptVersion: "demo-sample-1" },
    account: { brokerShown: "演示证券", accountShown: "演示港股账户", accountTypeShown: "港股", currencyShown: "HKD" },
    summary: page === 1 ? { totalMarketValue: cell("224,290.00") } : {},
    positions,
  };
  return { page, bytes, sha256, transcription };
}

/** Recognises the built-in demo pages by content hash (used when a demo user picks the sample file itself). */
export function demoSamplePageBySha(sha256: string, extractedAt: Instant): DemoSamplePage | null {
  for (const page of DEMO_SAMPLE_PAGES) {
    const built = buildDemoSamplePage(page, extractedAt);
    if (built.sha256 === sha256) return built;
  }
  return null;
}
