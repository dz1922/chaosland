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
//   - a cross-process lease in one SQLite file that is never removed (`.update.lock.sqlite`, `.publish.lock.sqlite`):
//     taking it, taking over a lease whose holder has certainly exited, handing it to the helper (state "handoff" +
//     the plan's nonce) and releasing it each happen inside one `BEGIN EXCLUSIVE` transaction (system file locks).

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
import { dirname, isAbsolute, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const BUNDLE_ID = "com.chaosland.desktop";
export const UPDATES_DIR_NAME = "updates";
export const LOCK_FILE = ".update.lock.sqlite";
export const PUBLISH_LOCK_FILE = ".publish.lock.sqlite";
export const REQUIRE_DEVELOPER_ID_ENV = "CHAOSLAND_REQUIRE_DEVELOPER_ID";

const TEAM_RE = /^[A-Z0-9]{10}$/;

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
 * `privateMode`: no group / other bits; `exactMode`: the permission bits, special bits included (`mode & 0o7777`),
 * must be exactly that (e.g. 0o600: a set-id or sticky bit is refused).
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
    if (typeof options.exactMode === "number" && (st.mode & 0o7777) !== options.exactMode) throw new CoreError("unsafe-file");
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
    real = realpathSync.native(path);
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

/**
 * The folder is still the very same one (device, inode) that was checked before — and, when `expect` gives them,
 * still this user's (`uid`) with exactly that mode, special bits included (`mode`, compared with `mode & 0o7777`).
 * Otherwise CoreError("folder-changed").
 */
export function assertSameDir(dir, identity, expect = {}) {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new CoreError("folder-changed");
  if (!identity || st.dev !== identity.dev || st.ino !== identity.ino) throw new CoreError("folder-changed");
  if (typeof expect.uid === "number" && st.uid !== expect.uid) throw new CoreError("folder-changed");
  if (typeof expect.mode === "number" && (st.mode & 0o7777) !== expect.mode) throw new CoreError("folder-changed");
}

/**
 * `<data>/updates`: every level of the data folder's path checked (`assertSecurePath`), the data folder this user's;
 * `updates` a real folder of this user with mode exactly 0700 (`mode & 0o7777`: no set-id or sticky bit either). Created (0700) when missing — an existing folder that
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
  if ((st.mode & 0o7777) !== 0o700) throw new CoreError("unsafe-folder");
  if (realpathSync.native(updates) !== updates) throw new CoreError("unsafe-folder");
  return updates;
}

// ---------------------------------------------------------------------------------------------------------------
// Cross-process lease: one SQLite file that is never removed
// ---------------------------------------------------------------------------------------------------------------
//
// `<dir>/.update.lock.sqlite` (and `<release folder>/.publish.lock.sqlite`) holds at most one row: the current lease.
// Every step — taking a free lease, judging and taking over a stale one, handing it from the app to its helper,
// releasing it — reads and writes that row inside one `BEGIN EXCLUSIVE … COMMIT` transaction. The exclusive
// transaction is enforced by the system's file locks (fcntl), so two processes can never both see "stale" and both
// take over; within this process a set of lock files that are inside a transaction right now keeps a second
// connection out. The file itself is never removed (nothing can remove someone else's fresh lock by mistake): it is
// created once with O_CREAT | O_EXCL | O_NOFOLLOW and mode 0600 in a 0700 folder of this user, checked with `lstat`
// before every use (plain file, one name, this user's, mode exactly 0600), and kept in rollback-journal mode
// (`journal_mode = DELETE`, so no `-wal` / `-shm` files).

export const LEASE_SCHEMA = `CREATE TABLE IF NOT EXISTS lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token TEXT NOT NULL,
  pid INTEGER NOT NULL,
  lstart TEXT NOT NULL,
  command TEXT NOT NULL,
  state TEXT NOT NULL,
  nonce TEXT,
  updated_at INTEGER NOT NULL
)`;
const LEASE_STATES = new Set(["held", "handoff", "applying"]);
const TOKEN_RE = /^[0-9a-f]{32}$/;
const NONCE_RE = /^[0-9a-f]{64}$/;
const TXN_BUSY = Symbol("busy");
/** Lock files of this process that are inside a transaction right now. */
const IN_TRANSACTION = new Set();

function isBusyError(error) {
  const code = error && typeof error === "object" ? error.errcode : undefined;
  if (typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6)) return true;
  return /database is locked|database table is locked|SQLITE_BUSY/i.test(String(error?.message ?? ""));
}

function assertLeaseFile(st, uid) {
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) throw new CoreError("unsafe-lock");
  if (uid !== null && st.uid !== uid) throw new CoreError("unsafe-lock");
  if ((st.mode & 0o7777) !== 0o600) throw new CoreError("unsafe-lock");
}

/**
 * Checks the folder and the lease file (creating the file, empty, 0600, when missing). Returns its (device, inode).
 * The file is never opened by this code once it exists (closing any handle of it would drop this process's locks).
 */
