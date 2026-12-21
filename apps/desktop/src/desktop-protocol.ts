import {
  type Health,
  HostCommandError,
  isHealth,
  MAX_FRAME_BYTES,
  MAX_RESPONSE_FRAME_BYTES,
  requestSocket,
} from "@chaosland/host/protocol";
import type { WakeResult } from "./system-service.js";
import { findP7ForbiddenTerms } from "./ui-terms.js";

export type LedgerMode = "live" | "demo";
export type PortfolioGroupBy = "instrument" | "account" | "market" | "assetClass";
export type SupportedDisplayCurrency = "USD" | "CNY" | "HKD" | "EUR" | "JPY";

export const LEDGER_MODES: readonly LedgerMode[] = ["live", "demo"];
export const PORTFOLIO_GROUP_BY_VALUES: readonly PortfolioGroupBy[] = ["instrument", "account", "market", "assetClass"];
export const SUPPORTED_CURRENCY_CODES: readonly SupportedDisplayCurrency[] = ["USD", "CNY", "HKD", "EUR", "JPY"];

export type CurrencyOption = {
  readonly code: SupportedDisplayCurrency;
  readonly label: string;
  readonly symbol: string;
};

export const SUPPORTED_CURRENCIES: readonly CurrencyOption[] = [
  { code: "USD", label: "美元 (USD)", symbol: "$" },
  { code: "CNY", label: "人民币 (CNY)", symbol: "¥" },
  { code: "HKD", label: "港币 (HKD)", symbol: "HK$" },
  { code: "EUR", label: "欧元 (EUR)", symbol: "€" },
  { code: "JPY", label: "日元 (JPY)", symbol: "JP¥" },
];

export type LineageBreakdownItem = {
  readonly label: string;
  readonly value: string;
};

export type LineageBucketEntry = {
  readonly bucket: string;
  readonly rawQty: string;
  readonly adjustedQty: string;
  readonly valuedDisplay: string;
  readonly unpriced: boolean;
};

export type LineageAccountEntry = {
  readonly accountId: number;
  readonly accountName: string;
  readonly snapshotRef: string;
  readonly sourceLabel: string;
  readonly recordedTime: string;
  readonly dataTime: string;
  readonly rawQty: string;
  readonly adjustedQty: string;
  readonly splitNote: string | null;
  readonly rawUnitPriceLabel: string | null;
  readonly rawUnitPrice: string | null;
  readonly adjustedUnitPriceLabel: string | null;
  readonly adjustedUnitPrice: string | null;
  readonly pricingLabel: string;
  readonly fxLabel: string | null;
  readonly valuedDisplay: string;
  readonly unpriced: boolean;
  readonly buckets?: readonly LineageBucketEntry[];
};

export type LineageDetail = {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly refLabel: string;
  readonly sourceLabel: string;
  readonly accountName: string;
  readonly recordedTime: string;
  readonly dataTime: string;
  readonly pricingLabel: string;
  readonly fxLabel: string | null;
  readonly breakdown: readonly LineageBreakdownItem[];
  readonly accounts: readonly LineageAccountEntry[];
  readonly note: string | null;
};

export type HoldingRowView = {
  readonly rowId: string;
  readonly name: string;
  readonly symbol: string;
  readonly market: string;
  readonly marketLabel: string;
  readonly assetClass: string;
  readonly assetClassLabel: string;
  readonly accountNames: readonly string[];
  readonly accountLabel: string;
  readonly qty: string;
  readonly rawQty: string;
  readonly splitBadge: string | null;
  readonly unitPrice: string | null;
  readonly priceSourceLabel: string;
  readonly dataTime: string;
  readonly valueDisplay: string;
  readonly valueDisplayDecimal: string | null;
  readonly valueUsd: string;
  readonly valueUsdDecimal: string | null;
  readonly weightPct: string;
  readonly stale: boolean;
  readonly unpriced: boolean;
  readonly hasUnpricedPositions: boolean;
  readonly unpricedCount: number;
  readonly unpricedNote: string | null;
  readonly qtyLineageKey: string;
  readonly valueLineageKey: string;
};

