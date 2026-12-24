import type { Currency, Decimal, Instant } from "@chaosland/kernel";
import type { InstrumentClass } from "@chaosland/ledger";

/** Per-row market. An account may span several markets, so market is never assumed per account (spike 2b). */
export type ScreenMarket = "US" | "HK" | "CN" | "CRYPTO" | "OTHER";

export const SCREEN_MARKETS: readonly ScreenMarket[] = ["US", "HK", "CN", "CRYPTO", "OTHER"];

/**
 * Where a cell's value came from.
 * - `screen`: the AI copied the raw characters off the screenshot.
 * - `inferred`: deterministic code derived it (e.g. price = market value ÷ qty).
 * - `user`: the user typed it, or agreed to a chat correction.
 */
export type CellSource = "screen" | "inferred" | "user";

/**
 * One transcribed figure (B2). The AI only produces `raw` + `legible`; `parsed` and `decimals`
 * are always recomputed by {@link normalizeCell} from `raw`, so any value an AI puts there is ignored.
 */
export type Cell = {
  /** Characters exactly as displayed (untrusted). `null` when the screen shows nothing for this column. */
  readonly raw: string | null;
  /** Canonical decimal parsed by code. Always `null` when `legible === false` or `raw` does not parse. */
  readonly parsed: Decimal | null;
  /**
   * Fraction digits shown on screen, in canonical units: `12.50` → 2, `1.2万` → -3.
   * Drives the rounding tolerance of every check. `null` when nothing was parsed.
   */
  readonly decimals: number | null;
  readonly source: CellSource;
  /** AI's own judgement that it is certain of every character. */
  readonly legible: boolean;
};

export type SummaryField =
  | "totalAssets"
  | "totalMarketValue"
  | "cash"
  | "cashWeight"
  | "unrealizedPnl"
  | "todayPnl"
  | "todayPnlPct"
  | "buyingPower"
  | "withdrawableCash";

export const SUMMARY_FIELDS: readonly SummaryField[] = [
  "totalAssets",
  "totalMarketValue",
  "cash",
  "cashWeight",
  "unrealizedPnl",
  "todayPnl",
  "todayPnlPct",
  "buyingPower",
  "withdrawableCash",
];

export type PositionField = "qty" | "available" | "cost" | "price" | "marketValue" | "pnl" | "pnlPct" | "weight";

export const POSITION_FIELDS: readonly PositionField[] = [
  "qty",
  "available",
  "cost",
  "price",
  "marketValue",
  "pnl",
  "pnlPct",
  "weight",
];

/** Fields whose screen value is a percentage (stored in percentage points: `12.5%` → 12.5). */
export const PERCENT_FIELDS: ReadonlySet<PositionField | SummaryField> = new Set([
  "pnlPct",
  "weight",
  "todayPnlPct",
  "cashWeight",
]);

/** Fields whose screen value is a money amount (a currency marker on them must agree with the row currency). */
export const AMOUNT_FIELDS: ReadonlySet<PositionField | SummaryField> = new Set([
  "cost",
  "price",
  "marketValue",
  "pnl",
  "totalAssets",
  "totalMarketValue",
  "cash",
  "unrealizedPnl",
  "todayPnl",
  "buyingPower",
  "withdrawableCash",
]);

/** A column the model could not map to a known field; kept verbatim and reported as `info`. */
export type OtherColumn = { readonly label: string; readonly cell: Cell };

export type PositionFields = Partial<Record<PositionField, Cell>> & { readonly otherCols?: readonly OtherColumn[] };

export type TranscriptionSourceKind = "screenshot" | "text" | "file";

export type TranscriptionSource = {
  readonly kind: TranscriptionSourceKind;
  /** Lower-case hex SHA-256 of the uploaded bytes. */
  readonly fileSha256: string;
  readonly extractedAt: Instant;
  readonly model: string;
  readonly promptVersion: string;
};

export type TranscribedAccount = {
  readonly brokerShown: string | null;
  readonly accountShown: string | null;
  readonly accountTypeShown: string | null;
  /** Any currency word shown near the summary, verbatim. */
  readonly currencyShown?: string | null;
};

