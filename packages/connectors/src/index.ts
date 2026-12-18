export { type BinanceConnectorConfig, createBinanceConnector } from "./adapters/binance.js";
export { createFutuOpenDConnector, type FutuOpenDConnectorConfig } from "./adapters/futu-opend.js";
export { createOkxConnector, type OkxConnectorConfig } from "./adapters/okx.js";
export { describeConnectorError } from "./adapters/shared.js";
export { createSnapTradeConnector, type SnapTradeConnectorConfig } from "./adapters/snaptrade.js";
export { createTwelveDataConnector, type TwelveDataConnectorConfig } from "./adapters/twelvedata.js";
export {
  type FetchLike,
  normalizeOrigin,
  type OutboundAuditReport,
  OutboundBlockedError,
  OutboundNetworkGuard,
  type OutboundNetworkGuardOptions,
  type OutboundRequestContext,
  type OutboundRequestLogEntry,
} from "./network-guard.js";
export {
  type PriceRoutingResult,
  type PriceSourceAttempt,
  PriceSourceRouter,
  type PriceSourceRouterOptions,
} from "./price-router.js";
export {
  ALLOWED_READONLY_METHODS,
  auditAdapterSourceReadOnly,
  auditConnectorReadOnly,
  type ReadOnlyAuditResult,
  type ReadOnlyAuditViolation,
  type StaticSourceAuditViolation,
} from "./readonly-audit.js";
export {
  type ReplayRequestLog,
  type ReplayServerHandle,
  type ReplayServerScenario,
  startReplayServer,
} from "./replay-server.js";
export {
  auditKeyPermissions,
  InMemorySecretStore,
  MacKeychainSecretStore,
  type MacKeychainSecretStoreOptions,
  SecretRedactor,
  type SecretStore,
  type SecurityCliExecResult,
  type SecurityCliRunner,
} from "./secrets.js";
export {
  describeMarketsAtSnapshotTime,
  localWallTimeToInstant,
  type MarketSnapshotLabel,
  type RecommendSnapshotTimeOptions,
  recommendSnapshotTime,
  type SnapshotTimeRecommendation,
} from "./snapshot-time.js";
export {
  type ReconcileMissedSlotsResult,
  type ScheduleConfig,
  SyncEngine,
  type SyncEngineOptions,
  type SyncNotificationPayload,
  type SyncProgressEvent,
  type SyncRunHandle,
  type SyncRunResult,
  type SyncSourceRegistration,
  type SyncSourceStatus,
} from "./sync-engine.js";
export type {
  Clock,
  ConnectorAccountHoldings,
  ConnectorCapability,
  ConnectorCorporateAction,
  ConnectorFundamentalPoint,
  ConnectorKind,
  ConnectorPositionLine,
  ConnectorPriceQuote,
  ConnectorProbeResult,
  HoldingsFetchResult,
  PermissionAuditResult,
  PermissionAuditWarning,
  PriceQuoteRequest,
  PricesFetchResult,
  ReadOnlyConnector,
} from "./types.js";