export type HoldingGroupView = {
  readonly groupKey: string;
  readonly groupTitle: string;
  readonly subtitle: string;
  readonly itemCount: number;
  readonly totalDisplay: string;
  readonly totalDisplayDecimal: string | null;
  readonly totalUsd: string;
  readonly totalUsdDecimal: string | null;
  readonly weightPct: string;
  readonly hasUnpricedPositions: boolean;
  readonly unpricedCount: number;
  readonly unpricedNote: string | null;
  readonly rows: readonly HoldingRowView[];
};

export type GapView = {
  readonly id: string;
  readonly severity: "error" | "warning" | "info";
  readonly tag: string;
  readonly title: string;
  readonly reason: string;
  readonly suggestion: string;
};

export type DailyChangeRowView = {
  readonly rowId: string;
  readonly title: string;
  readonly accountLabel: string;
  readonly reasonCode: string;
  readonly reasonLabel: string;
  readonly detail: string;
  readonly deltaDisplay: string;
  readonly deltaDisplayDecimal: string;
  readonly deltaUsd: string;
  readonly deltaUsdDecimal: string;
  readonly direction: "up" | "down" | "flat";
  readonly lineageKey: string;
};

export type PortfolioAccountStatusView = {
  readonly accountId: number;
  readonly label: string;
  readonly sourceKindLabel: string;
  readonly statusKind: "ok" | "partial" | "carried-forward" | "failed" | "never";
  readonly statusLabel: string;
  readonly positionCount: number;
  readonly totalDisplay: string;
  readonly hasUnpricedPositions: boolean;
  readonly lastUpdated: string;
};

export type PortfolioOverviewParams = {
  readonly mode?: LedgerMode;
  readonly date?: string | null;
  readonly prevDate?: string | null;
  readonly displayCurrency?: SupportedDisplayCurrency;
  readonly groupBy?: PortfolioGroupBy;
  readonly timeZone?: string;
};

export type PortfolioLineageParams = {
  readonly mode?: LedgerMode;
  readonly lineageKey: string;
  readonly date?: string | null;
  readonly prevDate?: string | null;
  readonly displayCurrency?: SupportedDisplayCurrency;
  readonly groupBy?: PortfolioGroupBy;
  readonly timeZone?: string;
};

export type DailyComparisonStatus = "ok" | "not_applicable" | "fx_unavailable";

export type PortfolioOverviewResult = {
  readonly ledgerMode: LedgerMode;
  readonly isEmpty: boolean;
  readonly selectedDate: string;
  readonly prevDate: string | null;
  readonly availableDates: readonly string[];
  readonly displayCurrency: SupportedDisplayCurrency;
  readonly supportedCurrencies: readonly CurrencyOption[];
  readonly groupBy: PortfolioGroupBy;
  readonly timeZone: string;
  readonly summary: {
    readonly totalDisplay: string;
    readonly totalDisplayDecimal: string;
    readonly totalUsd: string;
    readonly totalUsdDecimal: string;
    readonly dailyChangeDisplay: string | null;
    readonly dailyChangeDisplayDecimal: string | null;
    readonly dailyChangeCurrency: SupportedDisplayCurrency;
    readonly dailyChangeCurrencyNote: string | null;
    readonly dailyChangeUsd: string | null;
    readonly dailyChangePct: string | null;
    readonly dailyChangeDirection: "up" | "down" | "flat";
    readonly incomplete: boolean;
    readonly completenessLabel: string;
    readonly accountCount: number;
    readonly holdingCount: number;
    readonly unpricedPositionCount: number;
    readonly displayFxNote: string | null;
  };
  readonly gaps: readonly GapView[];
  readonly groups: readonly HoldingGroupView[];
  readonly dailyChanges: {
    readonly comparisonStatus: DailyComparisonStatus;
    readonly comparisonCurrency: SupportedDisplayCurrency;
    readonly comparisonWarning: string | null;
    readonly prevDate: string | null;
    readonly currDate: string;
    readonly prevTotalDisplay: string | null;
    readonly prevTotalDecimal: string | null;
    readonly currTotalDisplay: string;
    readonly currTotalDecimal: string;
    readonly rows: readonly DailyChangeRowView[];
    readonly sumDisplay: string | null;
    readonly sumDisplayDecimal: string | null;
    readonly totalDeltaDisplay: string | null;
    readonly totalDeltaDisplayDecimal: string | null;
    readonly sumMatchesTotal: boolean;
    readonly usdSumMatchesTotal: boolean;
    readonly sumUsdDecimal: string | null;
    readonly totalDeltaUsdDecimal: string | null;
    readonly verificationBadge: string;
    readonly roundingNote: string;
  };
  readonly accounts: readonly PortfolioAccountStatusView[];
};

