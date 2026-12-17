import type { DatabaseSync } from "node:sqlite";
import {
  asUsd,
  type Currency,
  compareDecimal,
  type Decimal,
  divDecimal,
  type Instant,
  type Money,
  mulDecimal,
  parseCurrency,
  parseInstant,
  type SafeError,
  sumDecimals,
  type Usd,
} from "@chaosland/kernel";
import {
  assertValidTimeZone,
  detectSimpleFractionPriceJump,
  getMarketTimeZone,
  instantToLocalDate,
  isPriceStale,
  isSourceAsOfStale,
  parseCalendarDate,
} from "./calendar.js";
import { LedgerValidationError } from "./repository.js";
import type {
  AccountId,
  AccountSource,
  AliasId,
  CaptureId,
  CorporateActionId,
  CorporateActionKind,
  InstrumentClass,
  InstrumentId,
  Market,
  PartialMissingEntry,
  PriceFetchId,
  PricePointRecord,
  RunId,
  RunState,
  RunTriggerKind,
} from "./types.js";

const USD_CURRENCY = "USD" as Currency;
const ZERO_DECIMAL = "0" as Decimal;
const ONE_DECIMAL = "1" as Decimal;
const DIVISION_SCALE = 18;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

export type ViewMode = "day" | "now";

export type ViewPolicy = {
  readonly staleRule: "market-calendar";
  readonly manualMaxAgeDays: number;
  readonly captureMaxAgeHours: number;
  readonly hidden: readonly AccountId[];
  readonly display: Currency;
  readonly dayTz: string;
};

export type ViewKey = {
  readonly cutoff: Instant;
  readonly knownAt: Instant | null;
  readonly mode?: ViewMode;
  readonly slot?: string | null;
  readonly policy: ViewPolicy;
};

export type ResolvedViewKey = {
  readonly cutoff: Instant;
  readonly knownAt: Instant | null;
  readonly mode: ViewMode;
  readonly slot: string | null;
  readonly viewLocalDate: string;
  readonly policy: ViewPolicy;
};

export type HoldingsAtOptions = {
  /**
   * Lower rank value has higher priority when multiple connectors report a price at the same `asOf`.
   * Connectors absent from this map lose to ranked connectors and break ties by `connectorId ASC`.
   */
  readonly connectorCapabilityRank?: Readonly<Record<number, number>> | ReadonlyMap<number, number>;
};

export type CorporateActionAdjustment = {
  readonly corporateActionId: CorporateActionId;
  readonly effectiveDate: string;
  readonly kind: CorporateActionKind;
  readonly ratioNum: Decimal;
  readonly ratioDen: Decimal;
  readonly label: "按拆股调整";
};

export type ValuationSource = "reported" | "market";

export type PositionValuationDetail =
  | {
      readonly kind: "quoted";
      readonly valuationSource: "market";
      readonly price: PricePointRecord | "cash-par";
      readonly localValue: Money;
      readonly fx: PricePointRecord | "base";
      readonly usd: Usd;
      readonly display: Money | null;
      readonly stale: boolean;
    }
  | {
      readonly kind: "reported";
      readonly valuationSource: "reported";
      readonly localValue: Money;
      readonly asOf: Instant;
      readonly sourceAsOf: Instant;
      readonly fx: PricePointRecord | "base";
      readonly usd: Usd;
      readonly display: Money | null;
      readonly stale: boolean;
    }
  | {
      readonly kind: "unpriced";
      readonly valuationSource: ValuationSource | null;
      readonly why: "no-price" | "no-fx" | "unbound-alias";
    };

export type PositionValuation = {
  readonly accountId: AccountId;
  readonly captureId: CaptureId;
  readonly lineNo: number;
  readonly aliasId: AliasId;
  readonly bucket: string;
  readonly instrumentId: InstrumentId | null;
  readonly instrumentClass: InstrumentClass | null;
  readonly symbol: string | null;
  readonly market: Market | null;
  readonly currency: Currency | null;
  readonly rawQty: Decimal;
  readonly qty: Decimal;
  readonly corporateActionAdjustments: readonly CorporateActionAdjustment[];
  readonly catchUp: boolean;
  readonly captureAsOf: Instant;
  readonly captureRecordedAt: Instant;
  readonly sourceAsOf: Instant | null;
  readonly carriedForwardFromCaptureId: CaptureId | null;
  readonly valuationSource: ValuationSource | null;
  readonly valuation: PositionValuationDetail;
  readonly usd: Usd | null;
  readonly display: Money | null;
};

export type HoldingSummary = {
  readonly instrumentId: InstrumentId | null;
  readonly instrumentClass: InstrumentClass | null;
  readonly symbol: string | null;
  readonly market: Market | null;
  readonly currency: Currency | null;
  readonly name: string | null;
  readonly rawQty: Decimal;
  readonly qty: Decimal;
  readonly usd: Usd | null;
  readonly display: Money | null;
  readonly incomplete: boolean;
  readonly accounts: readonly AccountId[];
  readonly corporateActionAdjustments: readonly CorporateActionAdjustment[];
  readonly lines: readonly PositionValuation[];
};

export type AccountHoldingsStatus = "ok" | "partial" | "carried-forward" | "failed-no-history" | "never-captured";

export type AccountHoldingsSummary = {
  readonly accountId: AccountId;
  readonly label: string;
  readonly source: AccountSource;
  readonly status: AccountHoldingsStatus;
  readonly captureId: CaptureId | null;
  readonly latestAttemptCaptureId: CaptureId | null;
  readonly captureAsOf: Instant | null;
  readonly captureRecordedAt: Instant | null;
  readonly sourceAsOf: Instant | null;
  readonly slot: string | null;
  readonly catchUp: boolean;
  readonly positionCount: number;
  readonly usd: Usd;
  readonly display: Money | null;
  readonly incomplete: boolean;
};

export type Gap =
  | {
      readonly kind: "never-captured";
      readonly accountId: AccountId;
    }
  | {
      readonly kind: "source-failed";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly error: SafeError;
      readonly carriedForwardCaptureId: CaptureId | null;
    }
  | {
      readonly kind: "source-partial";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly bucket: string;
      readonly error: SafeError;
      readonly carriedForwardCaptureId: CaptureId | null;
    }
  | {
      readonly kind: "missed-slot";
      readonly accountId: AccountId;
      readonly slot: string;
      readonly runId: RunId | null;
      readonly reason: "run-missed" | "run-failed" | "capture-failed";
    }
  | {
      readonly kind: "capture-old";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly sourceKind: "manual" | "connector";
      readonly lastAsOf: Instant;
      readonly maxAgeHours: number;
    }
  | {
      readonly kind: "unbound-alias";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly lineNo: number;
      readonly aliasId: AliasId;
    }
  | {
      readonly kind: "source-old";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly lineNo: number;
      readonly instrumentId: InstrumentId | null;
      readonly market: Market;
      readonly captureAsOf: Instant;
      readonly sourceAsOf: Instant | null;
    }
  | {
      readonly kind: "missing-price";
      readonly accountId: AccountId;
      readonly captureId: CaptureId;
      readonly lineNo: number;
      readonly instrumentId: InstrumentId;
    }
  | {
      readonly kind: "stale-price";
      readonly instrumentId: InstrumentId;
      readonly market: Market;
      readonly lastAsOf: Instant;
    }
  | {
      readonly kind: "price-fetch-failed";
      readonly instrumentId: InstrumentId;
      readonly priceFetchId: PriceFetchId;
      readonly at: Instant;
      readonly error: SafeError;
    }
  | {
      readonly kind: "missing-fx";
      readonly currency: Currency;
      readonly instrumentId: InstrumentId | null;
      readonly reason: "position-to-usd" | "cash-to-usd" | "usd-to-display";
    }
  | {
      readonly kind: "suspected-corporate-action";
      readonly instrumentId: InstrumentId;
      readonly previousAsOf: Instant;
      readonly nextAsOf: Instant;
      readonly previousPrice: Money;
      readonly nextPrice: Money;
      readonly suspectedRatio: readonly [number, number];
    };

export type HoldingsTotal = {
  readonly usd: Usd;
  readonly display: Money | null;
  readonly displayFx: PricePointRecord | "base" | null;
  readonly incomplete: boolean;
  readonly hasGaps: boolean;
};

export type HoldingsView = {
  readonly key: ResolvedViewKey;
  readonly accounts: readonly AccountHoldingsSummary[];
  readonly positions: readonly PositionValuation[];
  readonly holdings: readonly HoldingSummary[];
  readonly gaps: readonly Gap[];
  readonly incomplete: boolean;
  readonly total: HoldingsTotal;
};

type AccountRow = {
  readonly id: number;
  readonly source_kind: "connector" | "manual";
  readonly connector_id: number | null;
  readonly external_key: string | null;
  readonly label: string;
  readonly created_at: Instant;
};

type RunRow = {
  readonly id: number;
  readonly schedule_id: string | null;
  readonly slot: string | null;
  readonly attempt: number;
  readonly trigger_kind: RunTriggerKind;
  readonly state: RunState;
  readonly started_at: Instant;
  readonly ended_at: Instant | null;
};

