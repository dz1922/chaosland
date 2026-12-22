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
  readonly magnitudeHint: string | null;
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
  readonly knownAccountSuffixes?: Iterable<string>;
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
  readonly knownAccountSuffixes?: readonly string[];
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

type TokenUnitKind = "currency" | "shares" | "percent" | "permille" | "ten_thousandth" | "tenth" | "ratio" | "count" | null;

type ParsedNumericToken = {
  readonly start: number;
  readonly end: number;
  readonly tokenText: string;
  readonly claimedValue: Decimal;
  readonly claimedDecimals: number;
  readonly isScientific: boolean;
  readonly overflow: boolean;
  readonly currencyHint: string | null;
  readonly magnitudeHint: string | null;
  readonly magnitudePower: number | null;
  readonly unitKind: TokenUnitKind;
  readonly unitHint: string | null;
  readonly tokenConflictReason?: string | null;
};

type PostCitationSuffix = {
  readonly raw: string;
  readonly magnitudeHint: string | null;
  readonly magnitudePower: number | null;
  readonly currencyHint: string | null;
  readonly unitKind: TokenUnitKind;
  readonly unitHint: string | null;
  readonly conflictReason: string | null;
  readonly start: number;
  readonly end: number;
};

const TEN = "10" as Decimal;
const HUNDRED = "100" as Decimal;
const THOUSAND = "1000" as Decimal;
const TEN_THOUSAND = "10000" as Decimal;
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
    } else if (code >= 0xff21 && code <= 0xff3a) {
      // Full-width uppercase Latin letters (Ａ-Ｚ -> A-Z, e.g. ＨＫＤ -> HKD)
      out[i] = String.fromCharCode(code - 0xff21 + 0x41);
    } else if (code >= 0xff41 && code <= 0xff5a) {
      // Full-width lowercase Latin letters (ａ-ｚ -> a-z, e.g. ｂｐｓ -> bps)
      out[i] = String.fromCharCode(code - 0xff41 + 0x61);
    } else if (
      code === 0x00a0 ||
      code === 0x1680 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000
    ) {
      // Unicode horizontal spaces (NBSP, ideographic full-width space, thin/hair/en/em spaces) -> ASCII space
      out[i] = " ";
    } else if (code === 0xff0e || code === 0xfe52) {
      // Full-width or small period -> ASCII dot
      out[i] = ".";
    } else if (code === 0xff0b || code === 0xfe62) {
      // Full-width or small plus -> ASCII plus
      out[i] = "+";
    } else if (code === 0xff0d || code === 0x2212 || code === 0xfe63) {
      // Full-width hyphen-minus, Unicode minus (U+2212), or small hyphen-minus -> ASCII minus
      out[i] = "-";
    } else if (code === 0xff04 || code === 0xfe69) {
      out[i] = "$";
    } else if (code === 0xff05 || code === 0xfe6a) {
      // Full-width % (U+FF05) or small % (U+FE6A) -> ASCII %
      out[i] = "%";
    } else if (code === 0xffe1) {
      out[i] = "£";
    } else if (code === 0xff0c || code === 0xfe50) {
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

function isInvisibleFormatCharCode(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff
  );
}

/**
 * Removes invisible Unicode format characters (ZWSP, soft hyphen, BOM, directional marks, etc.)
 * while retaining an exact character-to-original-UTF-16 index map so reported spans stay exact.
 */
function stripInvisibleFormatCharsWithMap(text: string): {
  readonly cleanText: string;
  readonly origIndices: readonly number[];
  readonly origLength: number;
} {
  let hasInvisible = false;
  for (let i = 0; i < text.length; i += 1) {
    if (isInvisibleFormatCharCode(text.charCodeAt(i))) {
      hasInvisible = true;
      break;
    }
  }
  if (!hasInvisible) {
    const origIndices = new Array<number>(text.length);
    for (let i = 0; i < text.length; i += 1) origIndices[i] = i;
    return { cleanText: text, origIndices, origLength: text.length };
  }
  const chars: string[] = [];
  const origIndices: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (isInvisibleFormatCharCode(text.charCodeAt(i))) continue;
    chars.push(text[i] ?? "");
    origIndices.push(i);
  }
  return { cleanText: chars.join(""), origIndices, origLength: text.length };
}

function mapSpanToOriginal(
  start: number,
  end: number,
  origIndices: readonly number[],
  origLength: number,
): { readonly start: number; readonly end: number } {
  if (origIndices.length === 0 || start >= origIndices.length) {
    return { start: origLength, end: origLength };
  }
  const origStart = origIndices[start] ?? origLength;
  const origEnd = end > start ? (origIndices[end - 1] ?? origStart) + 1 : origStart;
  return { start: origStart, end: origEnd };
}

function hasLeadingCurrencyOrAmountPrefix(normText: string, start: number): boolean {
  const before = normText.slice(Math.max(0, start - 8), start);
  return /(?:US\$|HK\$|CN¥|[$¥￥€£]|(?<![A-Za-z])(?:USD|HKD|CNY|RMB|EUR|GBP|JPY))[ \t]*$/.test(before);
}

