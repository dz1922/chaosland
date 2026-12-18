import type { DatabaseSync } from "node:sqlite";
import { type Instant, instantFromDate } from "@chaosland/kernel";
import type { McpHttpServer } from "@chaosland/mcp";

export type LedgerDeltaSummary = {
  readonly newCaptureCount: number;
  readonly newSnapshotCount: number;
  readonly newImportCount: number;
  readonly newCorrectionCount: number;
  readonly newRunCount: number;
  readonly newPriceFetchCount: number;
  readonly newPricePointCount: number;
  readonly latestCaptureAsOf: Instant | null;
  readonly latestEventAt: Instant | null;
  readonly hasChanges: boolean;
};

export type TurnContext = {
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly knownAt: Instant;
  readonly previousKnownAt: Instant | null;
  readonly systemNotice: string | null;
  readonly dataCutoffFooter: string;
  readonly ledgerChanges: LedgerDeltaSummary;
};

export type RecordedToolCall = {
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly knownAt: Instant;
  readonly recordedAt: Instant;
  readonly factIds: readonly string[];
};

export type TurnCoordinatorOptions = {
  readonly db: DatabaseSync;
  readonly now?: () => Date;
  readonly timeZone?: string;
  readonly mcpServer?: Pick<McpHttpServer, "updateSessionKnownAt">;
};

type SessionTurnState = {
  turnIndex: number;
  knownAt: Instant;
};

function formatLocalParts(instant: Instant, timeZone: string): { mm: string; dd: string; hh: string; min: string } {
  const date = new Date(instant);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
  const rawHour = get("hour");
  return {
    mm: get("month"),
    dd: get("day"),
    hh: rawHour === "24" ? "00" : rawHour,
    min: get("minute"),
  };
}

export function formatDataCutoffFooter(knownAt: Instant, timeZone = "Asia/Shanghai"): string {
  const { hh, min } = formatLocalParts(knownAt, timeZone);
  return `数据截至 ${hh}:${min}`;
}

export function formatLocalMonthDayTime(instant: Instant, timeZone = "Asia/Shanghai"): string {
  const { mm, dd, hh, min } = formatLocalParts(instant, timeZone);
  return `${mm}-${dd} ${hh}:${min}`;
}

function emptyDelta(): LedgerDeltaSummary {
  return {
    newCaptureCount: 0,
    newSnapshotCount: 0,
    newImportCount: 0,
    newCorrectionCount: 0,
    newRunCount: 0,
    newPriceFetchCount: 0,
    newPricePointCount: 0,
    latestCaptureAsOf: null,
    latestEventAt: null,
    hasChanges: false,
  };
}

