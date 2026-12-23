// Replacing helper of the in-app update (macOS). It is started, detached, by the running app as the *new* app's own
// program in helper mode (`--chaosland-apply-update=<plan>`), so no extra runtime is needed on the user's Mac. It can
// also be run by a plain Node for tests (every system tool is passed in).
//
//   0. Authorization (`authorizePlan`, synchronous, nothing written before it passes):
//        - the plan is `<data>/updates/plan-<id>.json`; every level of that folder's path is a real folder (only the
//          fixed macOS system links at the top are allowed), never writable by others; `updates` is this user's, mode
//          exactly 0700 (`mode & 0o7777`: no set-id / sticky bit), and its (device, inode), owner and mode are
//          checked again before each later read, the lease hand-over, every write and — once the copy is made and
//          checked — right before the swap; the plan file is opened once without following links and must be a plain
//          file of this user with one name only and mode exactly 0600 (`mode & 0o7777`);
//        - the staged app is `<data>/updates/stage-<id>/chaosland.app` and this helper must be exactly that app's own
//          program: `realpath(process.execPath)` equals `<staged app>/Contents/MacOS/<its CFBundleExecutable>`;
//        - the installed app is a real `.app` folder (no link on its path) whose identity, read by `plutil` here, is
//          `com.chaosland.desktop`, older than the new version;
//        - the old process still runs with the recorded (start time, command), and its program (read by `lsof`) is
//          exactly `<installed app>/Contents/MacOS/<its CFBundleExecutable>`.
//      Any failure ends the helper at once with nothing written and nothing removed.
//   1. Acknowledgement: the update lease is taken over from the old app inside one exclusive SQLite transaction
//      (held by exactly the old process, in state "handoff" with exactly this plan's nonce), then `{ status: "accepted", helperPid,
//      helperLstart, helperCommand, nonce }` is written to a fresh 0600 temporary file and renamed onto
//      `ack-<id>.json` in one step; only then does the old app quit (it checks the plan's nonce and that the
//      acknowledgement comes from exactly the process it started).
//   2. Waits for the old app to exit, by (process id, start time, command). A `ps` failure is "unknown", never "exited":
//      the wait goes on, and at the time limit the update is abandoned without touching the installed app.
//   3. Copies the staged app next to the installed one (same folder → same volume) and checks that final copy again:
//      signature (`codesign --verify --deep --strict`), signer not weaker than the installed app's under the same
//      CHAOSLAND_REQUIRE_DEVELOPER_ID policy as the app (Developer ID only when the system requirement check confirms
//      it), identity and version (equal to the plan, newer than the installed one). Any failure removes the copy.
//   4. Swaps with two renames (installed → backup, copy → installed). If the second rename fails the backup is renamed
//      straight back ("rolled-back"); if even that fails, the outcome is "rollback-failed" and the backup is kept.
//   5. Opens the new app and waits for its ready receipt (`ready-<id>.json`). Only then is the backup removed. If the
//      new app does not become ready in time, the new app's own processes (found by their real program file, exactly
//      `<installed app>/Contents/MacOS/<executable>`) are asked to stop, then force-stopped, and only once every one
//      of them is confirmed gone is the backup put back and the old app opened again. If they cannot be confirmed
//      gone — `ps` fails, or `lsof` cannot tell the real program of any candidate — nothing is put back and nothing
//      is opened: the outcome is "rollback-blocked" and the backup is kept.
//
// Only the new app this helper itself opened is ever signalled, never the old app or anything else. The user's data
// folder is never touched (it lives outside the app). Log lines come from a fixed list only (never a path, a name or
// an environment value).

import { execFile, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, realpathSync, renameSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assertSameDir,
  assertSecurePath,
  BUNDLE_ID,
  checkSigningUpgrade,
  identityFromPsResult,
  LOCK_FILE,
  PS,
  psIdentityArgs,
  readIdentityWith,
  readPrivateFile,
  readSigningInfo,
  releaseLease,
  replacePrivateFile,
  requireDeveloperIdFromEnv,
  splitIdentity,
  takeOverLease,
} from "./mac-update-core.mjs";

