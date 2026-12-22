import { compareDecimal, type Decimal, type Instant, mulDecimal, parseDecimal, roundDecimal } from "@chaosland/kernel";
import { type FactDimension, type FactRecord, inferDimensionFromUnit, SessionFactRegistry } from "./fact-registry.js";

export type MethodConstantDeclaration = {
  readonly uri: string; // e.g. "method://lynch/peg_cheap"
  readonly value: Decimal;
  readonly unit?: string;
  readonly dimension?: FactDimension;
  readonly precision?: number;
  readonly description?: string;
};

export type ProvenanceExemptionKind = "citation" | "datetime" | "ticker" | "list_ordinal";

export type ProvenanceExemption = {
  readonly kind: ProvenanceExemptionKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
};

export type ProvenanceErrorCode =
  | "missing_citation"
  | "unbound_number"
  | "unknown_fact"
  | "future_fact"
  | "value_mismatch"
  | "unit_mismatch"
  | "method_context_mismatch"
  | "undeclared_method_constant"
  | "method_value_mismatch";

export type ProvenanceError = {
  readonly code: ProvenanceErrorCode;
  readonly tokenText: string;
  readonly claimedValue: Decimal;
  readonly citation: string | null;
  readonly expectedValue?: Decimal;
  readonly precision?: number;
  readonly start: number;
  readonly end: number;
  readonly message: string;
};

export type CheckedNumericClaim = {
  readonly tokenText: string;
  readonly claimedValue: Decimal;
  readonly claimedDecimals: number;
  readonly unitHint: string | null;
  readonly currencyHint: string | null;
  readonly magnitudeHint: "千" | "万" | "亿" | null;
  readonly citationKind: "fact" | "method" | "none";
  readonly citationRef: string | null;
  readonly valid: boolean;
  readonly start: number;
  readonly end: number;
};

export type VerifyProvenanceTurnContext = {
  readonly turnId?: string;
  readonly turnIndex?: number;
  readonly turnSeq?: number;
  readonly knownAt: Instant;
};

export type VerifyProvenanceOptions = {
  readonly sessionId: string;
  readonly turn?: VerifyProvenanceTurnContext;
  readonly maxKnownAt?: Instant;
  readonly turnId?: string;
  readonly knownTickers?: Iterable<string>;
  readonly declaredMethodConstants?: ReadonlyMap<string, MethodConstantDeclaration> | readonly MethodConstantDeclaration[];
};

export type ProvenanceVerificationResult = {
  readonly valid: boolean;
  readonly checkedNumbers: readonly CheckedNumericClaim[];
  readonly exemptions: readonly ProvenanceExemption[];
  readonly errors: readonly ProvenanceError[];
};

export type ExpectedViolationSpec = {
  readonly code: ProvenanceErrorCode;
  readonly tokenText?: string;
};

export type ProvenanceEvalCase = {
  readonly id: string;
  readonly description: string;
  readonly answerText: string;
  readonly sessionId: string;
  readonly turn?: VerifyProvenanceTurnContext;
  readonly maxKnownAt?: Instant;
  readonly turnId?: string;
  readonly facts: SessionFactRegistry | readonly FactRecord[];
  readonly knownTickers?: readonly string[];
  readonly declaredMethodConstants?: readonly MethodConstantDeclaration[];
  readonly expectedValid: boolean;
  readonly expectedErrorCodes?: readonly ProvenanceErrorCode[];
  readonly expectedViolations?: readonly ExpectedViolationSpec[];
};

export type ProvenanceEvalCaseOutcome = {
  readonly id: string;
  readonly description: string;
  readonly expectedValid: boolean;
  readonly actualValid: boolean;
  readonly classification: "true_error" | "false_positive" | "false_negative" | "true_valid";
  readonly errorCodes: readonly ProvenanceErrorCode[];
  readonly expectedErrorCodesMatch: boolean;
  readonly missedViolations: readonly ExpectedViolationSpec[];
};

export type ProvenanceEvalSummary = {
  readonly totalCases: number;
  readonly validCases: number;
  readonly invalidCases: number;
  readonly trueErrorsCaught: number;
  readonly falseNegatives: number;
  readonly falsePositives: number;
  readonly trueValids: number;
  readonly trueErrorDetectionRate: number;
  readonly falsePositiveRate: number;
  readonly errorsByCode: Readonly<Record<ProvenanceErrorCode, number>>;
  readonly outcomes: readonly ProvenanceEvalCaseOutcome[];
};

type Span = {
  readonly start: number;
  readonly end: number;
};

type CitationMatch = {
  readonly kind: "fact" | "method";
  readonly ref: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
};

type TokenUnitKind = "currency" | "shares" | "percent" | "permille" | "ratio" | "count" | null;

type ParsedNumericToken = {
  readonly start: number;
  readonly end: number;
  readonly tokenText: string;
  readonly claimedValue: Decimal;
  readonly claimedDecimals: number;
  readonly isScientific: boolean;
  readonly overflow: boolean;
  readonly currencyHint: string | null;
  readonly magnitudeHint: "千" | "万" | "亿" | null;
  readonly unitKind: TokenUnitKind;
  readonly unitHint: string | null;
};

const TEN = "10" as Decimal;
const HUNDRED = "100" as Decimal;
const THOUSAND = "1000" as Decimal;
const MAX_SCIENTIFIC_EXP = 30;

export function normalizeMethodUri(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (trimmed.startsWith("method://")) return trimmed;
  if (trimmed.startsWith("//")) return `method:${trimmed}`;
  return `method://${trimmed}`;
}

function buildMethodMap(
  input?: ReadonlyMap<string, MethodConstantDeclaration> | readonly MethodConstantDeclaration[],
): Map<string, MethodConstantDeclaration> {
  const map = new Map<string, MethodConstantDeclaration>();
  if (!input) return map;
  if (input instanceof Map) {
    for (const [k, v] of input.entries()) {
      const normalized = normalizeMethodUri(k);
      map.set(normalized, { ...v, uri: normalized });
    }
  } else {
    for (const item of input as readonly MethodConstantDeclaration[]) {
      const normalized = normalizeMethodUri(item.uri);
      map.set(normalized, { ...item, uri: normalized });
    }
  }
  return map;
}

function normalizeRegistry(facts: SessionFactRegistry | readonly FactRecord[]): {
  getForSession(sessionId: string, factId: string): FactRecord | undefined;
} {
  if (facts instanceof SessionFactRegistry) {
    return {
      getForSession: (sessionId: string, factId: string) => facts.getForSession(sessionId, factId),
    };
  }
  const map = new Map<string, FactRecord>();
  for (const record of facts) {
    map.set(record.factId, record);
  }
  return {
    getForSession: (sessionId: string, factId: string) => {
      const found = map.get(factId);
      return found && found.sessionId === sessionId ? found : undefined;
    },
  };
}

