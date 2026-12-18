import { type Currency, type Decimal, mulDecimal, negateDecimal, parseDecimal } from "@chaosland/kernel";
import type { Cell, CellSource, ScreenMarket } from "./types.js";

/** Longest figure (after trimming) the parser accepts; anything longer is refused, never truncated. */
export const MAX_SCREEN_NUMBER_LENGTH = 40;
/** Most digits a figure may carry (integer + fraction). */
export const MAX_SIGNIFICANT_DIGITS = 32;

/**
 * Currencies a screenshot row may be booked in. A row or cell that names any other currency is kept
 * verbatim and blocks the row (non-waivable) — it is never folded into the page's currency.
 */
export const SUPPORTED_SCREEN_CURRENCIES: readonly Currency[] = [
  "USD",
  "HKD",
  "CNY",
  "JPY",
  "EUR",
  "GBP",
  "USDT",
  "USDC",
] as Currency[];

export function isSupportedScreenCurrency(code: string | null | undefined): code is Currency {
  return typeof code === "string" && (SUPPORTED_SCREEN_CURRENCIES as readonly string[]).includes(code);
}

export type ParsedScreenNumber =
  | {
      readonly kind: "value";
      readonly value: Decimal;
      /** Fraction digits shown, in canonical units (may be negative for 万 / 亿). */
      readonly decimals: number;
      readonly percent: boolean;
      /**
       * Currency the figure itself names (`US$20.00` → USD, `HK$` → HKD, `USDT 5` → USDT). `null` when
       * the figure carries no marker or only an ambiguous one (`$`, `¥`, `元`).
       */
      readonly currency: Currency | null;
      /** The marker exactly as matched (normalized glyphs), e.g. `US$`, `$`, `港元`. */
      readonly currencyMarker: string | null;
    }
  | { readonly kind: "empty" }
  | { readonly kind: "invalid"; readonly reason: string };

const PLACEHOLDERS = new Set(["", "-", "--", "---", "—", "——", "–", "N/A", "NA", "n/a", "暂无", "无"]);

/** Prefix markers, longest first so `USDT` never reads as `USD` + `T`. `null` code = ambiguous symbol. */
const PREFIX_MARKERS: ReadonlyArray<readonly [string, string | null]> = [
  ["USDT", "USDT"],
  ["USDC", "USDC"],
  ["US$", "USD"],
  ["HK$", "HKD"],
  ["CN¥", "CNY"],
  ["JP¥", "JPY"],
  ["RMB", "CNY"],
  ["CNY", "CNY"],
  ["CNH", "CNY"],
  ["USD", "USD"],
  ["HKD", "HKD"],
  ["JPY", "JPY"],
  ["EUR", "EUR"],
  ["GBP", "GBP"],
  ["CAD", "CAD"],
  ["SGD", "SGD"],
  ["AUD", "AUD"],
  ["C$", "CAD"],
  ["S$", "SGD"],
  ["A$", "AUD"],
  ["€", "EUR"],
  ["£", "GBP"],
  ["$", null],
  ["¥", null],
];

const SUFFIX_MARKERS: ReadonlyArray<readonly [string, string | null]> = [
  ["USDT", "USDT"],
  ["USDC", "USDC"],
  ["USD", "USD"],
  ["HKD", "HKD"],
  ["CNY", "CNY"],
  ["CNH", "CNY"],
  ["RMB", "CNY"],
  ["JPY", "JPY"],
  ["EUR", "EUR"],
  ["GBP", "GBP"],
  ["CAD", "CAD"],
  ["SGD", "SGD"],
  ["AUD", "AUD"],
  ["港元", "HKD"],
  ["港币", "HKD"],
  ["港幣", "HKD"],
  ["美元", "USD"],
  ["美金", "USD"],
  ["人民币", "CNY"],
  ["人民幣", "CNY"],
  ["日元", "JPY"],
  ["欧元", "EUR"],
  ["英镑", "GBP"],
  ["加元", "CAD"],
  ["元", null],
];

/** Currencies an ambiguous symbol can stand for; a row in any other currency conflicts with it. */
const AMBIGUOUS_MARKER_CURRENCIES: Readonly<Record<string, readonly string[] | undefined>> = {
  $: ["USD", "HKD", "SGD", "CAD", "AUD", "USDT", "USDC"],
  "¥": ["CNY", "JPY"],
};

const THOUSANDS_GROUPED = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
const PLAIN_NUMBER = /^\d+(?:\.\d+)?$/;
const MULTIPLIERS: ReadonlyArray<readonly [string, number]> = [
  ["万亿", 12],
  ["亿", 8],
  ["万", 4],
];

