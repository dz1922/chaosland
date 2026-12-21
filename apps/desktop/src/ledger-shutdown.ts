// Clean close of the ledger files on quit (no Electron import: unit-tested on any platform, with real SQLite too).
//
// For every open ledger connection: fold the write-ahead log back into the ledger file with
// `PRAGMA wal_checkpoint(TRUNCATE)` and check its result row — `busy` ≠ 0 means a reader still holds an older view,
// so the checkpoint is retried for a short while — then close the connection. Each connection has its own
// try / catch / finally: a failed or still-busy checkpoint never skips `close()`, and one connection never stops the
// next one. Log lines come from a fixed list only.

export type CheckpointDb = {
  prepare(sql: string): { get(): unknown };
  close(): void;
};

export type LedgerCloseReport = {
  readonly checkpointed: number;
  readonly busy: number;
  readonly failed: number;
  readonly closed: number;
  readonly closeFailed: number;
};

export type LedgerCloseOptions = {
  /** Longest time spent retrying a busy checkpoint, per connection. */
  readonly maxWaitMs?: number;
  readonly retryMs?: number;
  readonly now?: () => number;
  /** Synchronous pause (the quit handler must finish before the process exits). */
  readonly sleepSync?: (ms: number) => void;
  readonly log?: (line: string) => void;
};

function defaultSleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function busyOf(row: unknown): number | null {
  if (typeof row !== "object" || row === null) return null;
  const busy = (row as Record<string, unknown>).busy;
  return typeof busy === "number" || typeof busy === "bigint" ? Number(busy) : null;
}

export function closeLedgersCleanly(
  dbs: readonly (CheckpointDb | null | undefined)[],
  options: LedgerCloseOptions = {},
): LedgerCloseReport {
  const maxWaitMs = options.maxWaitMs ?? 500;
  const retryMs = options.retryMs ?? 25;
  const now = options.now ?? Date.now;
  const sleepSync = options.sleepSync ?? defaultSleepSync;
  const log = options.log ?? ((line: string) => console.error(line));
  let checkpointed = 0;
  let busy = 0;
  let failed = 0;
  let closed = 0;
  let closeFailed = 0;
  for (const db of dbs) {
    if (!db) continue;
    try {
      const deadline = now() + maxWaitMs;
      for (;;) {
        const state = busyOf(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get());
        if (state === 0) {
          checkpointed += 1;
          break;
        }
        if (state === null) throw new Error("unexpected checkpoint result");
        if (now() >= deadline) {
          busy += 1;
          log("host: ledger-checkpoint-busy");
          break;
        }
        sleepSync(retryMs);
      }
    } catch {
      failed += 1;
      log("host: ledger-checkpoint-failed");
    } finally {
      try {
        db.close();
        closed += 1;
      } catch {
        closeFailed += 1;
        log("host: ledger-close-failed");
      }
    }
  }
  return { checkpointed, busy, failed, closed, closeFailed };
}
