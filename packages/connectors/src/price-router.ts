import type { DatabaseSync } from "node:sqlite";
import { type Instant, instantFromDate, type SafeError } from "@chaosland/kernel";
import type { InstrumentId, LedgerRepository, PriceFetchRecord, PricePointRecord, RunId } from "@chaosland/ledger";
import { describeConnectorError, redactAndSanitizeError } from "./adapters/shared.js";
import { SecretRedactor } from "./secrets.js";
import type { Clock, ConnectorKind, PriceQuoteRequest, ReadOnlyConnector } from "./types.js";

export type PriceSourceAttempt = {
  readonly connectorId: number;
  readonly connectorKind: ConnectorKind;
  readonly connectorName: string;
  readonly status: "succeeded" | "partial" | "failed";
  readonly requestedCount: number;
  readonly fetchedCount: number;
  readonly missingInstrumentIds: readonly InstrumentId[];
  readonly fetchRecord: PriceFetchRecord;
  readonly error?: SafeError;
  readonly remediation?: string;
};

export type PriceRoutingResult = {
  readonly points: readonly PricePointRecord[];
  readonly fetches: readonly PriceFetchRecord[];
  readonly attempts: readonly PriceSourceAttempt[];
  readonly resolvedInstrumentIds: readonly InstrumentId[];
  readonly failedInstrumentIds: readonly InstrumentId[];
};

