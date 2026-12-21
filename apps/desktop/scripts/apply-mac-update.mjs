// Replacing helper of the in-app update (macOS). It is started, detached, by the running app right before it quits,
// as the *new* app's own program in helper mode (`--chaosland-apply-update=<plan>`), so no extra runtime is needed on
// the user's Mac. It can also be run by a plain Node for tests.
//
//   1. Waits for the old app to exit. The old app is identified by (process id, start time, command): a process id
//      that disappears or now belongs to another program means "exited"; nothing is ever signalled or killed. If the
//      old app is still running after the time limit, the update is abandoned and its work folder removed.
//   2. Prepares the new app next to the installed one (same folder → same volume): a full copy (`ditto`) when this
//      helper runs from the staged app, otherwise a rename when possible; then checks its signature again.
//   3. Swaps with two renames: installed → backup, prepared → installed. If the second rename fails the backup is
//      renamed straight back. The user's data folder is never touched (it lives outside the app).
//   4. Removes the backup (and the work folder, unless this helper runs from it: then the app's next start removes
//      it), records the outcome, and opens the (new or restored) app again.
//
// Log lines are from a fixed list only (never a path, a name or an environment value).

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";

export const PLAN_VERSION = 1;
const STAGE_RE = /^stage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SEMVER_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const RELAUNCH_KEYS = new Set(["CHAOSLAND_DATA_DIR", "CHAOSLAND_UPDATE_DIR"]);
const MAX_PLAN_BYTES = 16 * 1024;
const RESULT_FILE = "update-result.json";

/** Thrown with a fixed code only. */
export class ApplyError extends Error {
  constructor(code) {
    super(code);
    this.name = "ApplyError";
    this.code = code;
  }
}

function isCleanAbsolute(p) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
  return typeof p === "string" && isAbsolute(p) && normalize(p) === p && !/[\x00-\x1f]/.test(p) && p.length <= 1024;
}

/** Reads the plan through one handle that refuses links and pipes, and checks every field strictly. */
export function readPlan(planPath) {
  if (!isCleanAbsolute(planPath) || basename(planPath) !== "plan.json") throw new ApplyError("bad-plan");
  let fd;
  try {
    fd = openSync(planPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new ApplyError("bad-plan");
  }
  let text;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_PLAN_BYTES) throw new ApplyError("bad-plan");
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    text = buf.subarray(0, off).toString("utf8");
  } finally {
    closeSync(fd);
  }
  let plan;
  try {
    plan = JSON.parse(text);
  } catch {
    throw new ApplyError("bad-plan");
  }
  return validatePlan(plan, planPath);
}

export function validatePlan(plan, planPath) {
  const bad = () => new ApplyError("bad-plan");
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) throw bad();
  const keys = ["v", "pid", "identity", "updatesDir", "stageDir", "stagedApp", "target", "version", "relaunchEnv", "timeoutMs"];
  if (Object.keys(plan).length !== keys.length || !keys.every((k) => Object.hasOwn(plan, k))) throw bad();
  if (plan.v !== PLAN_VERSION) throw bad();
  if (!Number.isSafeInteger(plan.pid) || plan.pid <= 1) throw bad();
  if (typeof plan.identity !== "string" || plan.identity.length === 0 || plan.identity.length > 4096) throw bad();
  for (const k of ["updatesDir", "stageDir", "stagedApp", "target"]) if (!isCleanAbsolute(plan[k])) throw bad();
  if (dirname(planPath) !== plan.stageDir) throw bad();
  if (!STAGE_RE.test(basename(plan.stageDir)) || dirname(plan.stageDir) !== plan.updatesDir) throw bad();
  if (plan.stagedApp !== join(plan.stageDir, "chaosland.app")) throw bad();
  if (!plan.target.endsWith(".app") || basename(plan.target).length <= 4 || basename(plan.target).startsWith(".")) throw bad();
  if (typeof plan.version !== "string" || !SEMVER_RE.test(plan.version)) throw bad();
  if (!Number.isSafeInteger(plan.timeoutMs) || plan.timeoutMs < 1000 || plan.timeoutMs > 600_000) throw bad();
  if (typeof plan.relaunchEnv !== "object" || plan.relaunchEnv === null || Array.isArray(plan.relaunchEnv)) throw bad();
  for (const [k, v] of Object.entries(plan.relaunchEnv)) if (!RELAUNCH_KEYS.has(k) || !isCleanAbsolute(v)) throw bad();
  return plan;
}

function execFileText(file, args, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env: { PATH: "/usr/bin:/bin" }, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => (error ? reject(new ApplyError("tool-failed")) : resolve(String(stdout))),
    );
  });
}

/** `lstart` + `command` of a process id, or null when there is no such process. */
export async function readProcessIdentity(pid) {
  try {
    const out = await execFileText("/bin/ps", ["-o", "lstart=", "-o", "command=", "-p", String(pid)], 5_000);
    const line = out.trim();
    return line.length > 0 ? line : null;
  } catch {
    return null;
  }
}

/**
 * Waits until the process with this id and identity is gone. True: gone (or the id now belongs to someone else).
 * False: still running at the time limit. Never sends any signal.
 */
export async function waitForProcessExit({
  pid,
  identity,
  timeoutMs,
  pollMs = 200,
  readIdentity = readProcessIdentity,
  now = Date.now,
  sleep,
}) {
  const pause = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = now() + timeoutMs;
  for (;;) {
    const current = await readIdentity(pid);
    if (current === null || current !== identity) return true;
    if (now() >= deadline) return false;
    await pause(pollMs);
  }
}

function exists(p) {
  return lstatSync(p, { throwIfNoEntry: false }) !== undefined;
}

