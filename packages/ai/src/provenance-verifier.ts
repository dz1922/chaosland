import { compareDecimal, type Decimal, divDecimal, mulDecimal, parseDecimal, roundDecimal } from "@chaosland/kernel";
import { type FactRecord, SessionFactRegistry } from "./fact-registry.js";

export type MethodConstantDeclaration = {
  readonly uri: string; // e.g. "method://lynch/peg_cheap"
  readonly value: Decimal;
  readonly unit?: string;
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
  | "unknown_fact"
  | "cross_session_fact"
  | "value_mismatch"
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
  readonly citationKind: "fact" | "method" | "none";
  readonly citationRef: string | null;
  readonly valid: boolean;
  readonly start: number;
  readonly end: number;
};

export type VerifyProvenanceOptions = {
  readonly sessionId: string;
  readonly knownTickers?: Iterable<string>;
  readonly declaredMethodConstants?: ReadonlyMap<string, MethodConstantDeclaration> | readonly MethodConstantDeclaration[];
};

export type ProvenanceVerificationResult = {
  readonly valid: boolean;
  readonly checkedNumbers: readonly CheckedNumericClaim[];
  readonly exemptions: readonly ProvenanceExemption[];
  readonly errors: readonly ProvenanceError[];
};

export type ProvenanceEvalCase = {
  readonly id: string;
  readonly description: string;
  readonly answerText: string;
  readonly sessionId: string;
  readonly facts: SessionFactRegistry | readonly FactRecord[];
  readonly knownTickers?: readonly string[];
  readonly declaredMethodConstants?: readonly MethodConstantDeclaration[];
  readonly expectedValid: boolean;
  readonly expectedErrorCodes?: readonly ProvenanceErrorCode[];
};

export type ProvenanceEvalCaseOutcome = {
  readonly id: string;
  readonly description: string;
  readonly expectedValid: boolean;
  readonly actualValid: boolean;
  readonly classification: "true_error" | "false_positive" | "false_negative" | "true_valid";
  readonly errorCodes: readonly ProvenanceErrorCode[];
  readonly expectedErrorCodesMatch: boolean;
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

const HUNDRED = "100" as Decimal;
const TEN_THOUSAND = "10000" as Decimal;
const HUNDRED_MILLION = "100000000" as Decimal;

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
      map.set(normalizeMethodUri(k), { ...v, uri: normalizeMethodUri(v.uri) });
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
  get(factId: string): FactRecord | undefined;
} {
  if (facts instanceof SessionFactRegistry) {
    return facts;
  }
  const map = new Map<string, FactRecord>();
  for (const record of facts) {
    map.set(record.factId, record);
  }
  return {
    get: (factId: string) => map.get(factId),
  };
}

