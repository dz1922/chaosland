import { randomUUID } from "node:crypto";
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
  readonly newFundamentalPointCount: number;
  readonly newCorporateActionCount: number;
  readonly latestCaptureAsOf: Instant | null;
  readonly latestEventAt: Instant | null;
  readonly hasChanges: boolean;
};

export type TurnHandle = {
  readonly turnId: string;
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly turnSeq: number;
  readonly knownAt: Instant;
  readonly previousKnownAt: Instant | null;
  readonly systemNotice: string | null;
  readonly dataCutoffFooter: string;
  readonly ledgerChanges: LedgerDeltaSummary;
};

export type TurnContext = TurnHandle;

export type RecordedToolCall = {
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly turnIndex: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly knownAt: Instant | null;
  readonly recordedAt: Instant;
  readonly factIds: readonly string[];
  readonly isError: boolean;
  readonly errorCode?: string;
};

export type TurnCoordinatorMcpSync = (
  | Pick<McpHttpServer, "setSessionTurn">
  | Pick<McpHttpServer, "updateSessionKnownAt">
  | Pick<McpHttpServer, "setSessionTurn" | "updateSessionKnownAt">
) &
  Partial<Pick<McpHttpServer, "getSessionContext">>;

export type TurnCoordinatorOptions = {
  readonly db: DatabaseSync;
  readonly now?: () => Date;
  readonly timeZone?: string;
  readonly mcpServer?: TurnCoordinatorMcpSync;
};