export type TranscribedPosition = {
  readonly market: ScreenMarket;
  readonly nameShown: string | null;
  readonly nameLegible: boolean;
  /** Currency text shown for this row, verbatim (e.g. `HKD`, `港币`), or null. */
  readonly currency: string | null;
  readonly fields: PositionFields;
  /** Optional plain-language note or uncertainty hint from the AI reader. */
  readonly note?: string | null;
};

/** B2 strict transcription of one screenshot page. */
export type B2PageTranscription = {
  readonly source: TranscriptionSource;
  readonly account: TranscribedAccount;
  readonly summary: Partial<Record<SummaryField, Cell>>;
  readonly summaryOther?: readonly OtherColumn[];
  readonly positions: readonly TranscribedPosition[];
  /** Plain-language summary of what the AI reader observed on this screenshot. */
  readonly summaryText?: string | null;
  /** The model judged the whole image unreadable; the user must upload again. */
  readonly pageUnreadable?: boolean;
};

export type Severity = "error" | "warning" | "info";

export type CheckId =
  | "page_unreadable"
  | "cell_illegible"
  | "cell_unparseable"
  | "name_illegible"
  | "row_missing_core"
  | "qty_price_value"
  | "available_exceeds_qty"
  | "currency_unrecognized"
  | "currency_conflict"
  | "currency_differs_from_page"
  | "qty_zero_with_value"
  | "total_value_sum"
  | "total_value_unverifiable"
  | "total_assets_identity"
  | "row_pnl"
  | "row_pnl_pct"
  | "summary_pnl_sum"
  | "row_weight"
  | "weight_sum"
  | "price_inferred"
  | "duplicate_name"
  | "column_mapped_other"
  | "cross_page_duplicate_merged"
  | "cross_page_duplicate_unmerged"
  | "instrument_price_mismatch"
  | "instrument_price_consistent"
  | "instrument_price_unverifiable";

/** Errors the user can never waive: the value is simply not known yet. */
export const NON_WAIVABLE_CHECKS: ReadonlySet<CheckId> = new Set<CheckId>([
  "page_unreadable",
  "cell_illegible",
  "cell_unparseable",
  "name_illegible",
  "row_missing_core",
  "currency_unrecognized",
  "currency_conflict",
  "qty_zero_with_value",
]);

export type FindingScope =
  | { readonly kind: "row"; readonly lineNo: number; readonly field?: PositionField | "name" | "currency" | "otherCols" }
  | { readonly kind: "summary"; readonly pageNo: number; readonly field: SummaryField }
  | { readonly kind: "page"; readonly pageNo: number }
  | { readonly kind: "draft" };

export type Finding = {
  readonly checkId: CheckId;
  readonly severity: Severity;
  readonly scope: FindingScope;
  /** Plain Chinese, shown to ordinary users. */
  readonly message: string;
  readonly waivable: boolean;
};

export type InstrumentKey = {
  readonly symbol: string;
  readonly market: ScreenMarket;
  readonly currency: Currency;
  readonly class: InstrumentClass;
  readonly venue: string;
  readonly name: string;
};

export type PriceCrossCheck =
  | {
      readonly status: "consistent" | "inconsistent";
      readonly impliedPrice: Decimal;
      readonly ledgerPrice: Decimal;
      readonly ledgerPriceAsOf: Instant;
      readonly deviationPct: Decimal;
      readonly currency: Currency;
    }
  | {
      readonly status:
        | "no-ledger-instrument"
        | "no-ledger-price"
        | "currency-mismatch"
        | "insufficient-row-data"
        /** Several ledger instruments share this code and market; class / venue were not given. */
        | "ambiguous-ledger-instrument"
        /** The row's currency is unknown or invalid, so no price can be compared. */
        | "row-currency-unknown";
    };

export type SymbolCandidate = InstrumentKey & {
  /** 0..1. Never treated as a confirmation, whatever the value. */
  readonly confidence: number;
  readonly matchedBy: "code" | "name" | "alias" | "partial-name" | "chat" | "ai";
  readonly priceCheck?: PriceCrossCheck;
};

export type InstrumentIdentity =
  | { readonly status: "unidentified"; readonly candidates: readonly SymbolCandidate[] }
  | { readonly status: "candidates"; readonly candidates: readonly SymbolCandidate[] }
  | {
      readonly status: "confirmed";
      readonly candidates: readonly SymbolCandidate[];
      readonly confirmed: InstrumentKey;
      readonly by: "user";
      readonly at: Instant;
    };

