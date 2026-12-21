// Ordered, bounded shutdown of the app's background processes (no Electron import: unit-tested on any platform).
//
// On quit the read-only processes (the data service for assistants and the reader) are stopped first and waited for,
// so no read transaction keeps the write-ahead log alive; only then is the ledger writer asked to stop (it folds the
// log back into the ledger file and closes it) and waited for. Each stop is a polite request first; a process still
// running after the time limit is force-stopped (by its process id, only while it is still known to be running).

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
      grace = setTimeout(() => finish("stuck"), options.graceMs ?? 1000);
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