function overlapsAny(start: number, end: number, spans: readonly Span[]): boolean {
  for (const span of spans) {
    if (start < span.end && end > span.start) return true;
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

function collectCitations(text: string): CitationMatch[] {
  const matches: CitationMatch[] = [];
  const citationRe = /\[(fact|method):(?:\/\/)?([A-Za-z0-9_./-]+)\]/g;
  for (const match of text.matchAll(citationRe)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const kind = match[1] as "fact" | "method";
    const refPart = match[2] ?? "";
    const ref = kind === "method" ? normalizeMethodUri(refPart) : refPart;
    matches.push({
      kind,
      ref,
      raw,
      start,
      end: start + raw.length,
    });
  }
  return matches;
}

function collectDateTimeExemptions(text: string, exemptions: ProvenanceExemption[], spans: Span[]): void {
  const patterns: RegExp[] = [
    // ISO 8601 instant / datetime
    /\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)\b/g,
    // Standard YYYY-MM-DD or YYYY/MM/DD
    /(?<![\d.])(?:19|20|21)\d{2}[-/](?:0[1-9]|1[0-2])[-/](?:0[1-9]|[12]\d|3[01])(?![\d.])/g,
    // Chinese full / partial dates
    /(?:19|20|21)\d{2}年(?:0?[1-9]|1[0-2])月(?:0?[1-9]|[12]\d|3[01])日/g,
    /(?:19|20|21)\d{2}年(?:0?[1-9]|1[0-2])月/g,
    /(?<![\d.])(?:0?[1-9]|1[0-2])月(?:0?[1-9]|[12]\d|3[01])日/g,
    /(?<![\d.])(?:19|20|21)\d{2}年/g,
    // Standard time HH:MM or HH:MM:SS
    /(?<![\d.])(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?![\d.])/g,
    // MM-DD date (e.g., 12-16, 06-17) not attached to currency/percent/decimals
    /(?<![\d.$¥￥+-])(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?![\d.%万亿倍元股])/g,
    // Fiscal period identifiers (FY2025, 2025FY, 2026Q1, Q1 2026, 2025H1, Q1-Q4)
    /(?<![A-Za-z0-9])(?:FY\s*(?:19|20)\d{2}|(?:19|20)\d{2}\s*(?:FY|Q[1-4]|H[12]|财年)|Q[1-4]\s*(?:19|20)\d{2}|H[12]\s*(?:19|20)\d{2}|Q[1-4])(?![A-Za-z0-9])/g,
  ];

  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index ?? 0;
      const raw = match[0];
      addExemption(exemptions, spans, "datetime", raw, start, start + raw.length);
    }
  }
}

function collectTickerExemptions(
  text: string,
  knownTickers: Iterable<string> | undefined,
  exemptions: ProvenanceExemption[],
  spans: Span[],
): void {
  if (!knownTickers) return;
  const unique = Array.from(new Set(Array.from(knownTickers, (t) => t.trim()).filter((t) => t.length > 0)));
  // Match longer tickers first so e.g. "0700.HK" wins over "0700"
  unique.sort((a, b) => b.length - a.length);

  for (const ticker of unique) {
    if (!/\d/.test(ticker)) continue; // Tickers without digits cannot trigger numeric checks anyway
    const re = new RegExp(`(?<![A-Za-z0-9.])${escapeRegExp(ticker)}(?![A-Za-z0-9.])`, "g");
    for (const match of text.matchAll(re)) {
      const start = match.index ?? 0;
      const raw = match[0];
      addExemption(exemptions, spans, "ticker", raw, start, start + raw.length);
    }
  }
}

