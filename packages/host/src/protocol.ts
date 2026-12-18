import { connect } from "node:net";

export const MAX_FRAME_BYTES = 64 * 1024;
export const MAX_RESPONSE_FRAME_BYTES = 1024 * 1024;

export type Health = {
  readonly status: "ok";
  readonly pid: number;
  readonly db: { readonly journalMode: string; readonly sqliteVersion: string };
  readonly mcp: "attached" | "detached";
};

export type McpSession = {
  readonly sessionId: string;
  readonly url: string;
  readonly token: string;
  readonly expiresAt: number;
};

export type PortfolioGroupBy = "instrument" | "account" | "market" | "assetClass";
export type SupportedDisplayCurrency = "USD" | "CNY" | "HKD" | "EUR" | "JPY";

export type CurrencyOption = {
  readonly code: SupportedDisplayCurrency;
  readonly label: string;
  readonly symbol: string;
};

export type LineageBreakdownItem = {
  readonly label: string;
  readonly value: string;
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
  readonly valueDisplayDecimal: string;
  readonly valueUsd: string;
  readonly valueUsdDecimal: string;
  readonly weightPct: string;
  readonly stale: boolean;
  readonly unpriced: boolean;
  readonly qtyLineage: LineageDetail;
  readonly valueLineage: LineageDetail;
};

export type HoldingGroupView = {
  readonly groupKey: string;
  readonly groupTitle: string;
  readonly subtitle: string;
  readonly itemCount: number;
  readonly totalDisplay: string;
  readonly totalDisplayDecimal: string;
  readonly totalUsd: string;
  readonly totalUsdDecimal: string;
  readonly weightPct: string;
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
  readonly lineage: LineageDetail;
};

export type PortfolioAccountStatusView = {
  readonly accountId: number;
  readonly label: string;
  readonly sourceKindLabel: string;
  readonly statusKind: "ok" | "partial" | "carried-forward" | "failed" | "never";
  readonly statusLabel: string;
  readonly positionCount: number;
  readonly totalDisplay: string;
  readonly lastUpdated: string;
};

export type PortfolioOverviewParams = {
  readonly date?: string | null;
  readonly prevDate?: string | null;
  readonly displayCurrency?: string;
  readonly groupBy?: PortfolioGroupBy;
};

export type PortfolioOverviewResult = {
  readonly selectedDate: string;
  readonly prevDate: string | null;
  readonly availableDates: readonly string[];
  readonly displayCurrency: SupportedDisplayCurrency;
  readonly supportedCurrencies: readonly CurrencyOption[];
  readonly groupBy: PortfolioGroupBy;
  readonly summary: {
    readonly totalDisplay: string;
    readonly totalDisplayDecimal: string;
    readonly totalUsd: string;
    readonly totalUsdDecimal: string;
    readonly dailyChangeDisplay: string | null;
    readonly dailyChangeDisplayDecimal: string | null;
    readonly dailyChangeUsd: string | null;
    readonly dailyChangePct: string | null;
    readonly dailyChangeDirection: "up" | "down" | "flat";
    readonly incomplete: boolean;
    readonly completenessLabel: string;
    readonly accountCount: number;
    readonly holdingCount: number;
    readonly displayFxNote: string | null;
  };
  readonly gaps: readonly GapView[];
  readonly groups: readonly HoldingGroupView[];
  readonly dailyChanges: {
    readonly prevDate: string | null;
    readonly currDate: string;
    readonly rows: readonly DailyChangeRowView[];
    readonly sumDisplayDecimal: string;
    readonly totalDeltaDisplayDecimal: string;
    readonly totalDeltaDisplay: string;
    readonly sumMatchesTotal: boolean;
    readonly sumUsdDecimal: string;
    readonly totalDeltaUsdDecimal: string;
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
  readonly isSyncing: boolean;
  readonly activeRunId: number | null;
  readonly lastCompletedSummary: string;
  readonly runs: readonly SyncRunView[];
};

export type SyncTriggerResult = {
  readonly reused: boolean;
  readonly runId: number;
  readonly status: "running" | "ok" | "partial" | "failed";
  readonly statusLabel: string;
  readonly summary: string;
  readonly succeededCount: number;
  readonly failedCount: number;
  readonly startedTime: string;
  readonly endedTime: string | null;
};

export type SettingsResult = {
  readonly displayCurrency: SupportedDisplayCurrency;
  readonly dailySnapshotTime: string;
  readonly recommendedSnapshotTime: string;
  readonly recommendationReason: string;
  readonly detectedMarketsLabel: string;
  readonly backupTitle: string;
  readonly backupNotice: string;
  readonly purgeNotice: string;
  readonly supportedCurrencies: readonly CurrencyOption[];
};

export type SettingsUpdateParams = {
  readonly displayCurrency?: string;
  readonly dailySnapshotTime?: string;
};

/** Commands on the public host socket and what each returns. Session issuance is restricted to parentPort. */
export type HostCommands = {
  readonly health: Health;
  readonly "portfolio.overview": PortfolioOverviewResult;
  readonly "sync.history": SyncHistoryResult;
  readonly "sync.trigger": SyncTriggerResult;
  readonly "settings.get": SettingsResult;
  readonly "settings.update": SettingsResult;
};

export type HostCommandParams = {
  readonly health: undefined;
  readonly "portfolio.overview": PortfolioOverviewParams | undefined;
  readonly "sync.history": undefined;
  readonly "sync.trigger": undefined;
  readonly "settings.get": undefined;
  readonly "settings.update": SettingsUpdateParams;
};

export type HostCommand = keyof HostCommands;

export type HostRequest = {
  readonly id: number;
  readonly cmd: HostCommand;
  readonly params?: Record<string, unknown>;
};
export type HostError = { readonly code: string; readonly message: string };
export type HostResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: HostError };

