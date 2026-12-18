import type { Currency, Decimal, Instant, Money, SafeError, Untrusted } from "@chaosland/kernel";

export type InstrumentId = number;
export type AliasId = number;
export type AccountId = number;
export type RunId = number;
export type CaptureId = number;
export type PriceFetchId = number;
export type CorporateActionId = number;
export type PurgeLogId = number;

export type InstrumentClass = "equity" | "etf" | "fund" | "crypto" | "cash" | "other";
export type Market = "US" | "HK" | "CN" | "CRYPTO" | "OTHER";

export type NewInstrument = {
  readonly class: InstrumentClass;
  readonly symbol: string;
  readonly venue?: string;
  readonly market: Market;
  readonly currency: Currency;
  readonly name: string;
};

export type InstrumentRecord = {
  readonly id: InstrumentId;
  readonly class: InstrumentClass;
  readonly symbol: string;
  readonly venue: string;
  readonly market: Market;
  readonly currency: Currency;
  readonly name: string;
};

export type AliasScope =
  { readonly kind: "connector"; readonly ref: string } | { readonly kind: "account"; readonly ref: string };

export type NewAlias = {
  readonly scope: AliasScope;
  readonly rawKey: string;
  readonly rawName?: Untrusted<string> | null;
};

export type AliasRecord = {
  readonly id: AliasId;
  readonly scope: AliasScope;
  readonly rawKey: string;
  readonly rawName: Untrusted<string> | null;
};

export type AliasBindingActor = { readonly kind: "user" } | { readonly kind: "connector"; readonly connectorId: number };

export type NewAliasBinding = {
  readonly aliasId: AliasId;
  readonly recordedAt: Instant;
  readonly instrumentId: InstrumentId | null;
  readonly by: AliasBindingActor;
};

export type AliasBindingRecord = NewAliasBinding;

export type AccountSource =
  { readonly kind: "connector"; readonly connectorId: number; readonly externalKey: string } | { readonly kind: "manual" };

export type NewAccount = {
  readonly source: AccountSource;
  readonly label: string;
  readonly institution?: string | null;
  readonly maskedNumber?: string | null;
  readonly createdAt: Instant;
};

export type AccountRecord = {
  readonly id: AccountId;
  readonly source: AccountSource;
  readonly label: string;
  readonly institution: string | null;
  readonly maskedNumber: string | null;
  readonly createdAt: Instant;
};

export type AccountMetadataPatch = {
  readonly label?: string;
  readonly institution?: string | null;
  readonly maskedNumber?: string | null;
};

export type NewAccountFlag = {
  readonly accountId: AccountId;
  readonly recordedAt: Instant;
  readonly hidden: boolean;
};

export type AccountFlagRecord = NewAccountFlag;

export type RunTriggerKind = "scheduled" | "catch-up" | "manual";
export type RunState = "running" | "succeeded" | "failed" | "abandoned" | "missed";
export type TerminalRunState = "succeeded" | "failed" | "abandoned";

export type NewRun = {
  readonly scheduleId?: string | null;
  readonly slot?: string | null;
  readonly attempt?: number;
  readonly triggerKind: RunTriggerKind;
  readonly state: RunState;
  readonly startedAt: Instant;
  readonly endedAt?: Instant | null;
  readonly bootId?: string | null;
  readonly error?: SafeError | null;
};

export type RunRecord = {
  readonly id: RunId;
  readonly scheduleId: string | null;
  readonly slot: string | null;
  readonly attempt: number;
  readonly triggerKind: RunTriggerKind;
  readonly state: RunState;
  readonly startedAt: Instant;
  readonly endedAt: Instant | null;
  readonly bootId: string | null;
  readonly error: SafeError | null;
};

export type FinishRunInput = {
  readonly id: RunId;
  readonly state: TerminalRunState;
  readonly endedAt: Instant;
  readonly error?: SafeError | null;
};

export type CaptureOrigin =
  | { readonly kind: "run"; readonly runId: RunId }
  | { readonly kind: "import"; readonly draftId: string }
  | { readonly kind: "correction"; readonly supersedes: CaptureId };

export type PartialMissingEntry = {
  readonly bucket: string;
  readonly error: SafeError;
};

export type NewPositionLine = {
  readonly aliasId: AliasId;
  readonly bucket: string;
  readonly qty: Decimal;
  readonly availableQty?: Decimal | null;
  readonly costBasis?: Money | null;
  readonly reportedPrice?: Money | null;
  readonly reportedValue?: Money | null;
  readonly acceptedWarnings?: readonly string[];
};

export type CaptureOutcomeInput =
  | {
      readonly status: "ok";
      readonly lines: readonly NewPositionLine[];
      readonly reportedTotal?: Money | null;
    }
  | {
      readonly status: "partial";
      readonly lines: readonly NewPositionLine[];
      readonly reportedTotal?: Money | null;
      readonly missing: readonly PartialMissingEntry[];
    }
  | {
      readonly status: "failed";
      readonly error: SafeError;
    };

