// Replacing helper of the in-app update (macOS). It is started, detached, by the running app as the *new* app's own
// program in helper mode (`--chaosland-apply-update=<plan>`), so no extra runtime is needed on the user's Mac. It can
// also be run by a plain Node for tests (every system tool is passed in).
//
//   0. Authorization (`authorizePlan`, synchronous, nothing written before it passes):
//        - the plan is `<data>/updates/plan-<id>.json`; that folder is a real 0700 folder of this user with no link
//          anywhere on its path; the plan file is opened once without following links and must be a plain 0600 file of
//          this user with one name only;
//        - the staged app is `<data>/updates/stage-<id>/chaosland.app` and this helper must be that app's own program
//          (`realpath(process.execPath)` inside its `Contents/MacOS/`), so only the checked new version ever runs here;
//        - the installed app is a real `.app` folder (no link on its path) whose identity, read by `plutil` here, is
//          `com.chaosland.desktop`, older than the new version;
//        - the old process still runs with the recorded (start time, command), and its program (read by `lsof`) lives in
//          the installed app's `Contents/MacOS/`.
//      Any failure ends the helper at once with nothing written and nothing removed.
//   1. Acknowledgement: the update lock is taken over from the old app, then `ack-<id>.json` is written; only then does
//      the old app quit (it never quits without this acknowledgement).
//   2. Waits for the old app to exit, by (process id, start time, command). A `ps` failure is "unknown", never "exited":
//      the wait goes on, and at the time limit the update is abandoned without touching the installed app.
//   3. Copies the staged app next to the installed one (same folder → same volume) and checks that final copy again:
//      signature (`codesign --verify --deep --strict`), signer not weaker than the installed app's, identity and
//      version (equal to the plan, newer than the installed one). Any failure removes the copy; nothing else changes.
//   4. Swaps with two renames (installed → backup, copy → installed). If the second rename fails the backup is renamed
//      straight back ("rolled-back"); if even that fails, the outcome is "rollback-failed" and the backup is kept.
//   5. Opens the new app and waits for its ready receipt (`ready-<id>.json`). Only then is the backup removed. If the
//      new app does not become ready in time, the backup is put back and the old app is opened again.
//
// Nothing is ever signalled or killed. The user's data folder is never touched (it lives outside the app). Log lines
// come from a fixed list only (never a path, a name or an environment value).

import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BUNDLE_ID,
  checkSigningUpgrade,
  identityFromPsResult,
  LOCK_FILE,
  PS,
  psIdentityArgs,
  readIdentityWith,
  readPrivateFile,
  readSigningInfo,
  releaseLock,
  replacePrivateFile,
  requireDeveloperIdFromEnv,
  takeOverLock,
  writeNewPrivateFile,
} from "./mac-update-core.mjs";

