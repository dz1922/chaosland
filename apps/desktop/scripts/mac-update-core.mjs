// Rules shared by the running app (`src/update-service.ts`), the replacing helper (`apply-mac-update.mjs`), the
// packaging script (`package-mac.mjs`) and the readiness checks (`verify-mac-readiness.mjs`). Shipped inside the app
// next to the helper. Plain Node only: every rule here is unit-tested on any platform.
//
//   - signing: what kind of signature an app has (read from `codesign -dv` output) and whether a candidate may replace
//     the installed app (never a downgrade of the signer; anything unclear is refused);
//   - process identity: (start time, command) of a process id, with "could not tell" kept apart from "gone";
//   - a cross-process lock file (created with O_CREAT | O_EXCL | O_NOFOLLOW) whose owner is checked by identity;
//   - the private `<data>/updates` folder (a real folder of this user, 0700).

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const BUNDLE_ID = "com.chaosland.desktop";
export const UPDATES_DIR_NAME = "updates";
export const LOCK_FILE = ".update.lock";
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

/** Signature kind of an app via `codesign -dv` (`run` resolves `{ stdout, stderr }`); any failure → unknown. */
export async function readSigningInfo(run, appPath) {
  try {
    const { stdout, stderr } = await run("/usr/bin/codesign", ["-d", "--verbose=2", "--", appPath]);
    return classifySigning(`${stdout ?? ""}\n${stderr ?? ""}`);
  } catch {
    return UNKNOWN;
  }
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
 * `{ state: "alive", identity }` | `{ state: "gone" }` | `{ state: "unknown" }`. `ps` exits 1 with no output when there
 * is no such process; any other failure (not started, timed out, killed, other exit) is "unknown", never "gone".
 */
export function identityFromPsResult(result) {
  if (!result || typeof result !== "object") return { state: "unknown" };
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  if (result.status === 0) {
    const line = stdout.trim();
    return line.length > 0 && !line.includes("\n") ? { state: "alive", identity: line } : { state: "unknown" };
  }
  if (result.status === 1 && stdout.trim().length === 0 && !result.error && !result.signal) return { state: "gone" };
  return { state: "unknown" };
}

/** Async variant over a runner that resolves `{ stdout, stderr }` and rejects with `{ exitCode, stdout }` on failure. */
export async function readIdentityWith(run, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "unknown" };
  try {
    const { stdout } = await run(PS, psIdentityArgs(pid));
    return identityFromPsResult({ status: 0, stdout });
  } catch (error) {
    const exitCode = error && typeof error === "object" ? error.exitCode : undefined;
    const stdout = error && typeof error === "object" && typeof error.stdout === "string" ? error.stdout : "";
    return typeof exitCode === "number" ? identityFromPsResult({ status: exitCode, stdout }) : { state: "unknown" };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Small private files (never through a link, never a hard-linked alias, never another user's file)
// ---------------------------------------------------------------------------------------------------------------

function currentUid(uid) {
  if (typeof uid === "number") return uid;
  return typeof process.getuid === "function" ? process.getuid() : null;
}

/** Reads a small plain file of this user (one link only). Missing → null; anything unsafe → CoreError("unsafe-file"). */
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
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== st.size) throw new CoreError("unsafe-file");
    return { bytes: buf, mtimeMs: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/** Creates a new private file (0600) that must not exist yet; content is flushed before it is closed. */
export function writeNewPrivateFile(filePath, text) {
  const fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Writes a private file through a fresh temporary file and one rename (readers never see half a file). */
export function replacePrivateFile(filePath, text) {
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  writeNewPrivateFile(tmp, text);
  try {
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // nothing more to do
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The private updates folder
// ---------------------------------------------------------------------------------------------------------------

function assertOwnDir(st, uid) {
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new CoreError("unsafe-folder");
  if (uid !== null && st.uid !== uid) throw new CoreError("unsafe-folder");
}

/**
 * `<data>/updates` as a real folder of this user with mode 0700, created when missing. The data folder itself must
 * be a real folder (not a link) of this user. Returns the canonical path (the data folder's real location), so every
 * path written into a plan is free of links. A link, another owner or a non-folder → CoreError("unsafe-folder").
 */
export function ensurePrivateUpdatesDir(dataDir, options = {}) {
  const uid = currentUid(options.uid);
  assertOwnDir(lstatSync(dataDir, { throwIfNoEntry: false }), uid);
  const realData = realpathSync(dataDir);
  assertOwnDir(lstatSync(realData, { throwIfNoEntry: false }), uid);
  const updates = join(realData, UPDATES_DIR_NAME);
  let st = lstatSync(updates, { throwIfNoEntry: false });
  if (!st) {
    if (options.create === false) throw new CoreError("unsafe-folder");
    mkdirSync(updates, { mode: 0o700 });
    st = lstatSync(updates);
  }
  assertOwnDir(st, uid);
  if ((st.mode & 0o777) !== 0o700) {
    chmodSync(updates, 0o700);
    st = lstatSync(updates);
    assertOwnDir(st, uid);
    if ((st.mode & 0o777) !== 0o700) throw new CoreError("unsafe-folder");
  }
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
 * "active": it is never removed automatically.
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
  const lock = parseLock(read.bytes);
  if (!lock) {
    return now() - read.mtimeMs > UNREADABLE_LOCK_GRACE_MS
      ? { state: "stale", lock: null, raw: read.bytes }
      : { state: "active", lock: null };
  }
  const who = await options.readIdentity(lock.pid);
  if (who.state === "alive" && who.identity === lock.identity) return { state: "active", lock };
  if (who.state === "unknown") return { state: "active", lock };
  return { state: "stale", lock, raw: read.bytes };
}

function removeIfUnchanged(lockPath, raw, uid) {
  try {
    const again = readPrivateFile(lockPath, MAX_LOCK_BYTES, { uid });
    if (again && Buffer.compare(again.bytes, raw) === 0) unlinkSync(lockPath);
  } catch {
    // left for the next attempt
  }
}

/**
 * Takes the lock: `"acquired"` or `"busy"`. A stale lock (owner gone) is removed and the lock taken again once. Never
 * follows a link and never overwrites an existing lock file.
 */
export async function acquireLock(lockPath, options) {
  const now = options.now ?? Date.now;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeNewPrivateFile(lockPath, lockText(options.owner, options.planId, now));
      return "acquired";
    } catch (error) {
      if (error?.code !== "EEXIST") return "busy";
    }
    const seen = await inspectLock(lockPath, options);
    if (seen.state !== "stale" || !seen.raw) return "busy";
    removeIfUnchanged(lockPath, seen.raw, options.uid);
  }
  return "busy";
}

/** Removes the lock only when `owner` (pid + identity) still holds it. Returns true when it was removed. */
export function releaseLock(lockPath, owner, options = {}) {
  try {
    const read = readPrivateFile(lockPath, MAX_LOCK_BYTES, { uid: options.uid });
    const lock = read ? parseLock(read.bytes) : null;
    if (!lock || lock.pid !== owner.pid || lock.identity !== owner.identity) return false;
    unlinkSync(lockPath);
    return true;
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
