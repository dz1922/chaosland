import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { asUntrusted, type Currency, type Instant, instantFromDate, type SafeError } from "@chaosland/kernel";
import {
  type AccountId,
  assertValidTimeZone,
  type CaptureRecord,
  type CorporateActionRecord,
  type FundamentalPointRecord,
  type InstrumentClass,
  type InstrumentId,
  instantToLocalDate,
  type LedgerRepository,
  type Market,
  type NewPositionLine,
  parseCalendarDate,
  type RunId,
  type RunTriggerKind,
  type TerminalRunState,
} from "@chaosland/ledger";
import { describeConnectorError, redactAndSanitizeError } from "./adapters/shared.js";
import { type PriceRoutingResult, PriceSourceRouter } from "./price-router.js";
import type { SecretRedactor } from "./secrets.js";
import { localWallTimeToInstant } from "./snapshot-time.js";
import type { Clock, ConnectorAccountHoldings, ConnectorKind, PriceQuoteRequest, ReadOnlyConnector } from "./types.js";

export type SyncSourceStatus = "waiting" | "fetching" | "succeeded" | "partial" | "failed";

export type SyncProgressEvent = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly backfill: boolean;
  readonly connectorId: number;
  readonly connectorKind: ConnectorKind;
  readonly connectorName: string;
  readonly capability: "holdings" | "prices" | "corporate-actions" | "fundamentals";
  readonly status: SyncSourceStatus;
  readonly timestamp: Instant;
  readonly message: string;
  readonly remediation?: string;
  readonly error?: SafeError;
  readonly detail?: {
    readonly accountCount?: number;
    readonly lineCount?: number;
    readonly missingBuckets?: readonly string[];
    readonly quoteCount?: number;
  };
};

export type SyncNotificationPayload = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly backfill: boolean;
  readonly state: TerminalRunState;
  readonly succeeded: number;
  readonly partial: number;
  readonly failed: number;
  readonly summaryText: string;
  readonly finishedAt: Instant;
};

export type SyncSourceRegistration = {
  readonly connector: ReadOnlyConnector;
  readonly pricePriority?: number;
  readonly fetchCorporateActions?: boolean;
  readonly fetchFundamentals?: boolean;
};

export type ScheduleConfig = {
  readonly scheduleId: string;
  readonly time: string;
  readonly timeZone: string;
  /** On-time grace window in minutes; slots older than this are marked catch-up / backfill. Default: 15. */
  readonly onTimeGraceMinutes?: number;
};

export type SyncRunResult = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly attempt: number;
  readonly backfill: boolean;
  readonly reused: boolean;
  readonly skipped: boolean;
  readonly skipReason?: "already-succeeded" | "already-missed";
  readonly state: TerminalRunState | "skipped" | "running";
  readonly captures: readonly CaptureRecord[];
  readonly priceResult: PriceRoutingResult | null;
  readonly corporateActions: readonly CorporateActionRecord[];
  readonly fundamentals: readonly FundamentalPointRecord[];
  readonly events: readonly SyncProgressEvent[];
  readonly notification: SyncNotificationPayload | null;
};

export type SyncRunHandle = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly backfill: boolean;
  readonly reused: boolean;
  readonly subscribe: (listener: (event: SyncProgressEvent) => void) => () => void;
  readonly getEvents: () => readonly SyncProgressEvent[];
  readonly completion: Promise<SyncRunResult>;
};

export type ReconcileMissedSlotsResult = {
  readonly recoveredRunIds: readonly RunId[];
  readonly missedSlots: readonly { readonly slot: string; readonly runId: RunId }[];
  readonly executedRuns: readonly SyncRunResult[];
};

export type SyncEngineOptions = {
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly sources: readonly SyncSourceRegistration[];
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
  readonly bootId?: string;
  readonly onProgress?: (event: SyncProgressEvent) => void;
  readonly onComplete?: (payload: SyncNotificationPayload) => void;
};

type ActiveRunContext = {
  readonly runId: RunId;
  readonly triggerKind: RunTriggerKind;
  readonly slot: string | null;
  readonly attempt: number;
  readonly backfill: boolean;
  readonly events: SyncProgressEvent[];
  readonly listeners: Set<(event: SyncProgressEvent) => void>;
  completion: Promise<SyncRunResult>;
};

function addDaysToCalendarDate(date: string, deltaDays: number): string {
  const { year, month, day } = parseCalendarDate(date, "date");
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return `${String(shifted.getUTCFullYear()).padStart(4, "0")}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}-${String(shifted.getUTCDate()).padStart(2, "0")}`;
}

function buildSummaryText(succeeded: number, partial: number, failed: number): string {
  const parts: string[] = [`${succeeded} 个来源成功`];
  if (partial > 0) parts.push(`${partial} 个部分成功`);
  if (failed > 0) parts.push(`${failed} 个失败`);
  return parts.join("，");
}

