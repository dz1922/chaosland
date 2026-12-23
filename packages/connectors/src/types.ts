import type { Currency, Decimal, Instant, Money, SafeError } from "@chaosland/kernel";
import type { CorporateActionKind, InstrumentClass, InstrumentId, Market, PartialMissingEntry } from "@chaosland/ledger";

export type ConnectorKind = "futu-openapi" | "futu-opend" | "okx" | "binance" | "snaptrade" | "twelvedata";

/** `replay`: HTTP request shape that the recorded test server can answer. `live`: the provider's own local protocol. */
export type ConnectorTransportMode = "replay" | "live";

export type ConnectorCapability = "holdings" | "prices" | "corporate-actions" | "fundamentals";

export type PermissionAuditStatus = "verified_readonly" | "unverified" | "dangerous";

export type PermissionAuditWarning = {
  readonly level: "warning";
  readonly code: "DANGEROUS_KEY_PERMISSIONS" | "UNVERIFIED_KEY_PERMISSIONS";
  readonly dangerousPermissions: readonly string[];
  readonly message: string;
};

export type PermissionAuditResult = {
  readonly status: PermissionAuditStatus;
  readonly safe: boolean;
  readonly grantedPermissions: readonly string[];
  readonly dangerousPermissions: readonly string[];
  readonly warnings: readonly PermissionAuditWarning[];
};

export type ConnectorProbeResult = {
  readonly ok: boolean;
  readonly connectorId: number;
  readonly kind: ConnectorKind;
  readonly capabilities: readonly ConnectorCapability[];
  readonly permissionAudit: PermissionAuditResult;
  readonly checkedAt: Instant;
  readonly error?: SafeError;
  readonly remediation?: string;
};

export type ConnectorPositionLine = {
  readonly rawKey: string;
  readonly rawName?: string | null;
  readonly symbol: string;
  readonly instrumentClass: InstrumentClass;
  readonly venue?: string;
  readonly market: Market;
  readonly currency: Currency;
  readonly bucket: string;
  readonly qty: Decimal;
  readonly availableQty?: Decimal | null;
  readonly costBasis?: Money | null;
  readonly reportedPrice?: Money | null;
  readonly reportedValue?: Money | null;
};

export type ConnectorAccountHoldings = {
  readonly externalKey: string;
  readonly label: string;
  readonly institution?: string | null;
  readonly maskedNumber?: string | null;
  readonly asOf: Instant;
  readonly sourceAsOf: Instant | null;
  readonly status: "ok" | "partial" | "failed";
  readonly lines: readonly ConnectorPositionLine[];
  readonly reportedTotal?: Money | null;
  readonly missing?: readonly PartialMissingEntry[];
  readonly error?: SafeError;
};

export type HoldingsFetchResult = {
  readonly accounts: readonly ConnectorAccountHoldings[];
};

export type PriceQuoteRequest = {
  readonly instrumentId: InstrumentId;
  readonly symbol: string;
  readonly market: Market;
  readonly currency: Currency;
  readonly instrumentClass: InstrumentClass;
  readonly venue?: string;
};

export type ConnectorPriceQuote = {
  readonly instrumentId: InstrumentId;
  readonly symbol: string;
  readonly asOf: Instant;
  readonly price: Money;
  readonly adjusted: false;
};

export type PricesFetchResult = {
  readonly quotes: readonly ConnectorPriceQuote[];
  readonly asOf: Instant;
  readonly missingInstrumentIds?: readonly InstrumentId[];
};

export type HistoricalPriceRequest = PriceQuoteRequest & {
  readonly startDate: string;
  readonly endDate: string;
  readonly interval?: "1day" | "1week";
};

export type HistoricalPricesFetchResult = {
  readonly points: readonly ConnectorPriceQuote[];
  readonly asOf: Instant;
  readonly missingInstrumentIds?: readonly InstrumentId[];
};

export type ConnectorCorporateAction = {
  readonly instrumentId: InstrumentId;
  readonly symbol: string;
  readonly effectiveDate: string;
  readonly kind: CorporateActionKind;
  readonly ratioNum: Decimal;
  readonly ratioDen: Decimal;
  readonly note?: string | null;
};

export type ConnectorFundamentalPoint = {
  readonly instrumentId: InstrumentId;
  readonly symbol: string;
  readonly metric: string;
  readonly period: string;
  readonly periodEnd: Instant;
  readonly asOf: Instant;
  readonly value: Decimal;
  readonly unit: string;
};

/**
 * Strict read-only connector contract (V12 / N2).
 * Trading, ordering, transfer, withdrawal, or any write methods are structurally forbidden.
 */
export interface ReadOnlyConnector {
  readonly id: number;
  readonly kind: ConnectorKind;
  readonly name: string;
  readonly readOnly: true;
  readonly transportMode: ConnectorTransportMode;
  readonly allowedOrigins: readonly string[];
  readonly capabilities: readonly ConnectorCapability[];
  probe(signal?: AbortSignal): Promise<ConnectorProbeResult>;
  fetchHoldings?(signal?: AbortSignal): Promise<HoldingsFetchResult>;
  fetchPrices?(requests: readonly PriceQuoteRequest[], signal?: AbortSignal): Promise<PricesFetchResult>;
  fetchHistoricalPrices?(requests: readonly HistoricalPriceRequest[], signal?: AbortSignal): Promise<HistoricalPricesFetchResult>;
  fetchCorporateActions?(
    requests: readonly PriceQuoteRequest[],
    signal?: AbortSignal,
  ): Promise<readonly ConnectorCorporateAction[]>;
  fetchFundamentals?(requests: readonly PriceQuoteRequest[], signal?: AbortSignal): Promise<readonly ConnectorFundamentalPoint[]>;
}

export type Clock = {
  now(): Instant;
};