export const PLAN_VERSION = 2;
/** Environment value handed to the relaunched new app so it can write its ready receipt. */
export const TXN_ENV = "CHAOSLAND_UPDATE_TXN";
export const RESULT_FILE = "update-result.json";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID}$`);
const PLAN_FILE_RE = new RegExp(`^plan-(${UUID})\\.json$`);
const SEMVER_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const EXECUTABLE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const RELAUNCH_KEYS = new Set(["CHAOSLAND_DATA_DIR", "CHAOSLAND_UPDATE_DIR"]);
const PLAN_KEYS = [
  "v",
  "planId",
  "oldPid",
  "oldIdentity",
  "updatesDir",
  "stageDir",
  "stagedAppPath",
  "targetAppPath",
  "version",
  "relaunchEnv",
  "timeoutMs",
  "readyTimeoutMs",
];
const MAX_PLAN_BYTES = 16 * 1024;
const SYSTEM_ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };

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

function parseSemver(v) {
  const m = typeof v === "string" ? SEMVER_RE.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** True only when `a` is strictly newer than `b` (both `x.y.z`). */
export function isStrictlyNewer(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i];
  return false;
}

function planIdOf(planPath) {
  return typeof planPath === "string" ? (PLAN_FILE_RE.exec(basename(planPath))?.[1] ?? null) : null;
}

/** Field-by-field check of a plan against the place it was read from (pure; no file is touched). */
export function validatePlan(plan, planPath) {
  const bad = () => new ApplyError("bad-plan");
  if (!isCleanAbsolute(planPath)) throw bad();
  const id = planIdOf(planPath);
  if (!id) throw bad();
  if (typeof plan !== "object" || plan === null || Array.isArray(plan)) throw bad();
  if (Object.keys(plan).length !== PLAN_KEYS.length || !PLAN_KEYS.every((k) => Object.hasOwn(plan, k))) throw bad();
  if (plan.v !== PLAN_VERSION) throw bad();
  if (plan.planId !== id || !UUID_RE.test(plan.planId)) throw bad();
  if (!Number.isSafeInteger(plan.oldPid) || plan.oldPid <= 1) throw bad();
  if (typeof plan.oldIdentity !== "string" || plan.oldIdentity.length === 0 || plan.oldIdentity.length > 4096) throw bad();
  if (/[\r\n]/.test(plan.oldIdentity)) throw bad();
  for (const k of ["updatesDir", "stageDir", "stagedAppPath", "targetAppPath"]) if (!isCleanAbsolute(plan[k])) throw bad();
  if (plan.updatesDir !== dirname(planPath) || basename(plan.updatesDir) !== "updates") throw bad();
  if (plan.stageDir !== join(plan.updatesDir, `stage-${id}`)) throw bad();
  if (plan.stagedAppPath !== join(plan.stageDir, "chaosland.app")) throw bad();
  const target = plan.targetAppPath;
  if (!target.endsWith(".app") || basename(target).length <= 4 || basename(target).startsWith(".")) throw bad();
  if (target.startsWith(`${plan.updatesDir}/`) || plan.updatesDir.startsWith(`${target}/`)) throw bad();
  if (typeof plan.version !== "string" || !SEMVER_RE.test(plan.version)) throw bad();
  for (const k of ["timeoutMs", "readyTimeoutMs"]) {
    if (!Number.isSafeInteger(plan[k]) || plan[k] < 1000 || plan[k] > 600_000) throw bad();
  }
  if (typeof plan.relaunchEnv !== "object" || plan.relaunchEnv === null || Array.isArray(plan.relaunchEnv)) throw bad();
  for (const [k, v] of Object.entries(plan.relaunchEnv)) if (!RELAUNCH_KEYS.has(k) || !isCleanAbsolute(v)) throw bad();
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------
// System tools
// ---------------------------------------------------------------------------------------------------------------

/** Synchronous system tool: `{ status, stdout, stderr, error, signal }` (never throws). */
function runSyncDefault(file, args) {
  const r = spawnSync(file, args, {
    env: SYSTEM_ENV,
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error, signal: r.signal };
}

/** Asynchronous system tool: resolves `{ stdout, stderr }`; rejects with `{ exitCode, stdout }` (fixed message). */
function runAsyncDefault(file, args, timeoutMs = 300_000) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      { env: SYSTEM_ENV, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const failure = new ApplyError("tool-failed");
        failure.exitCode = typeof error.code === "number" && !error.killed ? error.code : null;
        failure.stdout = String(stdout ?? "");
        reject(failure);
      },
    );
  });
}

function currentUid() {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function ownDir(st, uid) {
  return Boolean(st) && !st.isSymbolicLink() && st.isDirectory() && (uid === null || st.uid === uid);
}

function readInfoSync(runSync, appPath) {
  const plist = join(appPath, "Contents", "Info.plist");
  const st = lstatSync(plist, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new ApplyError("not-chaosland");
  const r = runSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", plist]);
  if (r.status !== 0) throw new ApplyError("not-chaosland");
  return parseInfo(r.stdout, appPath);
}

function parseInfo(text, appPath) {
  let info;
  try {
    info = JSON.parse(text);
  } catch {
    throw new ApplyError("not-chaosland");
  }
  if (typeof info !== "object" || info === null) throw new ApplyError("not-chaosland");
  if (info.CFBundleIdentifier !== BUNDLE_ID) throw new ApplyError("not-chaosland");
  if (!parseSemver(info.CFBundleShortVersionString)) throw new ApplyError("not-chaosland");
  if (typeof info.CFBundleExecutable !== "string" || !EXECUTABLE_RE.test(info.CFBundleExecutable)) {
    throw new ApplyError("not-chaosland");
  }
  const exe = lstatSync(join(appPath, "Contents", "MacOS", info.CFBundleExecutable), { throwIfNoEntry: false });
  if (!exe?.isFile()) throw new ApplyError("not-chaosland");
  return { bundleId: info.CFBundleIdentifier, version: info.CFBundleShortVersionString, executable: info.CFBundleExecutable };
}

async function readInfo(run, appPath) {
  const plist = join(appPath, "Contents", "Info.plist");
  const st = lstatSync(plist, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new ApplyError("not-chaosland");
  let out;
  try {
    out = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", plist]);
  } catch {
    throw new ApplyError("not-chaosland");
  }
  return parseInfo(out.stdout, appPath);
}

/** The real program file of a running process (first text segment reported by `lsof`), or null. */
export function programOfPid(runSync, pid) {
  const r = runSync("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]);
  if (r.status !== 0) return null;
  const line = String(r.stdout)
    .split("\n")
    .find((l) => l.startsWith("n"));
  const path = line?.slice(1) ?? "";
  if (!isAbsolute(path)) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 0. Authorization (synchronous; nothing is written, created, copied or removed)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Checks the plan and binds it to this helper, the installed app and the old process. Returns
 * `{ plan, planPath, oldVersion }` or throws `ApplyError` with a fixed code. `deps` (tests): `{ execPath, uid, runSync }`.
 */
export function authorizePlan(planPath, deps = {}) {
  const execPath = deps.execPath ?? process.execPath;
  const uid = deps.uid !== undefined ? deps.uid : currentUid();
  const runSync = deps.runSync ?? runSyncDefault;
  if (!isCleanAbsolute(planPath) || !planIdOf(planPath)) throw new ApplyError("bad-plan");

  // The private updates folder: no link anywhere on its path, this user's, 0700; its parent is this user's too.
  const updatesDir = dirname(planPath);
  if (basename(updatesDir) !== "updates") throw new ApplyError("bad-plan");
  let realUpdates;
  try {
    realUpdates = realpathSync(updatesDir);
  } catch {
    throw new ApplyError("unsafe-folder");
  }
  if (realUpdates !== updatesDir) throw new ApplyError("unsafe-folder");
  const ust = lstatSync(updatesDir, { throwIfNoEntry: false });
  if (!ownDir(ust, uid) || (ust.mode & 0o777) !== 0o700) throw new ApplyError("unsafe-folder");
  if (!ownDir(lstatSync(dirname(updatesDir), { throwIfNoEntry: false }), uid)) throw new ApplyError("unsafe-folder");

  // The plan file itself: one handle, no link, plain file, one name, this user's, not readable by others.
  let read;
  try {
    read = readPrivateFile(planPath, MAX_PLAN_BYTES, { uid, privateMode: true });
  } catch {
    throw new ApplyError("bad-plan");
  }
  if (!read || read.bytes.length === 0) throw new ApplyError("bad-plan");
  let parsed;
  try {
    parsed = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    throw new ApplyError("bad-plan");
  }
  const plan = validatePlan(parsed, planPath);

  // The staged new app, and this helper must be its own program.
  const sst = lstatSync(plan.stageDir, { throwIfNoEntry: false });
  if (!ownDir(sst, uid) || (sst.mode & 0o077) !== 0) throw new ApplyError("unsafe-folder");
  const ast = lstatSync(plan.stagedAppPath, { throwIfNoEntry: false });
  if (!ast || ast.isSymbolicLink() || !ast.isDirectory()) throw new ApplyError("bad-plan");
  let realStaged;
  try {
    realStaged = realpathSync(plan.stagedAppPath);
  } catch {
    throw new ApplyError("bad-plan");
  }
  if (realStaged !== plan.stagedAppPath) throw new ApplyError("bad-plan");
  let self;
  try {
    self = realpathSync(execPath);
  } catch {
    throw new ApplyError("not-staged-helper");
  }
  if (dirname(self) !== join(realStaged, "Contents", "MacOS")) throw new ApplyError("not-staged-helper");

  // The installed app: a real `.app` folder with no link on its path, identity read here.
  const target = plan.targetAppPath;
  let realTarget;
  try {
    realTarget = realpathSync(target);
  } catch {
    throw new ApplyError("not-chaosland");
  }
  if (realTarget !== target) throw new ApplyError("not-chaosland");
  const tst = lstatSync(target, { throwIfNoEntry: false });
  if (!tst || tst.isSymbolicLink() || !tst.isDirectory()) throw new ApplyError("not-chaosland");
  const installed = readInfoSync(runSync, target);
  const staged = readInfoSync(runSync, plan.stagedAppPath);
  if (staged.version !== plan.version) throw new ApplyError("bad-plan");
  if (!isStrictlyNewer(plan.version, installed.version)) throw new ApplyError("not-newer");

  // The old process: same (start time, command), and its program lives in the installed app.
  const who = identityFromPsResult(runSync(PS, psIdentityArgs(plan.oldPid)));
  if (who.state !== "alive" || who.identity !== plan.oldIdentity) throw new ApplyError("old-app-mismatch");
  const program = programOfPid(runSync, plan.oldPid);
  if (!program || dirname(program) !== join(target, "Contents", "MacOS")) throw new ApplyError("old-app-mismatch");

  return { plan, planPath, oldVersion: installed.version };
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Acknowledgement
// ---------------------------------------------------------------------------------------------------------------

export function ackPathOf(plan) {
  return join(plan.updatesDir, `ack-${plan.planId}.json`);
}

export function readyPathOf(plan) {
  return join(plan.updatesDir, `ready-${plan.planId}.json`);
}

/** Takes the update lock over from the old app and writes the acknowledgement. Returns this helper's lock owner. */
export async function acknowledgePlan(authorized, deps = {}) {
  const d = { ...defaultApplyDeps, ...deps };
  const { plan } = authorized;
  const pid = d.pid ?? process.pid;
  const me = await d.readIdentity(pid);
  if (me.state !== "alive") throw new ApplyError("helper-identity");
  const owner = { pid, identity: me.identity };
  try {
    takeOverLock(join(plan.updatesDir, LOCK_FILE), {
      from: { pid: plan.oldPid, identity: plan.oldIdentity },
      to: owner,
      planId: plan.planId,
      uid: d.uid,
    });
  } catch {
    throw new ApplyError("lock-not-held");
  }
  writeNewPrivateFile(ackPathOf(plan), JSON.stringify({ planId: plan.planId, pid }));
  return owner;
}

// ---------------------------------------------------------------------------------------------------------------
// 2. Waiting for the old app
// ---------------------------------------------------------------------------------------------------------------

/** `lstart` + `command` of a process id: `{ state: "alive", identity }` | `{ state: "gone" }` | `{ state: "unknown" }`. */
export function readProcessIdentity(pid) {
  return readIdentityWith((file, args) => runAsyncDefault(file, args, 5_000), pid);
}

/**
 * Waits until the process with this id and identity is gone. True: gone (or the id now belongs to someone else).
 * False: still running — or not readable — at the time limit. Never sends any signal.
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
    const who = await readIdentity(pid);
    if (who?.state === "gone") return true;
    if (who?.state === "alive" && who.identity !== identity) return true;
    if (now() >= deadline) return false;
    await pause(pollMs);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 3–4. Final copy check and swap
// ---------------------------------------------------------------------------------------------------------------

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
 * Independent full check of the final copy right before the swap: intact signature, a signer not weaker than the
 * installed app's, identity, version equal to the plan and strictly newer than the installed app.
 */
export async function verifyFinalCopy({ prepared, target, expectedVersion, run, requireDeveloperId = false }) {
  const st = lstatSync(prepared, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new ApplyError("final-missing");
  try {
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--", prepared]);
  } catch {
    throw new ApplyError("final-signature");
  }
  const current = await readSigningInfo(run, target);
  const candidate = await readSigningInfo(run, prepared);
  if (!checkSigningUpgrade(current, candidate, { requireDeveloperId }).ok) throw new ApplyError("final-signer");
  const next = await readInfo(run, prepared);
  const old = await readInfo(run, target);
  if (next.version !== expectedVersion || !isStrictlyNewer(next.version, old.version)) throw new ApplyError("final-version");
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

/**
 * Puts the backup back after a swap: installed (new) → `discard`, backup → installed. Returns `discard` (to be
 * removed). If the backup cannot be put back, the new app is returned to its place when possible and
 * `ApplyError("rollback-failed")` is thrown; the backup is always kept in that case.
 */
export function restoreBackup({ target, backup, discard, ops = { rename: renameSync } }) {
  const st = lstatSync(backup, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new ApplyError("rollback-failed");
  if (dirname(backup) !== dirname(target) || dirname(discard) !== dirname(target) || exists(discard)) {
    throw new ApplyError("rollback-failed");
  }
  try {
    ops.rename(target, discard);
  } catch {
    throw new ApplyError("rollback-failed");
  }
  try {
    ops.rename(backup, target);
  } catch {
    try {
      ops.rename(discard, target);
    } catch {
      // the backup is still complete at its own place
    }
    throw new ApplyError("rollback-failed");
  }
  return discard;
}

function writeResult(updatesDir, outcome, version) {
  try {
    replacePrivateFile(join(updatesDir, RESULT_FILE), JSON.stringify({ outcome, version, at: new Date().toISOString() }));
  } catch {
    console.error("apply: result-not-saved");
  }
}

function removeTree(p, label, log) {
  try {
    rmSync(p, { recursive: true, force: true });
    return true;
  } catch {
    log(`apply: cleanup-failed ${label}`);
    return false;
  }
}

function removeFile(p) {
  try {
    unlinkSync(p);
  } catch {
    // already gone
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 5. Relaunch and readiness
// ---------------------------------------------------------------------------------------------------------------

/** Reads the new app's ready receipt; true only for this plan and this version. */
export function readReadyReceipt(plan, uid) {
  try {
    const read = readPrivateFile(readyPathOf(plan), 4096, { uid, privateMode: true });
    if (!read) return false;
    const r = JSON.parse(read.bytes.toString("utf8"));
    return r?.planId === plan.planId && r?.version === plan.version && Number.isSafeInteger(r?.pid) && r.pid > 1;
  } catch {
    return false;
  }
}

async function waitForReady(plan, d) {
  const pause = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;
  const deadline = now() + plan.readyTimeoutMs;
  for (;;) {
    if (readReadyReceipt(plan, d.uid)) return true;
    if (now() >= deadline) return false;
    await pause(250);
  }
}

async function openApp(d, plan, withTxn) {
  const envArgs = [];
  for (const [k, v] of Object.entries(plan.relaunchEnv)) envArgs.push("--env", `${k}=${v}`);
  if (withTxn) envArgs.push("--env", `${TXN_ENV}=${plan.planId}`);
  try {
    await d.run("/usr/bin/open", ["-n", ...envArgs, "--", plan.targetAppPath]);
    return true;
  } catch {
    d.log("apply: relaunch-failed");
    return false;
  }
}

/** Default system pieces; tests replace them. */
export const defaultApplyDeps = {
  readIdentity: readProcessIdentity,
  run: (file, args) => runAsyncDefault(file, args, 300_000),
  rename: renameSync,
  log: (line) => console.error(line),
  uid: currentUid(),
  requireDeveloperId: requireDeveloperIdFromEnv(process.env),
};

/**
 * Runs one authorized, acknowledged plan. `owner` is this helper's lock owner (from `acknowledgePlan`). Returns
 * `{ outcome }`: "updated" | "rolled-back" | "rollback-failed" | "aborted".
 */
export async function applyUpdate(authorized, owner, deps = {}) {
  const d = { ...defaultApplyDeps, ...deps };
  const { plan } = authorized;
  const target = plan.targetAppPath;
  const finish = (outcome) => {
    for (const p of [join(plan.updatesDir, `plan-${plan.planId}.json`), ackPathOf(plan), readyPathOf(plan)]) removeFile(p);
    // The work folder holds this helper's own program: the app's next start removes it.
    if (owner) releaseLock(join(plan.updatesDir, LOCK_FILE), owner, { uid: d.uid });
    return { outcome };
  };

  const gone = await waitForProcessExit({
    pid: plan.oldPid,
    identity: plan.oldIdentity,
    timeoutMs: plan.timeoutMs,
    readIdentity: d.readIdentity,
    ...(d.sleep ? { sleep: d.sleep } : {}),
    ...(d.now ? { now: d.now } : {}),
  });
  if (!gone) {
    d.log("apply: old-app-still-running");
    writeResult(plan.updatesDir, "aborted", plan.version);
    return finish("aborted");
  }

  // 3. The final copy, next to the installed app, checked again in full.
  let prepared = null;
  try {
    prepared = uniqueSibling(target, "new");
    await d.run("/usr/bin/ditto", ["--", plan.stagedAppPath, prepared]);
    await verifyFinalCopy({
      prepared,
      target,
      expectedVersion: plan.version,
      run: d.run,
      requireDeveloperId: d.requireDeveloperId,
    });
  } catch (error) {
    d.log(`apply: ${error instanceof ApplyError ? error.code : "prepare-failed"}`);
    if (prepared && exists(prepared)) removeTree(prepared, "prepared", d.log);
    writeResult(plan.updatesDir, "rolled-back", plan.version);
    await openApp(d, plan, false);
    return finish("rolled-back");
  }

  // 4. The swap.
  let backup;
  try {
    backup = atomicReplaceApp({ prepared, target, backup: uniqueSibling(target, "old"), ops: { rename: d.rename } });
  } catch (error) {
    const code = error instanceof ApplyError ? error.code : "swap-failed";
    d.log(`apply: ${code}`);
    if (exists(prepared)) removeTree(prepared, "prepared", d.log);
    if (code === "rollback-failed") {
      // The old app is kept, complete, at the backup path; nothing else is removed.
      writeResult(plan.updatesDir, "rollback-failed", plan.version);
      return finish("rollback-failed");
    }
    writeResult(plan.updatesDir, "rolled-back", plan.version);
    await openApp(d, plan, false);
    return finish("rolled-back");
  }

  // 5. Open the new app; the backup is removed only once it reports ready.
  writeResult(plan.updatesDir, "updated", plan.version);
  const opened = await openApp(d, plan, true);
  const ready = opened && (await waitForReady(plan, d));
  if (ready) {
    if (backup) removeTree(backup, "backup", d.log);
    return finish("updated");
  }
  d.log("apply: new-app-not-ready");
  if (!backup) {
    writeResult(plan.updatesDir, "rollback-failed", plan.version);
    return finish("rollback-failed");
  }
  let discard;
  try {
    discard = restoreBackup({ target, backup, discard: uniqueSibling(target, "failed"), ops: { rename: d.rename } });
  } catch {
    d.log("apply: rollback-failed");
    writeResult(plan.updatesDir, "rollback-failed", plan.version);
    return finish("rollback-failed");
  }
  removeTree(discard, "failed", d.log);
  writeResult(plan.updatesDir, "rolled-back", plan.version);
  await openApp(d, plan, false);
  return finish("rolled-back");
}

/** Acknowledges and runs an authorized plan; returns the exit code (0 updated, 1 not updated, 2 refused). */
export async function runAuthorizedApply(authorized, deps = {}) {
  let owner;
  try {
    owner = await acknowledgePlan(authorized, deps);
  } catch (error) {
    console.error(`apply: ${error instanceof ApplyError ? error.code : "refused"}`);
    return 2;
  }
  try {
    const { outcome } = await applyUpdate(authorized, owner, deps);
    return outcome === "updated" ? 0 : 1;
  } catch {
    console.error("apply: failed");
    return 1;
  }
}

/** Entry of `node apply-mac-update.mjs <plan>` (tests and manual runs). Returns the exit code. */
export async function runApplyFromPlan(planPath, deps = {}) {
  let authorized;
  try {
    authorized = authorizePlan(planPath, deps);
  } catch (error) {
    console.error(`apply: ${error instanceof ApplyError ? error.code : "bad-plan"}`);
    return 2;
  }
  return runAuthorizedApply(authorized, deps);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const code = await runApplyFromPlan(process.argv[2]);
  process.exit(code);
}