function hasTrailingNumericUnit(normText: string, end: number): boolean {
  const after = normText.slice(end, end + 16);
  return /^[ \t]*(?:%|‰|个百分点|個百分點|百分点|百分點|个点|個點|千分点|千分點|万分点|萬分點|基点|基點|成|折|千(?!分之)|万(?!分之)|萬(?!分之)|亿|億|倍(?!股)|股(?![价市权息东票本])|份|美元|美金|刀|港元|港币|港幣|港纸|人民币|人民幣|欧元|歐元|英镑|英鎊|日元|日圓|元(?!素)|圓|圆|块|塊|(?:USD|HKD|CNY|RMB|EUR|GBP|JPY|shares?|dollars?|bucks?|yuan|percent|pct|bps)(?![A-Za-z]))/i.test(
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
    // MM-DD date (e.g. 12-16, 06-17) not attached to currency/percent/decimals/range units
    /(?<![\d.$¥￥€£+-])(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d.%‰万萬亿億倍元圓圆块塊股成折])/g,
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

const ACCOUNT_SUFFIX_PREFIX_RE =
  /(?:(?:尾号|尾號|账户|賬戶|账号|賬號|帐户|帳戶|子账户|子賬戶|子账号|子賬號|卡号|卡號|户号|戶號)(?:为|為|是)?|(?:代码|代碼|标的|標的|股票代码|股票代碼|证券代码|證券代碼)(?:为|為|是)?|account|acct|ticker|symbol|#|\*{2,})[ \t：:（(「『"']*$/i;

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
    const isPureDigits = /^\d+$/.test(ticker);
    const re = new RegExp(`(?<![A-Za-z0-9.+-])${escapeRegExp(ticker)}(?![A-Za-z0-9.])`, "g");
    for (const match of normText.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      // Standalone ticker only: never exempt if attached to currency prefix or unit suffix (e.g. $0700, 0700股, 0700美元)
      if (hasLeadingCurrencyOrAmountPrefix(normText, start) || hasTrailingNumericUnit(normText, end)) {
        continue;
      }
      const after = normText.slice(end, end + 16);
      if (/^[ \t*_~`]*\[(?:fact|method):/.test(after)) {
        continue;
      }
      if (isPureDigits) {
        // Pure-digit strings (e.g. "8821" or bare "0700") require an explicit identifier cue immediately before them
        // so monetary claims like "账户余额约为 8821" or "目标价看至 8821" can never bypass provenance checks.
        const before = normText.slice(Math.max(0, start - 16), start);
        if (!ACCOUNT_SUFFIX_PREFIX_RE.test(before)) {
          continue;
        }
      }
      addExemption(exemptions, spans, "ticker", origText.slice(start, end), start, end);
    }
  }
}

function collectAccountSuffixExemptions(
  normText: string,
  origText: string,
  knownAccountSuffixes: Iterable<string> | undefined,
  exemptions: ProvenanceExemption[],
  spans: Span[],
): void {
  if (!knownAccountSuffixes) return;
  const unique = Array.from(new Set(Array.from(knownAccountSuffixes, (t) => t.trim()).filter((t) => t.length > 0)));
  unique.sort((a, b) => b.length - a.length);

  for (const suffix of unique) {
    if (!/\d/.test(suffix)) continue;
    const re = new RegExp(`(?<![A-Za-z0-9.+-])${escapeRegExp(suffix)}(?![A-Za-z0-9.])`, "g");
    for (const match of normText.matchAll(re)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (overlapsAny(start, end, spans)) continue;
      if (hasLeadingCurrencyOrAmountPrefix(normText, start) || hasTrailingNumericUnit(normText, end)) {
        continue;
      }
      const after = normText.slice(end, end + 16);
      if (/^[ \t*_~`]*\[(?:fact|method):/.test(after)) {
        continue;
      }
      const before = normText.slice(Math.max(0, start - 16), start);
      if (!ACCOUNT_SUFFIX_PREFIX_RE.test(before)) {
        continue;
      }
      addExemption(exemptions, spans, "ticker", origText.slice(start, end), start, end);
    }
  }
}

const MAX_PAREN_LIST_ORDINAL = 20;

const LIST_ITEM_CURRENCY_HEADING_RE =
  /^(?:USD|HKD|CNY|RMB|EUR|JPY|GBP|CAD|AUD|SGD|CHF|TWD|KRW|美元|美金|港元|港币|人民币|欧元|日元|日圆|英镑|台币|新台币|新币|加元|澳元|瑞郎)[ \t]*(?:现金|账户|账号|资产|持仓|余额|存款|汇率|仓位|头寸|市场|组合|基金|债券|股票|Cash|Account|Balance|Holdings|Assets|FX|Market)/i;

function stripLeadingMarkdownEmphasis(text: string): string {
  return text.replace(/^[ \t*_~`]+/, "");
}

function hasValidListItemBodyAfterOrdinal(
  normText: string,
  end: number,
  requireWhitespace = true,
  allowCurrencyHeading = false,
): boolean {
  const lineEndIdx = normText.indexOf("\n", end);
  const restOfLine = lineEndIdx === -1 ? normText.slice(end) : normText.slice(end, lineEndIdx);
  // ASCII ordinals (`1.`, `1)`, `(1)`) require horizontal whitespace after punctuation;
  // full-width Chinese ordinals (`1、`, `（1）`) allow direct continuation without ASCII spaces.
  const trimmed = requireWhitespace
    ? restOfLine.replace(/^(?:[*_~`]+)?[ \t]+/, "")
    : restOfLine.replace(/^(?:[*_~`]+)?[ \t]*/, "");
  if (trimmed.length === 0 || (requireWhitespace && trimmed === restOfLine)) {
    return false;
  }
  const stripped = stripLeadingMarkdownEmphasis(trimmed);
  if (stripped.length === 0) {
    return false;
  }
  // Never exempt if immediately followed by a provenance citation, even when wrapped in Markdown emphasis
  // (e.g. `(100) **[fact:f_missing]**`, `(1) _[fact:f_missing]_`, `(1) `[method://lynch/peg]``)
  if (/^(?:[（(【[「『][ \t*_~`]*)?\[(?:fact|method):/.test(stripped)) {
    return false;
  }
  // Never exempt if followed by a currency/amount/unit context (e.g. `(100) USD`, `(100) 美元`, `(100) %`),
  // unless a small list ordinal introduces a currency-named asset/account heading like `2、港元现金：...`.
  if (hasTrailingNumericUnit(normText, end) && !(allowCurrencyHeading && LIST_ITEM_CURRENCY_HEADING_RE.test(stripped))) {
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
  const lineStartRe = /(^|\n)([ \t]*(?:[-*]\s+)?(?:\*\*)?)(\d{1,3})([.)）、])/g;
  for (const match of normText.matchAll(lineStartRe)) {
    const base = (match.index ?? 0) + (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const len = (match[3]?.length ?? 0) + (match[4]?.length ?? 0);
    const end = base + len;
    const ordValue = Number(match[3] ?? "0");
    const requireWhitespace = match[4] !== "、" && match[4] !== "）";
    const allowCurrencyHeading = ordValue >= 1 && ordValue <= MAX_PAREN_LIST_ORDINAL;
    if (
      hasLeadingCurrencyOrAmountPrefix(normText, base) ||
      !hasValidListItemBodyAfterOrdinal(normText, end, requireWhitespace, allowCurrencyHeading)
    ) {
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
    const requireWhitespace = !(match[3]?.endsWith("）") ?? false);
    if (
      hasLeadingCurrencyOrAmountPrefix(normText, base) ||
      !hasValidListItemBodyAfterOrdinal(normText, end, requireWhitespace, true)
    ) {
      continue;
    }
    addExemption(exemptions, spans, "list_ordinal", origText.slice(base, end), base, end);
  }

  // Inline full-width Chinese parenthesized ordinals after clause punctuation (e.g. `主要包括：（1）苹果公司；（2）腾讯控股`)
  // ASCII `(N)` is intentionally excluded inline so accounting negatives like `(100)` can never be exempted.
  const inlineChineseParenListRe = /(^|[\n：:；;，,。!！?？\s])(（(\d{1,2})）)/g;
  for (const match of normText.matchAll(inlineChineseParenListRe)) {
    const base = (match.index ?? 0) + (match[1]?.length ?? 0);
    const len = match[2]?.length ?? 0;
    const end = base + len;
    const ordinalValue = Number.parseInt(match[3] ?? "", 10);
    if (!Number.isSafeInteger(ordinalValue) || ordinalValue < 1 || ordinalValue > MAX_PAREN_LIST_ORDINAL) {
      continue;
    }
    if (hasLeadingCurrencyOrAmountPrefix(normText, base) || !hasValidListItemBodyAfterOrdinal(normText, end, false, true)) {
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
  const upper = trimmed.toUpperCase().replace(/\s+/g, " ");
  if (
    trimmed === "$" ||
    upper === "US$" ||
    upper === "USD" ||
    upper === "DOLLAR" ||
    upper === "DOLLARS" ||
    upper === "US DOLLAR" ||
    upper === "US DOLLARS" ||
    upper === "BUCK" ||
    upper === "BUCKS" ||
    trimmed === "美元" ||
    trimmed === "美金" ||
    trimmed === "刀"
  ) {
    return "USD";
  }
  if (
    upper === "HK$" ||
    upper === "HKD" ||
    upper === "HK DOLLAR" ||
    upper === "HK DOLLARS" ||
    trimmed === "港元" ||
    trimmed === "港币" ||
    trimmed === "港幣" ||
    trimmed === "港纸"
  ) {
    return "HKD";
  }
  if (
    trimmed === "¥" ||
    trimmed === "￥" ||
    upper === "CN¥" ||
    upper === "CNY" ||
    upper === "RMB" ||
    upper === "YUAN" ||
    trimmed === "人民币" ||
    trimmed === "人民幣" ||
    trimmed === "元" ||
    trimmed === "圆" ||
    trimmed === "圓" ||
    trimmed === "块" ||
    trimmed === "塊"
  ) {
    return "CNY";
  }
  if (trimmed === "€" || upper === "EUR" || upper === "EURO" || upper === "EUROS" || trimmed === "欧元" || trimmed === "歐元") {
    return "EUR";
  }
  if (trimmed === "£" || upper === "GBP" || upper === "POUND" || upper === "POUNDS" || trimmed === "英镑" || trimmed === "英鎊") {
    return "GBP";
  }
  if (upper === "JPY" || upper === "YEN" || trimmed === "日元" || trimmed === "日圓") return "JPY";
  return null;
}

function parseMagnitudePower(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "千" || trimmed === "仟" || lower === "k" || lower === "thousand") return 3;
  if (trimmed === "万" || trimmed === "萬") return 4;
  if (trimmed === "十万" || trimmed === "十萬") return 5;
  if (trimmed === "百万" || trimmed === "百萬" || lower === "m" || lower === "million") return 6;
  if (trimmed === "千万" || trimmed === "千萬") return 7;
  if (trimmed === "亿" || trimmed === "億") return 8;
  if (trimmed === "十亿" || trimmed === "十億" || lower === "b" || lower === "billion") return 9;
  if (trimmed === "百亿" || trimmed === "百億") return 10;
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
  // Branch 2: Signed/unsigned currency/ratio/scientific number with optional Chinese prefix ("百分之"/"千分之"/"万分之")
  //           and currency either BEFORE or AFTER the sign ("$-50", "USD -50", "-$50", "-USD 50") + magnitude + unit suffix.
  const prefixRatioWord = "(?:百分之|千分之|万分之|萬分之)";
  const prefixCcy = "(?:US\\$|HK\\$|CN¥|[$¥￥€£]|(?<![A-Za-z])(?:USD|HKD|CNY|RMB|EUR|GBP|JPY)(?=[ \\t]*[+-]?\\d))";
  const numCore = "(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d+))?(?:[eE]([+-]?\\d+))?";
  const trailingMag = "(?:[ \\t]*(百[亿億]|十[亿億]|千[万萬]|百[万萬]|十[万萬]|千(?!分之)|[万萬](?!分之)|[亿億]))?";
  const trailingUnit =
    "(?:[ \\t]*(%|‰|个百分点|個百分點|百分点|百分點|个点|個點|基点|基點|成|折|倍(?!股)|(?<![A-Za-z])[xX](?![A-Za-z])|股(?![价市权息东票本])|份|美元|美金|刀|港元|港币|港幣|港纸|人民币|人民幣|欧元|歐元|英镑|英鎊|日元|日圓|元(?!素)|圓|圆|块|塊|(?<![A-Za-z])(?:US[ \\t]+dollars?|HK[ \\t]+dollars?|dollars?|bucks?|yuan|euros?|pounds?|yen|USD|HKD|CNY|RMB|EUR|GBP|JPY|shares?|percent|pct|bps|basis[ \\t]+points?)(?![A-Za-z])))?";

  const combinedRe = new RegExp(
    `\\((?:(${prefixRatioWord})[ \\t]*)?(?:(${prefixCcy})[ \\t]*)?${numCore}${trailingMag}${trailingUnit}\\)|(?:(${prefixRatioWord})[ \\t]*)?(?:(${prefixCcy})[ \\t]*)?([+-])?(?:(${prefixCcy})[ \\t]*)?${numCore}${trailingMag}${trailingUnit}`,
    "gi",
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
    let tokenConflictReason: string | null = null;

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
      const prefixCcyBeforeSign = match[9];
      const rawSign = match[10] ?? "";
      const prefixCcyAfterSign = match[11];
      const prevChar = start > 0 ? (normText[start - 1] ?? "") : "";
      sign =
        rawSign === "-" && (prefixRatioRaw !== undefined || prefixCcyBeforeSign !== undefined || !/[0-9A-Za-z]/.test(prevChar))
          ? "-"
          : "";
      if (prefixCcyBeforeSign !== undefined && prefixCcyAfterSign !== undefined) {
        const c1 = mapCurrencySymbolOrWord(prefixCcyBeforeSign);
        const c2 = mapCurrencySymbolOrWord(prefixCcyAfterSign);
        if (c1 !== c2) {
          tokenConflictReason = `Conflicting prefix currencies '${prefixCcyBeforeSign}' and '${prefixCcyAfterSign}'`;
        }
      }
      prefixCurrencyRaw = prefixCcyBeforeSign ?? prefixCcyAfterSign;
      intPartRaw = (match[12] ?? "").replaceAll(",", "");
      fracPartRaw = match[13] ?? "";
      expRaw = match[14];
      magRaw = match[15];
      unitRaw = match[16];
    }

    const parsedNum = parseScientificOrPlainDecimal(sign, intPartRaw, fracPartRaw, expRaw);
    if (!parsedNum) continue;

    const prefixCurrency = prefixCurrencyRaw ? mapCurrencySymbolOrWord(prefixCurrencyRaw) : null;
    const suffixCurrency = unitRaw ? mapCurrencySymbolOrWord(unitRaw) : null;
    if (prefixCurrency !== null && suffixCurrency !== null && prefixCurrency !== suffixCurrency) {
      tokenConflictReason ??= `Conflicting currencies '${prefixCurrency}' and '${suffixCurrency}'`;
    }
    const currencyHint = prefixCurrency ?? suffixCurrency;
    const magnitudePower = parseMagnitudePower(magRaw);
    const magnitudeHint = magnitudePower !== null && magRaw ? magRaw : null;

    let unitKind: TokenUnitKind = null;
    let unitHint: string | null = null;
    const unitLower = unitRaw?.toLowerCase() ?? "";
    if (
      prefixRatioRaw === "万分之" ||
      prefixRatioRaw === "萬分之" ||
      unitRaw === "基点" ||
      unitRaw === "基點" ||
      unitLower === "bps" ||
      /^basis[ \t]+points?$/.test(unitLower)
    ) {
      unitKind = "ten_thousandth";
      unitHint = unitRaw ?? prefixRatioRaw ?? null;
    } else if (unitRaw === "‰" || prefixRatioRaw === "千分之") {
      unitKind = "permille";
      unitHint = unitRaw === "‰" ? "‰" : "千分之";
    } else if (unitRaw === "成" || unitRaw === "折") {
      unitKind = "tenth";
      unitHint = unitRaw;
    } else if (
      unitRaw === "%" ||
      prefixRatioRaw === "百分之" ||
      unitRaw === "个百分点" ||
      unitRaw === "個百分點" ||
      unitRaw === "百分点" ||
      unitRaw === "百分點" ||
      unitRaw === "个点" ||
      unitRaw === "個點" ||
      unitLower === "percent" ||
      unitLower === "pct"
    ) {
      unitKind = "percent";
      unitHint = unitRaw ?? prefixRatioRaw ?? "%";
    } else if (unitRaw === "股" || unitRaw === "份" || unitLower === "share" || unitLower === "shares") {
      unitKind = "shares";
      unitHint = unitRaw ?? null;
    } else if (unitRaw === "倍" || unitLower === "x") {
      unitKind = "ratio";
      unitHint = unitRaw ?? null;
    } else if (currencyHint !== null) {
      unitKind = "currency";
      unitHint = unitRaw ?? prefixCurrencyRaw ?? currencyHint;
    } else if (magnitudeHint !== null) {
      unitHint = magnitudeHint;
    }

    if (
      prefixRatioRaw !== undefined &&
      unitKind !== null &&
      unitKind !== "percent" &&
      unitKind !== "permille" &&
      unitKind !== "ten_thousandth"
    ) {
      tokenConflictReason ??= `Conflicting prefix ratio '${prefixRatioRaw}' and unit '${unitHint ?? unitKind}'`;
    }
    if (currencyHint !== null && unitKind !== null && unitKind !== "currency") {
      tokenConflictReason ??= `Conflicting currency '${currencyHint}' and unit '${unitHint ?? unitKind}'`;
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
      magnitudePower,
      unitKind,
      unitHint,
      tokenConflictReason,
    });
  }

  return tokens;
}

const POST_CITATION_MAG_PART =
  "(百[亿億]|十[亿億]|千[万萬]|百[万萬]|十[万萬]|[亿億]|[万萬](?!分之)|千(?!分之)|(?<![A-Za-z])(?:billion|million|thousand|[kKmMbB])(?![A-Za-z]))";
const POST_CITATION_UNIT_PART =
  "(%|‰|个百分点|個百分點|百分点|百分點|个点|個點|基点|基點|成|折|倍(?!股)|(?<![A-Za-z])(?:percent|pct|bps|basis[ \\t]+points?|[xX])(?![A-Za-z])|股(?![价市权息东票本])|份|(?<![A-Za-z])shares?(?![A-Za-z])|US\\$|HK\\$|CN¥|[$¥￥€£]|美元|美金|刀|港元|港币|港幣|港纸|人民币|人民幣|欧元|歐元|英镑|英鎊|日元|日圓|元(?!素)|圓|圆|块|塊|(?<![A-Za-z])(?:US[ \\t]+dollars?|HK[ \\t]+dollars?|dollars?|bucks?|yuan|euros?|pounds?|yen|USD|HKD|CNY|RMB|EUR|GBP|JPY)(?![A-Za-z]))";
const POST_CITATION_MODIFIER_PART =
  "(?:(?:单位|單位|币种|幣種|货币|貨幣|计价|計價|unit|currency)[ \\t]*[:：=]?|多|余|餘|左右|以上|以下|大概|大约|大約|约合|約合|折合|约|約|近|超|超过|超過|以|按|的|(?<![A-Za-z])(?:in|as|of)(?![A-Za-z]))";
const POST_CITATION_OPEN_BRACKET = "(?:->|=>|[(（【「『“\"‘'《<:/：—–\\-·•=→⇒]|\\[(?!fact:|method:))";
const POST_CITATION_CLOSE_BRACKET = "[)）】\\]」』”\"’'》>]";
const POST_CITATION_WRAP_PREFIX = `(?:(?:${POST_CITATION_OPEN_BRACKET}|${POST_CITATION_MODIFIER_PART})[ \\t*_~\`]*){0,6}`;
const POST_CITATION_SUFFIX_RE = new RegExp(
  `^[ \\t*_~\`]*(?:${POST_CITATION_CLOSE_BRACKET}[ \\t*_~\`]*){0,2}${POST_CITATION_WRAP_PREFIX}(?:(?:${POST_CITATION_MAG_PART}(?:[ \\t]*${POST_CITATION_UNIT_PART})?)|${POST_CITATION_UNIT_PART})(?:[ \\t]*${POST_CITATION_CLOSE_BRACKET}){0,3}`,
  "i",
);
// Comma-separated appositive unit (e.g. "100[fact:f1]，港元。" or "100[fact:f1], HKD") —
// requires trailing punctuation/closing-bracket/newline/EOF (not space followed by another token)
// so a new clause like "1.25亿 人民币[fact:f1]，欧元 500 EUR[fact:f2]" is never misread.
const POST_CITATION_COMMA_SUFFIX_RE = new RegExp(
  `^[ \\t*_~\`]*[,，][ \\t*_~\`]*${POST_CITATION_WRAP_PREFIX}(?:(?:${POST_CITATION_MAG_PART}(?:[ \\t]*${POST_CITATION_UNIT_PART})?)|${POST_CITATION_UNIT_PART})(?:[ \\t]*${POST_CITATION_CLOSE_BRACKET}){0,3}(?=[ \\t]*(?:[，。、；：！？,.;:!?)）】\\]」』”"'》>\\r\\n]|$))`,
  "i",
);
const POST_CITATION_NEXTLINE_SUFFIX_RE = new RegExp(
  `^[ \\t]*\\r?\\n[ \\t*_~\`]*${POST_CITATION_WRAP_PREFIX}(?:(?:${POST_CITATION_MAG_PART}(?:[ \\t]*${POST_CITATION_UNIT_PART})?)|${POST_CITATION_UNIT_PART})(?:[ \\t]*${POST_CITATION_CLOSE_BRACKET}){0,3}(?=[ \\t，。、；：！？,.;:!?)）】\\]」』”"'》>\\r\\n]|$)`,
  "i",
);

function parseSinglePostCitationSuffix(normText: string, offset: number): PostCitationSuffix | null {
  const after = normText.slice(offset);
  const m =
    POST_CITATION_SUFFIX_RE.exec(after) ??
    POST_CITATION_COMMA_SUFFIX_RE.exec(after) ??
    POST_CITATION_NEXTLINE_SUFFIX_RE.exec(after);
  if (!m) return null;
  const magRaw = m[1];
  const unitRaw = m[2] ?? m[3];
  const magnitudePower = parseMagnitudePower(magRaw);
  const magnitudeHint = magnitudePower !== null && magRaw ? magRaw : null;
  const currencyHint = unitRaw ? mapCurrencySymbolOrWord(unitRaw) : null;

  let unitKind: TokenUnitKind = null;
  let unitHint: string | null = null;
  const unitLower = unitRaw?.toLowerCase() ?? "";
  if (unitRaw === "基点" || unitRaw === "基點" || unitLower === "bps" || /^basis[ \t]+points?$/.test(unitLower)) {
    unitKind = "ten_thousandth";
    unitHint = unitRaw ?? null;
  } else if (unitRaw === "‰") {
    unitKind = "permille";
    unitHint = unitRaw;
  } else if (unitRaw === "成" || unitRaw === "折") {
    unitKind = "tenth";
    unitHint = unitRaw;
  } else if (
    unitRaw === "%" ||
    unitRaw === "个百分点" ||
    unitRaw === "個百分點" ||
    unitRaw === "百分点" ||
    unitRaw === "百分點" ||
    unitRaw === "个点" ||
    unitRaw === "個點" ||
    unitLower === "percent" ||
    unitLower === "pct"
  ) {
    unitKind = "percent";
    unitHint = unitRaw ?? null;
  } else if (unitRaw === "股" || unitRaw === "份" || unitLower === "share" || unitLower === "shares") {
    unitKind = "shares";
    unitHint = unitRaw ?? null;
  } else if (unitRaw === "倍" || unitLower === "x") {
    unitKind = "ratio";
    unitHint = unitRaw ?? null;
  } else if (currencyHint !== null) {
    unitKind = "currency";
    unitHint = unitRaw ?? currencyHint;
  } else if (magnitudeHint !== null) {
    unitHint = magnitudeHint;
  }

  return {
    raw: m[0].trim(),
    magnitudeHint,
    magnitudePower,
    currencyHint,
    unitKind,
    unitHint,
    conflictReason: null,
    start: offset,
    end: offset + m[0].length,
  };
}

function parsePostCitationSuffix(normText: string, citationEnd: number): PostCitationSuffix | null {
  let acc = parseSinglePostCitationSuffix(normText, citationEnd);
  if (!acc) return null;

  // Chain immediately adjacent modifiers (e.g. `50 [fact:...] USD 人民币` or `50 [fact:...] USD 万`)
  // so conflicting or compound post-citation modifiers cannot hide behind a valid first suffix.
  for (let i = 0; i < 3; i += 1) {
    const next = parseSinglePostCitationSuffix(normText, acc.end);
    if (!next) break;
    let conflictReason: string | null = acc.conflictReason;
    if (acc.currencyHint !== null && next.currencyHint !== null && acc.currencyHint !== next.currencyHint) {
      conflictReason ??= `Conflicting post-citation currencies '${acc.currencyHint}' and '${next.currencyHint}'`;
    }
    if (acc.magnitudePower !== null && next.magnitudePower !== null) {
      conflictReason ??= `Duplicate post-citation magnitude modifier '${next.magnitudeHint}'`;
    }
    if (acc.unitKind !== null && next.unitKind !== null && acc.unitKind !== next.unitKind) {
      conflictReason ??= `Conflicting post-citation units '${acc.unitHint ?? acc.unitKind}' and '${next.unitHint ?? next.unitKind}'`;
    }
    acc = {
      raw: normText.slice(acc.start, next.end).trim(),
      magnitudeHint: acc.magnitudeHint ?? next.magnitudeHint,
      magnitudePower: acc.magnitudePower ?? next.magnitudePower,
      currencyHint: acc.currencyHint ?? next.currencyHint,
      unitKind: acc.unitKind ?? next.unitKind,
      unitHint: acc.unitHint ?? next.unitHint,
      conflictReason,
      start: acc.start,
      end: next.end,
    };
  }
  return acc;
}

function mergePostCitationSuffix(
  token: ParsedNumericToken,
  suffix: PostCitationSuffix | null,
): { readonly token: ParsedNumericToken; readonly conflictReason: string | null } {
  if (!suffix) return { token, conflictReason: null };
  if (suffix.conflictReason !== null) {
    return { token, conflictReason: suffix.conflictReason };
  }
  if (token.currencyHint !== null && suffix.currencyHint !== null && token.currencyHint !== suffix.currencyHint) {
    return {
      token,
      conflictReason: `Conflicting currencies before ('${token.currencyHint}') and after ('${suffix.currencyHint}') citation`,
    };
  }
  if (token.magnitudePower !== null && suffix.magnitudePower !== null) {
    return {
      token,
      conflictReason: `Duplicate magnitude modifier '${suffix.magnitudeHint}' after citation`,
    };
  }
  if (token.unitKind !== null && suffix.unitKind !== null && token.unitKind !== suffix.unitKind) {
    return {
      token,
      conflictReason: `Conflicting units before ('${token.unitHint ?? token.unitKind}') and after ('${suffix.unitHint ?? suffix.unitKind}') citation`,
    };
  }
  return {
    token: {
      ...token,
      currencyHint: token.currencyHint ?? suffix.currencyHint,
      magnitudeHint: token.magnitudeHint ?? suffix.magnitudeHint,
      magnitudePower: token.magnitudePower ?? suffix.magnitudePower,
      unitKind: token.unitKind ?? suffix.unitKind,
      unitHint: token.unitHint ?? suffix.unitHint,
    },
    conflictReason: null,
  };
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

function findAttachedCitationChain(
  normText: string,
  tokenEnd: number,
  citations: readonly CitationMatch[],
): { readonly primary: CitationMatch; readonly chainEnd: number } | null {
  const primary = findAttachedCitation(normText, tokenEnd, citations);
  if (!primary) return null;
  let chainEnd = primary.end;
  for (;;) {
    const after = normText.slice(chainEnd);
    const bridge = /^[ \t*_~`]*(?:[)）][ \t*_~`]*)?(?:[(（][ \t*_~`]*)?/.exec(after);
    const nextStart = chainEnd + (bridge?.[0]?.length ?? 0);
    const nextCitation = citations.find((c) => c.start === nextStart);
    if (!nextCitation) break;
    chainEnd = nextCitation.end;
  }
  return { primary, chainEnd };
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

  // Step 1: Convert sourceValue into the token's display unit (handling % vs ‰ vs ‱/bps vs 成/折 jointly with any magnitude suffix).
  let expectedInUnit = sourceValue;
  let effectivePrecision = sourcePrecision;

  if (token.unitKind === "ten_thousandth") {
    if (sourceDimension.kind === "percent") {
      // 1% = 100 bps = 万分之100
      expectedInUnit = mulDecimal(sourceValue, HUNDRED);
      effectivePrecision = Math.max(sourcePrecision, 2);
    } else if (sourceDimension.kind === "ratio") {
      // 0.005 = 50 bps = 万分之50
      expectedInUnit = mulDecimal(sourceValue, TEN_THOUSAND);
      effectivePrecision = Math.max(sourcePrecision, 2);
    } else {
      return false;
    }
  } else if (token.unitKind === "permille") {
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
  } else if (token.unitKind === "tenth") {
    if (sourceDimension.kind === "percent") {
      const shifted = shiftDecimalByPowerOfTen(sourceValue, -1);
      if (!shifted) return false;
      expectedInUnit = shifted;
      effectivePrecision = Math.max(sourcePrecision, 2);
    } else if (sourceDimension.kind === "ratio") {
      expectedInUnit = mulDecimal(sourceValue, TEN);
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

  // Step 2: Apply magnitude scaling (e.g. "千"/k = 1e3, "万" = 1e4, "百万"/M = 1e6, "亿" = 1e8, B = 1e9) AFTER unit conversion.
  if (token.magnitudePower !== null) {
    const shifted = shiftDecimalByPowerOfTen(expectedInUnit, -token.magnitudePower);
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
        token.unitKind === "ten_thousandth" ||
        token.unitKind === "tenth" ||
        token.magnitudePower !== null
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
      if (
        token.unitKind === "shares" ||
        token.unitKind === "currency" ||
        token.unitKind === "ratio" ||
        token.magnitudePower !== null
      ) {
        return {
          ok: false,
          code: "method_context_mismatch",
          reason: `Percent method constant cannot be used in '${token.unitHint ?? token.currencyHint ?? token.magnitudeHint}' context`,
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
        token.unitKind === "ten_thousandth" ||
        token.unitKind === "tenth" ||
        token.unitKind === "ratio" ||
        token.magnitudePower !== null
      ) {
        return {
          ok: false,
          code: "method_context_mismatch",
          reason: `Currency method constant cannot be used with unit '${token.unitHint ?? token.magnitudeHint}'`,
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
    (token.unitKind === "percent" ||
      token.unitKind === "permille" ||
      token.unitKind === "ten_thousandth" ||
      token.unitKind === "tenth") &&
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
  const stripped = stripInvisibleFormatCharsWithMap(answerText);
  const cleanText = stripped.cleanText;
  const normText = normalizeTextPreservingOffsets(cleanText);

  const exemptions: ProvenanceExemption[] = [];
  const exemptSpans: Span[] = [];

  // 1. Collect citation tags first so digits inside factIds / method URIs are never misread as numbers
  const citations = collectCitations(normText, cleanText);
  for (const citation of citations) {
    addExemption(exemptions, exemptSpans, "citation", citation.raw, citation.start, citation.end);
  }

  // 2. Collect §8-T non-business numeric exemptions with exact standalone boundaries
  collectDateTimeExemptions(normText, cleanText, exemptions, exemptSpans);
  collectTickerExemptions(normText, cleanText, options.knownTickers, exemptions, exemptSpans);
  collectAccountSuffixExemptions(normText, cleanText, options.knownAccountSuffixes, exemptions, exemptSpans);
  collectListOrdinalExemptions(normText, cleanText, exemptions, exemptSpans);

  // 3. Scan all remaining business numeric tokens
  const tokens = scanNumericTokens(normText, cleanText, exemptSpans);
  const checkedNumbers: CheckedNumericClaim[] = [];
  const errors: ProvenanceError[] = [];

  const turnCtx = options.turn;
  const cutoffKnownAt = turnCtx?.knownAt ?? options.maxKnownAt ?? null;
  const strictTurnId = turnCtx === undefined && cutoffKnownAt === null ? (options.turnId ?? null) : null;
  const consumedSuffixSpans: Span[] = [];

  for (const rawToken of tokens) {
    const citationChain = findAttachedCitationChain(normText, rawToken.end, citations);
    const citation = citationChain?.primary ?? null;

    if (!citation || !citationChain) {
      checkedNumbers.push({
        tokenText: rawToken.tokenText,
        claimedValue: rawToken.claimedValue,
        claimedDecimals: rawToken.claimedDecimals,
        unitHint: rawToken.unitHint,
        currencyHint: rawToken.currencyHint,
        magnitudeHint: rawToken.magnitudeHint,
        citationKind: "none",
        citationRef: null,
        valid: false,
        start: rawToken.start,
        end: rawToken.end,
      });
      errors.push({
        code: rawToken.overflow ? "unbound_number" : "missing_citation",
        tokenText: rawToken.tokenText,
        claimedValue: rawToken.claimedValue,
        citation: null,
        start: rawToken.start,
        end: rawToken.end,
        message: rawToken.overflow
          ? `Numeric value '${rawToken.tokenText}' exceeds safe scientific exponent bounds and has no provenance citation`
          : `Numeric value '${rawToken.tokenText}' has no provenance citation`,
      });
      continue;
    }

    const postSuffix = parsePostCitationSuffix(normText, citationChain.chainEnd);
    if (postSuffix) {
      consumedSuffixSpans.push({ start: postSuffix.start, end: postSuffix.end });
    }
    const { token, conflictReason: suffixConflictReason } = mergePostCitationSuffix(rawToken, postSuffix);
    const conflictReason = rawToken.tokenConflictReason ?? suffixConflictReason;
    if (conflictReason !== null) {
      checkedNumbers.push({
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        claimedDecimals: token.claimedDecimals,
        unitHint: token.unitHint,
        currencyHint: token.currencyHint,
        magnitudeHint: token.magnitudeHint,
        citationKind: citation.kind,
        citationRef: citation.ref,
        valid: false,
        start: token.start,
        end: token.end,
      });
      errors.push({
        code: citation.kind === "method" ? "method_context_mismatch" : "unit_mismatch",
        tokenText: token.tokenText,
        claimedValue: token.claimedValue,
        citation: citation.raw,
        start: token.start,
        end: token.end,
        message: `Post-citation modifier mismatch for '${token.tokenText}' citing '${citation.ref}': ${conflictReason}`,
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
  const spelledClaims = scanSpelledNumericClaims(normText, cleanText, [...exemptSpans, ...tokenSpans, ...consumedSuffixSpans]);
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

  const mapSpan = (s: number, e: number) => mapSpanToOriginal(s, e, stripped.origIndices, stripped.origLength);
  return {
    valid: errors.length === 0,
    checkedNumbers: checkedNumbers.map((item) => {
      const mapped = mapSpan(item.start, item.end);
      return { ...item, start: mapped.start, end: mapped.end };
    }),
    exemptions: exemptions.map((item) => {
      const mapped = mapSpan(item.start, item.end);
      return { ...item, start: mapped.start, end: mapped.end };
    }),
    errors: errors.map((item) => {
      const mapped = mapSpan(item.start, item.end);
      return { ...item, start: mapped.start, end: mapped.end };
    }),
  };
}

const SPELLED_CHINESE_UNIT_RE =
  /(?<![\d.零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億])(?:(?:百|千|万|萬)分之[零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億点點]+|[零〇一二两兩三四五六七八九十壹贰貳叁參叄肆伍陆陸柒捌玖拾][零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億]*(?:[点點][零〇一二两兩三四五六七八九壹贰貳叁參叄肆伍陆陸柒捌玖]+)?\s*(?:美元|美金|刀|港元|港币|港幣|港纸|人民币|人民幣|欧元|歐元|日元|日圓|英镑|英鎊|元|圆|圓|块|塊|股|份|成|折|个百分点|個百分點|百分点|百分點|个点|個點|千分点|千分點|万分点|萬分點|%|‰|倍(?!股)))/g;

const SPELLED_CHINESE_MAGNITUDE_RE =
  /(?<![\d.零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億第])(?:[一二两兩三四五六七八九壹贰貳叁參叄肆伍陆陸柒捌玖][十百千万亿拾佰仟萬億][零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億]*|[二三四五六七八九贰貳叁參叄肆伍陆陸柒捌玖][十拾]|[十拾][一二三四五六七八九壹贰貳叁參叄肆伍陆陸柒捌玖])(?!(?:年|月|日|天|周|小时|分钟|秒|倍股|字))/g;

const SPELLED_CHINESE_LEADING_MAGNITUDE_RE =
  /(?<![\d.零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億])[十百千万亿拾佰仟萬億]{1,3}(?:余|餘|多)?\s*(?:美元|美金|刀|港元|港币|港幣|港纸|人民币|人民幣|欧元|歐元|日元|日圓|英镑|英鎊|元|圆|圓|块|塊|股|份|倍(?!股))/g;

const UNICODE_STYLED_NUMERAL_RE =
  /(?:[\u{1D7CE}-\u{1D7FF}]+|[⁰¹²³⁴⁵⁶⁷⁸⁹₀₁₂₃₄₅₆₇₈₉]+|[\u00BC-\u00BE\u2150-\u215E]+|[\u2160-\u2188]+|[\u2460-\u249B\u24EA-\u24FF\u2776-\u2793\u3220-\u3229\u3248-\u324F\u3251-\u325F\u3280-\u3289\u32B1-\u32BF]+|[\u0660-\u0669\u06F0-\u06F9\u0966-\u096F\u09E6-\u09EF\u0A66-\u0A6F\u0AE6-\u0AEF\u0B66-\u0B6F\u0BE6-\u0BEF\u0C66-\u0C6F\u0CE6-\u0CEF\u0D66-\u0D6F\u0E50-\u0E59\u0ED0-\u0ED9\u0F20-\u0F29\u1040-\u1049\u17E0-\u17E9\u1810-\u1819]+)/gu;

const SPELLED_ENGLISH_AMOUNT_RE =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion)(?:[\s-]+(?:and\s+)?(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion))*\s+(?:dollars?|usd|hkd|cny|rmb|yuan|bucks?|percent|shares?|basis\s+points?|bps|times|fold)\b/gi;

const SPELLED_ENGLISH_FRACTION_RE =
  /\b(?:(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?[\s-]+(?:halves|half|thirds?(?!-party\b)|quarters?|fourths?|fifths?|sixths?|sevenths?|eighths?|ninths?|tenths?|hundredths?|thousandths?)|(?:a|an|one)[\s-]+(?:half|third(?!-party\b)|fourth|fifth|sixth|seventh|eighth|ninth|tenth|hundredth|thousandth)|(?:a|an|one)[\s-]+quarter(?=\s+(?:of\s+(?:the|my|your|our|its|total|all|a|an|holdings?|portfolio|assets?|positions?|cash|equity|shares?|value|revenue|profit|income|earnings?|sales?|market|funds?|\d)|higher|lower|more|less|above|below|up|down|percent|%|points?|billion|million|thousand|dollars?|shares?)\b))\b/gi;

const SPELLED_CHINESE_FRACTION_RE =
  /(?<![\d.零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億])[一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億]+分之[零〇一二两兩三四五六七八九十百千万亿壹贰貳叁參叄肆伍陆陸柒捌玖拾佰仟萬億点點]+/g;

// Small ordinal counters after "第" (e.g. "第一份持仓分析报告", "全球AI第一股") are non-monetary prose,
// whereas "第一万美元" / "第一万股" / "第一百元" carry currency or magnitude and stay rejected.
const SAFE_CHINESE_ORDINAL_COUNTER_RE = /^[一二三四五六七八九十][股份]$/;

// Fixed non-numeric Chinese technical/idiom compounds containing numeral+unit characters.
const SAFE_CHINESE_COMPOUND_AFTER_RE = new Map<string, RegExp>([
  ["三元", /^(?:锂|鋰|材料|催化|电池|電池|方程|体系|體系|结构|結構|一次|二次|论|論)/],
  ["二元", /^(?:对立|對立|化|论|論|一次|二次|结构|結構|体系|體系|期权|期權)/],
  ["一元", /^(?:化|论|論|一次|二次|复始|復始)/],
  ["一成", /^不变|^不變/],
]);

function isSafeChineseProseCompound(normText: string, start: number, end: number, matched: string): boolean {
  if (start > 0 && normText[start - 1] === "第" && SAFE_CHINESE_ORDINAL_COUNTER_RE.test(matched)) {
    return true;
  }
  const afterRule = SAFE_CHINESE_COMPOUND_AFTER_RE.get(matched);
  if (afterRule?.test(normText.slice(end, end + 6))) {
    return true;
  }
  if (matched === "三折" && normText.slice(Math.max(0, start - 2), start) === "一波") {
    return true;
  }
  if (matched === "百折" && /^不[挠撓]/.test(normText.slice(end, end + 4))) {
    return true;
  }
  return false;
}

function scanSpelledNumericClaims(
  normText: string,
  rawText: string,
  exemptSpans: readonly Span[],
): Array<{ readonly tokenText: string; readonly start: number; readonly end: number }> {
  const seen: Span[] = [];
  const hits: Array<{ readonly tokenText: string; readonly start: number; readonly end: number }> = [];
  const patterns = [
    SPELLED_CHINESE_UNIT_RE,
    SPELLED_CHINESE_FRACTION_RE,
    SPELLED_CHINESE_MAGNITUDE_RE,
    SPELLED_CHINESE_LEADING_MAGNITUDE_RE,
    UNICODE_STYLED_NUMERAL_RE,
    SPELLED_ENGLISH_AMOUNT_RE,
    SPELLED_ENGLISH_FRACTION_RE,
  ];
  for (const baseRe of patterns) {
    const re = new RegExp(baseRe.source, baseRe.flags);
    for (;;) {
      const m = re.exec(normText);
      if (m === null) break;
      const start = m.index;
      const end = start + m[0].length;
      if (overlapsAny(start, end, exemptSpans) || overlapsAny(start, end, seen)) continue;
      if (isSafeChineseProseCompound(normText, start, end, m[0])) continue;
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
      ...(item.knownAccountSuffixes !== undefined ? { knownAccountSuffixes: item.knownAccountSuffixes } : {}),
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
