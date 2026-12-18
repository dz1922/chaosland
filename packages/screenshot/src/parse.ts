import { type Currency, type Decimal, mulDecimal, negateDecimal, parseDecimal } from "@chaosland/kernel";
import type { Cell, CellSource, ScreenMarket } from "./types.js";

export type ParsedScreenNumber =
  | {
      readonly kind: "value";
      readonly value: Decimal;
      /** Fraction digits shown, in canonical units (may be negative for 万 / 亿). */
      readonly decimals: number;
      readonly percent: boolean;
    }
  | { readonly kind: "empty" }
  | { readonly kind: "invalid"; readonly reason: string };

const PLACEHOLDERS = new Set(["", "-", "--", "---", "—", "——", "–", "N/A", "NA", "n/a", "暂无", "无"]);

const CURRENCY_PREFIX = /^(?:US\$|HK\$|S\$|C\$|A\$|USD|HKD|CNY|CNH|RMB|USDT|USDC|JPY|EUR|GBP|\$|¥|￥|€|£)/i;
const CURRENCY_SUFFIX = /(?:USD|HKD|CNY|CNH|RMB|USDT|USDC|JPY|EUR|GBP|港元|港币|美元|人民币|元)$/i;
const THOUSANDS_GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const PLAIN_NUMBER = /^\d+(?:\.\d+)?$/;
const MULTIPLIERS: ReadonlyArray<readonly [string, number]> = [
  ["万亿", 12],
  ["亿", 8],
  ["万", 4],
];

function normalizeGlyphs(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/[−‒–﹣－]/g, "-")
    .replace(/[\s   　]/g, "");
}

/**
 * Deterministic, float-free parser for a figure copied off a broker screen.
 *
 * Accepts thousands separators (strict 3-digit grouping), currency symbols/codes, `%`, a leading
 * `+`/`-`, parentheses for negatives, full-width glyphs, and 万/亿 multipliers. Anything ambiguous
 * (European decimal comma, odd grouping, `?`, letters standing in for digits) is rejected — the
 * caller must surface that as an error, never guess.
 */
export function parseScreenNumber(raw: string): ParsedScreenNumber {
  let s = normalizeGlyphs(raw);
  if (PLACEHOLDERS.has(s)) return { kind: "empty" };
  if (s.includes("?")) return { kind: "invalid", reason: "含有看不清的字符" };

  let negative = false;
  let signCount = 0;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    signCount += 1;
    s = s.slice(1, -1);
  }

  const takeSign = () => {
    const c = s[0];
    if (c === "+" || c === "-") {
      signCount += 1;
      if (c === "-") negative = !negative;
      s = s.slice(1);
    }
  };
  takeSign();
  const prefix = CURRENCY_PREFIX.exec(s);
  if (prefix) s = s.slice(prefix[0].length);
  takeSign();
  const suffix = CURRENCY_SUFFIX.exec(s);
  if (suffix) s = s.slice(0, s.length - suffix[0].length);
  if (signCount > 1) return { kind: "invalid", reason: "符号重复" };

  let percent = false;
  if (s.endsWith("%")) {
    percent = true;
    s = s.slice(0, -1);
  }

  let exponent = 0;
  for (const [unit, exp] of MULTIPLIERS) {
    if (s.endsWith(unit)) {
      exponent = exp;
      s = s.slice(0, s.length - unit.length);
      break;
    }
  }
  if (percent && exponent !== 0) return { kind: "invalid", reason: "百分号和数量单位同时出现" };

  if (s.includes(",")) {
    if (!THOUSANDS_GROUPED.test(s)) return { kind: "invalid", reason: "千分位格式无法确定" };
    s = s.replaceAll(",", "");
  }
  if (!PLAIN_NUMBER.test(s)) return { kind: "invalid", reason: "不是一个数字" };

  const dot = s.indexOf(".");
  const fractionDigits = dot === -1 ? 0 : s.length - dot - 1;
  const parsed = parseDecimal(s);
  if (!parsed.ok) return { kind: "invalid", reason: "不是一个数字" };
  let value = parsed.value;
  if (exponent > 0) value = mulDecimal(value, `1${"0".repeat(exponent)}` as Decimal);
  if (negative) value = negateDecimal(value);
  return { kind: "value", value, decimals: fractionDigits - exponent, percent };
}

/** Half of one unit in the last displayed place: decimals 2 → 0.005, decimals -3 → 500. */
export function halfUlp(decimals: number): Decimal {
  if (decimals >= 0) return `0.${"0".repeat(decimals)}5` as Decimal;
  return `5${"0".repeat(-decimals - 1)}` as Decimal;
}

export type CellKind = "amount" | "percent";

export type CellParseOutcome =
  | { readonly kind: "ok"; readonly cell: Cell }
  | { readonly kind: "empty"; readonly cell: Cell }
  | { readonly kind: "illegible"; readonly cell: Cell }
  | { readonly kind: "invalid"; readonly cell: Cell; readonly reason: string };

/**
 * Recomputes `parsed`/`decimals` from `raw`. Whatever the AI put in `parsed` is discarded.
 * Illegible cells and unparseable cells always come back with `parsed: null`.
 */
export function normalizeCell(
  input: Pick<Cell, "raw" | "legible"> & { readonly source?: CellSource },
  kind: CellKind,
): CellParseOutcome {
  const source: CellSource = input.source === "user" ? "user" : "screen";
  const raw = typeof input.raw === "string" ? input.raw : null;
  const legible = input.legible === true;
  const blank: Cell = { raw, parsed: null, decimals: null, source, legible };
  if (!legible) return { kind: "illegible", cell: blank };
  if (raw === null) return { kind: "empty", cell: blank };
  const p = parseScreenNumber(raw);
  if (p.kind === "empty") return { kind: "empty", cell: blank };
  if (p.kind === "invalid") return { kind: "invalid", cell: blank, reason: p.reason };
  if (p.percent && kind !== "percent") return { kind: "invalid", cell: blank, reason: "这一列不应出现百分号" };
  return { kind: "ok", cell: { raw, parsed: p.value, decimals: p.decimals, source, legible } };
}

const CURRENCY_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/USDT/i, "USDT"],
  [/USDC/i, "USDC"],
  [/HK\$|HKD|港币|港元|港幣/i, "HKD"],
  [/US\$|USD|美元|美金/i, "USD"],
  [/CNY|CNH|RMB|人民币|人民幣/i, "CNY"],
  [/JPY|日元|日圆/i, "JPY"],
  [/EUR|欧元/i, "EUR"],
  [/GBP|英镑/i, "GBP"],
];

/**
 * Recognizes a currency from on-screen text. Bare `$` / `¥` only resolve when the row market makes
 * them unambiguous (US / CN). Returns null rather than guessing.
 */
export function recognizeCurrency(text: string | null | undefined, market?: ScreenMarket): Currency | null {
  if (typeof text !== "string") return null;
  const t = normalizeGlyphs(text);
  if (t.length === 0) return null;
  for (const [pattern, code] of CURRENCY_WORDS) {
    if (pattern.test(t)) return code as Currency;
  }
  if (/^\$$/.test(t) && market === "US") return "USD" as Currency;
  if (/^[¥￥]$/.test(t) && market === "CN") return "CNY" as Currency;
  return null;
}
