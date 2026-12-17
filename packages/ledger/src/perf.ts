import type { DatabaseSync } from "node:sqlite";
import { type DiffOptions, diffHoldings, type HoldingsDiff } from "./diff.js";
import { type HoldingsView, holdingsAt, type ViewKey } from "./holdings.js";
import { LedgerValidationError } from "./repository.js";

export type WarmupLedgerResult = {
  readonly warmupMs: number;
  readonly tablesWarmed: readonly string[];
};

export type HotReadQuery = {
  readonly viewKey: ViewKey;
  /**
   * Optional previous-day `ViewKey`. When supplied, the benchmark also computes the paired
   * adjacent-day `diffHoldings(previousView, currentView)` as part of the date-switch sample.
   */
  readonly previousViewKey?: ViewKey;
  readonly diffOptions?: DiffOptions;
};

export type HotReadSampleResult = {
  readonly durationMs: number;
  readonly view: HoldingsView;
  readonly diff: HoldingsDiff | null;
};

export type HotReadBenchmarkOptions = {
  /** Number of unmeasured JIT/cache priming runs before recording samples (default: 1). */
  readonly primeRuns?: number;
  /**
   * When `true` (default), if `previousViewKey` matches an already computed view in this benchmark run
   * (e.g. sequential date switching), reuses the cached previous view; set `false` to re-query both days on every switch.
   */
  readonly reusePreviousViewCache?: boolean;
};

export type HotReadBenchmarkResult = {
  readonly warmupMs: number;
  readonly sampleCount: number;
  readonly samplesMs: readonly number[];
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
  readonly results: readonly HotReadSampleResult[];
};

const HOT_TABLE_WARMUP_QUERIES: readonly { readonly table: string; readonly sql: string }[] = [
  { table: "account", sql: "SELECT COUNT(*) FROM account" },
  { table: "account_flag", sql: "SELECT COUNT(*) FROM account_flag" },
  { table: "account_label_history", sql: "SELECT COUNT(*) FROM account_label_history" },
  { table: "instrument", sql: "SELECT COUNT(*) FROM instrument" },
  { table: "instrument_name_history", sql: "SELECT COUNT(*) FROM instrument_name_history" },
  { table: "alias", sql: "SELECT COUNT(*) FROM alias" },
  { table: "alias_binding", sql: "SELECT COUNT(*) FROM alias_binding" },
  { table: "run", sql: "SELECT COUNT(*) FROM run" },
  { table: "capture", sql: "SELECT COUNT(*) FROM capture" },
  { table: "position_line", sql: "SELECT COUNT(*) FROM position_line" },
  { table: "price_point", sql: "SELECT COUNT(*) FROM price_point" },
  { table: "price_fetch", sql: "SELECT COUNT(*) FROM price_fetch" },
  { table: "corporate_action", sql: "SELECT COUNT(*) FROM corporate_action" },
];

const HOT_INDEX_WARMUP_SQL: readonly string[] = [
  "SELECT COUNT(as_of) FROM capture",
  "SELECT COUNT(slot) FROM capture WHERE slot IS NOT NULL",
  "SELECT COUNT(recorded_at) FROM alias_binding",
  "SELECT COUNT(as_of) FROM price_point",
  "SELECT COUNT(effective_date) FROM corporate_action",
];

function assertDatabaseLike(db: unknown): asserts db is DatabaseSync {
  if (typeof db !== "object" || db === null || typeof (db as { prepare?: unknown }).prepare !== "function") {
    throw new LedgerValidationError("reader must be a valid DatabaseSync instance", "INVALID_DATABASE", "reader");
  }
}