export const HOST_COMMANDS: readonly HostCommand[] = [
  "health",
  "portfolio.overview",
  "sync.history",
  "sync.trigger",
  "settings.get",
  "settings.update",
];

export function isHostCommand(value: unknown): value is HostCommand {
  return typeof value === "string" && HOST_COMMANDS.includes(value as HostCommand);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isHealth(value: unknown): value is Health {
  if (!isPlainObject(value)) return false;
  if (value.status !== "ok") return false;
  if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) return false;
  if (!isPlainObject(value.db)) return false;
  if (!isNonEmptyString(value.db.journalMode) || !isNonEmptyString(value.db.sqliteVersion)) return false;
  if (value.mcp !== "attached" && value.mcp !== "detached") return false;
  return true;
}

function isPortfolioOverviewResult(value: unknown): value is PortfolioOverviewResult {
  if (!isPlainObject(value)) return false;
  return (
    isNonEmptyString(value.selectedDate) &&
    Array.isArray(value.availableDates) &&
    isNonEmptyString(value.displayCurrency) &&
    Array.isArray(value.supportedCurrencies) &&
    isNonEmptyString(value.groupBy) &&
    isPlainObject(value.summary) &&
    Array.isArray(value.gaps) &&
    Array.isArray(value.groups) &&
    isPlainObject(value.dailyChanges) &&
    Array.isArray(value.accounts)
  );
}

function isSyncHistoryResult(value: unknown): value is SyncHistoryResult {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.isSyncing === "boolean" &&
    (value.activeRunId === null || typeof value.activeRunId === "number") &&
    typeof value.lastCompletedSummary === "string" &&
    Array.isArray(value.runs)
  );
}

function isSyncTriggerResult(value: unknown): value is SyncTriggerResult {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.reused === "boolean" &&
    typeof value.runId === "number" &&
    isNonEmptyString(value.status) &&
    isNonEmptyString(value.statusLabel) &&
    typeof value.summary === "string"
  );
}

function isSettingsResult(value: unknown): value is SettingsResult {
  if (!isPlainObject(value)) return false;
  return (
    isNonEmptyString(value.displayCurrency) &&
    isNonEmptyString(value.dailySnapshotTime) &&
    isNonEmptyString(value.recommendedSnapshotTime) &&
    Array.isArray(value.supportedCurrencies)
  );
}