function detectLedgerChangesBetween(db: DatabaseSync, fromExclusive: Instant, toInclusive: Instant): LedgerDeltaSummary {
  const captureStats = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN origin_kind = 'run' THEN 1 ELSE 0 END) AS snapshots,
         SUM(CASE WHEN origin_kind = 'import' THEN 1 ELSE 0 END) AS imports,
         SUM(CASE WHEN origin_kind = 'correction' THEN 1 ELSE 0 END) AS corrections,
         MAX(as_of) AS latest_as_of,
         MAX(recorded_at) AS latest_rec
       FROM capture
       WHERE recorded_at > ? AND recorded_at <= ?`,
    )
    .get(fromExclusive, toInclusive) as {
    readonly total: number;
    readonly snapshots: number | null;
    readonly imports: number | null;
    readonly corrections: number | null;
    readonly latest_as_of: Instant | null;
    readonly latest_rec: Instant | null;
  };

  const runStats = db
    .prepare(
      `SELECT COUNT(*) AS total, MAX(COALESCE(ended_at, started_at)) AS latest_at
       FROM run
       WHERE (started_at > ? AND started_at <= ?)
          OR (ended_at IS NOT NULL AND ended_at > ? AND ended_at <= ?)`,
    )
    .get(fromExclusive, toInclusive, fromExclusive, toInclusive) as {
    readonly total: number;
    readonly latest_at: Instant | null;
  };

  const priceFetchStats = db
    .prepare(
      `SELECT COUNT(*) AS total, MAX(recorded_at) AS latest_rec
       FROM price_fetch
       WHERE recorded_at > ? AND recorded_at <= ?`,
    )
    .get(fromExclusive, toInclusive) as { readonly total: number; readonly latest_rec: Instant | null };

  const pricePointStats = db
    .prepare(
      `SELECT COUNT(*) AS total, MAX(recorded_at) AS latest_rec
       FROM price_point
       WHERE recorded_at > ? AND recorded_at <= ?`,
    )
    .get(fromExclusive, toInclusive) as { readonly total: number; readonly latest_rec: Instant | null };

  const newCaptureCount = Number(captureStats.total ?? 0);
  const newSnapshotCount = Number(captureStats.snapshots ?? 0);
  const newImportCount = Number(captureStats.imports ?? 0);
  const newCorrectionCount = Number(captureStats.corrections ?? 0);
  const newRunCount = Number(runStats.total ?? 0);
  const newPriceFetchCount = Number(priceFetchStats.total ?? 0);
  const newPricePointCount = Number(pricePointStats.total ?? 0);

  const candidates = [captureStats.latest_rec, runStats.latest_at, priceFetchStats.latest_rec, pricePointStats.latest_rec].filter(
    (t): t is Instant => t !== null,
  );
  candidates.sort();
  const latestEventAt = candidates.length > 0 ? (candidates[candidates.length - 1] ?? null) : null;

  const hasChanges = newCaptureCount > 0 || newRunCount > 0 || newPriceFetchCount > 0 || newPricePointCount > 0;
  return {
    newCaptureCount,
    newSnapshotCount,
    newImportCount,
    newCorrectionCount,
    newRunCount,
    newPriceFetchCount,
    newPricePointCount,
    latestCaptureAsOf: captureStats.latest_as_of ?? null,
    latestEventAt,
    hasChanges,
  };
}

function buildChineseSystemNotice(delta: LedgerDeltaSummary, timeZone: string): string | null {
  if (!delta.hasChanges) return null;

  if (delta.newSnapshotCount > 0 && delta.latestCaptureAsOf) {
    const labelTime = formatLocalMonthDayTime(delta.latestCaptureAsOf, timeZone);
    return `账本已更新：${labelTime} 快照`;
  }

  const parts: string[] = [];
  if (delta.newImportCount > 0) parts.push("补录持仓");
  if (delta.newCorrectionCount > 0) parts.push("持仓更正");
  if (delta.newRunCount > 0) parts.push("同步记录");
  if (delta.newPriceFetchCount > 0 || delta.newPricePointCount > 0) parts.push("行情更新");

  const refTime = delta.latestCaptureAsOf ?? delta.latestEventAt;
  const timeText = refTime ? `${formatLocalMonthDayTime(refTime, timeZone)} ` : "";
  return `账本已更新：${timeText}${parts.join("、") || "数据变更"}`;
}

/**
 * Coordinates per-turn `knownAt` advancement (04 §8-B / §8-S).
 * Every user turn locks a single `knownAt` across all tool calls in that turn,
 * emits a Chinese system notice when new ledger facts arrived since the previous turn,
 * formats the standard "数据截至 HH:MM" footer, and records tool call timestamps for replay.
 */
export class TurnCoordinator {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly timeZone: string;
  private readonly mcpServer: Pick<McpHttpServer, "updateSessionKnownAt"> | undefined;
  private readonly sessions = new Map<string, SessionTurnState>();
  private readonly toolCallLog: RecordedToolCall[] = [];

  constructor(options: TurnCoordinatorOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? "Asia/Shanghai";
    this.mcpServer = options.mcpServer;
  }

  beginTurn(sessionId: string): TurnContext {
    const previous = this.sessions.get(sessionId);
    const knownAt = instantFromDate(this.now());
    const turnIndex = (previous?.turnIndex ?? 0) + 1;
    const previousKnownAt = previous?.knownAt ?? null;

    if (previousKnownAt !== null && knownAt < previousKnownAt) {
      throw new Error(`Clock moved backwards for session '${sessionId}': ${knownAt} < ${previousKnownAt}`);
    }

    const ledgerChanges = previousKnownAt !== null ? detectLedgerChangesBetween(this.db, previousKnownAt, knownAt) : emptyDelta();
    const systemNotice = buildChineseSystemNotice(ledgerChanges, this.timeZone);
    const dataCutoffFooter = formatDataCutoffFooter(knownAt, this.timeZone);

    this.sessions.set(sessionId, { turnIndex, knownAt });
    this.mcpServer?.updateSessionKnownAt(sessionId, knownAt);

    return {
      sessionId,
      turnIndex,
      knownAt,
      previousKnownAt,
      systemNotice,
      dataCutoffFooter,
      ledgerChanges,
    };
  }

  getCurrentKnownAt(sessionId: string): Instant | null {
    return this.sessions.get(sessionId)?.knownAt ?? null;
  }

  getCurrentTurnIndex(sessionId: string): number {
    return this.sessions.get(sessionId)?.turnIndex ?? 0;
  }

  recordToolCall(input: {
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly knownAt?: Instant;
    readonly factIds?: readonly string[];
  }): RecordedToolCall {
    const state = this.sessions.get(input.sessionId);
    if (!state) {
      throw new Error(`No active turn for session '${input.sessionId}'; call beginTurn first`);
    }
    const lockedKnownAt = state.knownAt;
    if (input.knownAt !== undefined && input.knownAt !== lockedKnownAt) {
      throw new Error(
        `Tool call '${input.toolName}' attempted to use knownAt '${input.knownAt}', but turn ${state.turnIndex} is locked to '${lockedKnownAt}'`,
      );
    }
    const entry: RecordedToolCall = {
      sessionId: input.sessionId,
      turnIndex: state.turnIndex,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      knownAt: lockedKnownAt,
      recordedAt: instantFromDate(this.now()),
      factIds: [...(input.factIds ?? [])],
    };
    this.toolCallLog.push(entry);
    return entry;
  }

  getToolCallAuditLog(sessionId?: string): readonly RecordedToolCall[] {
    if (sessionId === undefined) return [...this.toolCallLog];
    return this.toolCallLog.filter((item) => item.sessionId === sessionId);
  }

  appendFooterToAnswer(answerText: string, sessionId: string): string {
    const knownAt = this.getCurrentKnownAt(sessionId);
    if (!knownAt) {
      throw new Error(`No active turn for session '${sessionId}'`);
    }
    const footer = formatDataCutoffFooter(knownAt, this.timeZone);
    const trimmed = answerText.trimEnd();
    if (trimmed.endsWith(footer)) return trimmed;
    return `${trimmed}\n\n${footer}`;
  }
}