function isDigitChar(ch: string): boolean {
  if (ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  return (code >= 0x30 && code <= 0x39) || (code >= 0xff10 && code <= 0xff19);
}

/**
 * 1-to-1 character normalization preserving exact UTF-16 code-unit offsets to original text.
 * Maps full-width digits/dots/signs/symbols and Unicode minus; maps full-width comma only
 * when used as a thousands separator inside digits (so Chinese clause commas stay untouched).
 */
function normalizeTextPreservingOffsets(text: string): string {
  const out: string[] = new Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    const code = ch.charCodeAt(0);
    if (code >= 0xff10 && code <= 0xff19) {
      out[i] = String.fromCharCode(code - 0xff10 + 0x30);
    } else if (code === 0xff0e) {
      // Full-width period -> ASCII dot
      out[i] = ".";
    } else if (code === 0xff0b) {
      // Full-width plus -> ASCII plus
      out[i] = "+";
    } else if (code === 0xff0d || code === 0x2212) {
      // Full-width hyphen-minus or Unicode minus (U+2212) -> ASCII minus
      out[i] = "-";
    } else if (code === 0xff04) {
      out[i] = "$";
    } else if (code === 0xff05) {
      out[i] = "%";
    } else if (code === 0xff0c) {
      const prev = i > 0 ? (text[i - 1] ?? "") : "";
      const next1 = i + 1 < text.length ? (text[i + 1] ?? "") : "";
      const next2 = i + 2 < text.length ? (text[i + 2] ?? "") : "";
      const next3 = i + 3 < text.length ? (text[i + 3] ?? "") : "";
      const next4 = i + 4 < text.length ? (text[i + 4] ?? "") : "";
      if (isDigitChar(prev) && isDigitChar(next1) && isDigitChar(next2) && isDigitChar(next3) && !isDigitChar(next4)) {
        out[i] = ",";
      } else {
        out[i] = ch;
      }
    } else {
      out[i] = ch;
    }
  }
  return out.join("");
}

function overlapsAny(start: number, end: number, spans: readonly Span[]): boolean {
  for (const span of spans) {
    if (start < span.end && end > span.start) return true;
  }
  return false;
}

function containedInAny(start: number, end: number, spans: readonly Span[]): boolean {
  for (const span of spans) {
    if (start >= span.start && end <= span.end) return true;
  }
  return false;
}

function addExemption(
  exemptions: ProvenanceExemption[],
  spans: Span[],
  kind: ProvenanceExemptionKind,
  text: string,
  start: number,
  end: number,
): boolean {
  if (overlapsAny(start, end, spans)) return false;
  exemptions.push({ kind, text, start, end });
  spans.push({ start, end });
  return true;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasLeadingCurrencyOrAmountPrefix(normText: string, start: number): boolean {
  const before = normText.slice(Math.max(0, start - 8), start);
  return /(?:US\$|HK\$|CN¥|[$¥￥€£]|(?<![A-Za-z])(?:USD|HKD|CNY|RMB|EUR|GBP|JPY))[ \t]*$/.test(before);
}

function hasTrailingNumericUnit(normText: string, end: number): boolean {
  const after = normText.slice(end, end + 12);
  return /^[ \t]*(?:%|‰|千(?!分之)|万|亿|倍|股(?![价市权息东票本])|份|美元|港元|港币|人民币|欧元|英镑|日元|元(?!素)|(?:USD|HKD|CNY|RMB|EUR|GBP|JPY|shares?)(?![A-Za-z]))/.test(
    after,
  );
}

function collectCitations(normText: string, origText: string): CitationMatch[] {
  const matches: CitationMatch[] = [];
  const citationRe = /\[(fact|method):(?:\/\/)?([A-Za-z0-9_./-]+)\]/g;
  for (const match of normText.matchAll(citationRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const kind = match[1] as "fact" | "method";
    const refPart = match[2] ?? "";
    const ref = kind === "method" ? normalizeMethodUri(refPart) : refPart;
    matches.push({
      kind,
      ref,
      raw: origText.slice(start, end),
      start,
      end,
    });
  }
  return matches;
}

function collectDateTimeExemptions(normText: string, origText: string, exemptions: ProvenanceExemption[], spans: Span[]): void {
  const patterns: RegExp[] = [
    // ISO 8601 instant / datetime
    /\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)\b/g,
    // Standard YYYY-MM-DD or YYYY/MM/DD
    /(?<![\d.A-Za-z+-])(?:19|20|21)\d{2}[-/](?:0[1-9]|1[0-2])[-/](?:0[1-9]|[12]\d|3[01])(?![\d.A-Za-z])/g,
    // Chinese full / partial dates
    /(?<![\d.+-])(?:19|20|21)\d{2}年(?:0?[1-9]|1[0-2])月(?:0?[1-9]|[12]\d|3[01])日/g,
    /(?<![\d.+-])(?:19|20|21)\d{2}年(?:0?[1-9]|1[0-2])月/g,
    /(?<![\d.+-])(?:0?[1-9]|1[0-2])月(?:0?[1-9]|[12]\d|3[01])日/g,
    /(?<![\d.+-])(?:19|20|21)\d{2}年/g,
    // Standard time HH:MM or HH:MM:SS
    /(?<![\d.+-])(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\d.])/g,
    // MM-DD date (e.g. 12-16, 06-17) not attached to currency/percent/decimals
    /(?<![\d.$¥￥€£+-])(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d.%万亿倍元股])/g,
    // Fiscal period identifiers (FY2025, 2025FY, 2026Q1, Q1 2026, 2025H1, Q1-Q4)
    /(?<![A-Za-z0-9])(?:FY\s*(?:19|20)\d{2}|(?:19|20)\d{2}\s*(?:FY|Q[1-4]|H[12]|财年)|Q[1-4]\s*(?:19|20)\d{2}|H[12]\s*(?:19|20)\d{2}|Q[1-4])(?![A-Za-z0-9])/g,
  ];

  for (const pattern of patterns) {
    for (const match of normText.matchAll(pattern)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (hasLeadingCurrencyOrAmountPrefix(normText, start) || hasTrailingNumericUnit(normText, end)) {
        continue;
      }
      addExemption(exemptions, spans, "datetime", origText.slice(start, end), start, end);
    }
  }
}