function uniqueSibling(target, label) {
  for (let i = 0; i < 16; i += 1) {
    const candidate = join(dirname(target), `.chaosland-${label}-${randomBytes(6).toString("hex")}.app`);
    if (!exists(candidate)) return candidate;
  }
  throw new ApplyError("no-name");
}

/**
 * Swap with two renames in the same folder. `ops.rename` can be replaced in tests to simulate a failure.
 * Returns the backup path (null when nothing was installed). On failure of the second rename the old app is put back
 * and `ApplyError("swap-failed")` is thrown; if even that fails, `ApplyError("rollback-failed")` (the old app then
 * remains, complete, at the backup path).
 */
export function atomicReplaceApp({ prepared, target, backup, ops = { rename: renameSync } }) {
  const st = lstatSync(prepared, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new ApplyError("prepared-missing");
  if (dirname(prepared) !== dirname(target)) throw new ApplyError("not-same-folder");
  const installed = lstatSync(target, { throwIfNoEntry: false });
  if (installed && (installed.isSymbolicLink() || !installed.isDirectory())) throw new ApplyError("target-not-app");
  if (!installed) {
    ops.rename(prepared, target);
    return null;
  }
  if (dirname(backup) !== dirname(target) || exists(backup)) throw new ApplyError("backup-taken");
  ops.rename(target, backup);
  try {
    ops.rename(prepared, target);
  } catch {
    try {
      ops.rename(backup, target);
    } catch {
      throw new ApplyError("rollback-failed");
    }
    throw new ApplyError("swap-failed");
  }
  return backup;
}

function writeResult(updatesDir, outcome, version) {
  try {
    const tmp = join(updatesDir, `.result-${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(tmp, JSON.stringify({ outcome, version, at: new Date().toISOString() }), { mode: 0o600, flag: "wx" });
    renameSync(tmp, join(updatesDir, RESULT_FILE));
  } catch {
    console.error("apply: result-not-saved");
  }
}

function removeTree(p, label) {
  try {
    rmSync(p, { recursive: true, force: true });
    return true;
  } catch {
    console.error(`apply: cleanup-failed ${label}`);
    return false;
  }
}

/** Default system pieces; tests replace them. */
export const defaultApplyDeps = {
  readIdentity: readProcessIdentity,
  run: (file, args) => execFileText(file, args, 300_000),
  rename: renameSync,
  log: (line) => console.error(line),
};

/** Runs one update plan. Returns `{ outcome }`: "updated" | "rolled-back" | "aborted". */
export async function applyUpdate(plan, deps = defaultApplyDeps) {
  const d = { ...defaultApplyDeps, ...deps };
  const gone = await waitForProcessExit({
    pid: plan.pid,
    identity: plan.identity,
    timeoutMs: plan.timeoutMs,
    readIdentity: d.readIdentity,
    ...(d.sleep ? { sleep: d.sleep } : {}),
  });
  // When this helper is the staged app's own program, its work folder is left for the app's next start to remove
  // (removing the program that is running would make it fail on its way out).
  const selfInside = (d.execPath ?? process.execPath).startsWith(`${plan.stageDir}/`);
  const removeStage = () => {
    if (!selfInside) removeTree(plan.stageDir, "stage");
  };
  if (!gone) {
    d.log("apply: old-app-still-running");
    removeStage();
    writeResult(plan.updatesDir, "aborted", plan.version);
    return { outcome: "aborted" };
  }

  let outcome = "rolled-back";
  let prepared = null;
  try {
    prepared = uniqueSibling(plan.target, "new");
    if (selfInside) {
      // This helper runs from the staged app itself: it must stay where it is (its own helper programs are found
      // there), so it is copied, never moved.
      await d.run("/usr/bin/ditto", ["--", plan.stagedApp, prepared]);
    } else {
      try {
        d.rename(plan.stagedApp, prepared);
      } catch (error) {
        if (error?.code !== "EXDEV") throw new ApplyError("prepare-failed");
        await d.run("/usr/bin/ditto", ["--", plan.stagedApp, prepared]);
      }
    }
    await d.run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--", prepared]);
    const backup = uniqueSibling(plan.target, "old");
    const replaced = atomicReplaceApp({ prepared, target: plan.target, backup, ops: { rename: d.rename } });
    prepared = null;
    outcome = "updated";
    if (replaced) removeTree(replaced, "backup");
  } catch (error) {
    d.log(`apply: ${error instanceof ApplyError ? error.code : "failed"}`);
    if (prepared && exists(prepared)) removeTree(prepared, "prepared");
  }
  removeStage();
  writeResult(plan.updatesDir, outcome, plan.version);

  // Open the app again (the new one, or the restored old one). Only the isolated test folders are passed on.
  const envArgs = [];
  for (const [k, v] of Object.entries(plan.relaunchEnv)) envArgs.push("--env", `${k}=${v}`);
  try {
    await d.run("/usr/bin/open", ["-n", ...envArgs, "--", plan.target]);
  } catch {
    d.log("apply: relaunch-failed");
  }
  return { outcome };
}

/** Entry used by the app's helper mode and by `node apply-mac-update.mjs <plan>`. Returns the exit code. */
export async function runApplyFromPlan(planPath, deps) {
  let plan;
  try {
    plan = readPlan(planPath);
  } catch {
    console.error("apply: bad-plan");
    return 2;
  }
  try {
    const { outcome } = await applyUpdate(plan, deps);
    return outcome === "updated" ? 0 : 1;
  } catch {
    console.error("apply: failed");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await runApplyFromPlan(process.argv[2]);
  process.exit(code);
}