function validateCommandResult<C extends HostCommand>(cmd: C, result: unknown): HostCommands[C] {
  if (cmd === "health") {
    if (!isHealth(result)) {
      throw new Error("host returned malformed health result");
    }
    return result as HostCommands[C];
  }
  if (cmd === "portfolio.overview") {
    if (!isPortfolioOverviewResult(result)) {
      throw new Error("host returned malformed portfolio.overview result");
    }
    return result as HostCommands[C];
  }
  if (cmd === "sync.history") {
    if (!isSyncHistoryResult(result)) {
      throw new Error("host returned malformed sync.history result");
    }
    return result as HostCommands[C];
  }
  if (cmd === "sync.trigger") {
    if (!isSyncTriggerResult(result)) {
      throw new Error("host returned malformed sync.trigger result");
    }
    return result as HostCommands[C];
  }
  if (cmd === "settings.get" || cmd === "settings.update") {
    if (!isSettingsResult(result)) {
      throw new Error(`host returned malformed ${cmd} result`);
    }
    return result as HostCommands[C];
  }
  throw new Error(`unsupported host command: ${String(cmd)}`);
}

function parseHostResponse(line: string, expectedId: number): HostResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error("host returned malformed JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new Error("host response must be a JSON object");
  }
  if (typeof parsed.id !== "number" || !Number.isSafeInteger(parsed.id) || parsed.id !== expectedId) {
    throw new Error("host response id mismatch");
  }
  if (typeof parsed.ok !== "boolean") {
    throw new Error("host response missing boolean ok field");
  }
  if (parsed.ok) {
    if (!("result" in parsed) || parsed.result === undefined) {
      throw new Error("host response missing result");
    }
    return { id: parsed.id, ok: true, result: parsed.result };
  }
  if (!isPlainObject(parsed.error) || typeof parsed.error.code !== "string" || typeof parsed.error.message !== "string") {
    throw new Error("host error response malformed");
  }
  return { id: parsed.id, ok: false, error: { code: parsed.error.code, message: parsed.error.message } };
}

/** One request per connection over newline-delimited JSON. */
export function requestHost<C extends HostCommand>(
  socketPath: string,
  cmd: C,
  timeoutMs = 5000,
  maxFrameBytes?: number,
  params?: HostCommandParams[C],
): Promise<HostCommands[C]> {
  const effectiveMaxFrameBytes = maxFrameBytes ?? (cmd === "health" ? MAX_FRAME_BYTES : MAX_RESPONSE_FRAME_BYTES);
  const requestId = 1;
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      socket.destroy();
      reject(error);
    };

    const succeed = (result: HostCommands[C]) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      socket.destroy();
      resolve(result);
    };

    // Total whole-frame deadline rather than an idle timer so slow trickle responses cannot stall indefinitely.
    const deadlineTimer = setTimeout(() => fail(new Error(`host did not answer ${cmd} within ${timeoutMs} ms`)), timeoutMs);
    socket.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
    socket.on("connect", () => {
      const payload: HostRequest =
        params !== undefined ? { id: requestId, cmd, params: params as Record<string, unknown> } : { id: requestId, cmd };
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex < 0) {
        totalBytes += chunk.length;
        if (totalBytes > effectiveMaxFrameBytes) {
          fail(new Error(`host response exceeded ${effectiveMaxFrameBytes} bytes`));
          return;
        }
        chunks.push(chunk);
        return;
      }

      const frameSlice = chunk.subarray(0, newlineIndex);
      const frameBytes = totalBytes + frameSlice.length;
      if (frameBytes > effectiveMaxFrameBytes) {
        fail(new Error(`host response exceeded ${effectiveMaxFrameBytes} bytes`));
        return;
      }
      chunks.push(frameSlice);
      let raw = Buffer.concat(chunks, frameBytes);
      if (raw.length > 0 && raw[raw.length - 1] === 0x0d) {
        raw = raw.subarray(0, raw.length - 1);
      }

      let response: HostResponse;
      try {
        response = parseHostResponse(raw.toString("utf8"), requestId);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      if (response.ok) {
        try {
          succeed(validateCommandResult(cmd, response.result));
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      } else {
        fail(new Error(`${response.error.code}: ${response.error.message}`));
      }
    });
    socket.on("end", () => {
      if (!settled) fail(new Error("host closed connection before responding"));
    });
    socket.on("close", () => {
      if (!settled) fail(new Error("host closed connection before responding"));
    });
  });
}