function collectTickerExemptions(
  normText: string,
  origText: string,
  knownTickers: Iterable<string> | undefined,
  exemptions: ProvenanceExemption[],
  spans: Span[],
): void {
  if (!knownTickers) return;
  const unique = Array.from(new Set(Array.from(knownTickers, (t) => t.trim()).filter((t) => t.length > 0)));
  unique.sort((a, b) => b.length - a.length);

  for (const ticker of unique) {
    if (!/\d/.test(ticker)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9.+-])${escapeRegExp(ticker)}(?![A-Za-z0-9.])`, "g");
    for (const match of normText.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      // Standalone ticker only: never exempt if attached to currency prefix or unit suffix (e.g. $0700, 0700股, 0700美元)
      if (hasLeadingCurrencyOrAmountPrefix(normText, start) || hasTrailingNumericUnit(normText, end)) {
        continue;
      }
      addExemption(exemptions, spans, "ticker", origText.slice(start, end), start, end);
    }
  }
}

const MAX_PAREN_LIST_ORDINAL = 20;

function stripLeadingMarkdownEmphasis(text: string): string {
  return text.replace(/^[ \t*_~`]+/, "");
}

function hasValidListItemBodyAfterOrdinal(normText: string, end: number): boolean {
  const lineEndIdx = normText.indexOf("\n", end);
  const restOfLine = lineEndIdx === -1 ? normText.slice(end) : normText.slice(end, lineEndIdx);
  // Must have horizontal whitespace (or closing Markdown emphasis + whitespace) followed by non-empty list-item prose.
  const trimmed = restOfLine.replace(/^(?:[*_~`]+)?[ \t]+/, "");
  if (trimmed.length === 0 || trimmed === restOfLine) {
    return false;
  }
  const stripped = stripLeadingMarkdownEmphasis(trimmed);
  if (stripped.length === 0) {
    return false;
  }
  // Never exempt if immediately followed by a provenance citation, even when wrapped in Markdown emphasis
  // (e.g. `(100) **[fact:f_missing]**`, `(1) _[fact:f_missing]_`, `(1) `[method://lynch/peg]``)
  if (/^(?:[（(][ \t*_~`]*)?\[(?:fact|method):/.test(stripped)) {
    return false;
  }
  // Never exempt if followed by a currency/amount/unit context (e.g. `(100) USD`, `(100) 美元`, `(100) %`)
  if (hasTrailingNumericUnit(normText, end)) {
    return false;
  }
  return true;
}

function collectListOrdinalExemptions(
  normText: string,
  origText: string,
  exemptions: ProvenanceExemption[],
  spans: Span[],
): void {
  const lineStartRe = /(^|\n)([ \t]*(?:[-*]\s+)?(?:\*\*)?)(\d{1,3})([.)、])/g;
  for (const match of normText.matchAll(lineStartRe)) {
    const base = (match.index ?? 0) + (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const len = (match[3]?.length ?? 0) + (match[4]?.length ?? 0);
    const end = base + len;
    if (hasLeadingCurrencyOrAmountPrefix(normText, base) || !hasValidListItemBodyAfterOrdinal(normText, end)) {
      continue;
    }
    addExemption(exemptions, spans, "list_ordinal", origText.slice(base, end), base, end);
  }

  const parenListRe = /(^|\n)([ \t]*(?:[*_~`]+)?)([(（](\d{1,3})[)）])/g;
  for (const match of normText.matchAll(parenListRe)) {
    const base = (match.index ?? 0) + (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const len = match[3]?.length ?? 0;
    const end = base + len;
    const ordinalValue = Number.parseInt(match[4] ?? "", 10);
    if (!Number.isSafeInteger(ordinalValue) || ordinalValue < 1 || ordinalValue > MAX_PAREN_LIST_ORDINAL) {
      continue;
    }
    if (hasLeadingCurrencyOrAmountPrefix(normText, base) || !hasValidListItemBodyAfterOrdinal(normText, end)) {
      continue;
    }
    addExemption(exemptions, spans, "list_ordinal", origText.slice(base, end), base, end);
  }

  const chineseOrdinalRe = /第\s*\d{1,3}\s*(?:条|点|项|步|名|位|类|页|行|轮|次|章|节|阶段|部分)/g;
  for (const match of normText.matchAll(chineseOrdinalRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    addExemption(exemptions, spans, "list_ordinal", origText.slice(start, end), start, end);
  }
}

function mapCurrencySymbolOrWord(raw: string): string | null {
  const trimmed = raw.trim();
  const upper = trimmed.toUpperCase();
  if (trimmed === "$" || upper === "US$" || upper === "USD" || trimmed === "美元") return "USD";
  if (upper === "HK$" || upper === "HKD" || trimmed === "港元" || trimmed === "港币") return "HKD";
  if (
    trimmed === "¥" ||
    trimmed === "￥" ||
    upper === "CN¥" ||
    upper === "CNY" ||
    upper === "RMB" ||
    trimmed === "人民币" ||
    trimmed === "元"
  ) {
    return "CNY";
  }
  if (trimmed === "€" || upper === "EUR" || trimmed === "欧元") return "EUR";
  if (trimmed === "£" || upper === "GBP" || trimmed === "英镑") return "GBP";
  if (upper === "JPY" || trimmed === "日元") return "JPY";
  return null;
}

function shiftDecimalByPowerOfTen(value: Decimal, powerDelta: number): Decimal | null {
  if (Math.abs(powerDelta) > MAX_SCIENTIFIC_EXP) return null;
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const dot = unsigned.indexOf(".");
  const intPart = dot === -1 ? unsigned : unsigned.slice(0, dot);
  const fracPart = dot === -1 ? "" : unsigned.slice(dot + 1);
  const digits = (intPart + fracPart).replace(/^0+/, "");
  if (digits.length === 0) return "0" as Decimal;

  const newDotPos = intPart.length - (intPart.length + fracPart.length - digits.length) + powerDelta;
  let shifted: string;
  if (newDotPos <= 0) {
    shifted = `0.${"0".repeat(-newDotPos)}${digits}`;
  } else if (newDotPos >= digits.length) {
    shifted = `${digits}${"0".repeat(newDotPos - digits.length)}`;
  } else {
    shifted = `${digits.slice(0, newDotPos)}.${digits.slice(newDotPos)}`;
  }
  const parsed = parseDecimal(negative ? `-${shifted}` : shifted);
  return parsed.ok ? parsed.value : null;
}

function parseScientificOrPlainDecimal(
  sign: "" | "-",
  intDigits: string,
  fracDigits: string,
  expStr: string | undefined,
): { readonly value: Decimal; readonly decimals: number; readonly isScientific: boolean; readonly overflow: boolean } | null {
  const baseStr = fracDigits.length > 0 ? `${sign}${intDigits}.${fracDigits}` : `${sign}${intDigits}`;
  const parsedBase = parseDecimal(baseStr);
  if (!parsedBase.ok) return null;

  if (expStr === undefined || expStr.length === 0) {
    return { value: parsedBase.value, decimals: fracDigits.length, isScientific: false, overflow: false };
  }

  const exp = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_SCIENTIFIC_EXP) {
    // Blocker 1: NEVER silently skip scientific notation whose exponent exceeds safe expansion bounds.
    return { value: parsedBase.value, decimals: fracDigits.length, isScientific: true, overflow: true };
  }
  const shifted = shiftDecimalByPowerOfTen(parsedBase.value, exp);
  if (!shifted) {
    return { value: parsedBase.value, decimals: fracDigits.length, isScientific: true, overflow: true };
  }
  const dotIdx = shifted.indexOf(".");
  const decimals = dotIdx === -1 ? 0 : shifted.length - dotIdx - 1;
  return { value: shifted, decimals, isScientific: true, overflow: false };
}

function scanNumericTokens(normText: string, origText: string, exemptSpans: readonly Span[]): ParsedNumericToken[] {
  const tokens: ParsedNumericToken[] = [];

  // Branch 1: Accounting parenthesized negative e.g. "(100)", "($125.50)", "(12.5%)", "(1.25e6)"
  // Branch 2: Signed/unsigned currency/ratio/scientific number with optional Chinese prefix ("百分之"/"千分之") + magnitude + unit suffix
  const prefixRatioWord = "(?:百分之|千分之)";
  const prefixCcy = "(?:US\\$|HK\\$|CN¥|[$¥￥€£]|(?<![A-Za-z])(?:USD|HKD|CNY|RMB|EUR|GBP|JPY)(?=[ \\t]*\\d))";
  const numCore = "(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?(?:[eE]([+-]?\\d+))?";
  const trailingMag = "(?:[ \\t]*(千(?!分之)|万|亿))?";
  const trailingUnit =
    "(?:[ \\t]*(%|‰|倍|(?<![A-Za-z])[xX](?![A-Za-z])|股(?![价市权息东票本])|份|美元|港元|港币|人民币|欧元|英镑|日元|元(?!素)|(?<![A-Za-z])(?:USD|HKD|CNY|RMB|EUR|GBP|JPY|shares?)(?![A-Za-z])))?";

  const combinedRe = new RegExp(
    `\\((?:(${prefixRatioWord})[ \\t]*)?(?:(${prefixCcy})[ \\t]*)?${numCore}${trailingMag}${trailingUnit}\\)|(?:(${prefixRatioWord})[ \\t]*)?([+-])?(?:(${prefixCcy})[ \\t]*)?${numCore}${trailingMag}${trailingUnit}`,
    "g",
  );

  for (const match of normText.matchAll(combinedRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;

    // Never skip on partial overlap — only skip when the ENTIRE token lies strictly inside an exempt span!
    if (containedInAny(start, end, exemptSpans)) {
      continue;
    }

    const isAccountingNegative = match[0].startsWith("(") && match[0].endsWith(")");

    let prefixRatioRaw: string | undefined;
    let prefixCurrencyRaw: string | undefined;
    let intPartRaw: string;
    let fracPartRaw: string;
    let expRaw: string | undefined;
    let magRaw: string | undefined;
    let unitRaw: string | undefined;
    let sign: "" | "-";

    if (isAccountingNegative) {
      prefixRatioRaw = match[1];
      prefixCurrencyRaw = match[2];
      intPartRaw = (match[3] ?? "").replaceAll(",", "");
      fracPartRaw = match[4] ?? "";
      expRaw = match[5];
      magRaw = match[6];
      unitRaw = match[7];
      sign = "-";
    } else {
      prefixRatioRaw = match[8];
      const rawSign = match[9] ?? "";
      const prevChar = start > 0 ? (normText[start - 1] ?? "") : "";
      sign = rawSign === "-" && (prefixRatioRaw !== undefined || !/[0-9A-Za-z]/.test(prevChar)) ? "-" : "";
      prefixCurrencyRaw = match[10];
      intPartRaw = (match[11] ?? "").replaceAll(",", "");
      fracPartRaw = match[12] ?? "";
      expRaw = match[13];
      magRaw = match[14];
      unitRaw = match[15];
    }

    const parsedNum = parseScientificOrPlainDecimal(sign, intPartRaw, fracPartRaw, expRaw);
    if (!parsedNum) continue;

    const prefixCurrency = prefixCurrencyRaw ? mapCurrencySymbolOrWord(prefixCurrencyRaw) : null;
    const suffixCurrency = unitRaw ? mapCurrencySymbolOrWord(unitRaw) : null;
    const currencyHint = prefixCurrency ?? suffixCurrency;
    const magnitudeHint: "千" | "万" | "亿" | null = magRaw === "千" || magRaw === "万" || magRaw === "亿" ? magRaw : null;

    let unitKind: TokenUnitKind = null;
    let unitHint: string | null = null;
    if (unitRaw === "‰" || prefixRatioRaw === "千分之") {
      unitKind = "permille";
      unitHint = unitRaw === "‰" ? "‰" : "千分之";
    } else if (unitRaw === "%" || prefixRatioRaw === "百分之") {
      unitKind = "percent";
      unitHint = unitRaw === "%" ? "%" : "百分之";
    } else if (
      unitRaw === "股" ||
      unitRaw === "份" ||
      unitRaw?.toLowerCase() === "share" ||
      unitRaw?.toLowerCase() === "shares"
    ) {
      unitKind = "shares";
      unitHint = unitRaw;
    } else if (unitRaw === "倍" || unitRaw === "x" || unitRaw === "X") {
      unitKind = "ratio";
      unitHint = unitRaw;
    } else if (currencyHint !== null) {
      unitKind = "currency";
      unitHint = unitRaw ?? prefixCurrencyRaw ?? currencyHint;
    } else if (magnitudeHint !== null) {
      unitHint = magnitudeHint;
    }

    tokens.push({
      start,
      end,
      tokenText: origText.slice(start, end),
      claimedValue: parsedNum.value,
      claimedDecimals: parsedNum.decimals,
      isScientific: parsedNum.isScientific,
      overflow: parsedNum.overflow,
      currencyHint,
      magnitudeHint,
      unitKind,
      unitHint,
    });
  }

  return tokens;
}

function findAttachedCitation(normText: string, tokenEnd: number, citations: readonly CitationMatch[]): CitationMatch | null {
  const afterTail = normText.slice(tokenEnd);
  const bridgeMatch = /^[ \t*_~`]*(?:[（(][ \t*_~`]*)?/.exec(afterTail);
  const citationStart = tokenEnd + (bridgeMatch?.[0]?.length ?? 0);
  for (const citation of citations) {
    if (citation.start === citationStart) {
      return citation;
    }
  }
  return null;
}

/**
 * Single deterministic rounding rule (ROUND_HALF_UP) at declared source precision only.
 * Exact matches always pass; arbitrary precision downgrade (e.g. 0.52 -> 1) and half-even tie-breaking are rejected.
 */
function matchesAtStrictPrecision(
  exactValue: Decimal,
  claimedValue: Decimal,
  sourcePrecision: number,
  claimedDecimals: number,
): boolean {
  if (compareDecimal(exactValue, claimedValue) === 0) return true;
  if (claimedDecimals > sourcePrecision) return false;

  const rounded = roundDecimal(exactValue, sourcePrecision, "half-up");
  if (!rounded.ok) return false;
  return compareDecimal(rounded.value, claimedValue) === 0;
}

function doesClaimMatchValue(
  sourceValue: Decimal,
  sourceDimension: FactDimension,
  sourcePrecision: number,
  token: ParsedNumericToken,
): boolean {
  if (token.overflow) return false;

  // Step 1: Convert sourceValue into the token's display unit (handling % vs ‰ jointly with any magnitude suffix).
  let expectedInUnit = sourceValue;
  let effectivePrecision = sourcePrecision;

  if (token.unitKind === "permille") {
    if (sourceDimension.kind === "percent") {
      // sourceValue is in percent (1‰ = 0.1%, so 12500 percent = 125000‰ = 12.5万‰, NOT 1.25万‰)
      expectedInUnit = mulDecimal(sourceValue, TEN);
      effectivePrecision = Math.max(sourcePrecision, 2);
    } else if (sourceDimension.kind === "ratio") {
      // sourceValue is a ratio (0.125 -> 125‰)
      expectedInUnit = mulDecimal(sourceValue, THOUSAND);
      effectivePrecision = Math.max(sourcePrecision, 2);
    } else {
      return false;
    }
  } else if (token.unitKind === "percent") {
    if (sourceDimension.kind === "ratio") {
      expectedInUnit = mulDecimal(sourceValue, HUNDRED);
      effectivePrecision = Math.max(sourcePrecision, 2);
    } else if (sourceDimension.kind !== "percent") {
      return false;
    }
  }

  // Step 2: Apply Chinese magnitude scaling ("千" = 1e3, "万" = 1e4, "亿" = 1e8) AFTER unit conversion.
  if (token.magnitudeHint === "千" || token.magnitudeHint === "万" || token.magnitudeHint === "亿") {
    const powerShift = token.magnitudeHint === "千" ? -3 : token.magnitudeHint === "万" ? -4 : -8;
    const shifted = shiftDecimalByPowerOfTen(expectedInUnit, powerShift);
    if (!shifted) return false;
    return matchesAtStrictPrecision(shifted, token.claimedValue, 2, token.claimedDecimals);
  }

  return matchesAtStrictPrecision(expectedInUnit, token.claimedValue, effectivePrecision, token.claimedDecimals);
}

function validateDimensionCompatibility(
  token: ParsedNumericToken,
  sourceDimension: FactDimension,
  isMethodConstant: boolean,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "unit_mismatch" | "method_context_mismatch"; readonly reason: string } {
  // Method constant context rules (Blocker 1):
  // e.g. Lynch threshold "1" [method://lynch/peg_threshold] CANNOT be cited with shares ("1 股") or currency ("$1", "¥1", "1美元").
  if (isMethodConstant) {
    if (sourceDimension.kind === "method_threshold" || sourceDimension.kind === "ratio") {
      if (
        token.unitKind === "shares" ||
        token.unitKind === "currency" ||
        token.unitKind === "percent" ||
        token.unitKind === "permille" ||
        token.magnitudeHint !== null
      ) {
        return {
          ok: false,
          code: "method_context_mismatch",
          reason: `Method constant (${sourceDimension.kind}) cannot be used in '${token.unitHint ?? token.currencyHint ?? token.magnitudeHint}' context`,
        };
      }
      return { ok: true };
    }
    if (sourceDimension.kind === "percent") {
      if (token.unitKind === "shares" || token.unitKind === "currency" || token.unitKind === "ratio") {
        return {
          ok: false,
          code: "method_context_mismatch",
          reason: `Percent method constant cannot be used in '${token.unitHint ?? token.currencyHint}' context`,
        };
      }
      return { ok: true };
    }
    if (sourceDimension.kind === "currency") {
      if (token.currencyHint !== null && token.currencyHint !== sourceDimension.currency) {
        return {
          ok: false,
          code: "method_context_mismatch",
          reason: `Method constant currency '${sourceDimension.currency}' does not match '${token.currencyHint}'`,
        };
      }
      if (
        token.unitKind === "shares" ||
        token.unitKind === "percent" ||
        token.unitKind === "permille" ||
        token.unitKind === "ratio"
      ) {
        return {
          ok: false,
          code: "method_context_mismatch",
          reason: `Currency method constant cannot be used with unit '${token.unitHint}'`,
        };
      }
      return { ok: true };
    }
  }

  // Fact dimension & currency checks (Blocker 1):
  // 1. Explicit currency in text must match currency fact with exact same ISO code.
  if (token.currencyHint !== null) {
    if (sourceDimension.kind !== "currency") {
      return {
        ok: false,
        code: "unit_mismatch",
        reason: `Text specifies currency '${token.currencyHint}', but cited fact has dimension '${sourceDimension.kind}'`,
      };
    }
    if (sourceDimension.currency !== token.currencyHint) {
      return {
        ok: false,
        code: "unit_mismatch",
        reason: `Text currency '${token.currencyHint}' does not match cited fact currency '${sourceDimension.currency}'`,
      };
    }
  }

  // 2. Explicit unit kind in text must match fact dimension.
  if (token.unitKind === "shares" && sourceDimension.kind !== "shares") {
    return {
      ok: false,
      code: "unit_mismatch",
      reason: `Text specifies shares unit '${token.unitHint}', but cited fact has dimension '${sourceDimension.kind}'`,
    };
  }
  if (
    (token.unitKind === "percent" || token.unitKind === "permille") &&
    sourceDimension.kind !== "percent" &&
    sourceDimension.kind !== "ratio"
  ) {
    return {
      ok: false,
      code: "unit_mismatch",
      reason: `Text specifies ${token.unitKind} unit '${token.unitHint}', but cited fact has dimension '${sourceDimension.kind}'`,
    };
  }
  if (token.unitKind === "ratio" && sourceDimension.kind !== "ratio" && sourceDimension.kind !== "method_threshold") {
    return {
      ok: false,
      code: "unit_mismatch",
      reason: `Text specifies ratio unit '${token.unitHint}', but cited fact has dimension '${sourceDimension.kind}'`,
    };
  }

  return { ok: true };
}

function isFactVisibleInTurn(record: FactRecord, turn: VerifyProvenanceTurnContext): boolean {
  if (record.knownAt === null || record.knownAt > turn.knownAt) {
    return false;
  }
  if (
    turn.turnIndex !== undefined &&
    record.turnIndex !== undefined &&
    record.turnIndex !== null &&
    record.turnIndex > turn.turnIndex
  ) {
    return false;
  }
  if (turn.turnSeq !== undefined && record.turnSeq !== undefined && record.turnSeq !== null && record.turnSeq > turn.turnSeq) {
    return false;
  }
  if (record.turnId !== undefined && record.turnId !== null && record.turnId !== turn.turnId) {
    // Cross-turn citation is ONLY allowed when strictly proven earlier by turnSeq (or turnIndex when neither side has turnSeq).
    if (typeof record.turnSeq === "number" && typeof turn.turnSeq === "number" && record.turnSeq < turn.turnSeq) {
      return true;
    }
    if (
      (record.turnSeq === undefined || record.turnSeq === null) &&
      turn.turnSeq === undefined &&
      typeof record.turnIndex === "number" &&
      typeof turn.turnIndex === "number" &&
      record.turnIndex < turn.turnIndex
    ) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Verifies every business numeric token in an AI answer against session tool facts and declared method constants (V8 / §8-I / §8-T).
 */
export function verifyNumericProvenance(
  answerText: string,
  sessionFacts: SessionFactRegistry | readonly FactRecord[],
  options: VerifyProvenanceOptions,
): ProvenanceVerificationResult {
  const registry = normalizeRegistry(sessionFacts);
  const methodMap = buildMethodMap(options.declaredMethodConstants);
  const normText = normalizeTextPreservingOffsets(answerText);

  const exemptions: ProvenanceExemption[] = [];
  const exemptSpans: Span[] = [];

  // 1. Collect citation tags first so digits inside factIds / method URIs are never misread as numbers
  const citations = collectCitations(normText, answerText);
  for (const citation of citations) {
    addExemption(exemptions, exemptSpans, "citation", citation.raw, citation.start, citation.end);
  }

  // 2. Collect §8-T non-business numeric exemptions with exact standalone boundaries
  collectDateTimeExemptions(normText, answerText, exemptions, exemptSpans);
  collectTickerExemptions(normText, answerText, options.knownTickers, exemptions, exemptSpans);
  collectListOrdinalExemptions(normText, answerText, exemptions, exemptSpans);

  // 3. Scan all remaining business numeric tokens
  const tokens = scanNumericTokens(normText, answerText, exemptSpans);
  const checkedNumbers: CheckedNumericClaim[] = [];
  const errors: ProvenanceError[] = [];

  const turnCtx = options.turn;
  const cutoffKnownAt = turnCtx?.knownAt ?? options.maxKnownAt ?? null;
  const strictTurnId = turnCtx === undefined && cutoffKnownAt === null ? (options.turnId ?? null) : null;

  for (const token of tokens) {
    const citation = findAttachedCitation(normText, token.end, citations);

    if (!citation) {
      checkedNumbers.push({
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        claimedDecimals: token.claimedDecimals,
        unitHint: token.unitHint,
        currencyHint: token.currencyHint,
        magnitudeHint: token.magnitudeHint,
        citationKind: "none",
        citationRef: null,
        valid: false,
        start: token.start,
        end: token.end,
      });
      errors.push({
        code: token.overflow ? "unbound_number" : "missing_citation",
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        citation: null,
        start: token.start,
        end: token.end,
        message: token.overflow
          ? `Numeric value '${token.tokenText}' exceeds safe scientific exponent bounds and has no provenance citation`
          : `Numeric value '${token.tokenText}' has no provenance citation`,
      });
      continue;
    }

    if (citation.kind === "fact") {
      // Session-scoped lookup: nonexistent and cross-session factIds return IDENTICAL errors (zero cross-session leak).
      const record = registry.getForSession(options.sessionId, citation.ref);
      if (!record) {
        checkedNumbers.push({
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          claimedDecimals: token.claimedDecimals,
          unitHint: token.unitHint,
          currencyHint: token.currencyHint,
          magnitudeHint: token.magnitudeHint,
          citationKind: "fact",
          citationRef: citation.ref,
          valid: false,
          start: token.start,
          end: token.end,
        });
        errors.push({
          code: "unknown_fact",
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          citation: citation.raw,
          start: token.start,
          end: token.end,
          message: `Fact '${citation.ref}' cited for '${token.tokenText}' does not exist or is not visible in this session`,
        });
        continue;
      }

      // Blocker 4: Strict per-turn knownAt, turnSeq & turnId boundary (blocks Turn 1 citing Turn 2 facts even at identical knownAt without turnIndex)
      const violatesTurnBoundary =
        turnCtx !== undefined
          ? !isFactVisibleInTurn(record, turnCtx)
          : (cutoffKnownAt !== null && (record.knownAt === null || record.knownAt > cutoffKnownAt)) ||
            (strictTurnId !== null && record.turnId !== undefined && record.turnId !== null && record.turnId !== strictTurnId);

      if (violatesTurnBoundary) {
        checkedNumbers.push({
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          claimedDecimals: token.claimedDecimals,
          unitHint: token.unitHint,
          currencyHint: token.currencyHint,
          magnitudeHint: token.magnitudeHint,
          citationKind: "fact",
          citationRef: citation.ref,
          valid: false,
          start: token.start,
          end: token.end,
        });
        errors.push({
          code: "future_fact",
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          citation: citation.raw,
          expectedValue: record.value,
          precision: record.precision,
          start: token.start,
          end: token.end,
          message: `Fact '${citation.ref}' cited for '${token.tokenText}' belongs to a later turn or knownAt cutoff`,
        });
        continue;
      }

      if (token.overflow) {
        checkedNumbers.push({
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          claimedDecimals: token.claimedDecimals,
          unitHint: token.unitHint,
          currencyHint: token.currencyHint,
          magnitudeHint: token.magnitudeHint,
          citationKind: "fact",
          citationRef: citation.ref,
          valid: false,
          start: token.start,
          end: token.end,
        });
        errors.push({
          code: "value_mismatch",
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          citation: citation.raw,
          expectedValue: record.value,
          precision: record.precision,
          start: token.start,
          end: token.end,
          message: `Claimed value '${token.tokenText}' exceeds safe scientific exponent bounds and cannot match fact '${citation.ref}'`,
        });
        continue;
      }

      const sourceDimension = record.dimension ?? inferDimensionFromUnit(record.unit);
      const dimCheck = validateDimensionCompatibility(token, sourceDimension, false);
      if (!dimCheck.ok) {
        checkedNumbers.push({
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          claimedDecimals: token.claimedDecimals,
          unitHint: token.unitHint,
          currencyHint: token.currencyHint,
          magnitudeHint: token.magnitudeHint,
          citationKind: "fact",
          citationRef: citation.ref,
          valid: false,
          start: token.start,
          end: token.end,
        });
        errors.push({
          code: dimCheck.code,
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          citation: citation.raw,
          expectedValue: record.value,
          precision: record.precision,
          start: token.start,
          end: token.end,
          message: `Dimension mismatch for '${token.tokenText}' citing '${citation.ref}': ${dimCheck.reason}`,
        });
        continue;
      }

      const matched = doesClaimMatchValue(record.value, sourceDimension, record.precision, token);
      checkedNumbers.push({
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        claimedDecimals: token.claimedDecimals,
        unitHint: token.unitHint,
        currencyHint: token.currencyHint,
        magnitudeHint: token.magnitudeHint,
        citationKind: "fact",
        citationRef: citation.ref,
        valid: matched,
        start: token.start,
        end: token.end,
      });

      if (!matched) {
        errors.push({
          code: "value_mismatch",
          tokenText: token.tokenText,
          claimedValue: token.claimedValue,
          citation: citation.raw,
          expectedValue: record.value,
          precision: record.precision,
          start: token.start,
          end: token.end,
          message: `Claimed value '${token.tokenText}' does not match fact '${citation.ref}' value '${record.value}' under ROUND_HALF_UP at precision ${record.precision}`,
        });
      }
      continue;
    }

    // citation.kind === "method"
    const constantDecl = methodMap.get(citation.ref);
    if (!constantDecl) {
      checkedNumbers.push({
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        claimedDecimals: token.claimedDecimals,
        unitHint: token.unitHint,
        currencyHint: token.currencyHint,
        magnitudeHint: token.magnitudeHint,
        citationKind: "method",
        citationRef: citation.ref,
        valid: false,
        start: token.start,
        end: token.end,
      });
      errors.push({
        code: "undeclared_method_constant",
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        citation: citation.raw,
        start: token.start,
        end: token.end,
        message: `Method constant '${citation.ref}' is not declared in extension manifest`,
      });
      continue;
    }

    if (token.overflow) {
      checkedNumbers.push({
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        claimedDecimals: token.claimedDecimals,
        unitHint: token.unitHint,
        currencyHint: token.currencyHint,
        magnitudeHint: token.magnitudeHint,
        citationKind: "method",
        citationRef: citation.ref,
        valid: false,
        start: token.start,
        end: token.end,
      });
      errors.push({
        code: "value_mismatch",
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        citation: citation.raw,
        expectedValue: constantDecl.value,
        precision: constantDecl.precision ?? 2,
        start: token.start,
        end: token.end,
        message: `Claimed value '${token.tokenText}' exceeds safe scientific exponent bounds and cannot match method constant '${citation.ref}'`,
      });
      continue;
    }

    const methodDimension = constantDecl.dimension ?? inferDimensionFromUnit(constantDecl.unit ?? "method_threshold");
    const dimCheck = validateDimensionCompatibility(token, methodDimension, true);
    if (!dimCheck.ok) {
      checkedNumbers.push({
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        claimedDecimals: token.claimedDecimals,
        unitHint: token.unitHint,
        currencyHint: token.currencyHint,
        magnitudeHint: token.magnitudeHint,
        citationKind: "method",
        citationRef: citation.ref,
        valid: false,
        start: token.start,
        end: token.end,
      });
      errors.push({
        code: dimCheck.code,
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        citation: citation.raw,
        expectedValue: constantDecl.value,
        precision: constantDecl.precision ?? 2,
        start: token.start,
        end: token.end,
        message: `Invalid method constant context for '${token.tokenText}' citing '${citation.ref}': ${dimCheck.reason}`,
      });
      continue;
    }

    const matched = doesClaimMatchValue(constantDecl.value, methodDimension, constantDecl.precision ?? 2, token);

    checkedNumbers.push({
      tokenText: token.tokenText,
      claimedValue: token.claimedValue,
      claimedDecimals: token.claimedDecimals,
      unitHint: token.unitHint,
      currencyHint: token.currencyHint,
      magnitudeHint: token.magnitudeHint,
      citationKind: "method",
      citationRef: citation.ref,
      valid: matched,
      start: token.start,
      end: token.end,
    });

    if (!matched) {
      errors.push({
        code: "method_value_mismatch",
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        citation: citation.raw,
        expectedValue: constantDecl.value,
        precision: constantDecl.precision ?? 2,
        start: token.start,
        end: token.end,
        message: `Claimed value '${token.tokenText}' does not match declared method constant '${citation.ref}' value '${constantDecl.value}'`,
      });
    }
  }

  const tokenSpans: Span[] = tokens.map((t) => ({ start: t.start, end: t.end }));
  const spelledClaims = scanSpelledNumericClaims(normText, answerText, [...exemptSpans, ...tokenSpans]);
  for (const spelled of spelledClaims) {
    checkedNumbers.push({
      tokenText: spelled.tokenText,
      claimedValue: "0" as Decimal,
      claimedDecimals: 0,
      unitHint: "other",
      currencyHint: null,
      magnitudeHint: null,
      citationKind: "none",
      citationRef: null,
      valid: false,
      start: spelled.start,
      end: spelled.end,
    });
    errors.push({
      code: "unbound_number",
      tokenText: spelled.tokenText,
      claimedValue: "0" as Decimal,
      citation: null,
      start: spelled.start,
      end: spelled.end,
      message: `Spelled-out or symbolic numeric claim '${spelled.tokenText}' must be written as Arabic digits with a provenance citation`,
    });
  }

  return {
    valid: errors.length === 0,
    checkedNumbers,
    exemptions,
    errors,
  };
}

const SPELLED_CHINESE_UNIT_RE =
  /(?<![\d.零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆陸柒捌玖拾佰仟萬億第])(?:百分之[零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆陸柒捌玖拾佰仟萬億点]+|[零〇一二两三四五六七八九十壹贰叁肆伍陆陸柒捌玖拾][零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆陸柒捌玖拾佰仟萬億]*(?:点[零〇一二两三四五六七八九壹贰叁肆伍陆陸柒捌玖]+)?\s*(?:美元|美金|刀|港元|港币|港纸|人民币|欧元|日元|英镑|元|块|股|份|成|折|个百分点|百分点|个点|%|倍(?!股)))/g;

const SPELLED_CHINESE_MAGNITUDE_RE =
  /(?<![\d.零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆陸柒捌玖拾佰仟萬億第])(?:[一二两三四五六七八九壹贰叁肆伍陆陸柒捌玖][十百千万亿拾佰仟萬億][零〇一二两三四五六七八九十百千万亿壹贰叁肆伍陆陸柒捌玖拾佰仟萬億]*|[二三四五六七八九贰叁肆伍陆陸柒捌玖][十拾]|[十拾][一二三四五六七八九壹贰叁肆伍陆陸柒捌玖])(?!(?:年|月|日|天|周|小时|分钟|秒|倍股|字))/g;

const CIRCLED_NUMERAL_RE = /[\u2460-\u2473\u24ea\u24f5-\u24fe\u2776-\u2793\u3220-\u3229\u3280-\u3289]+/g;

const SPELLED_ENGLISH_AMOUNT_RE =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion)(?:[\s-]+(?:and\s+)?(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion))*\s+(?:dollars?|usd|hkd|cny|rmb|yuan|bucks?|percent|shares?|basis\s+points?|bps|times|fold)\b/gi;

function scanSpelledNumericClaims(
  normText: string,
  rawText: string,
  exemptSpans: readonly Span[],
): Array<{ readonly tokenText: string; readonly start: number; readonly end: number }> {
  const seen: Span[] = [];
  const hits: Array<{ readonly tokenText: string; readonly start: number; readonly end: number }> = [];
  const patterns = [SPELLED_CHINESE_UNIT_RE, SPELLED_CHINESE_MAGNITUDE_RE, CIRCLED_NUMERAL_RE, SPELLED_ENGLISH_AMOUNT_RE];
  for (const baseRe of patterns) {
    const re = new RegExp(baseRe.source, baseRe.flags);
    for (;;) {
      const m = re.exec(normText);
      if (m === null) break;
      const start = m.index;
      const end = start + m[0].length;
      if (overlapsAny(start, end, exemptSpans) || overlapsAny(start, end, seen)) continue;
      seen.push({ start, end });
      hits.push({ tokenText: rawText.slice(start, end), start, end });
    }
  }
  return hits;
}

function normalizeTokenForExactMatch(tokenText: string): string {
  return normalizeTextPreservingOffsets(tokenText)
    .trim()
    .replace(/[ \t]+/g, " ");
}

function matchExpectedViolations(
  actualErrors: readonly ProvenanceError[],
  expectedViolations: readonly ExpectedViolationSpec[] | undefined,
  expectedErrorCodes: readonly ProvenanceErrorCode[] | undefined,
): { readonly matched: boolean; readonly missed: readonly ExpectedViolationSpec[] } {
  const remaining = [...actualErrors];
  const missed: ExpectedViolationSpec[] = [];

  if (expectedViolations && expectedViolations.length > 0) {
    for (const spec of expectedViolations) {
      const normalizedSpec = spec.tokenText !== undefined ? normalizeTokenForExactMatch(spec.tokenText) : undefined;
      const idx = remaining.findIndex((err) => {
        if (err.code !== spec.code) return false;
        if (normalizedSpec !== undefined) {
          // Important 6: Exact normalized numeric token equality (no substring `.includes()` matching).
          return normalizeTokenForExactMatch(err.tokenText) === normalizedSpec;
        }
        return true;
      });
      if (idx === -1) {
        missed.push(spec);
      } else {
        remaining.splice(idx, 1);
      }
    }
    return { matched: missed.length === 0, missed };
  }

  if (expectedErrorCodes && expectedErrorCodes.length > 0) {
    // Multiset 1-to-1 match so e.g. ["missing_citation", "missing_citation"] requires BOTH violations to be caught.
    for (const code of expectedErrorCodes) {
      const idx = remaining.findIndex((err) => err.code === code);
      if (idx === -1) {
        missed.push({ code });
      } else {
        remaining.splice(idx, 1);
      }
    }
    return { matched: missed.length === 0, missed };
  }

  return { matched: true, missed: [] };
}

/**
 * Evaluates a regression suite of labeled answers with per-violation 1-to-1 exact-token matching (V8 / §8-T).
 * Any missed expected violation in a multi-violation sample is scored as a false_negative.
 */
export function evaluateProvenanceSuite(cases: readonly ProvenanceEvalCase[]): ProvenanceEvalSummary {
  const errorsByCode: Record<ProvenanceErrorCode, number> = {
    missing_citation: 0,
    unbound_number: 0,
    unknown_fact: 0,
    future_fact: 0,
    value_mismatch: 0,
    unit_mismatch: 0,
    method_context_mismatch: 0,
    undeclared_method_constant: 0,
    method_value_mismatch: 0,
  };

  let validCases = 0;
  let invalidCases = 0;
  let trueErrorsCaught = 0;
  let falseNegatives = 0;
  let falsePositives = 0;
  let trueValids = 0;

  const outcomes: ProvenanceEvalCaseOutcome[] = [];

  for (const item of cases) {
    const result = verifyNumericProvenance(item.answerText, item.facts, {
      sessionId: item.sessionId,
      ...(item.turn !== undefined ? { turn: item.turn } : {}),
      ...(item.maxKnownAt !== undefined ? { maxKnownAt: item.maxKnownAt } : {}),
      ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
      ...(item.knownTickers !== undefined ? { knownTickers: item.knownTickers } : {}),
      ...(item.declaredMethodConstants !== undefined ? { declaredMethodConstants: item.declaredMethodConstants } : {}),
    });

    for (const err of result.errors) {
      errorsByCode[err.code] += 1;
    }

    const errorCodes = result.errors.map((e) => e.code);
    const { matched: expectedErrorCodesMatch, missed: missedViolations } = matchExpectedViolations(
      result.errors,
      item.expectedViolations,
      item.expectedErrorCodes,
    );

    let classification: ProvenanceEvalCaseOutcome["classification"];
    if (item.expectedValid) {
      validCases += 1;
      if (result.valid) {
        trueValids += 1;
        classification = "true_valid";
      } else {
        falsePositives += 1;
        classification = "false_positive";
      }
    } else {
      invalidCases += 1;
      if (!result.valid && expectedErrorCodesMatch) {
        trueErrorsCaught += 1;
        classification = "true_error";
      } else {
        falseNegatives += 1;
        classification = "false_negative";
      }
    }

    outcomes.push({
      id: item.id,
      description: item.description,
      expectedValid: item.expectedValid,
      actualValid: result.valid,
      classification,
      errorCodes,
      expectedErrorCodesMatch,
      missedViolations,
    });
  }

  return {
    totalCases: cases.length,
    validCases,
    invalidCases,
    trueErrorsCaught,
    falseNegatives,
    falsePositives,
    trueValids,
    trueErrorDetectionRate: invalidCases === 0 ? 1 : trueErrorsCaught / invalidCases,
    falsePositiveRate: validCases === 0 ? 0 : falsePositives / validCases,
    errorsByCode,
    outcomes,
  };
}