/**
 * NFKC, every dash look-alike → `-`, every kind of space → one ASCII space, then trim. Spaces are
 * NOT removed: a space between two digits makes the figure ambiguous (`1 2` is not `12`).
 */
function normalizeGlyphs(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/[−‒–﹣－]/g, "-")
    .replace(/[\s  -​  　]+/g, " ")
    .trim();
}

function matchMarker(
  s: string,
  markers: ReadonlyArray<readonly [string, string | null]>,
  at: "start" | "end",
): { readonly marker: string; readonly code: string | null } | null {
  const upper = s.toUpperCase();
  for (const [marker, code] of markers) {
    const m = marker.toUpperCase();
    if (at === "start" ? upper.startsWith(m) : upper.endsWith(m)) {
      return { marker: at === "start" ? s.slice(0, marker.length) : s.slice(s.length - marker.length), code };
    }
  }
  return null;
}

/**
 * Deterministic, float-free parser for a figure copied off a broker screen.
 *
 * Accepts thousands separators (strict 3-digit grouping), one currency marker (prefix or suffix,
 * reported back as `currency`), `%`, a leading `+`/`-`, parentheses for negatives, full-width glyphs
 * and 万/亿 multipliers. Whitespace is allowed only at the ends and between a leading sign/currency
 * marker (or a trailing marker/`%`) and the digits. Anything ambiguous — a space between digits,
 * European decimal comma, odd grouping, `?`, letters standing in for digits, two different currency
 * markers, more than {@link MAX_SCREEN_NUMBER_LENGTH} characters or {@link MAX_SIGNIFICANT_DIGITS}
 * digits — is rejected. The caller must surface that as an error, never guess.
 */
export function parseScreenNumber(raw: string): ParsedScreenNumber {
  if (typeof raw !== "string") return { kind: "invalid", reason: "不是一个数字" };
  if (raw.length > MAX_SCREEN_NUMBER_LENGTH * 4) return { kind: "invalid", reason: "内容太长，不像一个数字" };
  let s = normalizeGlyphs(raw);
  if (s.length > MAX_SCREEN_NUMBER_LENGTH) return { kind: "invalid", reason: "内容太长，不像一个数字" };
  if (PLACEHOLDERS.has(s)) return { kind: "empty" };
  if (s.includes("?")) return { kind: "invalid", reason: "含有看不清的字符" };

  let negative = false;
  let signCount = 0;
  if (s.startsWith("(") && s.endsWith(")")) {
    negative = true;
    signCount += 1;
    s = s.slice(1, -1).trim();
  }

  let marker: string | null = null;
  let code: string | null = null;
  const takeSign = () => {
    const c = s[0];
    if (c === "+" || c === "-") {
      signCount += 1;
      if (c === "-") negative = !negative;
      s = s.slice(1).trimStart();
    }
  };
  takeSign();
  const prefix = matchMarker(s, PREFIX_MARKERS, "start");
  if (prefix) {
    marker = prefix.marker;
    code = prefix.code;
    s = s.slice(prefix.marker.length).trimStart();
  }
  takeSign();
  if (signCount > 1) return { kind: "invalid", reason: "符号重复" };

  let percent = false;
  if (s.endsWith("%")) {
    percent = true;
    s = s.slice(0, -1).trimEnd();
  }
  const suffix = matchMarker(s, SUFFIX_MARKERS, "end");
  if (suffix) {
    if (marker !== null) return { kind: "invalid", reason: "前后都写了币种，无法确定" };
    marker = suffix.marker;
    code = suffix.code;
    s = s.slice(0, s.length - suffix.marker.length).trimEnd();
  }
  if (!percent && s.endsWith("%")) {
    percent = true;
    s = s.slice(0, -1).trimEnd();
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
  if (/\s/.test(s)) return { kind: "invalid", reason: "数字中间有空格，无法确定是一个数还是几个数" };

  if (s.includes(",")) {
    if (!THOUSANDS_GROUPED.test(s)) return { kind: "invalid", reason: "千分位格式无法确定" };
    s = s.replaceAll(",", "");
  }
  if (!PLAIN_NUMBER.test(s)) return { kind: "invalid", reason: "不是一个数字" };
  if (s.replace(".", "").length > MAX_SIGNIFICANT_DIGITS) return { kind: "invalid", reason: "位数太多，不像一个数字" };

  const dot = s.indexOf(".");
  const fractionDigits = dot === -1 ? 0 : s.length - dot - 1;
  const parsed = parseDecimal(s);
  if (!parsed.ok) return { kind: "invalid", reason: "不是一个数字" };
  let value = parsed.value;
  if (exponent > 0) value = mulDecimal(value, `1${"0".repeat(exponent)}` as Decimal);
  if (negative) value = negateDecimal(value);
  return {
    kind: "value",
    value,
    decimals: fractionDigits - exponent,
    percent,
    currency: code as Currency | null,
    currencyMarker: marker,
  };
}

/**
 * Whether a currency marker on a figure contradicts the row currency `rowCurrency`.
 * Definite markers (`US$`, `HKD`, `港元` …) must equal it; ambiguous symbols (`$`, `¥`) must be one
 * of the currencies they can stand for; `元` alone is never treated as a contradiction.
 */
export function markerConflicts(
  parsed: { readonly currency: Currency | null; readonly currencyMarker: string | null },
  rowCurrency: Currency,
): boolean {
  if (parsed.currency !== null) return parsed.currency !== rowCurrency;
  if (parsed.currencyMarker === null) return false;
  const allowed = AMBIGUOUS_MARKER_CURRENCIES[parsed.currencyMarker];
  return allowed !== undefined && !allowed.includes(rowCurrency);
}

/** Half of one unit in the last displayed place: decimals 2 → 0.005, decimals -3 → 500. */
export function halfUlp(decimals: number): Decimal {
  if (decimals >= 0) return `0.${"0".repeat(decimals)}5` as Decimal;
  return `5${"0".repeat(-decimals - 1)}` as Decimal;
}

export type CellKind = "amount" | "percent";

export type CellParseOutcome =
  | {
      readonly kind: "ok";
      readonly cell: Cell;
      readonly currency: Currency | null;
      readonly currencyMarker: string | null;
    }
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
  if (p.currencyMarker !== null && kind === "percent") {
    return { kind: "invalid", cell: blank, reason: "百分比这一列不应出现币种" };
  }
  return {
    kind: "ok",
    cell: { raw, parsed: p.value, decimals: p.decimals, source, legible },
    currency: p.currency,
    currencyMarker: p.currencyMarker,
  };
}