type CaptureRow = {
  readonly id: number;
  readonly account_id: number;
  readonly as_of: Instant;
  readonly recorded_at: Instant;
  readonly slot: string | null;
  readonly source_as_of: Instant | null;
  readonly origin_kind: "run" | "import" | "correction";
  readonly run_id: number | null;
  readonly supersedes: number | null;
  readonly status: "ok" | "partial" | "failed";
  readonly missing_json: string | null;
  readonly error_json: string | null;
};

type FoldedCapture = {
  readonly id: CaptureId;
  readonly accountId: AccountId;
  readonly asOf: Instant;
  readonly recordedAt: Instant;
  readonly effectiveSlot: string | null;
  readonly effectiveRunId: RunId | null;
  readonly sourceAsOf: Instant | null;
  readonly status: "ok" | "partial" | "failed";
  readonly missing: readonly PartialMissingEntry[];
  readonly error: SafeError | null;
};

type PositionLineRow = {
  readonly capture_id: number;
  readonly line_no: number;
  readonly alias_id: number;
  readonly bucket: string;
  readonly qty: Decimal;
  readonly rep_price_amount: Decimal | null;
  readonly rep_price_ccy: Currency | null;
  readonly rep_value_amount: Decimal | null;
  readonly rep_value_ccy: Currency | null;
};

type AliasBindingRow = {
  readonly alias_id: number;
  readonly recorded_at: Instant;
  readonly instrument_id: number | null;
  readonly by_kind: "user" | "connector";
};

type InstrumentRow = {
  readonly id: number;
  readonly class: InstrumentClass;
  readonly symbol: string;
  readonly venue: string;
  readonly market: Market;
  readonly currency: Currency;
  readonly name: string;
};

type CorporateActionRow = {
  readonly id: number;
  readonly instrument_id: number;
  readonly effective_date: string;
  readonly recorded_at: Instant;
  readonly kind: CorporateActionKind;
  readonly ratio_num: Decimal;
  readonly ratio_den: Decimal;
  readonly connector_id: number;
};

type PricePointRow = {
  readonly instrument_id: number;
  readonly as_of: Instant;
  readonly connector_id: number;
  readonly recorded_at: Instant;
  readonly price_amount: Decimal;
  readonly price_ccy: Currency;
};

type PriceFetchRow = {
  readonly id: number;
  readonly connector_id: number;
  readonly at: Instant;
  readonly error_json: string | null;
  readonly wanted_json: string | null;
};

type EffectiveLineItem = {
  readonly accountId: AccountId;
  readonly accountSourceKind: "manual" | "connector";
  readonly lineCapture: FoldedCapture;
  readonly carriedForwardFromCaptureId: CaptureId | null;
  readonly catchUp: boolean;
  readonly line: PositionLineRow;
};

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareCapturesDesc(a: FoldedCapture, b: FoldedCapture): number {
  const asOfDiff = compareStrings(b.asOf, a.asOf);
  if (asOfDiff !== 0) return asOfDiff;
  const recDiff = compareStrings(b.recordedAt, a.recordedAt);
  if (recDiff !== 0) return recDiff;
  return b.id - a.id;
}

function getConnectorRank(connectorId: number, rankConfig: HoldingsAtOptions["connectorCapabilityRank"]): number {
  if (!rankConfig) return Number.POSITIVE_INFINITY;
  if (rankConfig instanceof Map) {
    return rankConfig.get(connectorId) ?? Number.POSITIVE_INFINITY;
  }
  const value = (rankConfig as Readonly<Record<number, number>>)[connectorId];
  return typeof value === "number" && Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function parseSafeErrorJson(json: string | null): SafeError {
  if (!json) return { code: "unknown-error", message: "" };
  try {
    const parsed = JSON.parse(json) as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof parsed === "object" && parsed !== null) {
      return {
        code: typeof parsed.code === "string" ? parsed.code : "unknown-error",
        message: typeof parsed.message === "string" ? parsed.message : "",
      };
    }
  } catch {
    // fall through
  }
  return { code: "unknown-error", message: "" };
}

function parseMissingJson(json: string | null): PartialMissingEntry[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    const entries: PartialMissingEntry[] = [];
    for (const item of parsed) {
      if (typeof item === "object" && item !== null && "bucket" in item && typeof item.bucket === "string") {
        const rawErr = "error" in item ? item.error : null;
        const safeErr: SafeError =
          typeof rawErr === "object" && rawErr !== null && "code" in rawErr && "message" in rawErr
            ? {
                code: typeof rawErr.code === "string" ? rawErr.code : "unknown-error",
                message: typeof rawErr.message === "string" ? rawErr.message : "",
              }
            : { code: "unknown-error", message: "" };
        entries.push({ bucket: item.bucket, error: safeErr });
      }
    }
    return entries.sort((a, b) => compareStrings(a.bucket, b.bucket));
  } catch {
    return [];
  }
}

function parseWantedJson(json: string | null): InstrumentId[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1);
  } catch {
    return [];
  }
}

function validateAndResolveViewKey(viewKey: ViewKey): ResolvedViewKey {
  const cutoffParsed = parseInstant(viewKey.cutoff);
  if (!cutoffParsed.ok) {
    throw new LedgerValidationError(`viewKey.cutoff must be a valid Instant, got '${String(viewKey.cutoff)}'`);
  }

  let knownAt: Instant | null = null;
  if (viewKey.knownAt !== null) {
    const knownAtParsed = parseInstant(viewKey.knownAt);
    if (!knownAtParsed.ok) {
      throw new LedgerValidationError(`viewKey.knownAt must be a valid Instant or null, got '${String(viewKey.knownAt)}'`);
    }
    knownAt = knownAtParsed.value;
  }

  const { policy } = viewKey;
  if (policy.staleRule !== "market-calendar") {
    throw new LedgerValidationError(`viewKey.policy.staleRule must be 'market-calendar', got '${String(policy.staleRule)}'`);
  }
  if (typeof policy.manualMaxAgeDays !== "number" || !Number.isFinite(policy.manualMaxAgeDays) || policy.manualMaxAgeDays < 0) {
    throw new LedgerValidationError(
      `viewKey.policy.manualMaxAgeDays must be a non-negative finite number, got '${String(policy.manualMaxAgeDays)}'`,
    );
  }
  if (
    typeof policy.captureMaxAgeHours !== "number" ||
    !Number.isFinite(policy.captureMaxAgeHours) ||
    policy.captureMaxAgeHours < 0
  ) {
    throw new LedgerValidationError(
      `viewKey.policy.captureMaxAgeHours must be a non-negative finite number, got '${String(policy.captureMaxAgeHours)}'`,
    );
  }
  const displayParsed = parseCurrency(policy.display);
  if (!displayParsed.ok) {
    throw new LedgerValidationError(`viewKey.policy.display must be a valid Currency, got '${String(policy.display)}'`);
  }
  const validDayTz = assertValidTimeZone(policy.dayTz);

  const hiddenNormalized = Array.from(new Set(policy.hidden)).sort((a, b) => a - b);
  for (const id of hiddenNormalized) {
    if (!Number.isInteger(id) || id < 1) {
      throw new LedgerValidationError(`viewKey.policy.hidden must contain positive integer AccountIds, got '${String(id)}'`);
    }
  }

  const cutoffLocalDate = instantToLocalDate(cutoffParsed.value, validDayTz);

  let mode: ViewMode;
  let slot: string | null;
  if (viewKey.mode === "now") {
    if (viewKey.slot != null) {
      throw new LedgerValidationError("viewKey.slot must be null or omitted when viewKey.mode is 'now'");
    }
    mode = "now";
    slot = null;
  } else if (viewKey.mode === "day") {
    mode = "day";
    slot = viewKey.slot ?? cutoffLocalDate;
    parseCalendarDate(slot);
  } else if (viewKey.slot === null) {
    mode = "now";
    slot = null;
  } else if (typeof viewKey.slot === "string") {
    mode = "day";
    slot = viewKey.slot;
    parseCalendarDate(slot);
  } else {
    mode = "day";
    slot = cutoffLocalDate;
  }

  const viewLocalDate = mode === "day" && slot !== null ? slot : cutoffLocalDate;

  return {
    cutoff: cutoffParsed.value,
    knownAt,
    mode,
    slot,
    viewLocalDate,
    policy: {
      staleRule: "market-calendar",
      manualMaxAgeDays: policy.manualMaxAgeDays,
      captureMaxAgeHours: policy.captureMaxAgeHours,
      hidden: hiddenNormalized,
      display: displayParsed.value,
      dayTz: validDayTz,
    },
  };
}

/**
 * Resolves the set of hidden account IDs from append-only `account_flag` as of `knownAt`
 * (or current latest when `knownAt` is `null`). Callers use this helper to snapshot `ViewPolicy.hidden`.
 */
