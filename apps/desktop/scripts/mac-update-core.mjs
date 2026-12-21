// Rules shared by the running app (`src/update-service.ts`), the replacing helper (`apply-mac-update.mjs`), the
// packaging script (`package-mac.mjs`) and the readiness checks (`verify-mac-readiness.mjs`). Shipped inside the app
// next to the helper. Plain Node only: every rule here is unit-tested on any platform.
//
//   - signing: what kind of signature an app has. `codesign -dv` text alone never makes an app "Developer ID": that
//     kind is given only when the system requirement check (`codesign --verify --deep --strict -R <Developer ID
//     requirement for that team>`) also passes. Whether a candidate may replace the installed app (never a downgrade
//     of the signer; anything unclear is refused);
//   - process identity: (start time, command) of a process id, with "could not tell" kept apart from "gone" (gone
//     only when `ps` cleanly reports no such process *and* the system says so too);
//   - private folders: every level of the path is a real folder (only the fixed macOS system links `/var`, `/tmp`,
//     `/etc` are allowed at the top), never writable by others; the `<data>/updates` folder is this user's, 0700,
//     and an existing one that is looser is refused (never silently tightened); its (device, inode) is recorded and
//     checked again before each important step;
//   - a cross-process lock file (created with O_CREAT | O_EXCL | O_NOFOLLOW) whose owner is checked by identity; a
//     stale lock is removed only under a short second lock (`<lock>.reclaim`), after reading it again and checking
//     that it is still the very same file (device, inode) whose owner has exited.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join, normalize } from "node:path";

export const BUNDLE_ID = "com.chaosland.desktop";
export const UPDATES_DIR_NAME = "updates";
export const LOCK_FILE = ".update.lock";
export const RECLAIM_SUFFIX = ".reclaim";
export const REQUIRE_DEVELOPER_ID_ENV = "CHAOSLAND_REQUIRE_DEVELOPER_ID";

const TEAM_RE = /^[A-Z0-9]{10}$/;
const MAX_LOCK_BYTES = 8 * 1024;
/** A lock whose content cannot be read is only treated as left over once it is this old (it may be half-written). */
const UNREADABLE_LOCK_GRACE_MS = 60_000;

