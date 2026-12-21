// Process hygiene for `verify-mac-readiness.mjs`: every tracked process is remembered with its identity (start time
// `lstart` + full `command`), never as a bare process id. Right before each single signal the identity of that one id
// is read again with its own `ps` call (never a snapshot shared with other ids, never skipped for direct children):
// only an exact match gets the signal. A process id that now belongs to another program (reused), or that `ps` no
// longer lists, counts as exited and is dropped from the table; when `ps` itself fails nothing is sent.

import { execFileSync } from "node:child_process";

const PS_FIELDS = "pid=,ppid=,stat=,lstart=,command=";
// lstart is fixed-format with LC_ALL=C: "Mon Dec 21 10:00:00 2026" (day may be space-padded).
const PS_ROW_RE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/;

/** Parses `ps -o pid=,ppid=,stat=,lstart=,command=` output; lines that do not match are skipped. */
export function parsePsRows(text) {
  const rows = [];
  for (const line of String(text).split("\n")) {
    const m = PS_ROW_RE.exec(line);
    if (!m) continue;
    const command = m[5].trim();
    if (!command) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), stat: m[3], lstart: m[4].replace(/\s+/g, " "), command });
  }
  return rows;
}

/**
 * Reads the process table (all processes, or only `pids`). Returns null when `ps` itself failed (unknown state).
 * `ps -p` exits 1 when some of the ids are gone; the rows it printed for the others still count.
 */
