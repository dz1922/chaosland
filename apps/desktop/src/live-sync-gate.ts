import { HostCommandError } from "@chaosland/host/protocol";
import type { MissedSnapshotResult } from "./connector-service.js";
import { safeErrorKind, type WakeResult } from "./system-service.js";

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

/** One fixed-format line: only the structured error kind, never the message (it may hold a key or a path). */
export function catchUpErrorLine(error: unknown): string {
  return `[chaosland] wake catch-up failed (${safeErrorKind(error)})`;
}

function reportCatchUpError(error: unknown): void {
  console.error(catchUpErrorLine(error));
}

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

  const reportError = deps.onError ?? reportCatchUpError;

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

const CATCH_UP_LABELS = { ok: "同步完成", partial: "部分完成", failed: "同步失败" } as const;

export type WakeCheckDeps = {
  readonly gate: { wake(): Promise<GateWakeResult> };
  /** True when at least one data source can be synced (otherwise there is nothing to catch up). */
  readonly hasSources: () => boolean;
  /** Runs every scheduled analysis that is due; resolves with how many ran (must not reject). */
  readonly runAdvisors: () => Promise<number>;
};

/**
 * One wake / unlock: the gate decision is taken synchronously before any scheduled analysis is awaited, so a wake that
 * arrives during a manual sync is recorded as `deferred` immediately and replies `deferred` without waiting for a
 * long-running or blocked analysis task (which continues in the background). Otherwise analysis and catch-up run side
 * by side.
 */
export async function runWakeCheck(deps: WakeCheckDeps): Promise<WakeResult> {
  const gated: Promise<GateWakeResult> | null = deps.hasSources() ? deps.gate.wake() : null;
  const advisors = deps.runAdvisors().catch(() => 0);
  if (gated !== null) {
    const gate = await gated;
    if (gate.kind === "deferred") {
      void advisors;
      return { advisorRuns: 0, catchUp: "skipped", reason: "deferred", statusLabel: null, summary: null };
    }
    const advisorRuns = await advisors;
    const skipped = (reason: string): WakeResult => ({
      advisorRuns,
      catchUp: "skipped",
      reason,
      statusLabel: null,
      summary: null,
    });
    if (gate.kind !== "ran") return skipped(gate.kind);
    const result = gate.result;
    if (!result.ran) return skipped(result.reason);
    return {
      advisorRuns,
      catchUp: "ran",
      reason: null,
      statusLabel: CATCH_UP_LABELS[result.outcome.state],
      summary: result.outcome.summary,
    };
  }
  const advisorRuns = await advisors;
  return { advisorRuns, catchUp: "skipped", reason: "no-sources", statusLabel: null, summary: null };
}