const CURRENCY_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/USDT/i, "USDT"],
  [/USDC/i, "USDC"],
  [/HK\$|HKD|港币|港元|港幣/i, "HKD"],
  [/US\$|USD(?![TC])|美元|美金/i, "USD"],
  [/CN¥|CNY|CNH|RMB|人民币|人民幣/i, "CNY"],
  [/JP¥|JPY|日元|日圆/i, "JPY"],
  [/EUR|欧元|€/i, "EUR"],
  [/GBP|英镑|£/i, "GBP"],
  [/CAD|(?<![A-Z])C\$|加元|加币/i, "CAD"],
  [/SGD|(?<![A-Z])S\$|新加坡元|新元/i, "SGD"],
  [/AUD|(?<![A-Z])A\$|澳元|澳币/i, "AUD"],
];

/**
 * Recognizes a currency from on-screen text (supported or not). Bare `$` / `¥` only resolve when the
 * row market makes them unambiguous (US / CN). Text naming two different currencies is ambiguous.
 * Returns null rather than guessing.
 */
export function recognizeCurrency(text: string | null | undefined, market?: ScreenMarket): Currency | null {
  if (typeof text !== "string") return null;
  const t = normalizeGlyphs(text).replace(/\s/g, "");
  if (t.length === 0) return null;
  const hits = new Set<string>();
  for (const [pattern, code] of CURRENCY_WORDS) {
    if (pattern.test(t)) hits.add(code);
  }
  if (hits.size === 1) return [...hits][0] as Currency;
  if (hits.size > 1) return null;
  if (/^\$$/.test(t) && market === "US") return "USD" as Currency;
  if (/^¥$/.test(t) && market === "CN") return "CNY" as Currency;
  return null;
}

export type CurrencyTextClass =
  | { readonly kind: "none" }
  | { readonly kind: "supported"; readonly currency: Currency }
  | { readonly kind: "unsupported"; readonly currency: Currency; readonly shown: string }
  | { readonly kind: "unrecognized"; readonly shown: string };

/** Classifies a row's own currency text: absent, a supported currency, a known-but-unsupported one, or unknown. */
export function classifyCurrencyText(text: string | null | undefined, market?: ScreenMarket): CurrencyTextClass {
  if (typeof text !== "string") return { kind: "none" };
  const t = normalizeGlyphs(text);
  if (PLACEHOLDERS.has(t)) return { kind: "none" };
  const code = recognizeCurrency(t, market);
  if (code === null) return { kind: "unrecognized", shown: text };
  if (!isSupportedScreenCurrency(code)) return { kind: "unsupported", currency: code, shown: text };
  return { kind: "supported", currency: code };
}