export function resolveHiddenAccountsAt(db: DatabaseSync, knownAt: Instant | null): AccountId[] {
  if (knownAt !== null) {
    const parsed = parseInstant(knownAt);
    if (!parsed.ok) {
      throw new LedgerValidationError(`knownAt must be a valid Instant or null, got '${String(knownAt)}'`);
    }
  }

  const rows = (
    knownAt !== null
      ? db
          .prepare(
            "SELECT account_id, recorded_at, hidden FROM account_flag WHERE recorded_at <= ? ORDER BY account_id ASC, recorded_at DESC",
          )
          .all(knownAt)
      : db.prepare("SELECT account_id, recorded_at, hidden FROM account_flag ORDER BY account_id ASC, recorded_at DESC").all()
  ) as Array<{ account_id: number; recorded_at: string; hidden: number }>;

  const seen = new Set<number>();
  const hidden: AccountId[] = [];
  for (const row of rows) {
    if (seen.has(row.account_id)) continue;
    seen.add(row.account_id);
    if (row.hidden === 1) {
      hidden.push(row.account_id);
    }
  }
  return hidden.sort((a, b) => a - b);
}

function foldAccountCaptures(rawCaptures: readonly CaptureRow[]): FoldedCapture[] {
  const byId = new Map<number, CaptureRow>();
  for (const cap of rawCaptures) {
    byId.set(cap.id, cap);
  }

  const supersededIds = new Set<number>();
  for (const cap of rawCaptures) {
    if (cap.supersedes !== null && byId.has(cap.supersedes)) {
      supersededIds.add(cap.supersedes);
    }
  }

  const folded: FoldedCapture[] = [];
  for (const cap of rawCaptures) {
    if (supersededIds.has(cap.id)) continue;

    // Walk back to the root of the visible supersedes chain to inherit slot and run metadata
    // (correction captures have slot = NULL and run_id = NULL by schema trigger).
    let root = cap;
    const visited = new Set<number>([root.id]);
    while (root.supersedes !== null) {
      const parent = byId.get(root.supersedes);
      if (!parent || visited.has(parent.id)) break;
      visited.add(parent.id);
      root = parent;
    }

    folded.push({
      id: cap.id,
      accountId: cap.account_id,
      asOf: cap.as_of,
      recordedAt: cap.recorded_at,
      effectiveSlot: cap.slot ?? root.slot,
      effectiveRunId: cap.run_id ?? root.run_id,
      sourceAsOf: cap.source_as_of,
      status: cap.status,
      missing: cap.status === "partial" ? parseMissingJson(cap.missing_json) : [],
      error: cap.status === "failed" ? parseSafeErrorJson(cap.error_json) : null,
    });
  }

  return folded.sort(compareCapturesDesc);
}

function applyCorporateActionRatio(qty: Decimal, ratioNum: Decimal, ratioDen: Decimal): Decimal {
  const numerator = mulDecimal(qty, ratioNum);
  const exact = divDecimal(numerator, ratioDen, { scale: DIVISION_SCALE, rounding: "half-even", trapInexact: true });
  if (exact.ok) return exact.value;
  const rounded = divDecimal(numerator, ratioDen, { scale: DIVISION_SCALE, rounding: "half-even", trapInexact: false });
  if (!rounded.ok) {
    throw new LedgerValidationError(`corporate_action ratio division failed: ${rounded.error.message}`);
  }
  return rounded.value;
}

function convertUsdToDisplay(usd: Usd, displayCurrency: Currency, displayFxRate: Decimal | null): Money | null {
  if (displayCurrency === USD_CURRENCY) {
    return { amount: usd, currency: USD_CURRENCY };
  }
  if (displayFxRate === null || compareDecimal(displayFxRate, ZERO_DECIMAL) <= 0) {
    return null;
  }
  const exact = divDecimal(usd, displayFxRate, { scale: DIVISION_SCALE, rounding: "half-even", trapInexact: true });
  if (exact.ok) {
    return { amount: exact.value, currency: displayCurrency };
  }
  const rounded = divDecimal(usd, displayFxRate, { scale: DIVISION_SCALE, rounding: "half-even", trapInexact: false });
  if (!rounded.ok) return null;
  return { amount: rounded.value, currency: displayCurrency };
}

function gapSortKey(gap: Gap): string {
  switch (gap.kind) {
    case "never-captured":
      return `01|${String(gap.accountId).padStart(10, "0")}`;
    case "source-failed":
      return `02|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}`;
    case "source-partial":
      return `03|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${gap.bucket}`;
    case "missed-slot":
      return `04|${String(gap.accountId).padStart(10, "0")}|${gap.slot}|${gap.reason}`;
    case "capture-old":
      return `05|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}`;
    case "unbound-alias":
      return `06|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${String(gap.lineNo).padStart(10, "0")}|${String(gap.aliasId).padStart(10, "0")}`;
    case "source-old":
      return `07|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${String(gap.lineNo).padStart(10, "0")}`;
    case "missing-price":
      return `08|${String(gap.accountId).padStart(10, "0")}|${String(gap.captureId).padStart(10, "0")}|${String(gap.lineNo).padStart(10, "0")}|${String(gap.instrumentId).padStart(10, "0")}`;
    case "stale-price":
      return `09|${String(gap.instrumentId).padStart(10, "0")}|${gap.lastAsOf}`;
    case "price-fetch-failed":
      return `10|${String(gap.instrumentId).padStart(10, "0")}|${String(gap.priceFetchId).padStart(10, "0")}`;
    case "missing-fx":
      return `11|${gap.currency}|${gap.reason}`;
    case "suspected-corporate-action":
      return `12|${String(gap.instrumentId).padStart(10, "0")}|${gap.previousAsOf}|${gap.nextAsOf}`;
  }
}

function makePlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * Pure read-only bitemporal portfolio valuation engine (04 §2, §7, §8 C/J/L/O).
 * Executes only SELECT queries and works identically on both writer and `mode=ro` reader connections.
 */