export type NewCapture = {
  readonly accountId: AccountId;
  readonly asOf: Instant;
  readonly recordedAt: Instant;
  readonly slot?: string | null;
  readonly sourceAsOf?: Instant | null;
  readonly origin: CaptureOrigin;
  readonly outcome: CaptureOutcomeInput;
};

export type CaptureRecord = {
  readonly id: CaptureId;
  readonly accountId: AccountId;
  readonly asOf: Instant;
  readonly recordedAt: Instant;
  readonly slot: string | null;
  readonly sourceAsOf: Instant | null;
  readonly origin: CaptureOrigin;
  readonly status: "ok" | "partial" | "failed";
  readonly lineCount: number;
  readonly waiverCount: number;
};

export type NewPricePoint = {
  readonly instrumentId: InstrumentId;
  readonly asOf: Instant;
  readonly connectorId: number;
  readonly recordedAt: Instant;
  readonly price: Money;
};

export type PricePointRecord = NewPricePoint;

export type PriceFetchOutcomeInput =
  | { readonly status: "ok"; readonly got: number; readonly gotInstruments?: readonly InstrumentId[] }
  | { readonly status: "failed"; readonly error: SafeError; readonly wanted: readonly InstrumentId[] };

export type NewPriceFetch = {
  readonly runId?: RunId | null;
  readonly connectorId: number;
  readonly at: Instant;
  readonly recordedAt?: Instant;
  readonly outcome: PriceFetchOutcomeInput;
};

export type PriceFetchRecord = {
  readonly id: PriceFetchId;
  readonly runId: RunId | null;
  readonly connectorId: number;
  readonly at: Instant;
  readonly recordedAt: Instant;
  readonly outcome: PriceFetchOutcomeInput;
};

export type CorporateActionKind = "split" | "reverse-split" | "stock-dividend";

export type NewCorporateAction = {
  readonly instrumentId: InstrumentId;
  readonly effectiveDate: string;
  readonly recordedAt: Instant;
  readonly kind: CorporateActionKind;
  readonly ratioNum: Decimal;
  readonly ratioDen: Decimal;
  readonly connectorId: number;
  readonly note?: string | null;
};

export type CorporateActionRecord = {
  readonly id: CorporateActionId;
  readonly instrumentId: InstrumentId;
  readonly effectiveDate: string;
  readonly recordedAt: Instant;
  readonly kind: CorporateActionKind;
  readonly ratioNum: Decimal;
  readonly ratioDen: Decimal;
  readonly connectorId: number;
  readonly note: string | null;
};

export type NewFundamentalPoint = {
  readonly instrumentId: InstrumentId;
  readonly metric: string;
  readonly period: string;
  readonly periodEnd: Instant;
  readonly asOf: Instant;
  readonly connectorId: number;
  readonly recordedAt: Instant;
  readonly value: Decimal;
  readonly unit: string;
};

export type FundamentalPointRecord = NewFundamentalPoint;

export type NewPurgeLog = {
  readonly purgedAt: Instant;
  readonly note?: string | null;
};

export type PurgeLogRecord = {
  readonly id: PurgeLogId;
  readonly purgedAt: Instant;
  readonly note: string | null;
};

export type NoteRevisionId = number;

/** Where a note revision came from (04b §2–§3). AI never writes directly; accepted proposals are recorded as `proposal_accepted`. */
export type NoteRevisionSource = "user" | "proposal_accepted" | "external_edit" | "migration";

/**
 * What a revision records at its path: `upsert` = the file exists with exactly this content (an empty file is an
 * `upsert` with empty content, never a removal); `deleted` / `archived` = the file is gone from this path (tombstone).
 */
export type NoteRevisionEventKind = "upsert" | "deleted" | "archived";

export type NewNoteRevision = {
  /** Canonical path relative to `notes/`, e.g. `theses/NVDA.md`. */
  readonly notePath: string;
  /** Full file content of this revision. Must be empty for `deleted` / `archived`. */
  readonly content: string;
  readonly source: NoteRevisionSource;
  readonly summary?: string | null;
  /** Defaults to `upsert`. */
  readonly eventKind?: NoteRevisionEventKind;
  /**
   * Defaults to "now", clamped so it is never earlier than this path's previous revision. Equal instants are allowed:
   * revisions saved within the same millisecond are ordered by their revision number (never pushed into the future).
   */
  readonly recordedAt?: Instant;
};

export type NoteRevisionRecord = {
  readonly id: NoteRevisionId;
  readonly notePath: string;
  readonly revision: number;
  readonly recordedAt: Instant;
  readonly source: NoteRevisionSource;
  readonly contentSha256: string;
  readonly content: string;
  readonly summary: string | null;
  readonly eventKind: NoteRevisionEventKind;
};

export type NoteRevisionMeta = Omit<NoteRevisionRecord, "content">;