function collectListOrdinalExemptions(text: string, exemptions: ProvenanceExemption[], spans: Span[]): void {
  // Line-start ordered list markers: "1. ", "2) ", "(1) ", "（1）", "1、"
  const lineStartRe = /(^|\n)([ \t]*(?:[-*]\s+)?(?:\*\*)?)(\d{1,3})([.)、])(?=\s|$|\*\*)/g;
  for (const match of text.matchAll(lineStartRe)) {
    const base = (match.index ?? 0) + (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const numAndPunct = `${match[3] ?? ""}${match[4] ?? ""}`;
    addExemption(exemptions, spans, "list_ordinal", numAndPunct, base, base + numAndPunct.length);
  }

  const parenListRe = /(^|\n)([ \t]*)([(（]\d{1,3}[)）])(?=\s|$)/g;
  for (const match of text.matchAll(parenListRe)) {
    const base = (match.index ?? 0) + (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const raw = match[3] ?? "";
    addExemption(exemptions, spans, "list_ordinal", raw, base, base + raw.length);
  }

  // Explicit Chinese ordinal phrases: "第 1 条", "第2点", "第 3 步"
  const chineseOrdinalRe = /第\s*\d{1,3}\s*(?:条|点|项|步|名|位|类|页|行|轮|次|章|节|阶段|部分)/g;
  for (const match of text.matchAll(chineseOrdinalRe)) {
    const start = match.index ?? 0;
    const raw = match[0];
    addExemption(exemptions, spans, "list_ordinal", raw, start, start + raw.length);
  }
}

function matchesAtPrecision(exactValue: Decimal, claimedValue: Decimal, maxPrecision: number, claimedDecimals: number): boolean {
  if (compareDecimal(exactValue, claimedValue) === 0) return true;

  // If the text writes MORE decimal places than declared display precision and isn't exact, reject.
  if (claimedDecimals > maxPrecision) {
    return false;
  }

  // Check exact rounding at the displayed scale (and declared precision when trailing zeros were omitted).
  const candidateScales = new Set<number>([claimedDecimals, maxPrecision]);
  for (const scale of candidateScales) {
    if (scale < 0) continue;
    const halfUp = roundDecimal(exactValue, scale, "half-up");
    if (halfUp.ok && compareDecimal(halfUp.value, claimedValue) === 0) return true;
    const halfEven = roundDecimal(exactValue, scale, "half-even");
    if (halfEven.ok && compareDecimal(halfEven.value, claimedValue) === 0) return true;
  }
  return false;
}

function doesClaimMatchSource(
  sourceValue: Decimal,
  sourceUnit: string,
  sourcePrecision: number,
  claimedValue: Decimal,
  claimedDecimals: number,
  unitHint: string | null,
): boolean {
  // Handle Chinese magnitude suffixes ("万" = 1e4, "亿" = 1e8) explicitly
  if (unitHint === "万" || unitHint === "亿") {
    const factor = unitHint === "万" ? TEN_THOUSAND : HUNDRED_MILLION;
    const scaledSource = divDecimal(sourceValue, factor, {
      scale: Math.max(sourcePrecision, claimedDecimals) + 4,
      rounding: "half-even",
    });
    if (!scaledSource.ok) return false;
    return matchesAtPrecision(scaledSource.value, claimedValue, Math.max(sourcePrecision, claimedDecimals), claimedDecimals);
  }

  // Handle percentage vs ratio conversion cleanly:
  // If source is stored as ratio (e.g. 0.125) and answer displays 12.5%, convert source * 100
  if (unitHint === "%" && sourceUnit === "ratio") {
    const asPercent = mulDecimal(sourceValue, HUNDRED);
    return matchesAtPrecision(asPercent, claimedValue, Math.max(sourcePrecision, 2), claimedDecimals);
  }

  // Direct comparison in same scale
  return matchesAtPrecision(sourceValue, claimedValue, sourcePrecision, claimedDecimals);
}

function findAttachedCitation(
  text: string,
  numberEnd: number,
  citations: readonly CitationMatch[],
): { readonly citation: CitationMatch | null; readonly unitHint: string | null } {
  // Extract immediate trailing unit/magnitude marker if any
  const tail = text.slice(numberEnd, numberEnd + 64);
  const unitMatch = /^([ \t]*(?:%|‰|万|亿|倍|[xX]|股|份|元|美元|港元|港币|人民币|USD|CNY|HKD|EUR|GBP|JPY|pts|bp))?/.exec(tail);
  const rawUnit = unitMatch?.[1]?.trim() ?? null;
  const afterUnitOffset = numberEnd + (unitMatch?.[0]?.length ?? 0);

  // Extract normalized unitHint for scaling / percent matching
  let unitHint: string | null = null;
  if (rawUnit === "%") unitHint = "%";
  else if (rawUnit === "万") unitHint = "万";
  else if (rawUnit === "亿") unitHint = "亿";
  else if (rawUnit) unitHint = rawUnit;

  // Allow optional whitespace and optional opening bracket between number/unit and [fact:...] or [method:...]
  // e.g. "15.6倍[fact:f1]", "12.5% [fact:f2]", "$100.00（[fact:f3]）", "1（[method:lynch/peg_cheap]）"
  const afterUnitTail = text.slice(afterUnitOffset);
  const bridgeMatch = /^[ \t]*(?:[（(][ \t]*)?/.exec(afterUnitTail);
  const citationStart = afterUnitOffset + (bridgeMatch?.[0]?.length ?? 0);

  for (const citation of citations) {
    if (citation.start === citationStart) {
      return { citation, unitHint };
    }
  }
  return { citation: null, unitHint };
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

  const exemptions: ProvenanceExemption[] = [];
  const exemptSpans: Span[] = [];

  // 1. Collect citation tags first so digits inside factIds / method URIs are never misread as numbers
  const citations = collectCitations(answerText);
  for (const citation of citations) {
    addExemption(exemptions, exemptSpans, "citation", citation.raw, citation.start, citation.end);
  }

  // 2. Collect §8-T non-business numeric exemptions: standard datetimes, known tickers, list ordinals
  collectDateTimeExemptions(answerText, exemptions, exemptSpans);
  collectTickerExemptions(answerText, options.knownTickers, exemptions, exemptSpans);
  collectListOrdinalExemptions(answerText, exemptions, exemptSpans);

  // 3. Scan all remaining numeric tokens as business numbers
  const checkedNumbers: CheckedNumericClaim[] = [];
  const errors: ProvenanceError[] = [];

  // Match optional sign (only when immediately before digits or currency symbol, not infix after a digit)
  // plus either comma-grouped integer or plain integer, with optional decimal fraction.
  const numberRe = /([+-])?(?:(?:US\$|HK\$|CN¥|[$¥￥])[ \t]*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?/g;

  for (const match of answerText.matchAll(numberRe)) {
    const rawMatch = match[0];
    const matchStart = match.index ?? 0;
    const matchEnd = matchStart + rawMatch.length;

    // Skip if overlapping any exempted span (citation, datetime, known ticker, list ordinal)
    if (overlapsAny(matchStart, matchEnd, exemptSpans)) {
      continue;
    }

    // If preceded by an ASCII letter (e.g. identifier like "V8" or "C4" or "P4"), check carefully:
    // Note: currency codes like "USD100" or "HKD50" are real business numbers; pure codes like "C8" shouldn't exist as business numbers.
    // To stay strict on business numbers, we DO check digits unless exempted by §8-T rules above.
    const rawSign = match[1] ?? "";
    const prevChar = matchStart > 0 ? (answerText[matchStart - 1] ?? "") : "";
    // Only treat leading +/- as sign of the number if not immediately following an alphanumeric digit
    const effectiveSign = rawSign === "-" && !/[0-9A-Za-z]/.test(prevChar) ? "-" : "";

    const intDigits = (match[2] ?? "").replaceAll(",", "");
    const fracDigits = match[3] ?? "";
    const numericStr = fracDigits.length > 0 ? `${effectiveSign}${intDigits}.${fracDigits}` : `${effectiveSign}${intDigits}`;
    const parsed = parseDecimal(numericStr);
    if (!parsed.ok) continue;

    const claimedValue = parsed.value;
    const claimedDecimals = fracDigits.length;

    const { citation, unitHint } = findAttachedCitation(answerText, matchEnd, citations);

    if (!citation) {
      checkedNumbers.push({
        tokenText: rawMatch,
        claimedValue,
        claimedDecimals,
        unitHint,
        citationKind: "none",
        citationRef: null,
        valid: false,
        start: matchStart,
        end: matchEnd,
      });
      errors.push({
        code: "missing_citation",
        tokenText: rawMatch,
        claimedValue,
        citation: null,
        start: matchStart,
        end: matchEnd,
        message: `Numeric value '${rawMatch}' has no provenance citation`,
      });
      continue;
    }

    if (citation.kind === "fact") {
      const record = registry.get(citation.ref);
      if (!record) {
        checkedNumbers.push({
          tokenText: rawMatch,
          claimedValue,
          claimedDecimals,
          unitHint,
          citationKind: "fact",
          citationRef: citation.ref,
          valid: false,
          start: matchStart,
          end: matchEnd,
        });
        errors.push({
          code: "unknown_fact",
          tokenText: rawMatch,
          claimedValue,
          citation: citation.raw,
          start: matchStart,
          end: matchEnd,
          message: `Fact '${citation.ref}' cited for '${rawMatch}' does not exist`,
        });
        continue;
      }

      if (record.sessionId !== options.sessionId) {
        checkedNumbers.push({
          tokenText: rawMatch,
          claimedValue,
          claimedDecimals,
          unitHint,
          citationKind: "fact",
          citationRef: citation.ref,
          valid: false,
          start: matchStart,
          end: matchEnd,
        });
        errors.push({
          code: "cross_session_fact",
          tokenText: rawMatch,
          claimedValue,
          citation: citation.raw,
          expectedValue: record.value,
          precision: record.precision,
          start: matchStart,
          end: matchEnd,
          message: `Fact '${citation.ref}' belongs to session '${record.sessionId}', not current session '${options.sessionId}'`,
        });
        continue;
      }

      const matched = doesClaimMatchSource(record.value, record.unit, record.precision, claimedValue, claimedDecimals, unitHint);

      checkedNumbers.push({
        tokenText: rawMatch,
        claimedValue,
        claimedDecimals,
        unitHint,
        citationKind: "fact",
        citationRef: citation.ref,
        valid: matched,
        start: matchStart,
        end: matchEnd,
      });

      if (!matched) {
        errors.push({
          code: "value_mismatch",
          tokenText: rawMatch,
          claimedValue,
          citation: citation.raw,
          expectedValue: record.value,
          precision: record.precision,
          start: matchStart,
          end: matchEnd,
          message: `Claimed value '${rawMatch}' does not match fact '${citation.ref}' value '${record.value}' within precision ${record.precision}`,
        });
      }
      continue;
    }

    // citation.kind === "method"
    const constantDecl = methodMap.get(citation.ref);
    if (!constantDecl) {
      checkedNumbers.push({
        tokenText: rawMatch,
        claimedValue,
        claimedDecimals,
        unitHint,
        citationKind: "method",
        citationRef: citation.ref,
        valid: false,
        start: matchStart,
        end: matchEnd,
      });
      errors.push({
        code: "undeclared_method_constant",
        tokenText: rawMatch,
        claimedValue,
        citation: citation.raw,
        start: matchStart,
        end: matchEnd,
        message: `Method constant '${citation.ref}' is not declared in extension manifest`,
      });
      continue;
    }

    const matched = doesClaimMatchSource(
      constantDecl.value,
      constantDecl.unit ?? "ratio",
      constantDecl.precision ?? 2,
      claimedValue,
      claimedDecimals,
      unitHint,
    );

    checkedNumbers.push({
      tokenText: rawMatch,
      claimedValue,
      claimedDecimals,
      unitHint,
      citationKind: "method",
      citationRef: citation.ref,
      valid: matched,
      start: matchStart,
      end: matchEnd,
    });

    if (!matched) {
      errors.push({
        code: "method_value_mismatch",
        tokenText: rawMatch,
        claimedValue,
        citation: citation.raw,
        expectedValue: constantDecl.value,
        precision: constantDecl.precision ?? 2,
        start: matchStart,
        end: matchEnd,
        message: `Claimed value '${rawMatch}' does not match declared method constant '${citation.ref}' value '${constantDecl.value}'`,
      });
    }
  }

  return {
    valid: errors.length === 0,
    checkedNumbers,
    exemptions,
    errors,
  };
}

/**
 * Evaluates a regression suite of labeled answers and separates true_error detections from false_positive rejections (V8 / §8-T).
 */
export function evaluateProvenanceSuite(cases: readonly ProvenanceEvalCase[]): ProvenanceEvalSummary {
  const errorsByCode: Record<ProvenanceErrorCode, number> = {
    missing_citation: 0,
    unknown_fact: 0,
    cross_session_fact: 0,
    value_mismatch: 0,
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
      ...(item.knownTickers !== undefined ? { knownTickers: item.knownTickers } : {}),
      ...(item.declaredMethodConstants !== undefined ? { declaredMethodConstants: item.declaredMethodConstants } : {}),
    });

    for (const err of result.errors) {
      errorsByCode[err.code] += 1;
    }

    const errorCodes = result.errors.map((e) => e.code);
    const expectedErrorCodesMatch =
      !item.expectedErrorCodes || item.expectedErrorCodes.every((expected) => errorCodes.includes(expected));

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