function extractSafeError(error: unknown, redactor?: SecretRedactor): SafeError {
  if (typeof error === "object" && error !== null && "safeError" in error) {
    const candidate = (error as { safeError?: SafeError }).safeError;
    if (candidate && typeof candidate.code === "string" && typeof candidate.message === "string") {
      return redactor ? redactor.redactSafeError(candidate) : candidate;
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  return redactAndSanitizeError("capture-failed", msg, redactor);
}

/**
 * Sync & scheduling engine writing directly to the P1 SQLite `LedgerRepository` (C10 / C12 / §8-C / §8-N / V10).
 */
export class SyncEngine {
  readonly #db: DatabaseSync;
  readonly #repo: LedgerRepository;
  readonly #sources: readonly SyncSourceRegistration[];
  readonly #redactor: SecretRedactor | undefined;
  readonly #clock: Clock;
  readonly #bootId: string;
  readonly #progressListeners = new Set<(event: SyncProgressEvent) => void>();
  readonly #completeListeners = new Set<(payload: SyncNotificationPayload) => void>();

  #activeRun: ActiveRunContext | null = null;
  readonly #inFlightBySlot = new Map<string, ActiveRunContext>();

  constructor(options: SyncEngineOptions) {
    this.#db = options.db;
    this.#repo = options.repo;
    this.#sources = options.sources;
    this.#redactor = options.redactor;
    this.#clock = options.clock ?? { now: () => instantFromDate(new Date()) };
    this.#bootId = options.bootId ?? randomUUID();
    if (options.onProgress) this.#progressListeners.add(options.onProgress);
    if (options.onComplete) this.#completeListeners.add(options.onComplete);
  }

  get bootId(): string {
    return this.#bootId;
  }

  onProgress(listener: (event: SyncProgressEvent) => void): () => void {
    this.#progressListeners.add(listener);
    return () => {
      this.#progressListeners.delete(listener);
    };
  }

  onComplete(listener: (payload: SyncNotificationPayload) => void): () => void {
    this.#completeListeners.add(listener);
    return () => {
      this.#completeListeners.delete(listener);
    };
  }

  /**
   * Recovers any orphaned `state = 'running'` runs left behind by a previous crashed process (`boot_id !== this.bootId`)
   * by transitioning them forward-only to `'abandoned'`.
   */
  recoverInterruptedRuns(): readonly RunId[] {
    const rows = this.#db.prepare("SELECT id, boot_id FROM run WHERE state = 'running' ORDER BY id ASC").all() as {
      readonly id: number;
      readonly boot_id: string | null;
    }[];

    const recovered: RunId[] = [];
    const now = this.#clock.now();

    for (const row of rows) {
      const isActiveHere = this.#activeRun?.runId === row.id;
      if (isActiveHere) continue;
      if (row.boot_id === this.#bootId) continue;

      this.#repo.finishRun({
        id: row.id,
        state: "abandoned",
        endedAt: now,
        error: redactAndSanitizeError("internal-error", "上次同步进程异常中断，已自动标记为中止", this.#redactor),
      });
      recovered.push(row.id);
    }

    return recovered;
  }

  /**
   * Starts or deduplicates a manual sync (`triggerKind: "manual"`, `slot: null`, C12 / §8-N).
   * - Never occupies a daily scheduled slot.
   * - If a run is already in progress (in-memory lock or active DB `running` row for this bootId), reuses it.
   */
  runManualSync(options?: { readonly signal?: AbortSignal }): SyncRunHandle {
    if (this.#activeRun !== null) {
      return this.#wrapHandle(this.#activeRun, true);
    }

    this.recoverInterruptedRuns();

    // Secondary DB check for an active running row from the same bootId
    const dbRunning = this.#db
      .prepare("SELECT id, trigger_kind, slot FROM run WHERE state = 'running' ORDER BY id DESC LIMIT 1")
      .get() as { readonly id: number; readonly trigger_kind: RunTriggerKind; readonly slot: string | null } | undefined;

    if (dbRunning) {
      const reusedResult: SyncRunResult = {
        runId: dbRunning.id,
        triggerKind: dbRunning.trigger_kind,
        slot: dbRunning.slot,
        attempt: 1,
        backfill: dbRunning.trigger_kind === "catch-up",
        reused: true,
        skipped: false,
        state: "running",
        captures: [],
        priceResult: null,
        corporateActions: [],
        fundamentals: [],
        events: [],
        notification: null,
      };
      return {
        runId: dbRunning.id,
        triggerKind: dbRunning.trigger_kind,
        slot: dbRunning.slot,
        backfill: dbRunning.trigger_kind === "catch-up",
        reused: true,
        subscribe: () => () => {},
        getEvents: () => [],
        completion: Promise.resolve(reusedResult),
      };
    }

    const startedAt = this.#clock.now();
    const runRecord = this.#repo.insertRun({
      scheduleId: null,
      slot: null,
      attempt: 1,
      triggerKind: "manual",
      state: "running",
      startedAt,
      bootId: this.#bootId,
    });

    const ctx = this.#createActiveContext({
      runId: runRecord.id,
      triggerKind: "manual",
      slot: null,
      attempt: 1,
      backfill: false,
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    return this.#wrapHandle(ctx, false);
  }

  /**
   * Executes a single scheduled `(scheduleId, slot)` at most once (V10 / C10 / §8-C).
   * - Concurrent calls for the same `(scheduleId, slot)` share the exact same in-flight run (`reused: true`).
   * - If the slot already has a `succeeded` run in SQLite, returns immediately with `skipped: true` without re-running.
   * - After a crashed or failed attempt, increments `attempt` and retries cleanly.
   */
  runScheduledSlot(
    scheduleId: string,
    slot: string,
    options?: { readonly backfill?: boolean; readonly signal?: AbortSignal },
  ): SyncRunHandle {
    const slotKey = `${scheduleId}::${slot}`;
    const existingInFlight = this.#inFlightBySlot.get(slotKey);
    if (existingInFlight) {
      return this.#wrapHandle(existingInFlight, true);
    }

    this.recoverInterruptedRuns();

    const existingRows = this.#db
      .prepare("SELECT id, attempt, state, trigger_kind FROM run WHERE schedule_id = ? AND slot = ? ORDER BY attempt ASC")
      .all(scheduleId, slot) as {
      readonly id: number;
      readonly attempt: number;
      readonly state: string;
      readonly trigger_kind: RunTriggerKind;
    }[];

    const succeeded = existingRows.find((r) => r.state === "succeeded");
    if (succeeded) {
      const skippedResult: SyncRunResult = {
        runId: succeeded.id,
        triggerKind: succeeded.trigger_kind,
        slot,
        attempt: succeeded.attempt,
        backfill: succeeded.trigger_kind === "catch-up",
        reused: false,
        skipped: true,
        skipReason: "already-succeeded",
        state: "skipped",
        captures: [],
        priceResult: null,
        corporateActions: [],
        fundamentals: [],
        events: [],
        notification: null,
      };
      return {
        runId: succeeded.id,
        triggerKind: succeeded.trigger_kind,
        slot,
        backfill: succeeded.trigger_kind === "catch-up",
        reused: false,
        subscribe: () => () => {},
        getEvents: () => [],
        completion: Promise.resolve(skippedResult),
      };
    }

    const dbRunningForSlot = existingRows.find((r) => r.state === "running");
    if (dbRunningForSlot) {
      const reusedResult: SyncRunResult = {
        runId: dbRunningForSlot.id,
        triggerKind: dbRunningForSlot.trigger_kind,
        slot,
        attempt: dbRunningForSlot.attempt,
        backfill: dbRunningForSlot.trigger_kind === "catch-up",
        reused: true,
        skipped: false,
        state: "running",
        captures: [],
        priceResult: null,
        corporateActions: [],
        fundamentals: [],
        events: [],
        notification: null,
      };
      return {
        runId: dbRunningForSlot.id,
        triggerKind: dbRunningForSlot.trigger_kind,
        slot,
        backfill: dbRunningForSlot.trigger_kind === "catch-up",
        reused: true,
        subscribe: () => () => {},
        getEvents: () => [],
        completion: Promise.resolve(reusedResult),
      };
    }

    const nextAttempt = existingRows.length > 0 ? Math.max(...existingRows.map((r) => r.attempt)) + 1 : 1;
    const backfill = options?.backfill === true;
    const triggerKind: RunTriggerKind = backfill ? "catch-up" : "scheduled";
    const startedAt = this.#clock.now();

    const runRecord = this.#repo.insertRun({
      scheduleId,
      slot,
      attempt: nextAttempt,
      triggerKind,
      state: "running",
      startedAt,
      bootId: this.#bootId,
    });

    const ctx = this.#createActiveContext({
      runId: runRecord.id,
      triggerKind,
      slot,
      attempt: nextAttempt,
      backfill,
      slotKey,
      ...(options?.signal ? { signal: options.signal } : {}),
    });

    return this.#wrapHandle(ctx, false);
  }

  /**
   * Reconciles all due scheduled slots since `fromDate` (or the last recorded scheduled run) up to `clock.now()` (V10 / C10).
   * - Recovers crashed `running` runs from prior bootIds first.
   * - Multi-day sleep (e.g. 3 days): writes durable `state = 'missed'` records for older skipped slots and
   *   runs the latest due slot once marked `catch-up` (`backfill: true`).
   * - Single on-time slot runs with `triggerKind: 'scheduled'` (`backfill: false`).
   * - Idempotent: calling again after reconciliation performs zero duplicate runs or missed inserts.
   */
  async reconcileMissedSlots(
    schedule: ScheduleConfig,
    options?: {
      readonly fromDate?: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<ReconcileMissedSlotsResult> {
    assertValidTimeZone(schedule.timeZone, "schedule.timeZone");
    const recoveredRunIds = this.recoverInterruptedRuns();

    const now = this.#clock.now();
    const nowMs = Date.parse(now);
    const todayLocalDate = instantToLocalDate(now, schedule.timeZone);
    const graceMs = (schedule.onTimeGraceMinutes ?? 15) * 60_000;

    let startDate = options?.fromDate;
    if (!startDate) {
      const latestSlotRow = this.#db
        .prepare("SELECT MAX(slot) AS last_slot FROM run WHERE schedule_id = ? AND slot IS NOT NULL")
        .get(schedule.scheduleId) as { readonly last_slot: string | null } | undefined;
      startDate = latestSlotRow?.last_slot ?? todayLocalDate;
    }
    parseCalendarDate(startDate, "fromDate");

    const dueSlots: { readonly slot: string; readonly scheduledMs: number }[] = [];
    let cursor = startDate;
    for (let guard = 0; guard < 366 && cursor <= todayLocalDate; guard += 1) {
      const scheduledInstant = localWallTimeToInstant(cursor, schedule.time, schedule.timeZone);
      const scheduledMs = Date.parse(scheduledInstant);
      if (scheduledMs <= nowMs) {
        const existing = this.#db
          .prepare("SELECT state FROM run WHERE schedule_id = ? AND slot = ?")
          .all(schedule.scheduleId, cursor) as { readonly state: string }[];
        const alreadySettled = existing.some((r) => r.state === "succeeded" || r.state === "missed");
        if (!alreadySettled) {
          dueSlots.push({ slot: cursor, scheduledMs });
        }
      }
      cursor = addDaysToCalendarDate(cursor, 1);
    }

    const missedSlots: { readonly slot: string; readonly runId: RunId }[] = [];
    const executedRuns: SyncRunResult[] = [];

    if (dueSlots.length === 0) {
      return { recoveredRunIds, missedSlots, executedRuns };
    }

    // Record durable `missed` entries for all older skipped slots before the latest due slot.
    for (let i = 0; i < dueSlots.length - 1; i += 1) {
      const entry = dueSlots[i];
      if (!entry) continue;
      const attemptRow = this.#db
        .prepare("SELECT MAX(attempt) AS max_attempt FROM run WHERE schedule_id = ? AND slot = ?")
        .get(schedule.scheduleId, entry.slot) as { readonly max_attempt: number | null } | undefined;
      const nextAttempt = (attemptRow?.max_attempt ?? 0) + 1;
      const missedRun = this.#repo.insertRun({
        scheduleId: schedule.scheduleId,
        slot: entry.slot,
        attempt: nextAttempt,
        triggerKind: "catch-up",
        state: "missed",
        startedAt: now,
        endedAt: now,
        bootId: this.#bootId,
      });
      missedSlots.push({ slot: entry.slot, runId: missedRun.id });
    }

    const latestDue = dueSlots[dueSlots.length - 1];
    if (latestDue) {
      const isLate = nowMs - latestDue.scheduledMs > graceMs || missedSlots.length > 0;
      const handle = this.runScheduledSlot(schedule.scheduleId, latestDue.slot, {
        backfill: isLate,
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const runResult = await handle.completion;
      executedRuns.push(runResult);
    }

    return { recoveredRunIds, missedSlots, executedRuns };
  }

  #createActiveContext(params: {
    readonly runId: RunId;
    readonly triggerKind: RunTriggerKind;
    readonly slot: string | null;
    readonly attempt: number;
    readonly backfill: boolean;
    readonly slotKey?: string;
    readonly signal?: AbortSignal;
  }): ActiveRunContext {
    const ctx: ActiveRunContext = {
      runId: params.runId,
      triggerKind: params.triggerKind,
      slot: params.slot,
      attempt: params.attempt,
      backfill: params.backfill,
      events: [],
      listeners: new Set(),
      completion: Promise.resolve() as unknown as Promise<SyncRunResult>,
    };

    // Reserve locks synchronously before any asynchronous work begins.
    this.#activeRun = ctx;
    if (params.slotKey) {
      this.#inFlightBySlot.set(params.slotKey, ctx);
    }

    ctx.completion = this.#executeRun(ctx, params.signal).finally(() => {
      if (this.#activeRun === ctx) {
        this.#activeRun = null;
      }
      if (params.slotKey && this.#inFlightBySlot.get(params.slotKey) === ctx) {
        this.#inFlightBySlot.delete(params.slotKey);
      }
    });

    return ctx;
  }

  #wrapHandle(ctx: ActiveRunContext, reused: boolean): SyncRunHandle {
    return {
      runId: ctx.runId,
      triggerKind: ctx.triggerKind,
      slot: ctx.slot,
      backfill: ctx.backfill,
      reused,
      subscribe: (listener) => {
        for (const existing of ctx.events) {
          listener(existing);
        }
        ctx.listeners.add(listener);
        return () => {
          ctx.listeners.delete(listener);
        };
      },
      getEvents: () => [...ctx.events],
      completion: ctx.completion.then((res) => (reused ? { ...res, reused: true } : res)),
    };
  }

  #emitProgress(ctx: ActiveRunContext, rawEvent: SyncProgressEvent): void {
    const event = this.#redactor ? this.#redactor.redactValue(rawEvent) : rawEvent;
    ctx.events.push(event);
    for (const listener of ctx.listeners) {
      listener(event);
    }
    for (const listener of this.#progressListeners) {
      listener(event);
    }
  }

  #ensureAccount(connectorId: number, acc: ConnectorAccountHoldings, createdAt: Instant): AccountId {
    const existing = this.#db
      .prepare("SELECT id FROM account WHERE connector_id = ? AND external_key = ?")
      .get(connectorId, acc.externalKey) as { readonly id: number } | undefined;
    if (existing) {
      return existing.id;
    }
    const inserted = this.#repo.insertAccount({
      source: { kind: "connector", connectorId, externalKey: acc.externalKey },
      label: acc.label,
      institution: acc.institution ?? null,
      maskedNumber: acc.maskedNumber ?? null,
      createdAt,
    });
    return inserted.id;
  }

  #ensureInstrument(params: {
    readonly class: InstrumentClass;
    readonly symbol: string;
    readonly venue: string;
    readonly market: Market;
    readonly currency: Currency;
    readonly name: string;
  }): InstrumentId {
    const venue = params.class === "cash" ? "" : params.venue;
    const existing = this.#db
      .prepare("SELECT id FROM instrument WHERE class = ? AND symbol = ? AND venue = ?")
      .get(params.class, params.symbol, venue) as { readonly id: number } | undefined;
    if (existing) {
      return existing.id;
    }
    const inserted = this.#repo.insertInstrument({
      class: params.class,
      symbol: params.symbol,
      venue,
      market: params.market,
      currency: params.currency,
      name: params.name,
    });
    return inserted.id;
  }

  #ensureAliasAndBinding(params: {
    readonly connectorId: number;
    readonly rawKey: string;
    readonly rawName: string | null;
    readonly instrumentId: InstrumentId;
    readonly recordedAt: Instant;
  }): number {
    const scopeRef = String(params.connectorId);
    let aliasRow = this.#db
      .prepare("SELECT id FROM alias WHERE scope_kind = 'connector' AND scope_ref = ? AND raw_key = ?")
      .get(scopeRef, params.rawKey) as { readonly id: number } | undefined;

    if (!aliasRow) {
      const inserted = this.#repo.insertAlias({
        scope: { kind: "connector", ref: scopeRef },
        rawKey: params.rawKey,
        rawName: params.rawName !== null ? asUntrusted(params.rawName) : null,
      });
      aliasRow = { id: inserted.id };
    }

    const latestBinding = this.#db
      .prepare("SELECT instrument_id FROM alias_binding WHERE alias_id = ? ORDER BY recorded_at DESC LIMIT 1")
      .get(aliasRow.id) as { readonly instrument_id: number | null } | undefined;

    if (!latestBinding || latestBinding.instrument_id !== params.instrumentId) {
      this.#repo.insertAliasBinding({
        aliasId: aliasRow.id,
        recordedAt: params.recordedAt,
        instrumentId: params.instrumentId,
        by: { kind: "connector", connectorId: params.connectorId },
      });
    }

    return aliasRow.id;
  }

  async #executeRun(ctx: ActiveRunContext, signal?: AbortSignal): Promise<SyncRunResult> {
    const holdingsSources = this.#sources.filter((s) => typeof s.connector.fetchHoldings === "function");
    const priceSources = [...this.#sources]
      .filter((s) => typeof s.connector.fetchPrices === "function")
      .sort((a, b) => (a.pricePriority ?? 100) - (b.pricePriority ?? 100));
    const corporateActionSources = this.#sources.filter(
      (s) => s.fetchCorporateActions !== false && typeof s.connector.fetchCorporateActions === "function",
    );
    const fundamentalSources = this.#sources.filter(
      (s) => s.fetchFundamentals !== false && typeof s.connector.fetchFundamentals === "function",
    );

    const emitBase = (
      connector: ReadOnlyConnector,
      capability: SyncProgressEvent["capability"],
      status: SyncSourceStatus,
      message: string,
      extra?: Partial<Pick<SyncProgressEvent, "remediation" | "error" | "detail">>,
    ) => {
      this.#emitProgress(ctx, {
        runId: ctx.runId,
        triggerKind: ctx.triggerKind,
        slot: ctx.slot,
        backfill: ctx.backfill,
        connectorId: connector.id,
        connectorKind: connector.kind,
        connectorName: connector.name,
        capability,
        status,
        timestamp: this.#clock.now(),
        message,
        ...extra,
      });
    };

    // Emit initial waiting status for all holdings and price sources
    for (const src of holdingsSources) {
      emitBase(src.connector, "holdings", "waiting", `${src.connector.name} 等待拉取持仓`);
    }
    for (const src of priceSources) {
      emitBase(src.connector, "prices", "waiting", `${src.connector.name} 等待拉取行情`);
    }

    const captures: CaptureRecord[] = [];
    const corporateActions: CorporateActionRecord[] = [];
    const fundamentals: FundamentalPointRecord[] = [];
    const trackedQuoteRequests = new Map<InstrumentId, PriceQuoteRequest>();
    const nonUsdCurrencies = new Set<Currency>();

    let succeededSources = 0;
    let partialSources = 0;
    let failedSources = 0;

    // 1. Fetch holdings from every holdings-capable connector independently (failure isolation)
    for (const src of holdingsSources) {
      const connector = src.connector;
      if (!connector.fetchHoldings) continue;

      emitBase(connector, "holdings", "fetching", `正在从 ${connector.name} 拉取持仓`);

      try {
        const result = await connector.fetchHoldings(signal);
        let sourceHasPartial = false;
        let sourceHasFailed = false;
        let sourceHasOk = false;
        let totalLines = 0;
        const missingBuckets: string[] = [];
        let firstError: SafeError | undefined;

        for (const acc of result.accounts) {
          const recordedAt = this.#clock.now();
          const accountId = this.#ensureAccount(connector.id, acc, recordedAt);

          if (acc.status === "failed") {
            sourceHasFailed = true;
            const errObj =
              acc.error ?? redactAndSanitizeError("capture-failed", `${connector.name} 账户拉取失败`, this.#redactor);
            firstError ??= errObj;
            const cap = this.#repo.insertCapture({
              accountId,
              asOf: acc.asOf,
              recordedAt,
              slot: ctx.slot,
              sourceAsOf: null,
              origin: { kind: "run", runId: ctx.runId },
              outcome: { status: "failed", error: errObj },
            });
            captures.push(cap);
            continue;
          }

          const lines: NewPositionLine[] = [];
          for (const line of acc.lines) {
            const instrumentId = this.#ensureInstrument({
              class: line.instrumentClass,
              symbol: line.symbol,
              venue: line.venue ?? "",
              market: line.market,
              currency: line.currency,
              name: line.rawName ?? line.symbol,
            });

            if (line.currency !== "USD") {
              nonUsdCurrencies.add(line.currency);
            }

            if (line.instrumentClass !== "cash") {
              trackedQuoteRequests.set(instrumentId, {
                instrumentId,
                symbol: line.symbol,
                market: line.market,
                currency: line.currency,
                instrumentClass: line.instrumentClass,
                ...(line.venue !== undefined ? { venue: line.venue } : {}),
              });
            }

            const aliasId = this.#ensureAliasAndBinding({
              connectorId: connector.id,
              rawKey: line.rawKey,
              rawName: line.rawName ?? null,
              instrumentId,
              recordedAt,
            });

            lines.push({
              aliasId,
              bucket: line.bucket,
              qty: line.qty,
              availableQty: line.availableQty ?? null,
              costBasis: line.costBasis ?? null,
              reportedPrice: line.reportedPrice ?? null,
              reportedValue: line.reportedValue ?? null,
            });
          }

          totalLines += lines.length;

          if (acc.status === "partial" && acc.missing && acc.missing.length > 0) {
            sourceHasPartial = true;
            for (const m of acc.missing) {
              missingBuckets.push(m.bucket);
              firstError ??= m.error;
            }
            const cap = this.#repo.insertCapture({
              accountId,
              asOf: acc.asOf,
              recordedAt,
              slot: ctx.slot,
              sourceAsOf: acc.sourceAsOf,
              origin: { kind: "run", runId: ctx.runId },
              outcome: {
                status: "partial",
                lines,
                reportedTotal: acc.reportedTotal ?? null,
                missing: acc.missing,
              },
            });
            captures.push(cap);
          } else {
            sourceHasOk = true;
            const cap = this.#repo.insertCapture({
              accountId,
              asOf: acc.asOf,
              recordedAt,
              slot: ctx.slot,
              sourceAsOf: acc.sourceAsOf,
              origin: { kind: "run", runId: ctx.runId },
              outcome: {
                status: "ok",
                lines,
                reportedTotal: acc.reportedTotal ?? null,
              },
            });
            captures.push(cap);
          }
        }

        if (sourceHasFailed && !sourceHasOk && !sourceHasPartial) {
          failedSources += 1;
          const errObj = firstError ?? redactAndSanitizeError("capture-failed", `${connector.name} 持仓拉取失败`, this.#redactor);
          const desc = describeConnectorError(errObj);
          emitBase(connector, "holdings", "failed", `${connector.name} 拉取失败：${desc.reason}`, {
            remediation: desc.remediation,
            error: errObj,
          });
        } else if (sourceHasPartial || sourceHasFailed) {
          partialSources += 1;
          const desc = firstError ? describeConnectorError(firstError) : null;
          emitBase(
            connector,
            "holdings",
            "partial",
            `${connector.name} 部分成功（缺失分桶：${missingBuckets.join("、") || "部分账户"}）`,
            {
              ...(desc ? { remediation: desc.remediation } : {}),
              ...(firstError ? { error: firstError } : {}),
              detail: { accountCount: result.accounts.length, lineCount: totalLines, missingBuckets },
            },
          );
        } else {
          succeededSources += 1;
          emitBase(connector, "holdings", "succeeded", `${connector.name} 持仓拉取成功`, {
            detail: { accountCount: result.accounts.length, lineCount: totalLines },
          });
        }
      } catch (error) {
        failedSources += 1;
        const safeError = extractSafeError(error, this.#redactor);
        const desc = describeConnectorError(safeError);
        const recordedAt = this.#clock.now();

        // Write failed captures for all known accounts of this connector so ledger never treats failure as 0.
        const knownAccounts = this.#db
          .prepare("SELECT id FROM account WHERE connector_id = ? ORDER BY id ASC")
          .all(connector.id) as { readonly id: number }[];

        for (const accRow of knownAccounts) {
          const cap = this.#repo.insertCapture({
            accountId: accRow.id,
            asOf: recordedAt,
            recordedAt,
            slot: ctx.slot,
            sourceAsOf: null,
            origin: { kind: "run", runId: ctx.runId },
            outcome: { status: "failed", error: safeError },
          });
          captures.push(cap);
        }

        emitBase(connector, "holdings", "failed", `${connector.name} 拉取失败：${desc.reason}`, {
          remediation: desc.remediation,
          error: safeError,
        });
      }
    }

    // Ensure FX cash instruments exist for non-USD holdings so PriceSourceRouter can fetch FX rates into USD.
    for (const ccy of nonUsdCurrencies) {
      const market: Market = ccy === "HKD" ? "HK" : ccy === "CNY" ? "CN" : "OTHER";
      const fxInstrumentId = this.#ensureInstrument({
        class: "cash",
        symbol: ccy,
        venue: "",
        market,
        currency: ccy,
        name: `${ccy} Cash`,
      });
      trackedQuoteRequests.set(fxInstrumentId, {
        instrumentId: fxInstrumentId,
        symbol: ccy,
        market,
        currency: ccy,
        instrumentClass: "cash",
        venue: "",
      });
    }

    // 2. Fetch prices via PriceSourceRouter in priority order with automatic failover (C3)
    let priceResult: PriceRoutingResult | null = null;
    const allQuoteRequests = [...trackedQuoteRequests.values()];

    if (priceSources.length > 0 && allQuoteRequests.length > 0) {
      const router = new PriceSourceRouter({
        connectors: priceSources.map((s) => s.connector),
        repo: this.#repo,
        ...(this.#redactor ? { redactor: this.#redactor } : {}),
        clock: this.#clock,
      });

      for (const src of priceSources) {
        emitBase(src.connector, "prices", "fetching", `正在准备从 ${src.connector.name} 拉取行情`);
      }

      priceResult = await router.fetchAndRecordPrices({
        runId: ctx.runId,
        requests: allQuoteRequests,
        ...(signal ? { signal } : {}),
        onSourceAttempt: (attempt) => {
          const connector = priceSources.find((s) => s.connector.id === attempt.connectorId)?.connector;
          if (!connector) return;
          if (attempt.status === "succeeded") {
            succeededSources += 1;
            emitBase(connector, "prices", "succeeded", `${connector.name} 行情拉取成功（${attempt.fetchedCount} 条）`, {
              detail: { quoteCount: attempt.fetchedCount },
            });
          } else if (attempt.status === "partial") {
            partialSources += 1;
            emitBase(
              connector,
              "prices",
              "partial",
              `${connector.name} 行情部分成功（${attempt.fetchedCount}/${attempt.requestedCount}）`,
              {
                detail: { quoteCount: attempt.fetchedCount },
              },
            );
          } else {
            failedSources += 1;
            const errMsg = attempt.error ? describeConnectorError(attempt.error).reason : "行情拉取失败";
            emitBase(connector, "prices", "failed", `${connector.name} 行情拉取失败：${errMsg}`, {
              ...(attempt.remediation ? { remediation: attempt.remediation } : {}),
              ...(attempt.error ? { error: attempt.error } : {}),
            });
          }
        },
      });
    }

    // 3. Fetch corporate actions (§8-O)
    const nonCashRequests = allQuoteRequests.filter((r) => r.instrumentClass !== "cash");
    for (const src of corporateActionSources) {
      const connector = src.connector;
      if (!connector.fetchCorporateActions || nonCashRequests.length === 0) continue;
      try {
        const actions = await connector.fetchCorporateActions(nonCashRequests, signal);
        const recordedAt = this.#clock.now();
        for (const action of actions) {
          const existing = this.#db
            .prepare(
              "SELECT id FROM corporate_action WHERE instrument_id = ? AND effective_date = ? AND kind = ? AND connector_id = ?",
            )
            .get(action.instrumentId, action.effectiveDate, action.kind, connector.id);
          if (existing) continue;
          const record = this.#repo.insertCorporateAction({
            instrumentId: action.instrumentId,
            effectiveDate: action.effectiveDate,
            recordedAt,
            kind: action.kind,
            ratioNum: action.ratioNum,
            ratioDen: action.ratioDen,
            connectorId: connector.id,
            note: action.note ?? null,
          });
          corporateActions.push(record);
        }
      } catch (error) {
        const safeError = extractSafeError(error, this.#redactor);
        const desc = describeConnectorError(safeError);
        emitBase(connector, "corporate-actions", "failed", `${connector.name} 公司行动拉取失败：${desc.reason}`, {
          remediation: desc.remediation,
          error: safeError,
        });
      }
    }

    // 4. Fetch fundamentals (Futu OpenD)
    for (const src of fundamentalSources) {
      const connector = src.connector;
      if (!connector.fetchFundamentals || nonCashRequests.length === 0) continue;
      try {
        const items = await connector.fetchFundamentals(nonCashRequests, signal);
        const recordedAt = this.#clock.now();
        for (const item of items) {
          const existing = this.#db
            .prepare(
              "SELECT 1 FROM fundamental_point WHERE instrument_id = ? AND metric = ? AND period = ? AND as_of = ? AND connector_id = ? AND recorded_at = ?",
            )
            .get(item.instrumentId, item.metric, item.period, item.asOf, connector.id, recordedAt);
          if (existing) continue;
          const record = this.#repo.insertFundamentalPoint({
            instrumentId: item.instrumentId,
            metric: item.metric,
            period: item.period,
            periodEnd: item.periodEnd,
            asOf: item.asOf,
            connectorId: connector.id,
            recordedAt,
            value: item.value,
            unit: item.unit,
          });
          fundamentals.push(record);
        }
      } catch (error) {
        const safeError = extractSafeError(error, this.#redactor);
        const desc = describeConnectorError(safeError);
        emitBase(connector, "fundamentals", "failed", `${connector.name} 财报指标拉取失败：${desc.reason}`, {
          remediation: desc.remediation,
          error: safeError,
        });
      }
    }

    // 5. Finalize Run in ledger & dispatch summary notification payload
    const finishedAt = this.#clock.now();
    const allSourcesFailed = succeededSources === 0 && partialSources === 0 && failedSources > 0;
    const terminalState: TerminalRunState = allSourcesFailed ? "failed" : "succeeded";

    this.#repo.finishRun({
      id: ctx.runId,
      state: terminalState,
      endedAt: finishedAt,
      error: allSourcesFailed ? redactAndSanitizeError("connector-error", "本次同步全部数据源均失败", this.#redactor) : null,
    });

    const rawNotification: SyncNotificationPayload = {
      runId: ctx.runId,
      triggerKind: ctx.triggerKind,
      slot: ctx.slot,
      backfill: ctx.backfill,
      state: terminalState,
      succeeded: succeededSources,
      partial: partialSources,
      failed: failedSources,
      summaryText: buildSummaryText(succeededSources, partialSources, failedSources),
      finishedAt,
    };
    const notification = this.#redactor ? this.#redactor.redactValue(rawNotification) : rawNotification;

    for (const listener of this.#completeListeners) {
      listener(notification);
    }

    return {
      runId: ctx.runId,
      triggerKind: ctx.triggerKind,
      slot: ctx.slot,
      attempt: ctx.attempt,
      backfill: ctx.backfill,
      reused: false,
      skipped: false,
      state: terminalState,
      captures,
      priceResult,
      corporateActions,
      fundamentals,
      events: [...ctx.events],
      notification,
    };
  }
}