export type PriceSourceRouterOptions = {
  readonly connectors: readonly ReadOnlyConnector[];
  readonly repo: LedgerRepository;
  readonly db?: DatabaseSync;
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

function extractSafeError(error: unknown, redactor: SecretRedactor): SafeError {
  if (typeof error === "object" && error !== null && "safeError" in error) {
    const candidate = (error as { safeError?: SafeError }).safeError;
    if (candidate && typeof candidate.code === "string" && typeof candidate.message === "string") {
      return redactor.redactSafeError(candidate);
    }
  }
  return redactor.redactError(error, "price-fetch-failed");
}

function runAtomically<T>(db: DatabaseSync | undefined, fn: () => T): T {
  if (!db) return fn();
  const savepoint = `sp_price_router_${Date.now()}_${Math.floor(Math.random() * 100_000)}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const res = fn();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return res;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Ignore rollback cleanup errors if connection state already unwound.
    }
    throw error;
  }
}

/**
 * Multi-source price priority router (C3 / §8-O).
 * Tries price-capable connectors in user-configured priority order; when one source fails
 * or returns 0 / partial quotes, automatically degrades to the next source and atomically records
 * consistent `price_point` and `price_fetch` entries into the SQLite ledger.
 */
export class PriceSourceRouter {
  readonly #connectors: readonly ReadOnlyConnector[];
  readonly #repo: LedgerRepository;
  readonly #db: DatabaseSync | undefined;
  readonly #redactor: SecretRedactor;
  readonly #clock: Clock;

  constructor(options: PriceSourceRouterOptions) {
    this.#connectors = options.connectors.filter((c) => typeof c.fetchPrices === "function");
    this.#repo = options.repo;
    this.#db = options.db;
    this.#redactor = options.redactor ?? new SecretRedactor();
    this.#clock = options.clock ?? { now: () => instantFromDate(new Date()) };
  }

  getPriorityConnectors(): readonly ReadOnlyConnector[] {
    return this.#connectors;
  }

  async fetchAndRecordPrices(params: {
    readonly runId?: RunId | null;
    readonly requests: readonly PriceQuoteRequest[];
    readonly signal?: AbortSignal;
    readonly onSourceAttempt?: (attempt: PriceSourceAttempt) => void;
  }): Promise<PriceRoutingResult> {
    const remaining = new Map<InstrumentId, PriceQuoteRequest>();
    for (const req of params.requests) {
      remaining.set(req.instrumentId, req);
    }

    const points: PricePointRecord[] = [];
    const fetches: PriceFetchRecord[] = [];
    const attempts: PriceSourceAttempt[] = [];
    const resolvedIds = new Set<InstrumentId>();

    if (remaining.size === 0) {
      return {
        points,
        fetches,
        attempts,
        resolvedInstrumentIds: [],
        failedInstrumentIds: [],
      };
    }

    for (const connector of this.#connectors) {
      if (remaining.size === 0) break;
      if (!connector.fetchPrices) continue;

      const batch = [...remaining.values()];
      const wantedIds = batch.map((r) => r.instrumentId);
      const attemptAt = this.#clock.now();

      try {
        const result = await connector.fetchPrices(batch, params.signal);
        const recordedAt: Instant = this.#clock.now();

        // Filter to unique quotes belonging to the currently requested batch.
        const dedupedQuotes = new Map<InstrumentId, (typeof result.quotes)[number]>();
        for (const quote of result.quotes) {
          if (!remaining.has(quote.instrumentId) || dedupedQuotes.has(quote.instrumentId)) continue;
          dedupedQuotes.set(quote.instrumentId, quote);
        }

        // C3 / §8-O: 0 valid quotes MUST be persisted as `failed` (never `ok` with got=0).
        if (dedupedQuotes.size === 0) {
          const emptyError = redactAndSanitizeError(
            "price-fetch-failed",
            `${connector.name} 未返回任何有效报价（请求 ${batch.length} 条，命中 0 条）`,
            this.#redactor,
          );
          const fetchRecord = this.#repo.insertPriceFetch({
            runId: params.runId ?? null,
            connectorId: connector.id,
            at: result.asOf ?? attemptAt,
            recordedAt,
            outcome: {
              status: "failed",
              error: emptyError,
              wanted: wantedIds,
            },
          });
          fetches.push(fetchRecord);

          const desc = describeConnectorError(emptyError);
          const attempt: PriceSourceAttempt = {
            connectorId: connector.id,
            connectorKind: connector.kind,
            connectorName: connector.name,
            status: "failed",
            requestedCount: batch.length,
            fetchedCount: 0,
            missingInstrumentIds: wantedIds,
            fetchRecord,
            error: emptyError,
            remediation: desc.remediation,
          };
          attempts.push(attempt);
          params.onSourceAttempt?.(attempt);
          continue;
        }

        const persisted = runAtomically(this.#db, () => {
          const insertedPoints: PricePointRecord[] = [];
          const gotIds: InstrumentId[] = [];
          for (const quote of dedupedQuotes.values()) {
            const record = this.#repo.insertPricePoint({
              instrumentId: quote.instrumentId,
              asOf: quote.asOf,
              connectorId: connector.id,
              recordedAt,
              price: quote.price,
            });
            insertedPoints.push(record);
            gotIds.push(quote.instrumentId);
          }

          const gotSet = new Set<InstrumentId>(gotIds);
          const missingIds = wantedIds.filter((id) => !gotSet.has(id));

          const okFetchRecord = this.#repo.insertPriceFetch({
            runId: params.runId ?? null,
            connectorId: connector.id,
            at: result.asOf ?? attemptAt,
            recordedAt,
            outcome: {
              status: "ok",
              got: gotIds.length,
              gotInstruments: gotIds,
            },
          });

          let partialFailedRecord: PriceFetchRecord | null = null;
          let partialError: SafeError | undefined;
          if (missingIds.length > 0) {
            partialError = redactAndSanitizeError(
              "price-fetch-failed",
              `${connector.name} 部分标的未返回报价（缺失 ${missingIds.length}/${batch.length} 条）`,
              this.#redactor,
            );
            partialFailedRecord = this.#repo.insertPriceFetch({
              runId: params.runId ?? null,
              connectorId: connector.id,
              at: result.asOf ?? attemptAt,
              recordedAt,
              outcome: {
                status: "failed",
                error: partialError,
                wanted: missingIds,
              },
            });
          }

          return { insertedPoints, gotIds, missingIds, okFetchRecord, partialFailedRecord, partialError };
        });

        for (const p of persisted.insertedPoints) {
          points.push(p);
        }
        for (const id of persisted.gotIds) {
          resolvedIds.add(id);
          remaining.delete(id);
        }
        fetches.push(persisted.okFetchRecord);
        if (persisted.partialFailedRecord) {
          fetches.push(persisted.partialFailedRecord);
        }

        const isPartial = persisted.missingIds.length > 0;
        const attempt: PriceSourceAttempt = {
          connectorId: connector.id,
          connectorKind: connector.kind,
          connectorName: connector.name,
          status: isPartial ? "partial" : "succeeded",
          requestedCount: batch.length,
          fetchedCount: persisted.gotIds.length,
          missingInstrumentIds: persisted.missingIds,
          fetchRecord: persisted.okFetchRecord,
          ...(persisted.partialError ? { error: persisted.partialError } : {}),
        };
        attempts.push(attempt);
        params.onSourceAttempt?.(attempt);
      } catch (error) {
        const safeError = extractSafeError(error, this.#redactor);
        const recordedAt: Instant = this.#clock.now();
        const fetchRecord = this.#repo.insertPriceFetch({
          runId: params.runId ?? null,
          connectorId: connector.id,
          at: attemptAt,
          recordedAt,
          outcome: {
            status: "failed",
            error: safeError,
            wanted: wantedIds,
          },
        });
        fetches.push(fetchRecord);

        const desc = describeConnectorError(safeError);
        const attempt: PriceSourceAttempt = {
          connectorId: connector.id,
          connectorKind: connector.kind,
          connectorName: connector.name,
          status: "failed",
          requestedCount: batch.length,
          fetchedCount: 0,
          missingInstrumentIds: wantedIds,
          fetchRecord,
          error: safeError,
          remediation: desc.remediation,
        };
        attempts.push(attempt);
        params.onSourceAttempt?.(attempt);
      }
    }

    return {
      points,
      fetches,
      attempts,
      resolvedInstrumentIds: [...resolvedIds],
      failedInstrumentIds: [...remaining.keys()],
    };
  }
}