function prepareLeaseFile(lockPath, uid) {
  if (typeof lockPath !== "string" || !isAbsolute(lockPath) || normalize(lockPath) !== lockPath) {
    throw new CoreError("unsafe-lock");
  }
  const dst = lstatSync(dirname(lockPath), { throwIfNoEntry: false });
  if (!dst || dst.isSymbolicLink() || !dst.isDirectory()) throw new CoreError("unsafe-lock");
  if (uid !== null && dst.uid !== uid) throw new CoreError("unsafe-lock");
  if ((dst.mode & 0o7777) !== 0o700) throw new CoreError("unsafe-lock");
  let st = lstatSync(lockPath, { throwIfNoEntry: false });
  if (!st) {
    try {
      writeNewPrivateFile(lockPath, "");
    } catch (error) {
      if (error?.code !== "EEXIST") throw new CoreError("unsafe-lock");
    }
    st = lstatSync(lockPath, { throwIfNoEntry: false });
  }
  assertLeaseFile(st, uid);
  // A journal left by an interrupted transaction is rolled back by SQLite: it too must be a plain private file.
  const journal = lstatSync(`${lockPath}-journal`, { throwIfNoEntry: false });
  if (journal) assertLeaseFile(journal, uid);
  for (const suffix of ["-wal", "-shm"]) {
    if (lstatSync(`${lockPath}${suffix}`, { throwIfNoEntry: false })) throw new CoreError("unsafe-lock");
  }
  return { dev: st.dev, ino: st.ino };
}

/** One `BEGIN EXCLUSIVE` attempt: the result of `work(db)` (committed), or TXN_BUSY when someone else is inside. */
async function tryLeaseTransaction(lockPath, uid, work) {
  if (IN_TRANSACTION.has(lockPath)) return TXN_BUSY;
  IN_TRANSACTION.add(lockPath);
  let db;
  try {
    const file = prepareLeaseFile(lockPath, uid);
    try {
      db = new DatabaseSync(lockPath);
      db.exec("PRAGMA busy_timeout = 0");
      // Still the very file that was checked (never a link swapped in between).
      const now = lstatSync(lockPath, { throwIfNoEntry: false });
      if (!now || now.isSymbolicLink() || now.dev !== file.dev || now.ino !== file.ino) throw new CoreError("unsafe-lock");
      const mode = db.prepare("PRAGMA journal_mode = DELETE").get();
      if (String(mode?.journal_mode ?? "").toLowerCase() !== "delete") throw new CoreError("unsafe-lock");
      db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (isBusyError(error)) return TXN_BUSY;
      throw error;
    }
    let result;
    try {
      db.exec(LEASE_SCHEMA);
      result = await work(db);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // closing the connection rolls back as well
      }
      throw error;
    }
    return result;
  } finally {
    try {
      db?.close();
    } catch {
      // nothing more to do
    }
    IN_TRANSACTION.delete(lockPath);
  }
}

/** Runs `work(db)` inside one exclusive transaction, waiting (without blocking the thread) while another one runs. */
async function withLeaseTransaction(lockPath, options, work) {
  const uid = currentUid(options.uid);
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = now() + (options.txnWaitMs ?? 5_000);
  for (;;) {
    const result = await tryLeaseTransaction(lockPath, uid, work);
    if (result !== TXN_BUSY) return result;
    if (now() >= deadline) return TXN_BUSY;
    await sleep(20);
  }
}

function readLeaseRow(db) {
  const row = db.prepare("SELECT token, pid, lstart, command, state, nonce, updated_at FROM lease WHERE id = 1").get();
  if (!row) return null;
  const valid =
    typeof row.token === "string" &&
    TOKEN_RE.test(row.token) &&
    Number.isSafeInteger(row.pid) &&
    row.pid > 0 &&
    typeof row.lstart === "string" &&
    typeof row.command === "string" &&
    LEASE_STATES.has(row.state) &&
    (row.nonce === null || (typeof row.nonce === "string" && NONCE_RE.test(row.nonce)));
  return valid
    ? {
        token: row.token,
        pid: row.pid,
        lstart: row.lstart,
        command: row.command,
        state: row.state,
        nonce: row.nonce,
        updatedAt: Number(row.updated_at),
      }
    : { invalid: true };
}

function ownerOf(owner) {
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return null;
  const parts = splitIdentity(owner.identity);
  return parts ? { pid: owner.pid, lstart: parts.lstart, command: parts.command } : null;
}

/**
 * The holder of `row` has certainly exited: `ps` and the system agree the id is gone, or the id now runs another
 * process (other start time or command). Anything else — alive with the same identity, unreadable — is not gone.
 */
export function leaseHolderGone(row, who) {
  if (who?.state === "gone") return true;
  if (who?.state !== "alive") return false;
  const parts = splitIdentity(who.identity);
  return parts !== null && (parts.lstart !== row.lstart || parts.command !== row.command);
}