export type RowReview =
  | { readonly status: "pending" }
  | { readonly status: "confirmed"; readonly at: Instant; readonly acceptedChecks: readonly CheckId[] };

export type RowSource = { readonly pageNo: number; readonly rowIndex: number };

/** One transcribed row exactly as a page showed it (normalized cells). Immutable source data. */
export type PageRow = {
  readonly market: ScreenMarket;
  readonly nameShown: string | null;
  readonly nameLegible: boolean;
  readonly currencyShown: string | null;
  readonly fields: Partial<Record<PositionField, Cell>>;
  readonly otherCols: readonly OtherColumn[];
  readonly note?: string | null;
};

/** Row attributes the user changed explicitly (kept when the draft is rebuilt after adding/removing a page). */
export type RowUserEdits = {
  readonly nameShown?: string;
  readonly market?: ScreenMarket;
  readonly currencyShown?: string;
};

export type DraftRow = {
  /** Stable row id inside the draft. Never reused, never renumbered. */
  readonly lineNo: number;
  readonly sources: readonly RowSource[];
  readonly market: ScreenMarket;
  readonly nameShown: string | null;
  readonly nameLegible: boolean;
  readonly currencyShown: string | null;
  readonly fields: Partial<Record<PositionField, Cell>>;
  readonly otherCols: readonly OtherColumn[];
  readonly note?: string | null;
  readonly instrument: InstrumentIdentity;
  readonly review: RowReview;
  readonly userEdits: RowUserEdits;
};

export type DraftPage = {
  readonly pageNo: number;
  readonly source: TranscriptionSource;
  readonly account: TranscribedAccount;
  readonly summary: Partial<Record<SummaryField, Cell>>;
  readonly summaryOther: readonly OtherColumn[];
  readonly summaryText?: string | null;
  readonly unreadable: boolean;
  /** Every row this page showed, verbatim and in order. Never edited: drafts are rebuilt from these. */
  readonly positions: readonly PageRow[];
  /** Relative blob path (`blobs/<sha256>`) when the image bytes were stored. */
  readonly blobPath: string | null;
};

export type DraftStatus = "editing" | "confirmed" | "discarded";

export type PatchActor = "user" | "chat";

export type PatchLogEntry = {
  readonly seq: number;
  readonly at: Instant;
  readonly by: PatchActor;
  readonly kind: "json-patch" | "targeted";
  readonly ops: readonly JsonPatchOp[];
  readonly affectedLineNos: readonly number[];
  readonly reason?: string;
};

export type JsonPatchOp =
  /** `value` is a number only for the stable row id anchor `/rows/<i>/lineNo`. */
  | { readonly op: "test"; readonly path: string; readonly value: string | number | null }
  | { readonly op: "replace"; readonly path: string; readonly value: string | null }
  | { readonly op: "remove"; readonly path: string };

export type MergeConflict = { readonly field: PositionField; readonly kept: string | null; readonly other: string | null };

export type MergeNotice = {
  /** `not-merged`: looked like the same holding, but the currency could not be shown to match. */
  readonly kind: "merged" | "not-merged";
  readonly lineNo: number;
  readonly keptFrom: RowSource;
  readonly mergedFrom: RowSource;
  /** Fields both copies show with different values; non-empty → warning instead of info. */
  readonly conflicts: readonly MergeConflict[];
  readonly message: string;
};

export type DraftState = {
  readonly draftId: string;
  readonly accountId: number;
  readonly createdAt: Instant;
  readonly updatedAt: Instant;
  readonly status: DraftStatus;
  readonly pages: readonly DraftPage[];
  readonly rows: readonly DraftRow[];
  readonly nextLineNo: number;
  readonly nextPageNo: number;
  /** `"<pageNo>:<rowIndex>"` → the lineNo that source row was first given. Never reused. */
  readonly lineNoBySource: Readonly<Record<string, number>>;
  /** Rows the user deleted; they stay deleted when the draft is rebuilt. */
  readonly removedLineNos: readonly number[];
  readonly patchLog: readonly PatchLogEntry[];
  readonly mergeNotices: readonly MergeNotice[];
  /** Draft-level checks (e.g. total market value deviation) the user explicitly accepted. */
  readonly draftAcceptedChecks: readonly CheckId[];
  readonly committedCaptureId: number | null;
};