export function holdingsAt(db: DatabaseSync, viewKey: ViewKey, options?: HoldingsAtOptions): HoldingsView {
  const key = validateAndResolveViewKey(viewKey);
  const { cutoff, knownAt, mode, slot: targetSlot, viewLocalDate, policy } = key;
  const hiddenSet = new Set<AccountId>(policy.hidden);
  const cutoffMs = Date.parse(cutoff);
  const rankConfig = options?.connectorCapabilityRank;

  // 1. Visible accounts created at or before cutoff, excluding policy.hidden
  const rawAccounts = db
    .prepare(
      "SELECT id, source_kind, connector_id, external_key, label, created_at FROM account WHERE created_at <= ? ORDER BY id ASC",
    )
    .all(cutoff) as AccountRow[];
  const visibleAccounts = rawAccounts.filter((acct) => !hiddenSet.has(acct.id));

  // 2. Visible runs (started_at <= knownAt when knownAt is fixed)
  const rawRuns = (
    knownAt !== null
      ? db
          .prepare(
            "SELECT id, schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at FROM run WHERE started_at <= ? ORDER BY id ASC",
          )
          .all(knownAt)
      : db
          .prepare("SELECT id, schedule_id, slot, attempt, trigger_kind, state, started_at, ended_at FROM run ORDER BY id ASC")
          .all()
  ) as RunRow[];

  const runById = new Map<RunId, RunRow>();
  const slotDRuns: RunRow[] = [];
  for (const run of rawRuns) {
    runById.set(run.id, run);
    if (mode === "day" && targetSlot !== null && run.slot === targetSlot && run.trigger_kind !== "manual") {
      slotDRuns.push(run);
    }
  }

  function effectiveRunState(run: RunRow): RunState {
    if (knownAt !== null && run.state !== "missed" && run.ended_at !== null && run.ended_at > knownAt) {
      return "running";
    }
    return run.state;
  }

  // Find latest missed/failed scheduled/catch-up run for targetSlot (if any)
  let latestFailedOrMissedSlotRun: { readonly runId: RunId; readonly reason: "run-missed" | "run-failed" } | null = null;
  if (mode === "day" && targetSlot !== null && slotDRuns.length > 0) {
    const sortedSlotRuns = [...slotDRuns].sort((a, b) => {
      const startDiff = compareStrings(b.started_at, a.started_at);
      if (startDiff !== 0) return startDiff;
      return b.id - a.id;
    });
    for (const run of sortedSlotRuns) {
      const st = effectiveRunState(run);
      if (st === "missed") {
        latestFailedOrMissedSlotRun = { runId: run.id, reason: "run-missed" };
        break;
      }
      if (st === "failed" || st === "abandoned") {
        latestFailedOrMissedSlotRun = { runId: run.id, reason: "run-failed" };
        break;
      }
    }
  }

  // 3. Visible captures for visible accounts
  const capturesByAccount = new Map<AccountId, CaptureRow[]>();
  if (visibleAccounts.length > 0) {
    const acctIds = visibleAccounts.map((a) => a.id);
    const placeholders = makePlaceholders(acctIds.length);
    const sql =
      knownAt !== null
        ? `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
           FROM capture
           WHERE account_id IN (${placeholders}) AND recorded_at <= ?
           ORDER BY id ASC`
        : `SELECT id, account_id, as_of, recorded_at, slot, source_as_of, origin_kind, run_id, supersedes, status, missing_json, error_json
           FROM capture
           WHERE account_id IN (${placeholders})
           ORDER BY id ASC`;
    const rows = (knownAt !== null ? db.prepare(sql).all(...acctIds, knownAt) : db.prepare(sql).all(...acctIds)) as CaptureRow[];

    for (const row of rows) {
      const list = capturesByAccount.get(row.account_id);
      if (list) list.push(row);
      else capturesByAccount.set(row.account_id, [row]);
    }
  }

  // Gaps accumulator + dedup sets
  const gaps: Gap[] = [];
  const emittedStalePrice = new Set<InstrumentId>();
  const emittedPriceFetchFailed = new Set<InstrumentId>();
  const emittedMissingFx = new Set<string>();
  const emittedSuspectedCa = new Set<string>();
  let viewIncomplete = false;

  // 4. Select per-account captures & collect which captureIds need position lines loaded
  type AccountSelection = {
    readonly account: AccountRow;
    readonly accountSource: AccountSource;
    readonly status: AccountHoldingsStatus;
    readonly dataCapture: FoldedCapture | null;
    readonly latestAttemptCapture: FoldedCapture | null;
    readonly catchUp: boolean;
    readonly partialBucketSources: ReadonlyMap<string, FoldedCapture | null>;
    readonly accountIncomplete: boolean;
  };

  const accountSelections: AccountSelection[] = [];
  const captureIdsToLoadLines = new Set<CaptureId>();

  for (const acct of visibleAccounts) {
    const accountSource: AccountSource =
      acct.source_kind === "connector"
        ? {
            kind: "connector",
            connectorId: acct.connector_id as number,
            externalKey: acct.external_key as string,
          }
        : { kind: "manual" };

    const folded = foldAccountCaptures(capturesByAccount.get(acct.id) ?? []);
    let dataCapture: FoldedCapture | null = null;
    let latestAttemptCapture: FoldedCapture | null = null;
    let status: AccountHoldingsStatus = "never-captured";
    let accountIncomplete = false;

    // Eligible captures for fallback and partial bucket history
    let eligibleHistorical: FoldedCapture[];

    if (mode === "day" && targetSlot !== null) {
      const slotDChains = folded.filter((c) => c.effectiveSlot === targetSlot);
      const fallbackPool = folded.filter(
        (c) => (c.effectiveSlot !== null && c.effectiveSlot < targetSlot) || (c.effectiveSlot === null && c.asOf <= cutoff),
      );
      eligibleHistorical = [...slotDChains, ...fallbackPool].sort(compareCapturesDesc);

      const latestSlotD = slotDChains[0] ?? null;
      if (latestSlotD !== null) {
        latestAttemptCapture = latestSlotD;
        if (latestSlotD.status === "ok" || latestSlotD.status === "partial") {
          dataCapture = latestSlotD;
          status = latestSlotD.status;
        } else {
          // Latest slot = D capture failed: never treat as 0; emit source-failed + missed-slot and fall back
          const fallbackValid =
            fallbackPool.find((c) => c.status === "ok" || c.status === "partial") ??
            slotDChains.find((c) => c.status === "ok" || c.status === "partial") ??
            null;
          gaps.push({
            kind: "source-failed",
            accountId: acct.id,
            captureId: latestSlotD.id,
            error: latestSlotD.error ?? { code: "capture-failed", message: "" },
            carriedForwardCaptureId: fallbackValid?.id ?? null,
          });
          gaps.push({
            kind: "missed-slot",
            accountId: acct.id,
            slot: targetSlot,
            runId: latestSlotD.effectiveRunId,
            reason: "capture-failed",
          });
          if (fallbackValid !== null) {
            dataCapture = fallbackValid;
            status = "carried-forward";
          } else {
            status = "failed-no-history";
            accountIncomplete = true;
            viewIncomplete = true;
          }
        }
      } else {
        // No capture for slot = D
        if (acct.source_kind === "connector" && latestFailedOrMissedSlotRun !== null) {
          gaps.push({
            kind: "missed-slot",
            accountId: acct.id,
            slot: targetSlot,
            runId: latestFailedOrMissedSlotRun.runId,
            reason: latestFailedOrMissedSlotRun.reason,
          });
        }

        const latestFallback = fallbackPool[0] ?? null;
        if (latestFallback === null) {
          gaps.push({ kind: "never-captured", accountId: acct.id });
          status = "never-captured";
          accountIncomplete = true;
          viewIncomplete = true;
        } else {
          latestAttemptCapture = latestFallback;
          if (latestFallback.status === "failed") {
            const fallbackValid = fallbackPool.find((c) => c.status === "ok" || c.status === "partial") ?? null;
            gaps.push({
              kind: "source-failed",
              accountId: acct.id,
              captureId: latestFallback.id,
              error: latestFallback.error ?? { code: "capture-failed", message: "" },
              carriedForwardCaptureId: fallbackValid?.id ?? null,
            });
            if (fallbackValid !== null) {
              dataCapture = fallbackValid;
              status = "carried-forward";
            } else {
              status = "failed-no-history";
              accountIncomplete = true;
              viewIncomplete = true;
            }
          } else {
            dataCapture = latestFallback;
            status = latestFallback.status;
          }
        }
      }
    } else {
      // mode === "now": all captures with asOf <= cutoff regardless of slot
      eligibleHistorical = folded.filter((c) => c.asOf <= cutoff);
      const latestNow = eligibleHistorical[0] ?? null;
      if (latestNow === null) {
        gaps.push({ kind: "never-captured", accountId: acct.id });
        status = "never-captured";
        accountIncomplete = true;
        viewIncomplete = true;
      } else {
        latestAttemptCapture = latestNow;
        if (latestNow.status === "failed") {
          const fallbackValid = eligibleHistorical.find((c) => c.status === "ok" || c.status === "partial") ?? null;
          gaps.push({
            kind: "source-failed",
            accountId: acct.id,
            captureId: latestNow.id,
            error: latestNow.error ?? { code: "capture-failed", message: "" },
            carriedForwardCaptureId: fallbackValid?.id ?? null,
          });
          if (fallbackValid !== null) {
            dataCapture = fallbackValid;
            status = "carried-forward";
          } else {
            status = "failed-no-history";
            accountIncomplete = true;
            viewIncomplete = true;
          }
        } else {
          dataCapture = latestNow;
          status = latestNow.status;
        }
      }
    }

    // Check snapshot staleness (capture-old) against the latest usable snapshot (`dataCapture`, 04 §7)
    const ageReferenceCapture = dataCapture;
    if (ageReferenceCapture !== null) {
      const ageMs = cutoffMs - Date.parse(ageReferenceCapture.asOf);
      if (acct.source_kind === "manual") {
        if (ageMs > policy.manualMaxAgeDays * MS_PER_DAY) {
          gaps.push({
            kind: "capture-old",
            accountId: acct.id,
            captureId: ageReferenceCapture.id,
            sourceKind: "manual",
            lastAsOf: ageReferenceCapture.asOf,
            maxAgeHours: policy.manualMaxAgeDays * 24,
          });
        }
      } else if (ageMs > policy.captureMaxAgeHours * MS_PER_HOUR) {
        gaps.push({
          kind: "capture-old",
          accountId: acct.id,
          captureId: ageReferenceCapture.id,
          sourceKind: "connector",
          lastAsOf: ageReferenceCapture.asOf,
          maxAgeHours: policy.captureMaxAgeHours,
        });
      }
    }

    // Resolve partial missing buckets via historical carry-forward
    const partialBucketSources = new Map<string, FoldedCapture | null>();
    if (dataCapture !== null) {
      captureIdsToLoadLines.add(dataCapture.id);
      if (dataCapture.status === "partial") {
        const olderCandidates = eligibleHistorical.filter(
          (c) =>
            c.id !== dataCapture.id && (c.status === "ok" || c.status === "partial") && compareCapturesDesc(dataCapture, c) < 0,
        );
        for (const missingEntry of dataCapture.missing) {
          const donor =
            olderCandidates.find((c) => c.status === "ok" || !c.missing.some((m) => m.bucket === missingEntry.bucket)) ?? null;
          partialBucketSources.set(missingEntry.bucket, donor);
          gaps.push({
            kind: "source-partial",
            accountId: acct.id,
            captureId: dataCapture.id,
            bucket: missingEntry.bucket,
            error: missingEntry.error,
            carriedForwardCaptureId: donor?.id ?? null,
          });
          if (donor !== null) {
            captureIdsToLoadLines.add(donor.id);
          } else {
            accountIncomplete = true;
            viewIncomplete = true;
          }
        }
      }
    }

    const rootRun = dataCapture?.effectiveRunId != null ? (runById.get(dataCapture.effectiveRunId) ?? null) : null;
    const catchUp = rootRun?.trigger_kind === "catch-up";

    accountSelections.push({
      account: acct,
      accountSource,
      status,
      dataCapture,
      latestAttemptCapture,
      catchUp,
      partialBucketSources,
      accountIncomplete,
    });
  }

  // 5. Batch-load position_line rows for all needed captures
  const linesByCapture = new Map<CaptureId, PositionLineRow[]>();
  if (captureIdsToLoadLines.size > 0) {
    const capIds = Array.from(captureIdsToLoadLines).sort((a, b) => a - b);
    const placeholders = makePlaceholders(capIds.length);
    const rows = db
      .prepare(
        `SELECT capture_id, line_no, alias_id, bucket, qty, rep_price_amount, rep_price_ccy, rep_value_amount, rep_value_ccy
         FROM position_line
         WHERE capture_id IN (${placeholders})
         ORDER BY capture_id ASC, line_no ASC`,
      )
      .all(...capIds) as PositionLineRow[];
    for (const row of rows) {
      const list = linesByCapture.get(row.capture_id);
      if (list) list.push(row);
      else linesByCapture.set(row.capture_id, [row]);
    }
  }

  // Build effective lines per account
  const effectiveLinesByAccount = new Map<AccountId, EffectiveLineItem[]>();
  const referencedAliasIds = new Set<AliasId>();

  for (const sel of accountSelections) {
    const items: EffectiveLineItem[] = [];
    if (sel.dataCapture !== null) {
      const missingBuckets = new Set(sel.partialBucketSources.keys());
      const primaryLines = linesByCapture.get(sel.dataCapture.id) ?? [];
      for (const line of primaryLines) {
        if (missingBuckets.has(line.bucket)) continue;
        referencedAliasIds.add(line.alias_id);
        items.push({
          accountId: sel.account.id,
          accountSourceKind: sel.account.source_kind,
          lineCapture: sel.dataCapture,
          carriedForwardFromCaptureId: sel.status === "carried-forward" ? sel.dataCapture.id : null,
          catchUp: sel.catchUp,
          line,
        });
      }

      for (const [bucket, donor] of sel.partialBucketSources) {
        if (!donor) continue;
        const donorLines = (linesByCapture.get(donor.id) ?? []).filter((l) => l.bucket === bucket);
        const donorRootRun = donor.effectiveRunId != null ? (runById.get(donor.effectiveRunId) ?? null) : null;
        for (const line of donorLines) {
          referencedAliasIds.add(line.alias_id);
          items.push({
            accountId: sel.account.id,
            accountSourceKind: sel.account.source_kind,
            lineCapture: donor,
            carriedForwardFromCaptureId: donor.id,
            catchUp: donorRootRun?.trigger_kind === "catch-up",
            line,
          });
        }
      }
    }

    items.sort((a, b) => {
      if (a.lineCapture.id !== b.lineCapture.id) return a.lineCapture.id - b.lineCapture.id;
      return a.line.line_no - b.line.line_no;
    });
    effectiveLinesByAccount.set(sel.account.id, items);
  }

  // 6. Batch-resolve alias_binding (user binding always wins over connector binding, bitemporal)
  const resolvedAliasToInstrument = new Map<AliasId, InstrumentId | null>();
  if (referencedAliasIds.size > 0) {
    const aliasIds = Array.from(referencedAliasIds).sort((a, b) => a - b);
    const placeholders = makePlaceholders(aliasIds.length);
    const sql =
      knownAt !== null
        ? `SELECT alias_id, recorded_at, instrument_id, by_kind
           FROM alias_binding
           WHERE alias_id IN (${placeholders}) AND recorded_at <= ?
           ORDER BY alias_id ASC, recorded_at DESC`
        : `SELECT alias_id, recorded_at, instrument_id, by_kind
           FROM alias_binding
           WHERE alias_id IN (${placeholders})
           ORDER BY alias_id ASC, recorded_at DESC`;
    const rows = (
      knownAt !== null ? db.prepare(sql).all(...aliasIds, knownAt) : db.prepare(sql).all(...aliasIds)
    ) as AliasBindingRow[];

    const latestUser = new Map<AliasId, InstrumentId | null>();
    const latestConnector = new Map<AliasId, InstrumentId | null>();
    for (const row of rows) {
      if (row.by_kind === "user") {
        if (!latestUser.has(row.alias_id)) {
          latestUser.set(row.alias_id, row.instrument_id);
        }
      } else if (!latestConnector.has(row.alias_id)) {
        latestConnector.set(row.alias_id, row.instrument_id);
      }
    }

    for (const aliasId of aliasIds) {
      if (latestUser.has(aliasId)) {
        resolvedAliasToInstrument.set(aliasId, latestUser.get(aliasId) ?? null);
      } else if (latestConnector.has(aliasId)) {
        resolvedAliasToInstrument.set(aliasId, latestConnector.get(aliasId) ?? null);
      } else {
        resolvedAliasToInstrument.set(aliasId, null);
      }
    }
  }

  // 7. Batch-load instruments (all bound held instruments + all cash instruments for FX)
  const heldInstrumentIds = new Set<InstrumentId>();
  for (const instId of resolvedAliasToInstrument.values()) {
    if (instId !== null) heldInstrumentIds.add(instId);
  }

  const instrumentById = new Map<InstrumentId, InstrumentRow>();
  const cashInstrumentByCurrency = new Map<Currency, InstrumentRow>();

  const cashRows = db
    .prepare("SELECT id, class, symbol, venue, market, currency, name FROM instrument WHERE class = 'cash' ORDER BY id ASC")
    .all() as InstrumentRow[];
  for (const row of cashRows) {
    instrumentById.set(row.id, row);
    const existing = cashInstrumentByCurrency.get(row.currency);
    if (!existing || (row.symbol === row.currency && existing.symbol !== row.currency)) {
      cashInstrumentByCurrency.set(row.currency, row);
    }
  }

  const missingInstIds = Array.from(heldInstrumentIds)
    .filter((id) => !instrumentById.has(id))
    .sort((a, b) => a - b);
  if (missingInstIds.length > 0) {
    const placeholders = makePlaceholders(missingInstIds.length);
    const rows = db
      .prepare(`SELECT id, class, symbol, venue, market, currency, name FROM instrument WHERE id IN (${placeholders})`)
      .all(...missingInstIds) as InstrumentRow[];
    for (const row of rows) {
      instrumentById.set(row.id, row);
    }
  }

  // 8. Batch-load price_point for all relevant instruments (held + cash instruments)
  const priceInstrumentIds = new Set<InstrumentId>(heldInstrumentIds);
  for (const cashInst of cashInstrumentByCurrency.values()) {
    priceInstrumentIds.add(cashInst.id);
  }

  const rawPricesByInstrument = new Map<InstrumentId, PricePointRow[]>();
  if (priceInstrumentIds.size > 0) {
    const ids = Array.from(priceInstrumentIds).sort((a, b) => a - b);
    const placeholders = makePlaceholders(ids.length);
    const sql =
      knownAt !== null
        ? `SELECT instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy
           FROM price_point
           WHERE instrument_id IN (${placeholders}) AND as_of <= ? AND recorded_at <= ?
           ORDER BY instrument_id ASC, as_of ASC, connector_id ASC, recorded_at DESC`
        : `SELECT instrument_id, as_of, connector_id, recorded_at, price_amount, price_ccy
           FROM price_point
           WHERE instrument_id IN (${placeholders}) AND as_of <= ?
           ORDER BY instrument_id ASC, as_of ASC, connector_id ASC, recorded_at DESC`;
    const rows = (
      knownAt !== null ? db.prepare(sql).all(...ids, cutoff, knownAt) : db.prepare(sql).all(...ids, cutoff)
    ) as PricePointRow[];
    for (const row of rows) {
      const list = rawPricesByInstrument.get(row.instrument_id);
      if (list) list.push(row);
      else rawPricesByInstrument.set(row.instrument_id, [row]);
    }
  }

  // Collapse price_point series per instrument:
  // 1) For identical (as_of, connector_id), take latest recorded_at <= knownAt.
  // 2) For identical as_of across connectors, pick lowest connectorCapabilityRank, breaking ties by connector_id ASC.
  const collapsedSeriesCache = new Map<InstrumentId, PricePointRecord[]>();

  function getCollapsedPriceSeries(instrumentId: InstrumentId): PricePointRecord[] {
    const cached = collapsedSeriesCache.get(instrumentId);
    if (cached) return cached;

    const raw = rawPricesByInstrument.get(instrumentId) ?? [];
    const byAsOfConnector = new Map<string, PricePointRow>();
    for (const row of raw) {
      const keyStr = `${row.as_of}|${row.connector_id}`;
      const prev = byAsOfConnector.get(keyStr);
      if (!prev || row.recorded_at > prev.recorded_at) {
        byAsOfConnector.set(keyStr, row);
      }
    }

    const bestByAsOf = new Map<Instant, PricePointRow>();
    for (const row of byAsOfConnector.values()) {
      const prev = bestByAsOf.get(row.as_of);
      if (!prev) {
        bestByAsOf.set(row.as_of, row);
        continue;
      }
      const rowRank = getConnectorRank(row.connector_id, rankConfig);
      const prevRank = getConnectorRank(prev.connector_id, rankConfig);
      if (rowRank < prevRank || (rowRank === prevRank && row.connector_id < prev.connector_id)) {
        bestByAsOf.set(row.as_of, row);
      }
    }

    const series: PricePointRecord[] = Array.from(bestByAsOf.values())
      .sort((a, b) => compareStrings(a.as_of, b.as_of))
      .map((row) => ({
        instrumentId: row.instrument_id,
        asOf: row.as_of,
        connectorId: row.connector_id,
        recordedAt: row.recorded_at,
        price: { amount: row.price_amount, currency: row.price_ccy },
      }));
    collapsedSeriesCache.set(instrumentId, series);
    return series;
  }

  function selectLatestMarketPrice(instrumentId: InstrumentId): PricePointRecord | null {
    const series = getCollapsedPriceSeries(instrumentId);
    return series.length > 0 ? (series[series.length - 1] ?? null) : null;
  }

  // 9. Batch-load failed price_fetch rows (at <= cutoff AND at <= knownAt)
  const failedFetchesByInstrument = new Map<
    InstrumentId,
    Array<{ readonly id: PriceFetchId; readonly at: Instant; readonly error: SafeError }>
  >();
  {
    const sql =
      knownAt !== null
        ? "SELECT id, connector_id, at, error_json, wanted_json FROM price_fetch WHERE status = 'failed' AND at <= ? AND at <= ? ORDER BY at DESC, id DESC"
        : "SELECT id, connector_id, at, error_json, wanted_json FROM price_fetch WHERE status = 'failed' AND at <= ? ORDER BY at DESC, id DESC";
    const rows = (knownAt !== null ? db.prepare(sql).all(cutoff, knownAt) : db.prepare(sql).all(cutoff)) as PriceFetchRow[];

    for (const row of rows) {
      const wanted = parseWantedJson(row.wanted_json);
      if (wanted.length === 0) continue;
      const error = parseSafeErrorJson(row.error_json);
      for (const instId of wanted) {
        const list = failedFetchesByInstrument.get(instId);
        const item = { id: row.id, at: row.at, error };
        if (list) list.push(item);
        else failedFetchesByInstrument.set(instId, [item]);
      }
    }
  }

  function checkPriceFetchFailure(instrumentId: InstrumentId, latestPriceAsOf: Instant | null): void {
    if (emittedPriceFetchFailed.has(instrumentId)) return;
    const failures = failedFetchesByInstrument.get(instrumentId);
    if (!failures || failures.length === 0) return;
    const relevant = failures.find((f) => latestPriceAsOf === null || f.at > latestPriceAsOf);
    if (!relevant) return;
    emittedPriceFetchFailed.add(instrumentId);
    gaps.push({
      kind: "price-fetch-failed",
      instrumentId,
      priceFetchId: relevant.id,
      at: relevant.at,
      error: relevant.error,
    });
  }

  function recordStalePrice(instrument: InstrumentRow, lastAsOf: Instant): void {
    if (emittedStalePrice.has(instrument.id)) return;
    emittedStalePrice.add(instrument.id);
    gaps.push({
      kind: "stale-price",
      instrumentId: instrument.id,
      market: instrument.market,
      lastAsOf,
    });
  }

  function recordMissingFx(
    currency: Currency,
    instrumentId: InstrumentId | null,
    reason: "position-to-usd" | "cash-to-usd" | "usd-to-display",
  ): void {
    viewIncomplete = true;
    const dedupKey = `${currency}|${reason}`;
    if (emittedMissingFx.has(dedupKey)) return;
    emittedMissingFx.add(dedupKey);
    gaps.push({
      kind: "missing-fx",
      currency,
      instrumentId,
      reason,
    });
  }

  type ResolvedFx =
    | { readonly ok: true; readonly rate: Decimal; readonly fx: PricePointRecord | "base"; readonly stale: boolean }
    | { readonly ok: false };

  function resolveFxToUsd(currency: Currency, reason: "position-to-usd" | "cash-to-usd" | "usd-to-display"): ResolvedFx {
    if (currency === USD_CURRENCY) {
      return { ok: true, rate: ONE_DECIMAL, fx: "base", stale: false };
    }
    const cashInst = cashInstrumentByCurrency.get(currency) ?? null;
    if (!cashInst) {
      recordMissingFx(currency, null, reason);
      return { ok: false };
    }
    const fxPoint = selectLatestMarketPrice(cashInst.id);
    checkPriceFetchFailure(cashInst.id, fxPoint?.asOf ?? null);
    if (!fxPoint || compareDecimal(fxPoint.price.amount, ZERO_DECIMAL) <= 0) {
      recordMissingFx(currency, cashInst.id, reason);
      return { ok: false };
    }
    const stale = isPriceStale(cashInst.market, fxPoint.asOf, cutoff);
    if (stale) {
      recordStalePrice(cashInst, fxPoint.asOf);
    }
    return { ok: true, rate: fxPoint.price.amount, fx: fxPoint, stale };
  }

  // Resolve display currency FX up front
  const displayFxResolved =
    policy.display === USD_CURRENCY
      ? ({ ok: true, rate: ONE_DECIMAL, fx: "base", stale: false } as const)
      : resolveFxToUsd(policy.display, "usd-to-display");
  const displayFxRate: Decimal | null = displayFxResolved.ok ? displayFxResolved.rate : null;
  const displayFxRecord: PricePointRecord | "base" | null = displayFxResolved.ok ? displayFxResolved.fx : null;

  // 10. Batch-load corporate_action rows for held instruments (recorded_at <= knownAt)
  const corporateActionsByInstrument = new Map<InstrumentId, CorporateActionRow[]>();
  if (heldInstrumentIds.size > 0) {
    const ids = Array.from(heldInstrumentIds).sort((a, b) => a - b);
    const placeholders = makePlaceholders(ids.length);
    const sql =
      knownAt !== null
        ? `SELECT id, instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id
           FROM corporate_action
           WHERE instrument_id IN (${placeholders}) AND recorded_at <= ?
           ORDER BY instrument_id ASC, effective_date ASC, id ASC`
        : `SELECT id, instrument_id, effective_date, recorded_at, kind, ratio_num, ratio_den, connector_id
           FROM corporate_action
           WHERE instrument_id IN (${placeholders})
           ORDER BY instrument_id ASC, effective_date ASC, id ASC`;
    const rows = (knownAt !== null ? db.prepare(sql).all(...ids, knownAt) : db.prepare(sql).all(...ids)) as CorporateActionRow[];

    // Collapse restatements per (instrument_id, effective_date, kind, connector_id) -> latest recorded_at,
    // then deduplicate across connectors for (instrument_id, effective_date, kind) by capability rank.
    const groupedByInst = new Map<InstrumentId, CorporateActionRow[]>();
    for (const row of rows) {
      const list = groupedByInst.get(row.instrument_id);
      if (list) list.push(row);
      else groupedByInst.set(row.instrument_id, [row]);
    }

    for (const [instId, instRows] of groupedByInst) {
      const byEventConnector = new Map<string, CorporateActionRow>();
      for (const row of instRows) {
        const k = `${row.effective_date}|${row.kind}|${row.connector_id}`;
        const prev = byEventConnector.get(k);
        if (!prev || row.recorded_at > prev.recorded_at || (row.recorded_at === prev.recorded_at && row.id > prev.id)) {
          byEventConnector.set(k, row);
        }
      }

      const bestByEvent = new Map<string, CorporateActionRow>();
      for (const row of byEventConnector.values()) {
        const k = `${row.effective_date}|${row.kind}`;
        const prev = bestByEvent.get(k);
        if (!prev) {
          bestByEvent.set(k, row);
          continue;
        }
        const rowRank = getConnectorRank(row.connector_id, rankConfig);
        const prevRank = getConnectorRank(prev.connector_id, rankConfig);
        if (rowRank < prevRank || (rowRank === prevRank && row.connector_id < prev.connector_id)) {
          bestByEvent.set(k, row);
        }
      }

      const sorted = Array.from(bestByEvent.values()).sort((a, b) => {
        const dateDiff = compareStrings(a.effective_date, b.effective_date);
        if (dateDiff !== 0) return dateDiff;
        return a.id - b.id;
      });
      corporateActionsByInstrument.set(instId, sorted);
    }
  }

  // 11. Check suspected corporate actions (simple-fraction jump between consecutive unadjusted price points without matching corporate_action)
  for (const instId of Array.from(heldInstrumentIds).sort((a, b) => a - b)) {
    const inst = instrumentById.get(instId);
    if (!inst || inst.class === "cash") continue;

    const series = getCollapsedPriceSeries(instId);
    if (series.length < 2) continue;

    const actions = corporateActionsByInstrument.get(instId) ?? [];
    const marketTz = getMarketTimeZone(inst.market);

    for (let i = 1; i < series.length; i += 1) {
      const prev = series[i - 1];
      const next = series[i];
      if (!prev || !next) continue;

      const jump = detectSimpleFractionPriceJump(prev.price.amount, next.price.amount);
      if (!jump) continue;

      const prevDate = instantToLocalDate(prev.asOf, marketTz);
      const nextDate = instantToLocalDate(next.asOf, marketTz);

      const hasMatchingAction = actions.some((ca) =>
        prevDate === nextDate ? ca.effective_date === nextDate : ca.effective_date > prevDate && ca.effective_date <= nextDate,
      );
      if (hasMatchingAction) continue;

      const dedupKey = `${instId}|${prev.asOf}|${next.asOf}`;
      if (emittedSuspectedCa.has(dedupKey)) continue;
      emittedSuspectedCa.add(dedupKey);

      gaps.push({
        kind: "suspected-corporate-action",
        instrumentId: instId,
        previousAsOf: prev.asOf,
        nextAsOf: next.asOf,
        previousPrice: prev.price,
        nextPrice: next.price,
        suspectedRatio: jump.ratio,
      });
    }
  }

  // 12. Value every effective position line and build account summaries
  const allPositions: PositionValuation[] = [];
  const accountSummaries: AccountHoldingsSummary[] = [];

  for (const sel of accountSelections) {
    const items = effectiveLinesByAccount.get(sel.account.id) ?? [];
    const accountUsdAmounts: Decimal[] = [];
    let accountIncomplete = sel.accountIncomplete;

    for (const item of items) {
      const { line, lineCapture, carriedForwardFromCaptureId, catchUp } = item;
      const instrumentId = resolvedAliasToInstrument.get(line.alias_id) ?? null;
      const instrument = instrumentId !== null ? (instrumentById.get(instrumentId) ?? null) : null;
      const captureLocalDate = instantToLocalDate(lineCapture.asOf, policy.dayTz);

      const rawQty = line.qty;
      let adjustedQty = rawQty;
      const adjustments: CorporateActionAdjustment[] = [];

      // Unbound alias
      if (instrument === null) {
        gaps.push({
          kind: "unbound-alias",
          accountId: sel.account.id,
          captureId: lineCapture.id,
          lineNo: line.line_no,
          aliasId: line.alias_id,
        });

        // Can only be valued if same-day reported price/value is present with fresh sourceAsOf and FX
        let valuation: PositionValuationDetail = {
          kind: "unpriced",
          valuationSource: null,
          why: "unbound-alias",
        };
        let posUsd: Usd | null = null;
        let posDisplay: Money | null = null;
        let valuationSource: ValuationSource | null = null;

        const hasReported = line.rep_value_amount !== null || line.rep_price_amount !== null;
        if (captureLocalDate === viewLocalDate && hasReported) {
          if (lineCapture.sourceAsOf === null || isSourceAsOfStale("OTHER", lineCapture.sourceAsOf, lineCapture.asOf)) {
            gaps.push({
              kind: "source-old",
              accountId: sel.account.id,
              captureId: lineCapture.id,
              lineNo: line.line_no,
              instrumentId: null,
              market: "OTHER",
              captureAsOf: lineCapture.asOf,
              sourceAsOf: lineCapture.sourceAsOf,
            });
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            const localValue: Money =
              line.rep_value_amount !== null && line.rep_value_ccy !== null
                ? { amount: line.rep_value_amount, currency: line.rep_value_ccy }
                : {
                    amount: mulDecimal(rawQty, line.rep_price_amount as Decimal),
                    currency: line.rep_price_ccy as Currency,
                  };
            const fx = resolveFxToUsd(localValue.currency, "position-to-usd");
            if (!fx.ok) {
              valuation = { kind: "unpriced", valuationSource: "reported", why: "no-fx" };
              accountIncomplete = true;
              viewIncomplete = true;
            } else {
              posUsd = asUsd(mulDecimal(localValue.amount, fx.rate));
              posDisplay = convertUsdToDisplay(posUsd, policy.display, displayFxRate);
              if (policy.display !== USD_CURRENCY && posDisplay === null) {
                accountIncomplete = true;
                viewIncomplete = true;
              }
              valuationSource = "reported";
              valuation = {
                kind: "reported",
                valuationSource: "reported",
                localValue,
                asOf: lineCapture.asOf,
                sourceAsOf: lineCapture.sourceAsOf,
                fx: fx.fx,
                usd: posUsd,
                display: posDisplay,
                stale: fx.stale,
              };
              accountUsdAmounts.push(posUsd);
            }
          }
        } else {
          accountIncomplete = true;
          viewIncomplete = true;
        }

        allPositions.push({
          accountId: sel.account.id,
          captureId: lineCapture.id,
          lineNo: line.line_no,
          aliasId: line.alias_id,
          bucket: line.bucket,
          instrumentId: null,
          instrumentClass: null,
          symbol: null,
          market: null,
          currency: null,
          rawQty,
          qty: adjustedQty,
          corporateActionAdjustments: adjustments,
          catchUp,
          captureAsOf: lineCapture.asOf,
          captureRecordedAt: lineCapture.recordedAt,
          sourceAsOf: lineCapture.sourceAsOf,
          carriedForwardFromCaptureId,
          valuationSource,
          valuation,
          usd: posUsd,
          display: posDisplay,
        });
        continue;
      }

      // Apply corporate actions for manual/screenshot accounts (effective_date > captureLocalDate && <= viewLocalDate)
      if (item.accountSourceKind === "manual") {
        const actions = corporateActionsByInstrument.get(instrument.id) ?? [];
        for (const ca of actions) {
          if (ca.effective_date > captureLocalDate && ca.effective_date <= viewLocalDate) {
            adjustedQty = applyCorporateActionRatio(adjustedQty, ca.ratio_num, ca.ratio_den);
            adjustments.push({
              corporateActionId: ca.id,
              effectiveDate: ca.effective_date,
              kind: ca.kind,
              ratioNum: ca.ratio_num,
              ratioDen: ca.ratio_den,
              label: "按拆股调整",
            });
          }
        }
      }

      let valuation: PositionValuationDetail;
      let posUsd: Usd | null = null;
      let posDisplay: Money | null = null;
      let valuationSource: ValuationSource | null = null;

      if (instrument.class === "cash") {
        // Cash instrument valuation: USD cash = 1 USD; non-USD cash priced via its cash price_point in USD
        if (instrument.currency === USD_CURRENCY) {
          posUsd = asUsd(adjustedQty);
          posDisplay = convertUsdToDisplay(posUsd, policy.display, displayFxRate);
          if (policy.display !== USD_CURRENCY && posDisplay === null) {
            accountIncomplete = true;
            viewIncomplete = true;
          }
          valuationSource = "market";
          valuation = {
            kind: "quoted",
            valuationSource: "market",
            price: "cash-par",
            localValue: { amount: adjustedQty, currency: USD_CURRENCY },
            fx: "base",
            usd: posUsd,
            display: posDisplay,
            stale: false,
          };
          accountUsdAmounts.push(posUsd);
        } else {
          const cashPrice = selectLatestMarketPrice(instrument.id);
          checkPriceFetchFailure(instrument.id, cashPrice?.asOf ?? null);
          if (!cashPrice || compareDecimal(cashPrice.price.amount, ZERO_DECIMAL) <= 0) {
            recordMissingFx(instrument.currency, instrument.id, "cash-to-usd");
            valuationSource = "market";
            valuation = { kind: "unpriced", valuationSource: "market", why: "no-fx" };
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            const stale = isPriceStale(instrument.market, cashPrice.asOf, cutoff);
            if (stale) {
              recordStalePrice(instrument, cashPrice.asOf);
            }
            posUsd = asUsd(mulDecimal(adjustedQty, cashPrice.price.amount));
            posDisplay = convertUsdToDisplay(posUsd, policy.display, displayFxRate);
            if (policy.display !== USD_CURRENCY && posDisplay === null) {
              accountIncomplete = true;
              viewIncomplete = true;
            }
            valuationSource = "market";
            valuation = {
              kind: "quoted",
              valuationSource: "market",
              price: cashPrice,
              localValue: { amount: adjustedQty, currency: instrument.currency },
              fx: cashPrice,
              usd: posUsd,
              display: posDisplay,
              stale,
            };
            accountUsdAmounts.push(posUsd);
          }
        }
      } else {
        // Non-cash instrument valuation
        const hasReported = line.rep_value_amount !== null || line.rep_price_amount !== null;
        let useReported = false;

        if (captureLocalDate === viewLocalDate && hasReported) {
          if (lineCapture.sourceAsOf === null || isSourceAsOfStale(instrument.market, lineCapture.sourceAsOf, lineCapture.asOf)) {
            // §8-L: missing or stale sourceAsOf -> emit source-old and fall back to market price
            gaps.push({
              kind: "source-old",
              accountId: sel.account.id,
              captureId: lineCapture.id,
              lineNo: line.line_no,
              instrumentId: instrument.id,
              market: instrument.market,
              captureAsOf: lineCapture.asOf,
              sourceAsOf: lineCapture.sourceAsOf,
            });
          } else {
            useReported = true;
          }
        }

        if (useReported) {
          const localValue: Money =
            line.rep_value_amount !== null && line.rep_value_ccy !== null
              ? { amount: line.rep_value_amount, currency: line.rep_value_ccy }
              : {
                  amount: mulDecimal(adjustedQty, line.rep_price_amount as Decimal),
                  currency: line.rep_price_ccy as Currency,
                };
          const fx = resolveFxToUsd(localValue.currency, "position-to-usd");
          if (!fx.ok) {
            valuationSource = "reported";
            valuation = { kind: "unpriced", valuationSource: "reported", why: "no-fx" };
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            posUsd = asUsd(mulDecimal(localValue.amount, fx.rate));
            posDisplay = convertUsdToDisplay(posUsd, policy.display, displayFxRate);
            if (policy.display !== USD_CURRENCY && posDisplay === null) {
              accountIncomplete = true;
              viewIncomplete = true;
            }
            valuationSource = "reported";
            valuation = {
              kind: "reported",
              valuationSource: "reported",
              localValue,
              asOf: lineCapture.asOf,
              sourceAsOf: lineCapture.sourceAsOf as Instant,
              fx: fx.fx,
              usd: posUsd,
              display: posDisplay,
              stale: fx.stale,
            };
            accountUsdAmounts.push(posUsd);
          }
        } else {
          // Market price valuation
          const pricePoint = selectLatestMarketPrice(instrument.id);
          checkPriceFetchFailure(instrument.id, pricePoint?.asOf ?? null);
          if (!pricePoint) {
            gaps.push({
              kind: "missing-price",
              accountId: sel.account.id,
              captureId: lineCapture.id,
              lineNo: line.line_no,
              instrumentId: instrument.id,
            });
            valuationSource = "market";
            valuation = { kind: "unpriced", valuationSource: "market", why: "no-price" };
            accountIncomplete = true;
            viewIncomplete = true;
          } else {
            const priceStale = isPriceStale(instrument.market, pricePoint.asOf, cutoff);
            if (priceStale) {
              recordStalePrice(instrument, pricePoint.asOf);
            }
            const localValue: Money = {
              amount: mulDecimal(adjustedQty, pricePoint.price.amount),
              currency: pricePoint.price.currency,
            };
            const fx = resolveFxToUsd(localValue.currency, "position-to-usd");
            if (!fx.ok) {
              valuationSource = "market";
              valuation = { kind: "unpriced", valuationSource: "market", why: "no-fx" };
              accountIncomplete = true;
              viewIncomplete = true;
            } else {
              posUsd = asUsd(mulDecimal(localValue.amount, fx.rate));
              posDisplay = convertUsdToDisplay(posUsd, policy.display, displayFxRate);
              if (policy.display !== USD_CURRENCY && posDisplay === null) {
                accountIncomplete = true;
                viewIncomplete = true;
              }
              valuationSource = "market";
              valuation = {
                kind: "quoted",
                valuationSource: "market",
                price: pricePoint,
                localValue,
                fx: fx.fx,
                usd: posUsd,
                display: posDisplay,
                stale: priceStale || fx.stale,
              };
              accountUsdAmounts.push(posUsd);
            }
          }
        }
      }

      allPositions.push({
        accountId: sel.account.id,
        captureId: lineCapture.id,
        lineNo: line.line_no,
        aliasId: line.alias_id,
        bucket: line.bucket,
        instrumentId: instrument.id,
        instrumentClass: instrument.class,
        symbol: instrument.symbol,
        market: instrument.market,
        currency: instrument.currency,
        rawQty,
        qty: adjustedQty,
        corporateActionAdjustments: adjustments,
        catchUp,
        captureAsOf: lineCapture.asOf,
        captureRecordedAt: lineCapture.recordedAt,
        sourceAsOf: lineCapture.sourceAsOf,
        carriedForwardFromCaptureId,
        valuationSource,
        valuation,
        usd: posUsd,
        display: posDisplay,
      });
    }

    const accountUsd = asUsd(sumDecimals(accountUsdAmounts));
    const accountDisplay = convertUsdToDisplay(accountUsd, policy.display, displayFxRate);
    if (policy.display !== USD_CURRENCY && accountDisplay === null) {
      accountIncomplete = true;
    }

    accountSummaries.push({
      accountId: sel.account.id,
      label: sel.account.label,
      source: sel.accountSource,
      status: sel.status,
      captureId: sel.dataCapture?.id ?? null,
      latestAttemptCaptureId: sel.latestAttemptCapture?.id ?? null,
      captureAsOf: sel.dataCapture?.asOf ?? null,
      captureRecordedAt: sel.dataCapture?.recordedAt ?? null,
      sourceAsOf: sel.dataCapture?.sourceAsOf ?? null,
      slot: sel.dataCapture?.effectiveSlot ?? null,
      catchUp: sel.catchUp,
      positionCount: items.length,
      usd: accountUsd,
      display: accountDisplay,
      incomplete: accountIncomplete,
    });
  }

  // Deterministic ordering for positions and account summaries
  allPositions.sort((a, b) => {
    if (a.accountId !== b.accountId) return a.accountId - b.accountId;
    if (a.captureId !== b.captureId) return a.captureId - b.captureId;
    return a.lineNo - b.lineNo;
  });
  accountSummaries.sort((a, b) => a.accountId - b.accountId);

  // 13. Aggregate holdings by instrumentId (never merging instrumentId === null)
  const boundGroups = new Map<InstrumentId, PositionValuation[]>();
  const unboundPositions: PositionValuation[] = [];

  for (const pos of allPositions) {
    if (pos.instrumentId === null) {
      unboundPositions.push(pos);
    } else {
      const list = boundGroups.get(pos.instrumentId);
      if (list) list.push(pos);
      else boundGroups.set(pos.instrumentId, [pos]);
    }
  }

  const holdings: HoldingSummary[] = [];

  for (const instId of Array.from(boundGroups.keys()).sort((a, b) => a - b)) {
    const lines = boundGroups.get(instId) ?? [];
    const inst = instrumentById.get(instId);
    const rawQty = sumDecimals(lines.map((l) => l.rawQty));
    const qty = sumDecimals(lines.map((l) => l.qty));
    const allPriced = lines.every((l) => l.usd !== null);
    const holdingUsd = allPriced ? asUsd(sumDecimals(lines.map((l) => l.usd as Decimal))) : null;
    const holdingDisplay = holdingUsd !== null ? convertUsdToDisplay(holdingUsd, policy.display, displayFxRate) : null;
    const accounts = Array.from(new Set(lines.map((l) => l.accountId))).sort((a, b) => a - b);

    const adjMap = new Map<CorporateActionId, CorporateActionAdjustment>();
    for (const line of lines) {
      for (const adj of line.corporateActionAdjustments) {
        adjMap.set(adj.corporateActionId, adj);
      }
    }
    const corporateActionAdjustments = Array.from(adjMap.values()).sort((a, b) => {
      const dateDiff = compareStrings(a.effectiveDate, b.effectiveDate);
      if (dateDiff !== 0) return dateDiff;
      return a.corporateActionId - b.corporateActionId;
    });

    holdings.push({
      instrumentId: instId,
      instrumentClass: inst?.class ?? null,
      symbol: inst?.symbol ?? null,
      market: inst?.market ?? null,
      currency: inst?.currency ?? null,
      name: inst?.name ?? null,
      rawQty,
      qty,
      usd: holdingUsd,
      display: holdingDisplay,
      incomplete: !allPriced || (policy.display !== USD_CURRENCY && holdingDisplay === null),
      accounts,
      corporateActionAdjustments,
      lines,
    });
  }

  for (const pos of unboundPositions) {
    holdings.push({
      instrumentId: null,
      instrumentClass: null,
      symbol: null,
      market: null,
      currency: null,
      name: null,
      rawQty: pos.rawQty,
      qty: pos.qty,
      usd: pos.usd,
      display: pos.display,
      incomplete: pos.usd === null || (policy.display !== USD_CURRENCY && pos.display === null),
      accounts: [pos.accountId],
      corporateActionAdjustments: [],
      lines: [pos],
    });
  }

  // 14. Sort gaps deterministically & compute portfolio totals
  gaps.sort((a, b) => compareStrings(gapSortKey(a), gapSortKey(b)));

  const totalUsd = asUsd(sumDecimals(accountSummaries.map((a) => a.usd)));
  const totalDisplay = convertUsdToDisplay(totalUsd, policy.display, displayFxRate);
  if (policy.display !== USD_CURRENCY && totalDisplay === null) {
    viewIncomplete = true;
  }

  return {
    key,
    accounts: accountSummaries,
    positions: allPositions,
    holdings,
    gaps,
    incomplete: viewIncomplete,
    total: {
      usd: totalUsd,
      display: totalDisplay,
      displayFx: displayFxRecord,
      incomplete: viewIncomplete,
      hasGaps: gaps.length > 0,
    },
  };
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareStrings)) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic canonical JSON representation of a `HoldingsView` (V4 byte-for-byte reproducibility).
 */
export function serializeHoldingsView(view: HoldingsView): string {
  return JSON.stringify(canonicalizeValue(view));
}
