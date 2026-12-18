import { type Instant, instantFromDate, type SafeError } from "@chaosland/kernel";
import type { InstrumentId, LedgerRepository, PriceFetchRecord, PricePointRecord, RunId } from "@chaosland/ledger";
import { describeConnectorError, redactAndSanitizeError } from "./adapters/shared.js";
import type { SecretRedactor } from "./secrets.js";
import type { Clock, ConnectorKind, PriceQuoteRequest, ReadOnlyConnector } from "./types.js";

export type PriceSourceAttempt = {
  readonly connectorId: number;
  readonly connectorKind: ConnectorKind;
  readonly connectorName: string;
  readonly status: "succeeded" | "partial" | "failed";
  readonly requestedCount: number;
  readonly fetchedCount: number;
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
  readonly redactor?: SecretRedactor;
  readonly clock?: Clock;
};

function extractSafeError(error: unknown, redactor?: SecretRedactor): SafeError {
  if (typeof error === "object" && error !== null && "safeError" in error) {
    const candidate = (error as { safeError?: SafeError }).safeError;
    if (candidate && typeof candidate.code === "string" && typeof candidate.message === "string") {
      return redactor ? redactor.redactSafeError(candidate) : candidate;
    }
  }
  const msg = error instanceof Error ? error.message : String(error);
  return redactAndSanitizeError("price-fetch-failed", msg, redactor);
}

/**
 * Multi-source price priority router (C3).
 * Tries price-capable connectors in user-configured priority order; when one source fails
 * or omits some instruments, automatically degrades to the next source and records every
 * `price_fetch` and `price_point` (with connectorId and timestamps) into the SQLite ledger.
 */
export class PriceSourceRouter {
  readonly #connectors: readonly ReadOnlyConnector[];
  readonly #repo: LedgerRepository;
  readonly #redactor: SecretRedactor | undefined;
  readonly #clock: Clock;

  constructor(options: PriceSourceRouterOptions) {
    this.#connectors = options.connectors.filter((c) => typeof c.fetchPrices === "function");
    this.#repo = options.repo;
    this.#redactor = options.redactor;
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
        const gotIds: InstrumentId[] = [];

        for (const quote of result.quotes) {
          if (!remaining.has(quote.instrumentId)) continue;
          const record = this.#repo.insertPricePoint({
            instrumentId: quote.instrumentId,
            asOf: quote.asOf,
            connectorId: connector.id,
            recordedAt,
            price: quote.price,
          });
          points.push(record);
          gotIds.push(quote.instrumentId);
          resolvedIds.add(quote.instrumentId);
          remaining.delete(quote.instrumentId);
        }

        const fetchRecord = this.#repo.insertPriceFetch({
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
        fetches.push(fetchRecord);

        const status: PriceSourceAttempt["status"] =
          gotIds.length === batch.length ? "succeeded" : gotIds.length > 0 ? "partial" : "failed";

        const attempt: PriceSourceAttempt = {
          connectorId: connector.id,
          connectorKind: connector.kind,
          connectorName: connector.name,
          status,
          requestedCount: batch.length,
          fetchedCount: gotIds.length,
          fetchRecord,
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