type SessionTurnState = {
  readonly turnId: string;
  readonly turnIndex: number;
  readonly knownAt: Instant;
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

export function formatTurnFooter(turn: Pick<TurnHandle, "knownAt">, timeZone = "Asia/Shanghai"): string {
  return formatDataCutoffFooter(turn.knownAt, timeZone);
}

export function formatLocalMonthDayTime(instant: Instant, timeZone = "Asia/Shanghai"): string {
  const { mm, dd, hh, min } = formatLocalParts(instant, timeZone);
  return `${mm}-${dd} ${hh}:${min}`;
}

function emptyDelta(): LedgerDeltaSummary {
  return Object.freeze({
    newCaptureCount: 0,
    newSnapshotCount: 0,
    newImportCount: 0,
    newCorrectionCount: 0,
    newRunCount: 0,
    newPriceFetchCount: 0,
    newPricePointCount: 0,
    newFundamentalPointCount: 0,
    newCorporateActionCount: 0,
    latestCaptureAsOf: null,
    latestEventAt: null,
    hasChanges: false,
  });
}

export function detectChangesSince(db: DatabaseSync, fromExclusive: Instant, toInclusive: Instant): LedgerDeltaSummary {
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

  const fundamentalStats = db
    .prepare(
      `SELECT COUNT(*) AS total, MAX(recorded_at) AS latest_rec
       FROM fundamental_point
       WHERE recorded_at > ? AND recorded_at <= ?`,
    )
    .get(fromExclusive, toInclusive) as { readonly total: number; readonly latest_rec: Instant | null };

  const corporateActionStats = db
    .prepare(
      `SELECT COUNT(*) AS total, MAX(recorded_at) AS latest_rec
       FROM corporate_action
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
  const newFundamentalPointCount = Number(fundamentalStats.total ?? 0);
  const newCorporateActionCount = Number(corporateActionStats.total ?? 0);

  const candidates = [
    captureStats.latest_rec,
    runStats.latest_at,
    priceFetchStats.latest_rec,
    pricePointStats.latest_rec,
    fundamentalStats.latest_rec,
    corporateActionStats.latest_rec,
  ].filter((t): t is Instant => t !== null);
  candidates.sort();
  const latestEventAt = candidates.length > 0 ? (candidates[candidates.length - 1] ?? null) : null;

  const hasChanges =
    newCaptureCount > 0 ||
    newRunCount > 0 ||
    newPriceFetchCount > 0 ||
    newPricePointCount > 0 ||
    newFundamentalPointCount > 0 ||
    newCorporateActionCount > 0;

  return Object.freeze({
    newCaptureCount,
    newSnapshotCount,
    newImportCount,
    newCorrectionCount,
    newRunCount,
    newPriceFetchCount,
    newPricePointCount,
    newFundamentalPointCount,
    newCorporateActionCount,
    latestCaptureAsOf: captureStats.latest_as_of ?? null,
    latestEventAt,
    hasChanges,
  });
}

function buildChineseSystemNotice(delta: LedgerDeltaSummary, timeZone: string): string | null {
  if (!delta.hasChanges) return null;

  if (
    delta.newSnapshotCount > 0 &&
    delta.latestCaptureAsOf &&
    delta.newFundamentalPointCount === 0 &&
    delta.newCorporateActionCount === 0
  ) {
    const labelTime = formatLocalMonthDayTime(delta.latestCaptureAsOf, timeZone);
    return `账本已更新：${labelTime} 快照`;
  }

  const parts: string[] = [];
  if (delta.newSnapshotCount > 0) parts.push("快照");
  if (delta.newImportCount > 0) parts.push("补录持仓");
  if (delta.newCorrectionCount > 0) parts.push("持仓更正");
  if (delta.newRunCount > 0 && delta.newSnapshotCount === 0) parts.push("同步记录");
  if (delta.newPriceFetchCount > 0 || delta.newPricePointCount > 0) parts.push("行情更新");
  if (delta.newFundamentalPointCount > 0) parts.push("财报更新");
  if (delta.newCorporateActionCount > 0) parts.push("公司行动更新");

  const refTime = delta.latestCaptureAsOf ?? delta.latestEventAt;
  const timeText = refTime ? `${formatLocalMonthDayTime(refTime, timeZone)} ` : "";
  return `账本已更新：${timeText}${parts.join("、") || "数据变更"}`;
}

/**
 * Coordinates per-turn `knownAt` advancement (04 §8-B / §8-S).
 * Every user turn atomically locks a single `knownAt` in both the coordinator and MCP session,
 * returns an immutable TurnHandle, emits a Chinese system notice when any ledger table changed
 * since the previous turn, formats turn-bound "数据截至 HH:MM" footers, and audits both
 * successful and failed tool calls.
 */
export class TurnCoordinator {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly timeZone: string;
  private readonly mcpServer: TurnCoordinatorMcpSync | undefined;
  private readonly sessions = new Map<string, SessionTurnState>();
  private readonly turnsById = new Map<string, TurnHandle>();
  private readonly toolCallLog: RecordedToolCall[] = [];

  constructor(options: TurnCoordinatorOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? "Asia/Shanghai";
    this.mcpServer = options.mcpServer;
  }

  beginTurn(sessionId: string): TurnHandle {
    const previous = this.sessions.get(sessionId);
    const knownAt = instantFromDate(this.now());
    const turnIndex = (previous?.turnIndex ?? 0) + 1;
    const previousKnownAt = previous?.knownAt ?? null;

    if (previousKnownAt !== null && knownAt < previousKnownAt) {
      throw new Error(`Clock moved backwards for session '${sessionId}': ${knownAt} < ${previousKnownAt}`);
    }

    const ledgerChanges = previousKnownAt !== null ? detectChangesSince(this.db, previousKnownAt, knownAt) : emptyDelta();
    const systemNotice = buildChineseSystemNotice(ledgerChanges, this.timeZone);
    const dataCutoffFooter = formatDataCutoffFooter(knownAt, this.timeZone);
    const turnId = `turn_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

    let syncedTurnSeq: number | undefined;
    // Atomically synchronize MCP session active turn (turnId + knownAt); roll back and throw on any failure.
    if (this.mcpServer) {
      let updated = false;
      try {
        if ("setSessionTurn" in this.mcpServer && typeof this.mcpServer.setSessionTurn === "function") {
          updated = this.mcpServer.setSessionTurn(sessionId, { turnId, knownAt, turnIndex });
          if (updated && typeof this.mcpServer.getSessionContext === "function") {
            syncedTurnSeq = this.mcpServer.getSessionContext(sessionId)?.activeTurn?.turnSeq;
          }
        } else if ("updateSessionKnownAt" in this.mcpServer && typeof this.mcpServer.updateSessionKnownAt === "function") {
          updated = this.mcpServer.updateSessionKnownAt(sessionId, knownAt);
        }
      } catch (err) {
        if (previous) {
          this.sessions.set(sessionId, previous);
        } else {
          this.sessions.delete(sessionId);
        }
        throw err;
      }
      if (!updated) {
        if (previous) {
          this.sessions.set(sessionId, previous);
        } else {
          this.sessions.delete(sessionId);
        }
        throw new Error(
          `Failed to synchronize MCP session '${sessionId}' turn '${turnId}' (${knownAt}); session does not exist or has expired`,
        );
      }
    }

    const turnSeq = syncedTurnSeq ?? turnIndex;
    const nextState: SessionTurnState = Object.freeze({ turnId, turnIndex, knownAt });
    this.sessions.set(sessionId, nextState);

    const handle: TurnHandle = Object.freeze({
      turnId,
      sessionId,
      turnIndex,
      turnSeq,
      knownAt,
      previousKnownAt,
      systemNotice,
      dataCutoffFooter,
      ledgerChanges,
    });
    this.turnsById.set(turnId, handle);
    return handle;
  }

  detectChangesSince(fromExclusive: Instant, toInclusive: Instant): LedgerDeltaSummary {
    return detectChangesSince(this.db, fromExclusive, toInclusive);
  }

  getCurrentKnownAt(sessionId: string): Instant | null {
    return this.sessions.get(sessionId)?.knownAt ?? null;
  }

  getCurrentTurnIndex(sessionId: string): number {
    return this.sessions.get(sessionId)?.turnIndex ?? 0;
  }

  getTurnHandle(turnId: string): TurnHandle | undefined {
    return this.turnsById.get(turnId);
  }

  getActiveTurn(sessionId: string): TurnHandle | undefined {
    const state = this.sessions.get(sessionId);
    return state ? this.turnsById.get(state.turnId) : undefined;
  }

  formatTurnFooter(turn: Pick<TurnHandle, "knownAt">): string {
    return formatTurnFooter(turn, this.timeZone);
  }

  recordToolCall(input: {
    readonly sessionId: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly turnId?: string | null;
    readonly knownAt?: Instant | null;
    readonly factIds?: readonly string[];
    readonly isError?: boolean;
    readonly errorCode?: string;
    readonly turn?: Pick<TurnHandle, "turnId" | "turnIndex" | "knownAt" | "sessionId">;
  }): RecordedToolCall {
    const isError = input.isError === true;
    const boundTurn = input.turn;
    const state = this.sessions.get(input.sessionId);

    if (boundTurn && boundTurn.sessionId !== input.sessionId) {
      throw new Error(`TurnHandle '${boundTurn.turnId}' does not belong to session '${input.sessionId}'`);
    }

    const effectiveTurnId = boundTurn?.turnId ?? (input.turnId !== undefined ? input.turnId : (state?.turnId ?? null));
    const effectiveTurnIndex = boundTurn?.turnIndex ?? state?.turnIndex ?? 0;
    const effectiveKnownAt = boundTurn?.knownAt ?? state?.knownAt ?? input.knownAt ?? null;

    if (!effectiveKnownAt && !isError) {
      throw new Error(`No active turn for session '${input.sessionId}'; call beginTurn first`);
    }

    const lockedTurnKnownAt = boundTurn?.knownAt ?? state?.knownAt ?? null;
    if (
      !isError &&
      lockedTurnKnownAt !== null &&
      input.knownAt !== undefined &&
      input.knownAt !== null &&
      input.knownAt !== lockedTurnKnownAt
    ) {
      throw new Error(
        `Tool call '${input.toolName}' attempted to use knownAt '${input.knownAt}', but turn ${effectiveTurnIndex} is locked to '${lockedTurnKnownAt}'`,
      );
    }

    const entry: RecordedToolCall = {
      sessionId: input.sessionId,
      turnId: effectiveTurnId,
      turnIndex: effectiveTurnIndex,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      knownAt: input.knownAt !== undefined ? input.knownAt : effectiveKnownAt,
      recordedAt: instantFromDate(this.now()),
      factIds: [...(input.factIds ?? [])],
      isError,
      ...(input.errorCode !== undefined ? { errorCode: input.errorCode } : {}),
    };
    this.toolCallLog.push(entry);
    return entry;
  }

  getToolCallAuditLog(sessionId?: string): readonly RecordedToolCall[] {
    if (sessionId === undefined) return [...this.toolCallLog];
    return this.toolCallLog.filter((item) => item.sessionId === sessionId);
  }

  appendFooterToAnswer(answerText: string, turnOrSessionId: string | Pick<TurnHandle, "knownAt">): string {
    const knownAt = typeof turnOrSessionId === "string" ? this.getCurrentKnownAt(turnOrSessionId) : turnOrSessionId.knownAt;
    if (!knownAt) {
      throw new Error(`No active turn for session '${String(turnOrSessionId)}'`);
    }
    const footer = formatDataCutoffFooter(knownAt, this.timeZone);
    const trimmed = answerText.trimEnd();
    if (trimmed.endsWith(footer)) return trimmed;
    return `${trimmed}\n\n${footer}`;
  }
}