export type SyncSourceItemView = {
  readonly id: string;
  readonly sourceName: string;
  readonly kindLabel: string;
  readonly status: "waiting" | "running" | "ok" | "partial" | "failed";
  readonly statusLabel: string;
  readonly itemSummary: string;
  readonly recordedTime: string;
  readonly reason: string | null;
  readonly suggestion: string | null;
};

export type SyncRunView = {
  readonly runId: number;
  readonly isDemo: boolean;
  readonly triggerLabel: string;
  readonly slotLabel: string;
  readonly status: "waiting" | "running" | "ok" | "partial" | "failed";
  readonly statusLabel: string;
  readonly startedTime: string;
  readonly endedTime: string | null;
  readonly summary: string;
  readonly succeededCount: number;
  readonly partialCount: number;
  readonly failedCount: number;
  readonly sources: readonly SyncSourceItemView[];
};

export type SyncHistoryResult = {
  readonly ledgerMode: LedgerMode;
  readonly isSyncing: boolean;
  readonly activeRunId: number | null;
  readonly lastCompletedSummary: string;
  readonly runs: readonly SyncRunView[];
};

export type SyncTriggerResult = {
  readonly ledgerMode: LedgerMode;
  readonly isDemo: boolean;
  readonly reused: boolean;
  readonly runId: number | null;
  readonly status: "unconfigured" | "running" | "ok" | "partial" | "failed";
  readonly statusLabel: string;
  readonly summary: string;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly startedTime: string;
  readonly endedTime: string | null;
};

export type SettingsResult = {
  readonly ledgerMode: LedgerMode;
  readonly displayCurrency: SupportedDisplayCurrency;
  readonly dailySnapshotTime: string;
  readonly snapshotTimeSaved: boolean;
  readonly recommendedSnapshotTime: string;
  readonly recommendationReason: string;
  readonly detectedMarketsLabel: string;
  readonly scheduleNotice: string;
  readonly backupTitle: string;
  readonly backupNotice: string;
  readonly purgeNotice: string;
  readonly supportedCurrencies: readonly CurrencyOption[];
};

export type SettingsUpdateParams = {
  readonly mode?: LedgerMode;
  readonly displayCurrency?: SupportedDisplayCurrency;
  readonly dailySnapshotTime?: string;
};

export type DemoActivateResult = {
  readonly mode: "demo";
  readonly ready: boolean;
  readonly message: string;
};

export type AppModeResult = {
  readonly mode: LedgerMode;
  readonly isDemo: boolean;
  readonly label: string;
  /** Strictly increasing ledger-switch counter; every write must echo it back (see mode-guard.ts). */
  readonly modeEpoch: number;
};

export type ReaderHealth = {
  readonly status: "ok";
  readonly pid: number;
  readonly role: "reader";
  readonly readOnly: true;
  readonly db: { readonly journalMode: string; readonly sqliteVersion: string };
};

export type ReaderCommands = {
  readonly health: ReaderHealth;
  readonly "portfolio.overview": PortfolioOverviewResult;
  readonly "portfolio.lineage": LineageDetail;
  readonly "sync.history": SyncHistoryResult;
  readonly "settings.get": SettingsResult;
};

export type WriterCommands = {
  readonly health: Health;
  readonly "settings.update": SettingsResult;
  readonly "sync.trigger": SyncTriggerResult;
  readonly "demo.activate": DemoActivateResult;
  readonly "system.wake": WakeResult;
};

