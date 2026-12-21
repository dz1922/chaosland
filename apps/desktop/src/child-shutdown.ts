// Ordered, bounded shutdown of the app's background processes (no Electron import: unit-tested on any platform).
//
// On quit the read-only processes (the data service for assistants and the reader) are stopped first and waited for,
// so no read transaction keeps the write-ahead log alive; only then is the ledger writer asked to stop (it folds the
// log back into the ledger file and closes it) and waited for. Each stop is a polite request first; a process still
// running after the time limit is force-stopped (by its process id, only while it is still known to be running), and
// then waited for once more: only a confirmed exit counts. A read-only process that still cannot be confirmed gone is
// reported plainly (`readersStopped: false`, one fixed log line) — the ledger writer is still stopped afterwards, and
// it still folds the log back with its retried checkpoint and closes the ledger in its own `finally`.

export type StoppableChild = {
  /** Undefined once the process has exited. */
  readonly pid: number | undefined;
  /** Polite stop request (SIGTERM). */
  kill(): boolean;
  once(event: "exit", listener: (code: number) => void): unknown;
};

export type StopResult = "exited" | "forced" | "stuck";

export type StopOptions = {
  readonly timeoutMs: number;
  /** Time to wait for the exit after a force-stop. */
  readonly graceMs?: number;
  readonly forceKill: (pid: number) => void;
  /**
   * After that wait without an exit event: does the system confirm the process is gone (e.g. `kill(pid, 0)` →
   * ESRCH)? Without it, no exit event means "stuck".
   */
  readonly isGone?: (pid: number) => boolean;
};

/** Stops one process: polite request, wait up to `timeoutMs` for its exit, then force-stop and wait `graceMs`. */
export function stopChild(child: StoppableChild, options: StopOptions): Promise<StopResult> {
  if (child.pid === undefined) return Promise.resolve("exited");
  return new Promise((resolve) => {
    let settled = false;
    let forced = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: StopResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve(result);
    };
    child.once("exit", () => finish(forced ? "forced" : "exited"));
    const timer = setTimeout(() => {
      const pid = child.pid;
      if (pid === undefined) {
        finish("exited");
        return;
      }
      forced = true;
      try {
        options.forceKill(pid);
      } catch {
        // already gone
      }
      grace = setTimeout(() => {
        let confirmed = false;
        try {
          confirmed = options.isGone?.(pid) === true;
        } catch {
          confirmed = false;
        }
        finish(confirmed ? "forced" : "stuck");
      }, options.graceMs ?? 1000);
    }, options.timeoutMs);
    try {
      child.kill();
    } catch {
      // already gone: the exit event (or the time limit) settles it
    }
  });
}

/** Stops the groups one after the other (all members of a group together); returns every result in order. */
export async function stopChildrenInOrder(
  groups: readonly (readonly StoppableChild[])[],
  options: StopOptions,
): Promise<StopResult[][]> {
  const results: StopResult[][] = [];
  for (const group of groups) {
    results.push(await Promise.all(group.map((child) => stopChild(child, options))));
  }
  return results;
}

export type QuitStopReport = {
  /** Every read-only process (assistant data service, reader) is confirmed gone. */
  readonly readersStopped: boolean;
  readonly writersStopped: boolean;
  readonly othersStopped: boolean;
  /** At least one process had to be force-stopped. */
  readonly forced: boolean;
  readonly results: StopResult[][];
};

/**
 * The quit sequence: read-only processes first (waited for, force-stopped, confirmed), then the ledger writer —
 * always, even when a read-only process is stuck (its own retried checkpoint and `finally` close still run) — then
 * anything else. Log lines come from a fixed list only.
 */
export async function stopChildrenForQuit(
  groups: {
    readonly readers: readonly StoppableChild[];
    readonly writers: readonly StoppableChild[];
    readonly others: readonly StoppableChild[];
  },
  options: StopOptions & { readonly log?: (line: string) => void },
): Promise<QuitStopReport> {
  const log = options.log ?? ((line: string) => console.error(line));
  const results = await stopChildrenInOrder([groups.readers, groups.writers, groups.others], options);
  const [readers = [], writers = [], others = []] = results;
  const report: QuitStopReport = {
    readersStopped: readers.every((r) => r !== "stuck"),
    writersStopped: writers.every((r) => r !== "stuck"),
    othersStopped: others.every((r) => r !== "stuck"),
    forced: results.flat().some((r) => r !== "exited"),
    results,
  };
  if (!report.readersStopped) log("quit: reader-process-stuck");
  if (!report.writersStopped) log("quit: ledger-writer-stuck");
  if (report.forced) log("quit: background-process-forced");
  return report;
}
