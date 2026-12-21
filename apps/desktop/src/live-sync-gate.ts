import { HostCommandError } from "@chaosland/host/protocol";
import type { MissedSnapshotResult } from "./connector-service.js";

/** Shown when a manual sync arrives while the wake catch-up of the daily snapshot is running. */
export const CATCH_UP_BUSY_MESSAGE = "正在补跑每日快照，请稍后再试";

export type LiveSyncGateDeps<S> = {
  /** Runs one manual sync of the formal ledger and resolves when it has finished. */
  readonly manualSync: () => Promise<S>;
  /** Catches up the daily snapshot from the ledger's durable per-day slot records. */
  readonly catchUp: () => Promise<MissedSnapshotResult>;
  /** Run id of a formal sync started outside this gate (if any). */
  readonly activeRunId: () => number | null;
  /** Called synchronously right before a manual sync is counted as running (e.g. to rebuild a stale writer). */
  readonly beforeManual?: () => void;
  /** Result of a catch-up that was deferred behind a manual sync and ran after it. */
  readonly onDeferredCatchUp?: (result: MissedSnapshotResult) => void;
  /** Error of a deferred catch-up (nobody awaits it, so it must never become an unhandled rejection). */
  readonly onError?: (error: unknown) => void;
};

export type GateWakeResult =
  | { readonly kind: "ran"; readonly result: MissedSnapshotResult }
  | { readonly kind: "deferred" }
  | { readonly kind: "in-flight" };

/**
 * Never two syncs of the formal ledger at once, and never a lost wake:
 * - a wake during a manual sync is remembered and runs exactly once right after that sync ends;
 * - a manual sync during a wake catch-up is refused at once (`busy`), so a caller that already gave up can never
 *   start a sync later.
 */
export function createLiveSyncGate<S>(deps: LiveSyncGateDeps<S>) {
  let inFlight = 0;
  let catchUpRun: Promise<MissedSnapshotResult> | null = null;
  let pendingWake = false;

  const reportError =
    deps.onError ??
    ((error: unknown) => {
      const text = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
      console.error(`[chaosland] 补跑每日快照失败：${text.replace(/\s+/g, " ").slice(0, 200)}`);
    });

  async function runCatchUp(): Promise<MissedSnapshotResult> {
    const run = deps.catchUp();
    catchUpRun = run;
    inFlight += 1;
    try {
      return await run;
    } finally {
      inFlight -= 1;
      catchUpRun = null;
    }
  }

  function runDeferredIfDue(): void {
    if (!pendingWake || inFlight !== 0 || catchUpRun !== null) return;
    pendingWake = false;
    runCatchUp().then(
      (result) => {
        try {
          deps.onDeferredCatchUp?.(result);
        } catch (error) {
          reportError(error);
        }
      },
      (error: unknown) => reportError(error),
    );
  }

  return {
    async manual(): Promise<S> {
      if (catchUpRun !== null) throw new HostCommandError("busy", CATCH_UP_BUSY_MESSAGE);
      deps.beforeManual?.();
      inFlight += 1;
      try {
        return await deps.manualSync();
      } finally {
        inFlight -= 1;
        runDeferredIfDue();
      }
    },
    async wake(): Promise<GateWakeResult> {
      if (catchUpRun !== null) return { kind: "in-flight" };
      if (inFlight > 0 || deps.activeRunId() !== null) {
        if (inFlight > 0) {
          pendingWake = true;
          return { kind: "deferred" };
        }
        return { kind: "in-flight" };
      }
      return { kind: "ran", result: await runCatchUp() };
    },
    get inFlight(): number {
      return inFlight;
    },
    get catchUpRunning(): boolean {
      return catchUpRun !== null;
    },
    get wakePending(): boolean {
      return pendingWake;
    },
  };
}