export type DesktopErrorCode =
  | "bad-request"
  | "unknown-field"
  | "invalid-mode"
  | "invalid-date"
  | "invalid-currency"
  | "invalid-group"
  | "invalid-time"
  | "invalid-timezone"
  | "invalid-lineage-key"
  | "lineage-not-found"
  | "demo-not-ready"
  | "demo-corrupted"
  | "unauthorized"
  | "frame-too-large"
  | "timeout"
  | "unknown-command"
  | "host-unavailable"
  | "reader-unavailable"
  | "notice"
  | "busy"
  | "failed";

const ERROR_CODE_MESSAGES: Readonly<Record<DesktopErrorCode, string>> = {
  "bad-request": "请求内容格式不正确，请重新操作。",
  "unknown-field": "有不支持的选项，请刷新后重试。",
  "invalid-mode": "账本选择无效，请重新切换。",
  "invalid-date": "日期无效，请重选。",
  "invalid-currency": "不支持这个币种。",
  "invalid-group": "不支持这种分组。",
  "invalid-time": "时间格式为 00:00–23:59。",
  "invalid-timezone": "时区无效，改用本机时区。",
  "invalid-lineage-key": "出处无效，请重新点击数字。",
  "lineage-not-found": "找不到明细，请刷新后重试。",
  "demo-not-ready": "演示账本未就绪，请稍后重试。",
  "demo-corrupted": "演示账本文件已损坏，不影响正式账本。",
  unauthorized: "未授权的访问。",
  "frame-too-large": "数据太多，请换个分组后重试。",
  timeout: "加载超时，请重试。",
  "unknown-command": "不支持此操作，请重启后再试。",
  "host-unavailable": "暂时无法保存，仍可查看记录。",
  "reader-unavailable": "暂时无法读取，请稍后重试。",
  notice: "未完成，请检查后重试。",
  busy: "正在补跑每日快照，请稍后再试。",
  failed: "未完成，请重试。",
};

export function toFriendlyErrorMessage(error: unknown, fallbackCode: DesktopErrorCode = "failed"): string {
  if (error instanceof HostCommandError) {
    // `notice` carries a message written for the user (plain Chinese); still screened for technical words.
    if (error.code === "notice" && /[\u4e00-\u9fff]/.test(error.message) && findP7ForbiddenTerms(error.message).length === 0) {
      return error.message;
    }
    const mapped = ERROR_CODE_MESSAGES[error.code as DesktopErrorCode];
    if (mapped) return mapped;
    return ERROR_CODE_MESSAGES[fallbackCode];
  }
  if (error instanceof Error) {
    const nodeErr = error as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT" || nodeErr.code === "ECONNREFUSED" || nodeErr.code === "EPIPE") {
      return ERROR_CODE_MESSAGES[fallbackCode];
    }
    if (error.message.includes("exceeded") && error.message.includes("bytes")) {
      return ERROR_CODE_MESSAGES["frame-too-large"];
    }
    if (error.message.includes("did not answer") || error.message.includes("timed out")) {
      return ERROR_CODE_MESSAGES.timeout;
    }
  }
  return ERROR_CODE_MESSAGES[fallbackCode];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isReaderHealth(value: unknown): value is ReaderHealth {
  if (!isPlainObject(value)) return false;
  if (value.status !== "ok" || value.role !== "reader" || value.readOnly !== true) return false;
  if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) return false;
  if (!isPlainObject(value.db)) return false;
  return isNonEmptyString(value.db.journalMode) && isNonEmptyString(value.db.sqliteVersion);
}

