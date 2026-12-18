import { type Decimal, mulDecimal, parseDecimal } from "@chaosland/kernel";
import { type ExactScore, exact, exCmp } from "./exact.js";

/** One line of the user's 持仓逻辑 file, with its 1-based line number in that revision. */
export type ThesisLine = {
  readonly lineNo: number;
  readonly text: string;
};

/**
 * Lightweight read-only view of a 持仓逻辑 note (04b-cognition.md), shaped so `packages/cognition`
 * can hand its parsed revision over directly. Lynch never writes it (C11: AI can only propose).
 */
export type LynchThesisInput = {
  /** Path inside the notes root, e.g. `theses/NVDA.md`. */
  readonly notePath: string;
  /** `note_revision` version number the lines were read from. */
  readonly revision: number;
  /** Ledger / note symbol the thesis is about. */
  readonly instrument: string;
  readonly status: "watching" | "holding" | "exited";
  /** ISO date, e.g. `2027-03-01`. */
  readonly reviewBy: string | null;
  readonly buyThesis: readonly ThesisLine[];
  readonly sellCriteria: readonly ThesisLine[];
  readonly falsifiers: readonly ThesisLine[];
};

export const THESIS_STATUS_LABELS: Readonly<Record<LynchThesisInput["status"], string>> = {
  watching: "关注中",
  holding: "持有中",
  exited: "已清仓",
};

export class ThesisInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ThesisInputError";
  }
}

/** Substrings that would let user text impersonate report citations or note references. */
const FORBIDDEN_LINE_MARKERS = ["[fact:", "[method:", "note://"] as const;