/** Thrown with a fixed code only (never a path or a tool's output). */
export class CoreError extends Error {
  constructor(code) {
    super(code);
    this.name = "CoreError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Signing
// ---------------------------------------------------------------------------------------------------------------

const UNKNOWN = Object.freeze({ kind: "unknown", team: null, authority: null });

/**
 * Kind of signature from the text `codesign -dv --verbose=2` prints:
 *   - "developer-id": leaf `Authority=Developer ID Application: … (TEAM)`, the Developer ID intermediate, Apple's root,
 *     and a matching 10-character `TeamIdentifier`;
 *   - "ad-hoc": `Signature=adhoc`, no authority at all, `TeamIdentifier=not set`;
 *   - "custom-identity": signed with some other certificate (self-made, Apple Development, …);
 *   - "unknown": anything else (no output, unsigned, contradictory or truncated output).
 */
export function classifySigning(text) {
  if (typeof text !== "string" || text.length === 0 || text.length > 256 * 1024) return UNKNOWN;
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (!lines.some((l) => l.startsWith("Identifier="))) return UNKNOWN;
  const authorities = lines.filter((l) => l.startsWith("Authority=")).map((l) => l.slice("Authority=".length));
  const teamLines = lines.filter((l) => l.startsWith("TeamIdentifier="));
  if (teamLines.length !== 1) return UNKNOWN;
  const teamRaw = (teamLines[0] ?? "").slice("TeamIdentifier=".length);
  const team = TEAM_RE.test(teamRaw) ? teamRaw : null;
  const adhoc = lines.includes("Signature=adhoc");
  if (adhoc) {
    return authorities.length === 0 && teamRaw === "not set" ? { kind: "ad-hoc", team: null, authority: null } : UNKNOWN;
  }
  if (authorities.length === 0) return UNKNOWN;
  const leaf = authorities[0] ?? "";
  if (leaf.startsWith("Developer ID Application:")) {
    const m = /^Developer ID Application: .+ \(([A-Z0-9]{10})\)$/.exec(leaf);
    const chainOk = authorities.includes("Developer ID Certification Authority") && authorities.at(-1) === "Apple Root CA";
    if (m && team !== null && m[1] === team && chainOk) return { kind: "developer-id", team, authority: leaf };
    return UNKNOWN;
  }
  if (teamRaw !== "not set" && team === null) return UNKNOWN;
  return { kind: "custom-identity", team, authority: leaf };
}

/**
 * May `candidate` replace an app signed as `current`? Never a downgrade of the signer, and anything unclear is refused:
 *   - current unknown / candidate unknown → refused;
 *   - `requireDeveloperId` (CHAOSLAND_REQUIRE_DEVELOPER_ID=1) → the candidate must be Developer ID signed;
 *   - current Developer ID → candidate Developer ID with exactly the same team;
 *   - current ad-hoc (today's local release) → candidate ad-hoc or Developer ID;
 *   - current custom identity → candidate with the same team and certificate, or Developer ID of the same team.
 */
export function checkSigningUpgrade(current, candidate, options = {}) {
  const requireDeveloperId = options.requireDeveloperId === true;
  if (!current || current.kind === "unknown") return { ok: false, reason: "current-unknown" };
  if (!candidate || candidate.kind === "unknown") return { ok: false, reason: "candidate-unknown" };
  if (requireDeveloperId && candidate.kind !== "developer-id") return { ok: false, reason: "developer-id-required" };
  if (current.kind === "developer-id") {
    if (candidate.kind !== "developer-id") return { ok: false, reason: "downgrade" };
    return candidate.team === current.team ? { ok: true } : { ok: false, reason: "team-mismatch" };
  }
  if (current.kind === "ad-hoc") {
    return candidate.kind === "ad-hoc" || candidate.kind === "developer-id"
      ? { ok: true }
      : { ok: false, reason: "custom-identity" };
  }
  if (current.kind === "custom-identity") {
    if (current.team === null) return { ok: false, reason: "custom-identity" };
    if (candidate.team !== current.team) return { ok: false, reason: "team-mismatch" };
    if (candidate.kind === "developer-id") return { ok: true };
    if (candidate.kind === "custom-identity" && candidate.authority === current.authority) return { ok: true };
    return { ok: false, reason: "downgrade" };
  }
  return { ok: false, reason: "current-unknown" };
}

/** True when the environment asks for Developer ID signed updates only. */
export function requireDeveloperIdFromEnv(env) {
  return Object.hasOwn(env, REQUIRE_DEVELOPER_ID_ENV) && env[REQUIRE_DEVELOPER_ID_ENV] === "1";
}

/**
 * The system requirement a real Developer ID application of `team` satisfies: Apple's anchor, the Developer ID
 * intermediate (1.2.840.113635.100.6.2.6), the Developer ID Application leaf (1.2.840.113635.100.6.1.13) and that team
 * as the leaf's organisational unit. `team` must be exactly 10 capital letters / digits (so nothing can be injected).
 */
export function developerIdRequirement(team) {
  if (typeof team !== "string" || !TEAM_RE.test(team)) throw new CoreError("bad-team");
  return (
    "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and " +
    `certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "${team}"`
  );
}

/**
 * `codesign` arguments of the Developer ID requirement check of `appPath`. The leading "=" makes codesign read the
 * requirement as text; without it codesign takes it as a file path and always fails (exit 1, never a pass).
 */
export function developerIdRequirementArgs(team, appPath) {
  return ["--verify", "--deep", "--strict", `-R=${developerIdRequirement(team)}`, "--", appPath];
}

/**
 * Final kind once the requirement check ran (`requirementExit`: its exit status, null when it did not run to the
 * end). Only exit 0 keeps "developer-id"; exit 3 (requirement not satisfied) makes it "custom-identity" (a
 * certificate that only *says* Developer ID); anything else is "unknown". Other kinds pass through unchanged.
 */
export function confirmDeveloperId(info, requirementExit) {
  if (info?.kind !== "developer-id") return info ?? UNKNOWN;
  if (requirementExit === 0) return info;
  if (requirementExit === 3) return { kind: "custom-identity", team: info.team, authority: info.authority };
  return UNKNOWN;
}

/**
 * Signature kind of an app: `codesign -dv` (`run` resolves `{ stdout, stderr }`, rejects with `{ exitCode }` on a
 * failed run), then, for what reads as Developer ID, the system requirement check. Any failure → unknown.
 */
export async function readSigningInfo(run, appPath) {
  let info;
  try {
    const { stdout, stderr } = await run("/usr/bin/codesign", ["-d", "--verbose=2", "--", appPath]);
    info = classifySigning(`${stdout ?? ""}\n${stderr ?? ""}`);
  } catch {
    return UNKNOWN;
  }
  if (info.kind !== "developer-id") return info;
  let exit = null;
  try {
    await run("/usr/bin/codesign", developerIdRequirementArgs(info.team, appPath));
    exit = 0;
  } catch (error) {
    exit = error && typeof error === "object" && typeof error.exitCode === "number" ? error.exitCode : null;
  }
  return confirmDeveloperId(info, exit);
}

/** Short label written into the release description: "developer-id" | "ad-hoc" | "custom-identity" | "unknown". */
export function signingLabel(info) {
  return info?.kind ?? "unknown";
}

// ---------------------------------------------------------------------------------------------------------------
// Process identity
// ---------------------------------------------------------------------------------------------------------------

export const PS = "/bin/ps";

export function psIdentityArgs(pid) {
  return ["-o", "lstart=", "-o", "command=", "-p", String(pid)];
}

/**
 * What the system says about a process id without signalling it (`kill(pid, 0)`): "no-such-process" (ESRCH),
 * "exists" (it runs, ours or someone else's: success or EPERM) or "error".
 */
export function probeProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "error";
  try {
    process.kill(pid, 0);
    return "exists";
  } catch (error) {
    const code = error && typeof error === "object" ? error.code : undefined;
    if (code === "ESRCH") return "no-such-process";
    if (code === "EPERM") return "exists";
    return "error";
  }
}

/**
 * `{ state: "alive", identity }` | `{ state: "gone" }` | `{ state: "unknown" }` from one `ps` run
 * (`{ status, stdout, stderr, error, signal }`). "gone" only when *both* agree: `ps` exited 1 with nothing on its
 * output and nothing on its error output, and the system says there is no such process (`probe(pid)` →
 * "no-such-process"). Anything else — another exit, an error text, a timeout, a signal, a process that still exists
 * or cannot be checked — is "unknown" (fail-closed), never "gone".
 */
export function identityFromPsResult(result, options = {}) {
  if (!result || typeof result !== "object") return { state: "unknown" };
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  if (result.status === 0) {
    const line = stdout.trim();
    return line.length > 0 && !line.includes("\n") ? { state: "alive", identity: line } : { state: "unknown" };
  }
  const stderrEmpty = typeof result.stderr === "string" && result.stderr.trim() === "";
  if (result.status !== 1 || stdout.trim() !== "" || !stderrEmpty || result.error || result.signal) return { state: "unknown" };
  const pid = options.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "unknown" };
  const probe = options.probe ?? probeProcess;
  return probe(pid) === "no-such-process" ? { state: "gone" } : { state: "unknown" };
}