function validateReaderResult<C extends keyof ReaderCommands>(cmd: C, result: unknown): ReaderCommands[C] {
  if (cmd === "health") {
    if (!isReaderHealth(result)) throw new HostCommandError("failed", "malformed reader health");
    return result as ReaderCommands[C];
  }
  if (cmd === "portfolio.overview") {
    if (
      !isPlainObject(result) ||
      !isNonEmptyString(result.selectedDate) ||
      !Array.isArray(result.availableDates) ||
      !isPlainObject(result.summary) ||
      !Array.isArray(result.groups) ||
      !isPlainObject(result.dailyChanges)
    ) {
      throw new HostCommandError("failed", "malformed portfolio.overview");
    }
    return result as ReaderCommands[C];
  }
  if (cmd === "portfolio.lineage") {
    if (
      !isPlainObject(result) ||
      !isNonEmptyString(result.id) ||
      !isNonEmptyString(result.title) ||
      !Array.isArray(result.breakdown) ||
      !Array.isArray(result.accounts)
    ) {
      throw new HostCommandError("failed", "malformed portfolio.lineage");
    }
    return result as ReaderCommands[C];
  }
  if (cmd === "sync.history") {
    if (!isPlainObject(result) || typeof result.isSyncing !== "boolean" || !Array.isArray(result.runs)) {
      throw new HostCommandError("failed", "malformed sync.history");
    }
    return result as ReaderCommands[C];
  }
  if (cmd === "settings.get") {
    if (
      !isPlainObject(result) ||
      !isNonEmptyString(result.displayCurrency) ||
      !isNonEmptyString(result.dailySnapshotTime) ||
      typeof result.snapshotTimeSaved !== "boolean"
    ) {
      throw new HostCommandError("failed", "malformed settings.get");
    }
    return result as ReaderCommands[C];
  }
  throw new HostCommandError("unknown-command", String(cmd));
}

function validateWriterResult<C extends keyof WriterCommands>(cmd: C, result: unknown): WriterCommands[C] {
  if (cmd === "health") {
    if (!isHealth(result)) throw new HostCommandError("failed", "malformed host health");
    return result as WriterCommands[C];
  }
  if (cmd === "settings.update") {
    if (
      !isPlainObject(result) ||
      !isNonEmptyString(result.displayCurrency) ||
      !isNonEmptyString(result.dailySnapshotTime) ||
      typeof result.snapshotTimeSaved !== "boolean"
    ) {
      throw new HostCommandError("failed", "malformed settings.update");
    }
    return result as WriterCommands[C];
  }
  if (cmd === "sync.trigger") {
    if (!isPlainObject(result) || !isNonEmptyString(result.status) || !isNonEmptyString(result.statusLabel)) {
      throw new HostCommandError("failed", "malformed sync.trigger");
    }
    return result as WriterCommands[C];
  }
  if (cmd === "demo.activate") {
    if (!isPlainObject(result) || result.mode !== "demo" || typeof result.ready !== "boolean") {
      throw new HostCommandError("failed", "malformed demo.activate");
    }
    return result as WriterCommands[C];
  }
  if (cmd === "system.wake") {
    if (
      !isPlainObject(result) ||
      typeof result.advisorRuns !== "number" ||
      (result.catchUp !== "ran" && result.catchUp !== "skipped")
    ) {
      throw new HostCommandError("failed", "malformed system.wake");
    }
    return result as WriterCommands[C];
  }
  throw new HostCommandError("unknown-command", String(cmd));
}

export function requestDesktopReader<C extends keyof ReaderCommands>(
  socketPath: string,
  cmd: C,
  params?: Record<string, unknown>,
  timeoutMs = 5000,
  authToken?: string,
): Promise<ReaderCommands[C]> {
  const maxFrameBytes = cmd === "health" ? MAX_FRAME_BYTES : MAX_RESPONSE_FRAME_BYTES;
  return requestSocket(socketPath, cmd, {
    ...(params !== undefined ? { params } : {}),
    ...(authToken !== undefined ? { authToken } : {}),
    timeoutMs,
    maxFrameBytes,
    validate: (result) => validateReaderResult(cmd, result),
  });
}

export function requestDesktopWriter<C extends keyof WriterCommands>(
  socketPath: string,
  cmd: C,
  params?: Record<string, unknown>,
  timeoutMs = 15000,
  authToken?: string,
): Promise<WriterCommands[C]> {
  const maxFrameBytes = cmd === "health" ? MAX_FRAME_BYTES : MAX_RESPONSE_FRAME_BYTES;
  return requestSocket(socketPath, cmd, {
    ...(params !== undefined ? { params } : {}),
    ...(authToken !== undefined ? { authToken } : {}),
    timeoutMs,
    maxFrameBytes,
    validate: (result) => validateWriterResult(cmd, result),
  });
}