export function validateThesisInput(thesis: LynchThesisInput): void {
  if (typeof thesis.instrument !== "string" || thesis.instrument.trim().length === 0) {
    throw new ThesisInputError("持仓逻辑必须写明对应的标的代码");
  }
  if (!/^theses\/[^\s@#]+\.md$/.test(thesis.notePath)) {
    throw new ThesisInputError(`持仓逻辑路径「${thesis.notePath}」必须形如 theses/<代码>.md`);
  }
  if (!Number.isSafeInteger(thesis.revision) || thesis.revision < 1) {
    throw new ThesisInputError("持仓逻辑版本号必须是正整数");
  }
  const seen = new Set<number>();
  for (const line of [...thesis.buyThesis, ...thesis.sellCriteria, ...thesis.falsifiers]) {
    if (!Number.isSafeInteger(line.lineNo) || line.lineNo < 1) throw new ThesisInputError("持仓逻辑行号必须是正整数");
    if (seen.has(line.lineNo)) throw new ThesisInputError(`持仓逻辑行号 ${line.lineNo} 重复`);
    seen.add(line.lineNo);
    if (/[\r\n]/.test(line.text)) throw new ThesisInputError(`持仓逻辑第 ${line.lineNo} 行不能包含换行`);
    const lower = line.text.toLowerCase();
    if (FORBIDDEN_LINE_MARKERS.some((marker) => lower.includes(marker))) {
      throw new ThesisInputError(`持仓逻辑第 ${line.lineNo} 行包含保留的引用标记，不能直接引用`);
    }
  }
}

/** `note://theses/<symbol>.md@<rev>#L<line>` (04b-cognition.md §2). */
export function thesisLineRef(thesis: Pick<LynchThesisInput, "notePath" | "revision">, lineNo: number): string {
  return `note://${thesis.notePath}@${thesis.revision}#L${lineNo}`;
}

export const NOTE_REF_RE = /note:\/\/(theses\/[^\s@#）)\]]+\.md)@(\d+)#L(\d+)/g;

// ---------------------------------------------------------------------------
// Falsifier parsing and comparison against ledger metrics
// ---------------------------------------------------------------------------

export const FALSIFIER_METRICS = [
  "peg",
  "pe",
  "net_debt_to_ebitda",
  "revenue_growth",
  "earnings_growth",
  "roe",
  "roic",
  "pb",
  "p_nav",
  "div_yield",
  "composite",
] as const;
export type FalsifierMetric = (typeof FALSIFIER_METRICS)[number];

export const FALSIFIER_METRIC_LABELS: Readonly<Record<FalsifierMetric, string>> = {
  peg: "PEG",
  pe: "市盈率（P/E）",
  net_debt_to_ebitda: "净负债/EBITDA",
  revenue_growth: "营收增速",
  earnings_growth: "利润增速",
  roe: "ROE",
  roic: "ROIC",
  pb: "市净率（P/B）",
  p_nav: "P/NAV",
  div_yield: "股息率",
  composite: "综合得分",
};

const PERCENT_METRICS: ReadonlySet<FalsifierMetric> = new Set(["revenue_growth", "earnings_growth", "roe", "roic", "div_yield"]);

export function isPercentMetric(metric: FalsifierMetric): boolean {
  return PERCENT_METRICS.has(metric);
}

const METRIC_ALIASES: readonly (readonly [RegExp, FalsifierMetric])[] = [
  [/^PEG$/i, "peg"],
  [/^(?:P\s*\/\s*E|PE|PE\s*TTM|市盈率)$/i, "pe"],
  [/^(?:净负债\s*\/\s*EBITDA|Net\s*Debt\s*\/\s*EBITDA)$/i, "net_debt_to_ebitda"],
  [/^(?:营收增速|收入增速|营收同比增速|营收同比|Revenue\s*Growth)$/i, "revenue_growth"],
  [/^(?:利润增速|净利增速|净利润增速|盈利增速|EPS\s*增速)$/i, "earnings_growth"],
  [/^ROE$/i, "roe"],
  [/^ROIC$/i, "roic"],
  [/^(?:P\s*\/\s*B|PB|市净率)$/i, "pb"],
  [/^(?:P\s*\/\s*NAV)$/i, "p_nav"],
  [/^股息率$/, "div_yield"],
  [/^(?:综合分|综合得分)$/, "composite"],
];

export type FalsifierOperator = "gt" | "gte" | "lt" | "lte";

export const FALSIFIER_OPERATOR_SYMBOLS: Readonly<Record<FalsifierOperator, string>> = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
};

const OPERATOR_WORDS: Readonly<Record<string, FalsifierOperator>> = {
  ">": "gt",
  "＞": "gt",
  高于: "gt",
  超过: "gt",
  大于: "gt",
  ">=": "gte",
  "≥": "gte",
  "<": "lt",
  "＜": "lt",
  低于: "lt",
  跌破: "lt",
  小于: "lt",
  不足: "lt",
  "<=": "lte",
  "≤": "lte",
};

const FALSIFIER_RE =
  /^\s*(.+?)\s*(>=|<=|≥|≤|>|<|＞|＜|高于|低于|超过|跌破|大于|小于|不足)\s*(百分之)?\s*(-?\d+(?:\.\d+)?)\s*(%|％|个百分点|百分点|百分比|倍|x|X)?\s*[。.]?\s*$/;

export type ParsedFalsifier =
  | {
      readonly kind: "quantitative";
      readonly metric: FalsifierMetric;
      readonly operator: FalsifierOperator;
      /** In the metric's own units (percent units for growth/returns/yield). */
      readonly threshold: Decimal;
      readonly thresholdIsPercent: boolean;
    }
  | { readonly kind: "qualitative"; readonly reason: string };

/** Full-width digits / dot / percent / signs → ASCII; the report quotes thesis lines in this normalized form. */
export function normalizeThesisText(text: string): string {
  return normalizeFullWidth(text);
}

function normalizeFullWidth(text: string): string {
  return text.replace(/[０-９．％＋－]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (code >= 0xff10 && code <= 0xff19) return String.fromCharCode(code - 0xff10 + 0x30);
    if (ch === "．") return ".";
    if (ch === "％") return "%";
    if (ch === "＋") return "+";
    return "-";
  });
}

export function parseFalsifier(rawText: string): ParsedFalsifier {
  const text = normalizeFullWidth(rawText);
  const match = FALSIFIER_RE.exec(text);
  if (!match) return { kind: "qualitative", reason: "不是可自动比较的「指标 比较符 数值」写法" };
  const [, metricRaw = "", opRaw = "", percentWord, numRaw = "", unitRaw] = match;
  const metric = METRIC_ALIASES.find(([re]) => re.test(metricRaw.trim()))?.[1];
  if (!metric) return { kind: "qualitative", reason: "指标不在可自动核对的范围内" };
  const operator = OPERATOR_WORDS[opRaw];
  if (!operator) return { kind: "qualitative", reason: "比较符无法识别" };
  const parsed = parseDecimal(numRaw);
  if (!parsed.ok) return { kind: "qualitative", reason: "阈值无法识别" };
  const hasPercent =
    percentWord !== undefined ||
    unitRaw === "%" ||
    unitRaw === "％" ||
    unitRaw === "个百分点" ||
    unitRaw === "百分点" ||
    unitRaw === "百分比";
  if (percentWord !== undefined && unitRaw !== undefined) return { kind: "qualitative", reason: "阈值的单位写法重复，无法确定" };
  const hasMultiple = unitRaw === "倍" || unitRaw === "x" || unitRaw === "X";
  if (isPercentMetric(metric) && hasMultiple) return { kind: "qualitative", reason: "百分比指标不能用倍数阈值" };
  if (!isPercentMetric(metric) && hasPercent) return { kind: "qualitative", reason: "倍数指标不能用百分比阈值" };
  if (isPercentMetric(metric) && !hasPercent) {
    // 「营收增速低于 0.4」 could mean 0.4% or 40%: never guess, hand it back to the user.
    return { kind: "qualitative", reason: "百分比指标的阈值没有写明百分号，单位不明确（可能是百分之几，也可能是小数写法）" };
  }
  return { kind: "quantitative", metric, operator, threshold: parsed.value, thresholdIsPercent: isPercentMetric(metric) };
}

/** A current ledger-derived metric value with its session fact. Percent metrics are in percent units. */
export type LynchMetricValue = {
  /** Registered (display) value of the fact. */
  readonly value: Decimal;
  readonly factId: string;
  readonly precision: number;
  /** Exact rational behind the fact; comparisons use it so nothing is rounded before a threshold. */
  readonly exact?: ExactScore;
};

export type FalsifierStatus = "triggered" | "clear" | "missing_data" | "qualitative_review";

export const FALSIFIER_STATUS_LABELS: Readonly<Record<FalsifierStatus, string>> = {
  triggered: "已触发",
  clear: "未触发",
  missing_data: "缺数据，无法核对",
  qualitative_review: "需要你自己定性核对",
};

export type FalsifierCheck = {
  readonly lineNo: number;
  readonly text: string;
  readonly ref: string;
  readonly status: FalsifierStatus;
  readonly parsed: ParsedFalsifier;
  readonly actual: LynchMetricValue | null;
};

function compareWith(op: FalsifierOperator, actual: ExactScore, threshold: Decimal): boolean {
  const cmp = exCmp(actual, exact(threshold));
  switch (op) {
    case "gt":
      return cmp > 0;
    case "gte":
      return cmp >= 0;
    case "lt":
      return cmp < 0;
    case "lte":
      return cmp <= 0;
  }
}

export function checkFalsifiers(
  thesis: LynchThesisInput,
  metrics: Readonly<Partial<Record<FalsifierMetric, LynchMetricValue>>>,
): FalsifierCheck[] {
  validateThesisInput(thesis);
  return thesis.falsifiers.map((line) => {
    const parsed = parseFalsifier(line.text);
    const ref = thesisLineRef(thesis, line.lineNo);
    if (parsed.kind === "qualitative") {
      return { lineNo: line.lineNo, text: line.text, ref, status: "qualitative_review", parsed, actual: null };
    }
    const actual = metrics[parsed.metric] ?? null;
    if (actual === null) {
      return { lineNo: line.lineNo, text: line.text, ref, status: "missing_data", parsed, actual: null };
    }
    const triggered = compareWith(parsed.operator, actual.exact ?? exact(actual.value), parsed.threshold);
    return { lineNo: line.lineNo, text: line.text, ref, status: triggered ? "triggered" : "clear", parsed, actual };
  });
}

// ---------------------------------------------------------------------------
// Citing numbers inside the user's own text (so quoted thesis lines pass the V8 verifier)
// ---------------------------------------------------------------------------

export type UserNumberToken = {
  readonly tokenText: string;
  readonly value: Decimal;
  readonly unit: string;
  readonly precision: number;
};

const DATE_LIKE_PATTERNS: readonly RegExp[] = [
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})/g,
  /(?<![\d.])(?:19|20|21)\d{2}[-/](?:0[1-9]|1[0-2])[-/](?:0[1-9]|[12]\d|3[01])(?!\d)/g,
  /(?<![\d.])(?:19|20|21)\d{2}年(?:(?:0?[1-9]|1[0-2])月(?:(?:0?[1-9]|[12]\d|3[01])日)?)?/g,
  /(?<![\d.])(?:0?[1-9]|1[0-2])月(?:0?[1-9]|[12]\d|3[01])日/g,
  /(?<![\d.])(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\d.])/g,
  /(?<![A-Za-z0-9])(?:FY\s*(?:19|20)\d{2}|(?:19|20)\d{2}\s*(?:FY|Q[1-4]|H[12]|财年)|Q[1-4]\s*(?:19|20)\d{2}|H[12]\s*(?:19|20)\d{2}|Q[1-4])(?![A-Za-z0-9])/g,
];