export const PLAN_VERSION = 3;
/** Environment value handed to the relaunched new app so it can write its ready receipt. */
export const TXN_ENV = "CHAOSLAND_UPDATE_TXN";
export const RESULT_FILE = "update-result.json";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID}$`);
const PLAN_FILE_RE = new RegExp(`^plan-(${UUID})\\.json$`);
const SEMVER_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const EXECUTABLE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const NONCE_RE = /^[0-9a-f]{64}$/;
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
  "nonce",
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
  if (typeof plan.nonce !== "string" || !NONCE_RE.test(plan.nonce)) throw bad();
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
        // Only whether the tool wrote an error text travels on (never the text itself).
        failure.stderrEmpty = String(stderr ?? "").trim() === "";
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

/** A program name from `CFBundleExecutable`: one plain name (no `/`, no `..`, not empty). */
export function isExecutableName(name) {
  return typeof name === "string" && EXECUTABLE_RE.test(name) && !name.includes("/") && !name.includes("..");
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
  if (!isExecutableName(info.CFBundleExecutable)) throw new ApplyError("not-chaosland");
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
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 0. Authorization (synchronous; nothing is written, created, copied or removed)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Checks the plan and binds it to this helper, the installed app and the old process. Returns
 * `{ plan, planPath, oldVersion, folder, newExecutable }` or throws `ApplyError` with a fixed code. `deps` (tests):
 * `{ execPath, uid, runSync }`.
 */
export function authorizePlan(planPath, deps = {}) {
  const execPath = deps.execPath ?? process.execPath;
  const uid = deps.uid !== undefined ? deps.uid : currentUid();
  const runSync = deps.runSync ?? runSyncDefault;
  if (!isCleanAbsolute(planPath) || !planIdOf(planPath)) throw new ApplyError("bad-plan");

  // The private updates folder: every level of its path a real folder (never a link), never open to others; the
  // folder itself this user's with mode exactly 0700, its parent this user's too. Its (device, inode) is recorded.
  const updatesDir = dirname(planPath);
  if (basename(updatesDir) !== "updates") throw new ApplyError("bad-plan");
  let securePath;
  try {
    securePath = assertSecurePath(updatesDir, { uid });
  } catch {
    throw new ApplyError("unsafe-folder");
  }
  if (securePath !== updatesDir) throw new ApplyError("unsafe-folder");
  const ust = lstatSync(updatesDir, { throwIfNoEntry: false });
  if (!ownDir(ust, uid) || (ust.mode & 0o7777) !== 0o700) throw new ApplyError("unsafe-folder");
  if (!ownDir(lstatSync(dirname(updatesDir), { throwIfNoEntry: false }), uid)) throw new ApplyError("unsafe-folder");
  const folder = { dev: ust.dev, ino: ust.ino };
  const sameFolder = () => {
    try {
      assertSameDir(updatesDir, folder, folderExpectation(uid));
    } catch {
      throw new ApplyError("unsafe-folder");
    }
  };

  // The plan file itself: one handle, no link, plain file, one name, this user's, mode exactly 0600.
  let read;
  sameFolder();
  try {
    read = readPrivateFile(planPath, MAX_PLAN_BYTES, { uid, exactMode: 0o600 });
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

  // The staged new app.
  const sst = lstatSync(plan.stageDir, { throwIfNoEntry: false });
  if (!ownDir(sst, uid) || (sst.mode & 0o077) !== 0) throw new ApplyError("unsafe-folder");
  const ast = lstatSync(plan.stagedAppPath, { throwIfNoEntry: false });
  if (!ast || ast.isSymbolicLink() || !ast.isDirectory()) throw new ApplyError("bad-plan");
  let realStaged;
  try {
    realStaged = realpathSync.native(plan.stagedAppPath);
  } catch {
    throw new ApplyError("bad-plan");
  }
  if (realStaged !== plan.stagedAppPath) throw new ApplyError("bad-plan");

  // The installed app: a real `.app` folder with no link on its path, identity read here.
  const target = plan.targetAppPath;
  let realTarget;
  try {
    realTarget = realpathSync.native(target);
  } catch {
    throw new ApplyError("not-chaosland");
  }
  if (realTarget !== target) throw new ApplyError("not-chaosland");
  const tst = lstatSync(target, { throwIfNoEntry: false });
  if (!tst || tst.isSymbolicLink() || !tst.isDirectory()) throw new ApplyError("not-chaosland");
  const installed = readInfoSync(runSync, target);
  sameFolder();
  const staged = readInfoSync(runSync, plan.stagedAppPath);
  if (staged.version !== plan.version) throw new ApplyError("bad-plan");
  if (!isStrictlyNewer(plan.version, installed.version)) throw new ApplyError("not-newer");

  // This helper must be exactly the staged app's own program (its CFBundleExecutable).
  let self;
  try {
    self = realpathSync.native(execPath);
  } catch {
    throw new ApplyError("not-staged-helper");
  }
  if (self !== join(realStaged, "Contents", "MacOS", staged.executable)) throw new ApplyError("not-staged-helper");

  // The old process: same (start time, command), and its program is exactly the installed app's CFBundleExecutable.
  const who = identityFromPsResult(runSync(PS, psIdentityArgs(plan.oldPid)), { pid: plan.oldPid });
  if (who.state !== "alive" || who.identity !== plan.oldIdentity) throw new ApplyError("old-app-mismatch");
  const program = programOfPid(runSync, plan.oldPid);
  if (!program || program !== join(target, "Contents", "MacOS", installed.executable)) {
    throw new ApplyError("old-app-mismatch");
  }
  sameFolder();
  return { plan, planPath, oldVersion: installed.version, folder, newExecutable: staged.executable };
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

function folderOf(authorized) {
  return authorized.folder ?? null;
}

/** What the updates folder must still be: this user's (when known), mode exactly 0700 (special bits included). */
function folderExpectation(uid) {
  return typeof uid === "number" ? { uid, mode: 0o700 } : { mode: 0o700 };
}

/** The updates folder is still the very one authorized (device, inode), this user's, mode exactly 0700. */
function sameFolderAs(authorized, uid) {
  const folder = folderOf(authorized);
  try {
    assertSameDir(authorized.plan.updatesDir, folder, folderExpectation(uid));
    return true;
  } catch {
    return false;
  }
}

/**
 * Takes the update lease over from the old app (one exclusive transaction: held by exactly the old process, state
 * "handoff", exactly this plan's nonce) and only then publishes the acknowledgement atomically: a fresh 0600
 * temporary file `<ack>.tmp.<pid>` (created exclusively, without following links), then one rename onto
 * `ack-<id>.json`. Returns this helper's lease owner `{ pid, identity, token }`.
 */
export async function acknowledgePlan(authorized, deps = {}) {
  const d = { ...defaultApplyDeps, ...deps };
  const { plan } = authorized;
  const pid = d.pid ?? process.pid;
  const me = await d.readIdentity(pid);
  if (me.state !== "alive") throw new ApplyError("helper-identity");
  const parts = splitIdentity(me.identity);
  if (!parts) throw new ApplyError("helper-identity");
  if (!sameFolderAs(authorized, d.uid)) throw new ApplyError("unsafe-folder");
  let token;
  try {
    token = await takeOverLease(join(plan.updatesDir, LOCK_FILE), {
      from: { pid: plan.oldPid, identity: plan.oldIdentity },
      to: { pid, identity: me.identity },
      nonce: plan.nonce,
      uid: d.uid,
    });
  } catch {
    throw new ApplyError("lock-not-held");
  }
  const owner = { pid, identity: me.identity, token };
  const ackPath = ackPathOf(plan);
  const tmp = `${ackPath}.tmp.${pid}`;
  if (!sameFolderAs(authorized, d.uid)) throw new ApplyError("unsafe-folder");
  if (exists(ackPath)) throw new ApplyError("ack-exists");
  const text = JSON.stringify({
    status: "accepted",
    planId: plan.planId,
    helperPid: pid,
    helperLstart: parts.lstart,
    helperCommand: parts.command,
    nonce: plan.nonce,
  });
  try {
    replacePrivateFile(ackPath, text, tmp);
  } catch {
    throw new ApplyError("ack-failed");
  }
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

/** Reads the new app's ready receipt; true only for this plan and this version (a plain 0600 file of this user). */
export function readReadyReceipt(plan, uid) {
  try {
    const read = readPrivateFile(readyPathOf(plan), 4096, { uid, exactMode: 0o600 });
    if (!read) return false;
    const r = JSON.parse(read.bytes.toString("utf8"));
    return r?.planId === plan.planId && r?.version === plan.version && Number.isSafeInteger(r?.pid) && r.pid > 1;
  } catch {
    return false;
  }
}

async function waitForReady(authorized, d) {
  const { plan } = authorized;
  const pause = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;
  const deadline = now() + plan.readyTimeoutMs;
  for (;;) {
    if (sameFolderAs(authorized, d.uid) && readReadyReceipt(plan, d.uid)) return true;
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

// ---------------------------------------------------------------------------------------------------------------
// 5b. Stopping the new app that did not become ready (before the old app is put back)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The running processes whose real program file is exactly `program` (the installed app's own executable):
 * `[{ pid, identity }]`, or null when that cannot be confirmed (fail-closed). Candidates come from `ps`; each one is
 * kept only when `lsof` shows that very program file. When `ps` fails, or `lsof` fails, times out or cannot name the
 * real program of *any* candidate, the answer is null — such a candidate is never skipped (it may be the new app,
 * still holding the single-instance lock).
 */
export async function findProcessesOf(program, d) {
  let out;
  try {
    out = (await d.run(PS, ["-axo", "pid=,command="])).stdout;
  } catch {
    return null;
  }
  const found = [];
  for (const line of String(out).split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const command = m[2] ?? "";
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === (d.pid ?? process.pid)) continue;
    if (command !== program && !command.startsWith(`${program} `)) continue;
    let real;
    try {
      real = d.programOf(pid);
    } catch {
      return null;
    }
    if (typeof real !== "string" || real.length === 0) return null;
    if (real !== program) continue;
    const who = await d.readIdentity(pid);
    if (who.state === "alive") found.push({ pid, identity: who.identity });
    else if (who.state === "unknown") return null;
  }
  return found;
}

async function waitAllGone(procs, d, timeoutMs) {
  const pause = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;
  const deadline = now() + timeoutMs;
  for (;;) {
    const left = [];
    for (const p of procs) {
      const who = await d.readIdentity(p.pid);
      if (who.state === "gone" || (who.state === "alive" && who.identity !== p.identity)) continue;
      left.push(p);
    }
    if (left.length === 0) return [];
    if (now() >= deadline) return left;
    await pause(200);
  }
}

/** Sends `sig` to `p` only while that process id still has the identity that was checked. */
async function signalVerified(p, sig, d) {
  const who = await d.readIdentity(p.pid);
  if (who.state !== "alive" || who.identity !== p.identity) return;
  try {
    d.signal(p.pid, sig);
  } catch {
    // already gone: confirmed by the next wait
  }
}

/**
 * Stops the new app's own processes (polite request, wait, force-stop, wait) and confirms none is left. True only
 * when every one of them is confirmed gone and a fresh look finds no other.
 */
export async function stopNewApp(authorized, d) {
  const { plan } = authorized;
  const program = join(plan.targetAppPath, "Contents", "MacOS", authorized.newExecutable ?? "chaosland");
  const found = await findProcessesOf(program, d);
  if (found === null) return false;
  if (found.length > 0) {
    for (const p of found) await signalVerified(p, "SIGTERM", d);
    let left = await waitAllGone(found, d, d.stopWaitMs ?? 10_000);
    if (left.length > 0) {
      for (const p of left) await signalVerified(p, "SIGKILL", d);
      left = await waitAllGone(left, d, d.killWaitMs ?? 5_000);
    }
    if (left.length > 0) return false;
  }
  const again = await findProcessesOf(program, d);
  return again !== null && again.length === 0;
}

/** Default system pieces; tests replace them. */
export const defaultApplyDeps = {
  readIdentity: readProcessIdentity,
  run: (file, args) => runAsyncDefault(file, args, 300_000),
  rename: renameSync,
  log: (line) => console.error(line),
  uid: currentUid(),
  programOf: (pid) => programOfPid(runSyncDefault, pid),
  signal: (pid, sig) => process.kill(pid, sig),
};

/**
 * Runs one authorized, acknowledged plan. `owner` is this helper's lock owner (from `acknowledgePlan`). Returns
 * `{ outcome }`: "updated" | "rolled-back" | "rollback-failed" | "rollback-blocked" | "aborted".
 * `deps.requireDeveloperId` defaults to CHAOSLAND_REQUIRE_DEVELOPER_ID of this process (handed on by the app).
 */
export async function applyUpdate(authorized, owner, deps = {}) {
  const d = { ...defaultApplyDeps, ...deps };
  const requireDeveloperId =
    typeof deps.requireDeveloperId === "boolean" ? deps.requireDeveloperId : requireDeveloperIdFromEnv(process.env);
  const { plan } = authorized;
  const target = plan.targetAppPath;
  const result = (outcome) => {
    if (sameFolderAs(authorized, d.uid)) writeResult(plan.updatesDir, outcome, plan.version);
    else d.log("apply: folder-changed");
  };
  const finish = async (outcome) => {
    if (sameFolderAs(authorized, d.uid)) {
      for (const p of [join(plan.updatesDir, `plan-${plan.planId}.json`), ackPathOf(plan), readyPathOf(plan)]) removeFile(p);
      // The work folder holds this helper's own program: the app's next start removes it.
      if (owner?.token) await releaseLease(join(plan.updatesDir, LOCK_FILE), owner.token, { uid: d.uid });
    }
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
    result("aborted");
    return finish("aborted");
  }

  // 3. The final copy, next to the installed app, checked again in full.
  let prepared = null;
  try {
    if (!sameFolderAs(authorized, d.uid)) throw new ApplyError("folder-changed");
    prepared = uniqueSibling(target, "new");
    await d.run("/usr/bin/ditto", ["--", plan.stagedAppPath, prepared]);
    await verifyFinalCopy({ prepared, target, expectedVersion: plan.version, run: d.run, requireDeveloperId });
    // The copy and its checks took time: right before the swap the updates folder must still be the very one
    // authorized (device, inode), this user's, mode exactly 0700. Otherwise the copy is removed, the app untouched.
    if (!sameFolderAs(authorized, d.uid)) throw new ApplyError("folder-changed");
  } catch (error) {
    d.log(`apply: ${error instanceof ApplyError ? error.code : "prepare-failed"}`);
    if (prepared && exists(prepared)) removeTree(prepared, "prepared", d.log);
    result("rolled-back");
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
      result("rollback-failed");
      return finish("rollback-failed");
    }
    result("rolled-back");
    await openApp(d, plan, false);
    return finish("rolled-back");
  }

  // 5. Open the new app; the backup is removed only once it reports ready.
  // Refresh the bundle's root mtime so macOS Dock / LaunchServices invalidates any cached icon immediately.
  try {
    const now = new Date();
    utimesSync(target, now, now);
  } catch {
    // best effort
  }
  result("updated");
  const opened = await openApp(d, plan, true);
  const ready = opened && (await waitForReady(authorized, d));
  if (ready) {
    if (backup) removeTree(backup, "backup", d.log);
    return finish("updated");
  }
  d.log("apply: new-app-not-ready");
  if (!backup) {
    result("rollback-failed");
    return finish("rollback-failed");
  }
  // The new app must be confirmed gone before the old app is put back and opened (it would otherwise still hold the
  // app's single-instance lock and its data folder).
  if (!(await stopNewApp(authorized, d))) {
    d.log("apply: rollback-blocked");
    result("rollback-blocked");
    return finish("rollback-blocked");
  }
  let discard;
  try {
    discard = restoreBackup({ target, backup, discard: uniqueSibling(target, "failed"), ops: { rename: d.rename } });
  } catch {
    d.log("apply: rollback-failed");
    result("rollback-failed");
    return finish("rollback-failed");
  }
  removeTree(discard, "failed", d.log);
  result("rolled-back");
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
