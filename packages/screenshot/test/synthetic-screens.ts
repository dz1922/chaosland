/**
 * Synthetic, fictional broker screens for V6 (no real holdings). A deterministic "B2 transcriber"
 * degrades them the way spike 2b observed real models do: uncertain glyphs become `?` and the cell
 * is marked illegible; an over-confident model under JPEG noise copies look-alike letters but still
 * claims the cell is legible; a crop drops the last row; tiny fonts lose small-print cells first.
 */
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