function percentileNearestRank(sortedAsc: readonly number[], percentile: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((percentile / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? 0;
}

function viewKeyCacheSignature(viewKey: ViewKey): string {
  return JSON.stringify(viewKey);
}

/**
 * Warms up hot tables and B-tree indexes on a read-only SQLite connection so SQLite's page cache is resident
 * before serving interactive historical date switches.
 */
export function warmupLedgerReader(reader: DatabaseSync): WarmupLedgerResult {
  assertDatabaseLike(reader);

  const start = performance.now();
  const existingTables = new Set(
    (reader.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
      (row) => row.name,
    ),
  );

  const tablesWarmed: string[] = [];
  for (const item of HOT_TABLE_WARMUP_QUERIES) {
    if (!existingTables.has(item.table)) continue;
    reader.prepare(item.sql).get();
    tablesWarmed.push(item.table);
  }

  if (existingTables.has("capture") && existingTables.has("price_point") && existingTables.has("alias_binding")) {
    for (const sql of HOT_INDEX_WARMUP_SQL) {
      reader.prepare(sql).get();
    }
  }

  const warmupMs = performance.now() - start;
  return { warmupMs, tablesWarmed };
}

/**
 * Runs a hot-read benchmark across historical date switches (`holdingsAt` plus optional paired `diffHoldings`).
 * Always warms up the reader first, executes optional priming runs, and computes exact percentile latency statistics.
 */
export function benchmarkHotRead(
  reader: DatabaseSync,
  queries: readonly HotReadQuery[],
  options?: HotReadBenchmarkOptions,
): HotReadBenchmarkResult {
  assertDatabaseLike(reader);
  if (!Array.isArray(queries) || queries.length === 0) {
    throw new LedgerValidationError("queries must be a non-empty array", "INVALID_QUERIES", "queries");
  }

  const primeRuns = options?.primeRuns ?? 1;
  if (!Number.isSafeInteger(primeRuns) || primeRuns < 0) {
    throw new LedgerValidationError("options.primeRuns must be a non-negative safe integer", "INVALID_OPTION", "primeRuns");
  }

  const reuseCache = options?.reusePreviousViewCache ?? true;

  const { warmupMs } = warmupLedgerReader(reader);

  // Prime V8 JIT and SQLite statement/page paths with unmeasured runs of the first query
  const firstQuery = queries[0];
  if (firstQuery) {
    for (let i = 0; i < primeRuns; i += 1) {
      const view = holdingsAt(reader, firstQuery.viewKey);
      if (firstQuery.previousViewKey) {
        const prev = holdingsAt(reader, firstQuery.previousViewKey);
        diffHoldings(prev, view, firstQuery.diffOptions);
      }
    }
  }

  const viewCache = new Map<string, HoldingsView>();
  const samplesMs: number[] = [];
  const results: HotReadSampleResult[] = [];

  for (const query of queries) {
    const t0 = performance.now();
    const view = holdingsAt(reader, query.viewKey);
    let diff: HoldingsDiff | null = null;
    if (query.previousViewKey !== undefined) {
      const prevSig = viewKeyCacheSignature(query.previousViewKey);
      const cachedPrev = reuseCache ? viewCache.get(prevSig) : undefined;
      const prevView = cachedPrev ?? holdingsAt(reader, query.previousViewKey);
      if (reuseCache && !cachedPrev) {
        viewCache.set(prevSig, prevView);
      }
      diff = diffHoldings(prevView, view, query.diffOptions);
    }
    const durationMs = performance.now() - t0;

    if (reuseCache) {
      viewCache.set(viewKeyCacheSignature(query.viewKey), view);
    }
    samplesMs.push(durationMs);
    results.push({ durationMs, view, diff });
  }

  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = samplesMs.reduce((acc, v) => acc + v, 0);

  return {
    warmupMs,
    sampleCount: samplesMs.length,
    samplesMs,
    minMs: sorted[0] ?? 0,
    p50Ms: percentileNearestRank(sorted, 50),
    p95Ms: percentileNearestRank(sorted, 95),
    p99Ms: percentileNearestRank(sorted, 99),
    maxMs: sorted[sorted.length - 1] ?? 0,
    meanMs: sum / samplesMs.length,
    results,
  };
}