/**
 * Async variant over a runner that resolves `{ stdout, stderr }` and rejects with `{ exitCode, stdout, stderr }` (or
 * `stderrEmpty` instead of the text) on failure. `options.probe` replaces `kill(pid, 0)` in tests.
 */
export async function readIdentityWith(run, pid, options = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "unknown" };
  try {
    const { stdout } = await run(PS, psIdentityArgs(pid));
    return identityFromPsResult({ status: 0, stdout });
  } catch (error) {
    if (!error || typeof error !== "object") return { state: "unknown" };
    const exitCode = typeof error.exitCode === "number" ? error.exitCode : null;
    const stdout = typeof error.stdout === "string" ? error.stdout : "";
    const stderr = typeof error.stderr === "string" ? error.stderr : error.stderrEmpty === true ? "" : null;
    if (exitCode === null || stderr === null) return { state: "unknown" };
    return identityFromPsResult({ status: exitCode, stdout, stderr }, { pid, probe: options.probe });
  }
}

const LSTART_RE = /^([A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})\s+(\S.*)$/;

/** `ps -o lstart= -o command=` line → `{ lstart, command }`, or null when it does not have that shape. */
export function splitIdentity(identity) {
  if (typeof identity !== "string" || identity.length > 4096 || identity.includes("\n")) return null;
  const m = LSTART_RE.exec(identity);
  return m ? { lstart: m[1], command: (m[2] ?? "").trimEnd() } : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Small private files (never through a link, never a hard-linked alias, never another user's file)
// ---------------------------------------------------------------------------------------------------------------

function currentUid(uid) {
  if (typeof uid === "number") return uid;
  if (uid === null) return null;
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/**
 * Reads a small plain file of this user (one link only). Missing → null; anything unsafe → CoreError("unsafe-file").
 * `privateMode`: no group / other bits; `exactMode`: the permission bits must be exactly that (e.g. 0o600).
 * Returns `{ bytes, mtimeMs, dev, ino }` of the handle actually read.
 */
export function readPrivateFile(filePath, maxBytes, options = {}) {
  const uid = currentUid(options.uid);
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new CoreError("unsafe-file");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) throw new CoreError("unsafe-file");
    if (uid !== null && st.uid !== uid) throw new CoreError("unsafe-file");
    if (options.privateMode === true && (st.mode & 0o077) !== 0) throw new CoreError("unsafe-file");
    if (typeof options.exactMode === "number" && (st.mode & 0o777) !== options.exactMode) throw new CoreError("unsafe-file");
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== st.size) throw new CoreError("unsafe-file");
    return { bytes: buf, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
  } finally {
    closeSync(fd);
  }
}

/**
 * Creates a new private file that must not exist yet: created with O_EXCL | O_NOFOLLOW and mode 0600, then set to
 * exactly 0600 on the handle (whatever the process umask); content is flushed before it is closed.
 */
export function writeNewPrivateFile(filePath, text) {
  const fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes a private file through a fresh temporary file and one rename (readers never see half a file). */
export function replacePrivateFile(filePath, text, tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`) {
  writeNewPrivateFile(tmpPath, text);
  try {
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // nothing more to do
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Private folders
// ---------------------------------------------------------------------------------------------------------------

/** The fixed macOS system links at the top of the tree (owned by the system, pointing into /private). */
const SYSTEM_LINKS = [
  ["/var", "private/var"],
  ["/tmp", "private/tmp"],
  ["/etc", "private/etc"],
];

/**
 * `p` with a leading macOS system link (`/var`, `/tmp`, `/etc` → `/private/…`) spelled out — only when that top
 * entry really is the system's own link (owned by root, pointing exactly there). Nothing else is changed.
 */
export function expandSystemLinks(p) {
  for (const [link, target] of SYSTEM_LINKS) {
    if (p !== link && !p.startsWith(`${link}/`)) continue;
    const st = lstatSync(link, { throwIfNoEntry: false });
    if (st?.isSymbolicLink() && st.uid === 0 && readlinkSync(link) === target) return `/${target}${p.slice(link.length)}`;
  }
  return p;
}

/**
 * Every level of `dir` (an absolute, normalized path) is checked with `lstat`, from `/` down: a real folder (never a
 * link — only the system links of `expandSystemLinks` at the very top are allowed), owned by root or this user, and
 * not writable by group / others unless it has the sticky bit (as `/tmp`). Returns the canonical path, which is
 * also checked to equal its own real path. Anything else → CoreError("unsafe-folder").
 */
export function assertSecurePath(dir, options = {}) {
  const uid = currentUid(options.uid);
  const unsafe = () => new CoreError("unsafe-folder");
  if (typeof dir !== "string" || !isAbsolute(dir) || normalize(dir) !== dir || dir.includes("\0")) throw unsafe();
  const path = expandSystemLinks(dir.length > 1 && dir.endsWith("/") ? dir.slice(0, -1) : dir);
  const check = (p) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw unsafe();
    if (uid !== null && st.uid !== 0 && st.uid !== uid) throw unsafe();
    if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) throw unsafe();
    return st;
  };
  check("/");
  let cur = "";
  for (const seg of path.split("/").filter(Boolean)) {
    cur = `${cur}/${seg}`;
    check(cur);
  }
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw unsafe();
  }
  if (real !== path) throw unsafe();
  return path;
}

function assertOwnDir(st, uid) {
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new CoreError("unsafe-folder");
  if (uid !== null && st.uid !== uid) throw new CoreError("unsafe-folder");
}

/** (device, inode) of a folder, read without following a link. */
export function dirIdentity(dir) {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new CoreError("unsafe-folder");
  return { dev: st.dev, ino: st.ino };
}

/** The folder is still the very same one (device, inode) that was checked before; otherwise CoreError("folder-changed"). */
export function assertSameDir(dir, identity) {
  let now;
  try {
    now = dirIdentity(dir);
  } catch {
    throw new CoreError("folder-changed");
  }
  if (!identity || now.dev !== identity.dev || now.ino !== identity.ino) throw new CoreError("folder-changed");
}

/**
 * `<data>/updates`: every level of the data folder's path checked (`assertSecurePath`), the data folder this user's;
 * `updates` a real folder of this user with mode exactly 0700. Created (0700) when missing — an existing folder that
 * is a link, another user's, or open to anyone else is refused as it is (never tightened behind the user's back).
 * Returns the canonical path (free of links), so every path written into a plan is free of links.
 */
export function ensurePrivateUpdatesDir(dataDir, options = {}) {
  const uid = currentUid(options.uid);
  const realData = assertSecurePath(dataDir, { uid });
  assertOwnDir(lstatSync(realData, { throwIfNoEntry: false }), uid);
  const updates = join(realData, UPDATES_DIR_NAME);
  let st = lstatSync(updates, { throwIfNoEntry: false });
  if (!st) {
    if (options.create === false) throw new CoreError("unsafe-folder");
    mkdirSync(updates, { mode: 0o700 });
    // Only a folder made right now by this call is set to 0700 (the process umask may have taken bits away).
    chmodSync(updates, 0o700);
    st = lstatSync(updates, { throwIfNoEntry: false });
  }
  assertOwnDir(st, uid);
  if ((st.mode & 0o777) !== 0o700) throw new CoreError("unsafe-folder");
  if (realpathSync(updates) !== updates) throw new CoreError("unsafe-folder");
  return updates;
}

// ---------------------------------------------------------------------------------------------------------------
// Cross-process lock
// ---------------------------------------------------------------------------------------------------------------

function parseLock(bytes) {
  try {
    const v = JSON.parse(bytes.toString("utf8"));
    if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
    if (v.v !== 1 || !Number.isSafeInteger(v.pid) || v.pid <= 0) return null;
    if (typeof v.identity !== "string" || v.identity.length === 0 || v.identity.length > 4096) return null;
    if (v.planId !== null && (typeof v.planId !== "string" || v.planId.length > 64)) return null;
    if (typeof v.createdAt !== "string" || v.createdAt.length > 40) return null;
    return { pid: v.pid, identity: v.identity, planId: v.planId, createdAt: v.createdAt };
  } catch {
    return null;
  }
}

function lockText(owner, planId, now) {
  return JSON.stringify({
    v: 1,
    pid: owner.pid,
    identity: owner.identity,
    planId: planId ?? null,
    createdAt: new Date(now()).toISOString(),
  });
}

/**
 * State of a lock file: "free" (none), "active" (its owner process is alive with the same identity, or it cannot be
 * told: fail-closed), or "stale" (owner gone / id reused). An unsafe lock file (a link, another owner, an alias) is
 * "active": it is never removed automatically. `dev` / `ino` are those of the very file that was read.
 */
export async function inspectLock(lockPath, options) {
  const now = options.now ?? Date.now;
  let read;
  try {
    read = readPrivateFile(lockPath, MAX_LOCK_BYTES, { uid: options.uid });
  } catch {
    return { state: "active", lock: null };
  }
  if (read === null) return { state: "free", lock: null };
  const file = { dev: read.dev, ino: read.ino };
  const lock = parseLock(read.bytes);
  if (!lock) {
    return now() - read.mtimeMs > UNREADABLE_LOCK_GRACE_MS
      ? { state: "stale", lock: null, ...file }
      : { state: "active", lock: null };
  }
  const who = await options.readIdentity(lock.pid);
  if (who.state === "alive" && who.identity === lock.identity) return { state: "active", lock };
  if (who.state === "unknown") return { state: "active", lock };
  return { state: "stale", lock, ...file };
}

/** Removes `path` only while it is still the file (device, inode) that was judged; true when removed. */
function unlinkIfSameFile(path, file) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || st.dev !== file.dev || st.ino !== file.ino) return false;
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs `work` while holding the short reclaim lock `<lock>.reclaim` (O_CREAT | O_EXCL | O_NOFOLLOW). A reclaim lock
 * left behind by a process that has exited is itself removed (same file, owner gone) and taken once more. Returns
 * "busy" when another live process is reclaiming right now.
 */
async function withReclaimLock(lockPath, options, work) {
  const now = options.now ?? Date.now;
  const reclaimPath = `${lockPath}${RECLAIM_SUFFIX}`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeNewPrivateFile(reclaimPath, lockText(options.owner, null, now));
    } catch (error) {
      if (error?.code !== "EEXIST") return "busy";
      const seen = await inspectLock(reclaimPath, options);
      if (seen.state !== "stale" || seen.dev === undefined) return "busy";
      unlinkIfSameFile(reclaimPath, seen);
      continue;
    }
    let mine;
    try {
      const st = lstatSync(reclaimPath);
      mine = { dev: st.dev, ino: st.ino };
    } catch {
      return "busy";
    }
    try {
      return await work();
    } finally {
      unlinkIfSameFile(reclaimPath, mine);
    }
  }
  return "busy";
}

/**
 * Takes the lock: `"acquired"` or `"busy"`. Never follows a link and never overwrites an existing lock file. A stale
 * lock (owner gone) is removed only under the reclaim lock, after it was read once more and found to be the same
 * file (device, inode) with its owner still gone; then the lock is created exclusively again.
 */
export async function acquireLock(lockPath, options) {
  const now = options.now ?? Date.now;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeNewPrivateFile(lockPath, lockText(options.owner, options.planId, now));
      return "acquired";
    } catch (error) {
      if (error?.code !== "EEXIST") return "busy";
    }
    const seen = await inspectLock(lockPath, options);
    if (seen.state === "free") continue;
    if (seen.state !== "stale") return "busy";
    const reclaimed = await withReclaimLock(lockPath, options, async () => {
      const again = await inspectLock(lockPath, options);
      if (again.state === "free") return "free";
      if (again.state !== "stale" || again.dev === undefined) return "busy";
      return unlinkIfSameFile(lockPath, again) ? "removed" : "busy";
    });
    if (reclaimed === "busy") return "busy";
  }
  return "busy";
}

/** Removes the lock only when `owner` (pid + identity) still holds it. Returns true when it was removed. */
export function releaseLock(lockPath, owner, options = {}) {
  try {
    const read = readPrivateFile(lockPath, MAX_LOCK_BYTES, { uid: options.uid });
    const lock = read ? parseLock(read.bytes) : null;
    if (!lock || lock.pid !== owner.pid || lock.identity !== owner.identity) return false;
    return unlinkIfSameFile(lockPath, read);
  } catch {
    return false;
  }
}

/**
 * Hands the lock over from `from` (the app that started the update) to `to` (the replacing helper) for `planId`.
 * Refused unless the lock exists, is safe, and is held by exactly `from` for that same plan.
 */
export function takeOverLock(lockPath, options) {
  const now = options.now ?? Date.now;
  const read = readPrivateFile(lockPath, MAX_LOCK_BYTES, { uid: options.uid });
  const lock = read ? parseLock(read.bytes) : null;
  if (!lock || lock.pid !== options.from.pid || lock.identity !== options.from.identity || lock.planId !== options.planId) {
    throw new CoreError("lock-not-held");
  }
  replacePrivateFile(lockPath, lockText(options.to, options.planId, now));
}