/**
 * Takes the lease: `{ state: "acquired", token }` or `{ state: "busy" }`. Inside one exclusive transaction: no row →
 * a new lease; a row whose holder has certainly exited (`leaseHolderGone`) → taken over in place; anything else
 * (alive, unreadable, a damaged row, an unsafe file) → busy. The file is never removed.
 * `options`: `{ owner: { pid, identity }, readIdentity, uid, now, sleep, txnWaitMs }`.
 */
export async function acquireLease(lockPath, options) {
  const me = ownerOf(options?.owner);
  if (!me || typeof options.readIdentity !== "function") return { state: "busy" };
  const now = options.now ?? Date.now;
  const token = randomBytes(16).toString("hex");
  try {
    const result = await withLeaseTransaction(lockPath, options, async (db) => {
      const row = readLeaseRow(db);
      if (row) {
        if (row.invalid) return "busy";
        const who = await options.readIdentity(row.pid);
        if (!leaseHolderGone(row, who)) return "busy";
        const r = db
          .prepare(
            "UPDATE lease SET token = ?, pid = ?, lstart = ?, command = ?, state = 'held', nonce = NULL, updated_at = ? " +
              "WHERE id = 1 AND token = ?",
          )
          .run(token, me.pid, me.lstart, me.command, now(), row.token);
        return Number(r.changes) === 1 ? "acquired" : "busy";
      }
      db.prepare(
        "INSERT INTO lease (id, token, pid, lstart, command, state, nonce, updated_at) VALUES (1, ?, ?, ?, ?, 'held', NULL, ?)",
      ).run(token, me.pid, me.lstart, me.command, now());
      return "acquired";
    });
    return result === "acquired" ? { state: "acquired", token } : { state: "busy" };
  } catch {
    return { state: "busy" };
  }
}

/**
 * The app that holds the lease (`token`) marks it for its helper: state "handoff" with the plan's one-time `nonce`.
 * True when done (the lease was still exactly this one, held and not yet handed off).
 */
export async function handoffLease(lockPath, options) {
  if (typeof options?.token !== "string" || !TOKEN_RE.test(options.token)) return false;
  if (typeof options.nonce !== "string" || !NONCE_RE.test(options.nonce)) return false;
  const now = options.now ?? Date.now;
  try {
    const result = await withLeaseTransaction(lockPath, options, async (db) => {
      const r = db
        .prepare("UPDATE lease SET state = 'handoff', nonce = ?, updated_at = ? WHERE id = 1 AND token = ? AND state = 'held'")
        .run(options.nonce, now(), options.token);
      return Number(r.changes) === 1;
    });
    return result === true;
  } catch {
    return false;
  }
}

/**
 * The helper takes the lease over from the app that started it. Inside one exclusive transaction the row must be held
 * by exactly `from` (process id, start time, command), in state "handoff" with exactly `nonce`; it then becomes this
 * helper's (`to`), state "applying", with a new token, which is returned. Otherwise CoreError("lock-not-held").
 */
export async function takeOverLease(lockPath, options) {
  const from = ownerOf(options?.from);
  const to = ownerOf(options?.to);
  if (!from || !to || typeof options.nonce !== "string" || !NONCE_RE.test(options.nonce)) {
    throw new CoreError("lock-not-held");
  }
  const now = options.now ?? Date.now;
  const token = randomBytes(16).toString("hex");
  let result;
  try {
    result = await withLeaseTransaction(lockPath, options, async (db) => {
      const row = readLeaseRow(db);
      if (!row || row.invalid) return false;
      if (row.pid !== from.pid || row.lstart !== from.lstart || row.command !== from.command) return false;
      if (row.state !== "handoff" || row.nonce !== options.nonce) return false;
      const r = db
        .prepare(
          "UPDATE lease SET token = ?, pid = ?, lstart = ?, command = ?, state = 'applying', nonce = NULL, updated_at = ? " +
            "WHERE id = 1 AND token = ? AND state = 'handoff' AND nonce = ?",
        )
        .run(token, to.pid, to.lstart, to.command, now(), row.token, options.nonce);
      return Number(r.changes) === 1;
    });
  } catch {
    throw new CoreError("lock-not-held");
  }
  if (result !== true) throw new CoreError("lock-not-held");
  return token;
}

/** Ends the lease held with `token` (the row is deleted; the file stays). True when it was this lease. */
export async function releaseLease(lockPath, token, options = {}) {
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return false;
  try {
    const result = await withLeaseTransaction(lockPath, options, async (db) => {
      const r = db.prepare("DELETE FROM lease WHERE id = 1 AND token = ?").run(token);
      return Number(r.changes) === 1;
    });
    return result === true;
  } catch {
    return false;
  }
}

/** The current lease (read in one exclusive transaction), null when free; throws CoreError("busy") / ("unsafe-lock"). */
export async function readLease(lockPath, options = {}) {
  const result = await withLeaseTransaction(lockPath, options, async (db) => readLeaseRow(db));
  if (result === TXN_BUSY) throw new CoreError("busy");
  if (result?.invalid) throw new CoreError("unsafe-lock");
  return result;
}