/**
 * Mirrors the V8 verifier's numeric token grammar (packages/ai provenance-verifier `scanNumericTokens`): optional
 * 「百分之 / 千分之」 prefix, sign, currency prefix, thousands separators, fraction, scientific exponent (`1e6`),
 * Chinese magnitude and unit suffix — so every token the verifier will scan is cited as ONE token.
 */
const USER_NUMBER_RE =
  /(?:(百分之|千分之)[ \t]*)?((?<![0-9A-Za-z])-)?(US\$|HK\$|[$¥￥])?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?(?:[ \t]*(千(?!分之)|万|亿))?(?:[ \t]*(%|‰|倍|(?<![A-Za-z])[xX](?![A-Za-z])|美元|港元|港币|人民币|元(?!素)|股(?![价市权息东票本])))?/g;

const MAX_USER_EXPONENT = 30;

const MAGNITUDE_SHIFT: Readonly<Record<string, Decimal>> = {
  千: "1000" as Decimal,
  万: "10000" as Decimal,
  亿: "100000000" as Decimal,
};

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function currencyOf(prefix: string | undefined, unit: string | undefined): string | null {
  const raw = prefix ?? unit;
  if (raw === undefined) return null;
  if (raw === "$" || raw === "US$" || raw === "美元") return "USD";
  if (raw === "HK$" || raw === "港元" || raw === "港币") return "HKD";
  if (raw === "¥" || raw === "￥" || raw === "人民币" || raw === "元") return "CNY";
  return null;
}