export function realPs(pids) {
  const args = pids ? ["-o", PS_FIELDS, "-p", pids.join(",")] : ["-A", "-o", PS_FIELDS];
  try {
    return parsePsRows(
      execFileSync("/bin/ps", args, {
        encoding: "utf8",
        timeout: 5_000,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  } catch (error) {
    if (pids && error?.status === 1 && String(error?.stderr ?? "").trim() === "") return parsePsRows(String(error.stdout ?? ""));
    return null;
  }
}

function realKill(pid, signal) {
  process.kill(pid, signal);
}

const isZombie = (row) => row.stat.startsWith("Z");
const isOwnPsRow = (row, selfPid) => row.ppid === selfPid && /^(\/bin\/)?ps(\s|$)/.test(row.command);
const sameIdentity = (row, entry) => row.lstart === entry.lstart && row.command === entry.command;
const childAlive = (child) => Boolean(child && child.exitCode === null && child.signalCode === null);

/**
 * @param {{ ps?: (pids?: number[]) => Array<{pid:number,ppid:number,stat:string,lstart:string,command:string}> | null,
 *           kill?: (pid: number, signal: string) => void, selfPid?: number, sleep?: (ms: number) => Promise<void> }} [deps]
 */
export function createProcessTracker(deps = {}) {
  const ps = deps.ps ?? realPs;
  const kill = deps.kill ?? realKill;
  const selfPid = deps.selfPid ?? process.pid;
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  /**
   * pid → { lstart, command } (identity read from `ps`), or { child, lstart?, command? } for a direct child of this
   * script (its identity is read when it is tracked, or at the first readable `ps` while its handle is still open).
   */
  const tracked = new Map();

  function adoptRow(row) {
    if (row.pid === selfPid || isZombie(row) || isOwnPsRow(row, selfPid) || tracked.has(row.pid)) return;
    tracked.set(row.pid, { lstart: row.lstart, command: row.command });
  }

  /** True when the table row is the very process remembered under that id (never a reused id). */
  function rowMatches(row) {
    const entry = tracked.get(row.pid);
    if (!entry) return false;
    if (entry.child) return childAlive(entry.child) && !isZombie(row) && (entry.lstart === undefined || sameIdentity(row, entry));
    return sameIdentity(row, entry) && !isZombie(row);
  }

  /** Remembers a direct child's identity from a row read while its handle is still open (the id cannot be reused yet). */
  function learnChildIdentity(pid, row) {
    const entry = tracked.get(pid);
    if (!entry?.child || entry.lstart !== undefined || !row || isZombie(row) || !childAlive(entry.child)) return;
    tracked.set(pid, { child: entry.child, lstart: row.lstart, command: row.command });
  }

  /**
   * Reads the identity of one id right now with its own `ps` call. "match": the remembered process still runs;
   * "gone": exited, a zombie or reused (dropped from the table); "unknown": `ps` failed or a direct child whose handle
   * is still open looks different (kept, never signalled).
   */
  function verifyOne(pid) {
    const entry = tracked.get(pid);
    if (!entry) return "gone";
    if (entry.child && !childAlive(entry.child)) {
      tracked.delete(pid);
      return "gone";
    }
    const rows = ps([pid]);
    if (!rows) return "unknown";
    const row = rows.find((r) => r.pid === pid);
    if (entry.child) learnChildIdentity(pid, row);
    if (row && rowMatches(row)) return "match";
    if (entry.child && childAlive(entry.child) && row && !isZombie(row)) return "unknown";
    tracked.delete(pid);
    return "gone";
  }

  /** Adds every live descendant of the given roots; a tracked root is walked only while its identity still matches. */
  function adoptDescendants(roots) {
    const rows = ps();
    if (!rows) return false;
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const children = new Map();
    for (const row of rows) {
      if (!children.has(row.ppid)) children.set(row.ppid, []);
      children.get(row.ppid).push(row);
    }
    const queue = [];
    for (const root of roots) {
      if (root === selfPid) {
        queue.push(root);
        continue;
      }
      const row = byPid.get(root);
      if (row && rowMatches(row)) queue.push(root);
    }
    const seen = new Set();
    while (queue.length > 0) {
      const next = queue.shift();
      if (seen.has(next)) continue;
      seen.add(next);
      for (const row of children.get(next) ?? []) {
        if (isOwnPsRow(row, selfPid)) continue;
        adoptRow(row);
        queue.push(row.pid);
      }
    }
    return true;
  }

  /**
   * Re-reads the identity of each id now. Exited or reused ids are dropped from the table; `unknown` holds ids whose
   * state could not be read (`ps` failed): they are never signalled and never counted as gone.
   */
  function check(pids) {
    const alive = [];
    const unknown = [];
    const viaPs = [];
    for (const pid of new Set(pids)) {
      const entry = tracked.get(pid);
      if (!entry) continue;
      if (entry.child) {
        if (childAlive(entry.child)) alive.push(pid);
        else tracked.delete(pid);
        continue;
      }
      viaPs.push(pid);
    }
    if (viaPs.length > 0) {
      const rows = ps(viaPs);
      if (!rows) unknown.push(...viaPs);
      else {
        const byPid = new Map(rows.map((r) => [r.pid, r]));
        for (const pid of viaPs) {
          const row = byPid.get(pid);
          if (row && rowMatches(row)) alive.push(pid);
          else tracked.delete(pid); // exited, zombie, or the id now belongs to another program
        }
      }
    }
    return { alive, unknown };
  }

  /**
   * Sends `signal` to each id only right after its own fresh identity check matched (one `ps` call per id, read after
   * the signals before it were sent); returns how many signals were sent. `ps` failing means 0 signals for that id.
   */
  function signal(pids, sig) {
    let sent = 0;
    for (const pid of new Set(pids)) {
      if (verifyOne(pid) !== "match") continue;
      const entry = tracked.get(pid);
      if (!entry) continue;
      try {
        if (entry.child) entry.child.kill(sig);
        else kill(pid, sig);
        sent += 1;
      } catch {
        // exited between the check and the signal
      }
    }
    return sent;
  }

  /** Polls until every id has exited (or was reused); returns those still running or unknown after `timeoutMs`. */
  async function waitGone(pids, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let { alive, unknown } = check(pids);
    while (alive.length + unknown.length > 0 && Date.now() < deadline) {
      await sleep(50);
      ({ alive, unknown } = check([...alive, ...unknown]));
    }
    return [...alive, ...unknown];
  }

  return {
    tracked,
    /** Tracks a direct child through its handle (its state comes from the handle, never from a process id). */
    trackChild(child) {
      if (!child?.pid) return;
      const known = tracked.get(child.pid);
      if (known?.child === child) return;
      tracked.set(child.pid, { child });
      learnChildIdentity(
        child.pid,
        (ps([child.pid]) ?? []).find((r) => r.pid === child.pid),
      );
    },
    /** Tracks `rootPid` (when it is not tracked yet) and all of its live descendants. */
    trackTree(rootPid) {
      if (!rootPid) return;
      if (!tracked.has(rootPid)) {
        const row = (ps([rootPid]) ?? []).find((r) => r.pid === rootPid);
        if (row) adoptRow(row);
      }
      adoptDescendants([rootPid]);
    },
    adoptDescendants,
    check,
    signal,
    waitGone,
    untrack(pid) {
      tracked.delete(pid);
    },
    /**
     * Stops every tracked process (plus any other live descendant of this script): polite stop, then force-stop,
     * each only after its identity is confirmed. Returns the ids still running (or unknown) afterwards.
     */
    async reap({ termWaitMs = 3_000, killWaitMs = 5_000 } = {}) {
      adoptDescendants([selfPid, ...tracked.keys()]);
      let left = await waitGone([...tracked.keys()], 0);
      if (left.length > 0) {
        signal(left, "SIGTERM");
        left = await waitGone(left, termWaitMs);
      }
      if (left.length > 0) {
        signal(left, "SIGKILL");
        left = await waitGone(left, killWaitMs);
      }
      return left;
    },
  };
}

/**
 * Makes `handlers` the only listeners for their signals on `proc`: listeners added by anyone else (Playwright adds
 * SIGINT / SIGTERM / SIGHUP handlers that exit at once while a launch is in progress) are removed before the event
 * loop can deliver a signal to them. Returns a function that removes them again on demand.
 */
export function takeOverSignals(proc, handlers) {
  const signals = Object.keys(handlers);
  const ours = new Set(Object.values(handlers));
  const strip = () => {
    for (const sig of signals) {
      for (const listener of proc.listeners(sig)) if (!ours.has(listener)) proc.removeListener(sig, listener);
    }
  };
  for (const [sig, handler] of Object.entries(handlers)) proc.on(sig, handler);
  strip();
  // `newListener` fires before the listener is stored; the removal runs before control returns to the event loop.
  proc.on("newListener", (event) => {
    if (signals.includes(event)) process.nextTick(strip);
  });
  return strip;
}