/**
 * Appends `[fact:<id>]` after every business number in a user-authored thesis line, registering each
 * number through `register` (the caller binds it to a `thesis_get` session fact). Dates, fiscal periods
 * and known tickers are left untouched, mirroring the verifier's §8-T exemptions.
 */
export function citeUserNumbers(
  rawText: string,
  knownTickers: readonly string[],
  register: (token: UserNumberToken) => string,
): string {
  const text = normalizeFullWidth(rawText);
  const skip: { start: number; end: number }[] = [];
  for (const re of DATE_LIKE_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      skip.push({ start, end: start + m[0].length });
    }
  }
  for (const ticker of knownTickers) {
    if (!/\d/.test(ticker)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9.+-])${escapeRegExp(ticker)}(?![A-Za-z0-9.])`, "g");
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      skip.push({ start, end: start + m[0].length });
    }
  }
  const overlaps = (s: number, e: number) => skip.some((span) => s < span.end && e > span.start);

  let out = "";
  let cursor = 0;
  for (const m of text.matchAll(USER_NUMBER_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    const [, ratioWord, sign, ccyPrefix, intRaw = "", fracRaw = "", expRaw, mag, unitRaw] = m;
    const literal = `${sign ? "-" : ""}${intRaw.replaceAll(",", "")}${fracRaw ? `.${fracRaw}` : ""}`;
    const parsed = parseDecimal(literal);
    if (!parsed.ok) continue;
    let value = parsed.value;
    let precision = fracRaw.length;
    if (expRaw !== undefined) {
      const exp = Number.parseInt(expRaw, 10);
      // Out-of-range exponents cannot be bound to any fact; leave them uncited so verification rejects them.
      if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_USER_EXPONENT) continue;
      value = exp >= 0 ? shiftRight(value, exp) : shiftLeft(value, -exp);
      precision = Math.max(0, fracRaw.length - exp);
    }
    let unit = "count";
    const ccy = currencyOf(ccyPrefix, unitRaw);
    if (ratioWord !== undefined && (unitRaw !== undefined || ccy !== null)) continue;
    if (ratioWord === "百分之") {
      unit = "percent";
    } else if (ratioWord === "千分之") {
      unit = "ratio";
      value = shiftLeft(value, 3);
      precision += 3;
    } else if (ccy !== null) {
      unit = ccy;
    } else if (unitRaw === "%") {
      unit = "percent";
    } else if (unitRaw === "‰") {
      unit = "ratio";
      value = shiftLeft(value, 3);
      precision += 3;
    } else if (unitRaw === "倍" || unitRaw === "x" || unitRaw === "X") {
      unit = "ratio";
    } else if (unitRaw === "股") {
      unit = "shares";
    }
    if (mag !== undefined) {
      const factor = MAGNITUDE_SHIFT[mag];
      if (factor === undefined) continue;
      value = mulDecimal(value, factor);
      precision = 0;
    }
    const factId = register({ tokenText: m[0], value, unit, precision });
    out += `${text.slice(cursor, end)}[fact:${factId}]`;
    cursor = end;
  }
  return out + text.slice(cursor);
}

function shiftRight(value: Decimal, places: number): Decimal {
  const res = mulDecimal(value, `1${"0".repeat(places)}` as Decimal);
  return res;
}

function shiftLeft(value: Decimal, places: number): Decimal {
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf(".");
  const intPart = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const frac = dot === -1 ? "" : unsigned.slice(dot + 1);
  const padded = intPart.padStart(places + 1, "0");
  const shifted = `${padded.slice(0, padded.length - places)}.${padded.slice(padded.length - places)}${frac}`;
  const parsed = parseDecimal(negative ? `-${shifted}` : shifted);
  if (!parsed.ok) throw new Error(`cannot shift ${value}`);
  return parsed.value;
}
