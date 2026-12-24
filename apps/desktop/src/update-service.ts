import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  acquireLease,
  assertSameDir,
  checkSigningUpgrade,
  type DirIdentity,
  dirIdentity,
  ensurePrivateUpdatesDir,
  handoffLease,
  LOCK_FILE,
  type LockOwner,
  type ProcessIdentity,
  type ProcessProbe,
  REQUIRE_DEVELOPER_ID_ENV,
  readIdentityWith,
  readPrivateFile,
  readSigningInfo,
  releaseLease,
  splitIdentity,
  writeNewPrivateFile,
} from "../scripts/mac-update-core.mjs";
import { safeUnzip, UNZIP_LIMITS } from "../scripts/safe-unzip.mjs";

// In-app update for the installed Mac app (no network, ever).
//
// - Where new versions come from: this Mac only. A release folder (`<data>/releases`, or `CHAOSLAND_UPDATE_DIR` for an
//   isolated test) holding `latest-mac.json` + the package it names, or one package the user picks in the system file
//   dialog. Nothing is ever downloaded.
// - Everything is checked while the old version is still running: the description file (strict fields, no folder
//   names), the package itself (read through one opened handle that refuses links / pipes, copied into a private
//   folder while its fingerprint is computed, at most 1.5 GiB), its unpacking by this app's own controlled unpacker
//   (`scripts/safe-unzip.mjs`: every name, entry type and link target checked before anything is written, the real
//   unpacked bytes counted while they are written and stopped at 3 GiB / 1 GiB per file whatever the package
//   claims, files created exclusively without following links, links created last and checked by their real
//   location), the unpacked files once more (every entry seen with `lstat`), the unpacked app (identity, version
//   newer than the running one, intact signature, a signer never weaker than the running app's — Developer ID only
//   when the system requirement check confirms it — anything unclear is refused) and the place it will replace.
// - One update at a time across processes: the lease in `<data>/updates/.update.lock.sqlite` (one SQLite file that is
//   never removed; taking it, taking over a lease whose holder has certainly exited, handing it to the helper and
//   releasing it each happen inside one `BEGIN EXCLUSIVE` transaction). The updates folder's (device, inode) is
//   recorded once it is checked, and checked again before each important step.
// - The replacing helper (`scripts/apply-mac-update.mjs`, the new app in helper mode) checks the plan again on its own
//   and acknowledges it with the plan's one-time random value (`nonce`) and its own process identity; this app quits
//   only after that acknowledgement came from exactly the helper it started. Without it, this app keeps running.
// - User data (ledger, notes, screenshots, settings, keychain items) lives outside the app folder and is never touched.
//
// No Electron import: the shell passes its own pieces in, so every rule here is unit-tested on any platform.

export const UPDATE_BUNDLE_ID = "com.chaosland.desktop";
export const UPDATE_ARCH = "arm64";
export const UPDATE_MANIFEST_NAME = "latest-mac.json";
export const UPDATE_APP_DIR_NAME = "chaosland.app";
export const UPDATE_PLAN_VERSION = 3;
/** Command-line switch of the replacing helper (the new app started in helper mode). */
export const APPLY_UPDATE_SWITCH = "--chaosland-apply-update=";
export const UPDATE_RESULT_FILE = "update-result.json";
/** Handed to the relaunched new app by the helper; the app answers with its ready receipt. */
export const UPDATE_TXN_ENV = "CHAOSLAND_UPDATE_TXN";

export const MAX_ARCHIVE_BYTES = 1.5 * 1024 * 1024 * 1024;
export const MAX_UNPACKED_BYTES = 3 * 1024 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = UNZIP_LIMITS.maxEntries;
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_TREE_ENTRIES = 200_000;
const SEMVER_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const ARCHIVE_RE = /^[A-Za-z0-9._-]+\.zip$/;
const NONCE_RE = /^[0-9a-f]{64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID}$`);
const STAGE_RE = new RegExp(`^stage-${UUID}$`);
const EXECUTABLE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const RELAUNCH_ENV_KEYS = ["CHAOSLAND_DATA_DIR", "CHAOSLAND_UPDATE_DIR"] as const;
/** Direct entries of the updates folder that a start may remove (never a link, never anything else). */
const LEFTOVER_PATTERNS: readonly RegExp[] = [
  STAGE_RE,
  new RegExp(`^plan-${UUID}\\.json$`),
  new RegExp(`^ack-${UUID}\\.json$`),
  new RegExp(`^ack-${UUID}\\.json\\.tmp\\.\\d{1,10}$`),
  new RegExp(`^ready-${UUID}\\.json$`),
  /^backup-[A-Za-z0-9._-]{1,128}$/,
  /^update-result\.json\.[0-9a-f]{12}\.tmp$/,
];

// ---------------------------------------------------------------------------------------------------------------
// Plain-language texts (checked by the V17 term scan)
// ---------------------------------------------------------------------------------------------------------------

export const UPDATE_TEXT = {
  latest: "已是最新",
  available: (version: string) => `发现新版 v${version}`,
  devBuild: "安装正式版后可直接升级",
  notMac: "这台设备不支持升级",
  noPermission: "无权替换当前应用",
  translocated: "请先移到「应用程序」文件夹",
  notNewer: "这个版本不比当前新",
  badPackage: "安装包无法使用",
  busy: "正在升级，请稍候",
  restarting: "即将重启完成升级",
  failed: "升级未完成，请重试",
  updated: (version: string) => `已升级到 v${version}`,
  rolledBack: "升级未完成，已保留原版本",
  rollbackFailed: "升级未完成，请重新安装",
  checkNetworkFailed: "暂时无法检查更新，请检查网络",
  downloadFailed: "下载安装包失败，请检查网络",
  badRequest: "请求无效",
} as const;

export type UpdateRefusal =
  "not-mac" | "not-packaged" | "not-writable" | "translocated" | "not-newer" | "bad-package" | "network" | "busy" | "failed";

const REFUSAL_TEXT: Record<UpdateRefusal, string> = {
  "not-mac": UPDATE_TEXT.notMac,
  "not-packaged": UPDATE_TEXT.devBuild,
  "not-writable": UPDATE_TEXT.noPermission,
  translocated: UPDATE_TEXT.translocated,
  "not-newer": UPDATE_TEXT.notNewer,
  "bad-package": UPDATE_TEXT.badPackage,
  network: UPDATE_TEXT.downloadFailed,
  busy: UPDATE_TEXT.busy,
  failed: UPDATE_TEXT.failed,
};

/** An update that is refused on purpose; the message is one fixed plain-language line (never a path or detail). */
export class UpdateRefusedError extends Error {
  readonly code: UpdateRefusal;
  constructor(code: UpdateRefusal) {
    super(REFUSAL_TEXT[code]);
    this.name = "UpdateRefusedError";
    this.code = code;
  }
}

/** Short user message for any update error (unknown errors become one generic line). */
export function updateErrorMessage(error: unknown): string {
  return error instanceof UpdateRefusedError ? error.message : UPDATE_TEXT.failed;
}

/** One log line from a fixed allow-list: never a path, a file name, an environment value or a tool's output. */
export function updateErrorLine(error: unknown): string {
  return `update: ${error instanceof UpdateRefusedError ? error.code : "failed"}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Versions and the release description
// ---------------------------------------------------------------------------------------------------------------

export function parseSemver(value: unknown): readonly [number, number, number] | null {
  if (typeof value !== "string") return null;
  const m = SEMVER_RE.exec(value);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** >0 when `a` is newer than `b`, 0 when equal, <0 when older. Anything that is not `x.y.z` is refused. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new UpdateRefusedError("bad-package");
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** True only for a strictly newer version (same or older is a downgrade and refused). */
export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) > 0;
}

export type ManifestSigning = "ad-hoc" | "adhoc" | "developer-id" | "custom-identity";

export type UpdateManifest = {
  readonly version: string;
  readonly publishedAt: string | null;
  readonly arch: typeof UPDATE_ARCH;
  readonly bundleId: typeof UPDATE_BUNDLE_ID;
  readonly archive: string;
  readonly sha256: string;
  readonly size: number;
  readonly signing: ManifestSigning | null;
  readonly notes: string | null;
};

const MANIFEST_REQUIRED = ["version", "arch", "bundleId", "archive", "sha256", "size"] as const;
const MANIFEST_OPTIONAL = ["publishedAt", "signing", "notes"] as const;
const MANIFEST_SIGNING: readonly string[] = ["ad-hoc", "adhoc", "developer-id", "custom-identity"];

export function isSafeArchiveName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    name.length <= 128 &&
    ARCHIVE_RE.test(name) &&
    !name.includes("..") &&
    !name.startsWith(".") &&
    !name.startsWith("-")
  );
}

/** Strict check of `latest-mac.json`: exact fields and types, no folder names, no unknown keys. */
export function parseUpdateManifest(value: unknown): UpdateManifest {
  const bad = () => new UpdateRefusedError("bad-package");
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad();
  if (Object.getPrototypeOf(value) !== Object.prototype) throw bad();
  const v = value as Record<string, unknown>;
  const allowed = new Set<string>([...MANIFEST_REQUIRED, ...MANIFEST_OPTIONAL]);
  for (const key of Object.keys(v)) if (!allowed.has(key)) throw bad();
  for (const key of MANIFEST_REQUIRED) if (!Object.hasOwn(v, key)) throw bad();
  if (typeof v.version !== "string" || !parseSemver(v.version)) throw bad();
  if (v.arch !== UPDATE_ARCH) throw bad();
  if (v.bundleId !== UPDATE_BUNDLE_ID) throw bad();
  if (!isSafeArchiveName(v.archive)) throw bad();
  if (typeof v.sha256 !== "string" || !SHA256_RE.test(v.sha256)) throw bad();
  if (typeof v.size !== "number" || !Number.isSafeInteger(v.size) || v.size <= 0 || v.size > MAX_ARCHIVE_BYTES) throw bad();
  let publishedAt: string | null = null;
  if (v.publishedAt !== undefined) {
    if (typeof v.publishedAt !== "string" || v.publishedAt.length > 40 || Number.isNaN(Date.parse(v.publishedAt))) throw bad();
    publishedAt = v.publishedAt;
  }
  let signing: ManifestSigning | null = null;
  if (v.signing !== undefined) {
    if (typeof v.signing !== "string" || !MANIFEST_SIGNING.includes(v.signing)) throw bad();
    signing = v.signing as ManifestSigning;
  }
  let notes: string | null = null;
  if (v.notes !== undefined) {
    if (typeof v.notes !== "string" || v.notes.length > 2000) throw bad();
    notes = v.notes;
  }
  return {
    version: v.version,
    publishedAt,
    arch: UPDATE_ARCH,
    bundleId: UPDATE_BUNDLE_ID,
    archive: v.archive,
    sha256: v.sha256,
    size: v.size,
    signing,
    notes,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Files: one opened handle, links / pipes / devices refused
// ---------------------------------------------------------------------------------------------------------------

/** Opens a plain file without following a link and without blocking on a pipe; anything else is refused. */
function openRegularNoFollow(filePath: string): { fd: number; size: number } {
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    throw new UpdateRefusedError("bad-package");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new UpdateRefusedError("bad-package");
    return { fd, size: st.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** Reads a small plain file (refuses links, pipes, folders and anything over `maxBytes`). Missing → null. */
export function readRegularFileNoFollow(filePath: string, maxBytes: number): Buffer | null {
  try {
    lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new UpdateRefusedError("bad-package");
  }
  const { fd, size } = openRegularNoFollow(filePath);
  try {
    if (size > maxBytes) throw new UpdateRefusedError("bad-package");
    const buf = Buffer.alloc(size);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, off, size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== size) throw new UpdateRefusedError("bad-package");
    return buf;
  } finally {
    closeSync(fd);
  }
}

/** Reads and checks `latest-mac.json` in the release folder; null when there is none. */
export function readUpdateManifest(updateDir: string): UpdateManifest | null {
  const raw = readRegularFileNoFollow(join(updateDir, UPDATE_MANIFEST_NAME), MAX_MANIFEST_BYTES);
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new UpdateRefusedError("bad-package");
  }
  return parseUpdateManifest(parsed);
}

/**
 * Copies a package into the private folder through one opened handle (no link, no pipe) while computing its
 * fingerprint. Later steps only ever use the private copy, so the original cannot be swapped underneath.
 */
export function copyArchiveNoFollow(
  sourcePath: string,
  destPath: string,
  maxBytes = MAX_ARCHIVE_BYTES,
): { readonly sha256: string; readonly size: number } {
  const { fd, size } = openRegularNoFollow(sourcePath);
  let out: number | null = null;
  try {
    if (size <= 0 || size > maxBytes) throw new UpdateRefusedError("bad-package");
    out = openSync(destPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    const hash = createHash("sha256");
    const buf = Buffer.alloc(1024 * 1024);
    let off = 0;
    while (off < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - off), off);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      let written = 0;
      while (written < n) written += writeSync(out, buf, written, n - written);
      off += n;
    }
    if (off !== size || fstatSync(fd).size !== size) throw new UpdateRefusedError("bad-package");
    return { sha256: hash.digest("hex"), size };
  } finally {
    closeSync(fd);
    if (out !== null) closeSync(out);
  }
}

function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

/**
 * The unpacked files, checked after unpacking and before anything else: every entry seen with `lstat` (no pipe, socket,
 * device, set-id file), at most `maxBytes` / `maxEntries` in total, and every link relative, resolvable, and resolving
 * (by its real path, so links through links are followed as the system does) strictly inside the private folder.
 */
export function assertSafeStagingTree(
  stageDir: string,
  limits: { readonly maxEntries?: number; readonly maxBytes?: number } = {},
): { readonly entries: number; readonly bytes: number } {
  const maxEntries = limits.maxEntries ?? MAX_TREE_ENTRIES;
  const maxBytes = limits.maxBytes ?? MAX_UNPACKED_BYTES;
  const st = lstatSync(stageDir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new UpdateRefusedError("bad-package");
  const root = resolve(stageDir);
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    throw new UpdateRefusedError("bad-package");
  }
  let count = 0;
  let bytes = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const name of readdirSync(dir)) {
      count += 1;
      if (count > maxEntries) throw new UpdateRefusedError("bad-package");
      const full = join(dir, name);
      const est = lstatSync(full);
      if (est.isSymbolicLink()) {
        const link = readlinkSync(full);
        if (link.length === 0 || isAbsolute(link) || !isStrictlyInside(root, resolve(dir, link))) {
          throw new UpdateRefusedError("bad-package");
        }
        let real: string;
        try {
          real = realpathSync.native(full);
        } catch {
          throw new UpdateRefusedError("bad-package");
        }
        if (!isStrictlyInside(realRoot, real)) throw new UpdateRefusedError("bad-package");
      } else if (est.isDirectory()) {
        stack.push(full);
      } else if (est.isFile()) {
        if ((est.mode & 0o6000) !== 0) throw new UpdateRefusedError("bad-package");
        bytes += est.size;
        if (bytes > maxBytes) throw new UpdateRefusedError("bad-package");
      } else {
        throw new UpdateRefusedError("bad-package");
      }
    }
  }
  return { entries: count, bytes };
}

/** The unpacked app folder alone (same rules as the whole private folder). */
export function assertSafeAppTree(appPath: string): void {
  assertSafeStagingTree(appPath);
}

// ---------------------------------------------------------------------------------------------------------------
// The running app
// ---------------------------------------------------------------------------------------------------------------

/**
 * `/X/chaosland.app/Contents/MacOS/<exe>` → `/X/chaosland.app`. Anything else (the development runtime, a helper
 * inside another app, a relative or unusual location) → null.
 */
export function resolveRunningAppBundle(execPath: string): string | null {
  if (typeof execPath !== "string" || !execPath.startsWith("/") || execPath.includes("\0")) return null;
  const parts = execPath.split("/");
  if (parts.slice(1).some((p) => p === "" || p === "." || p === "..")) return null;
  const n = parts.length;
  if (n < 5) return null;
  const app = parts[n - 4] ?? "";
  if (parts[n - 3] !== "Contents" || parts[n - 2] !== "MacOS" || !app.endsWith(".app") || app.length <= 4) return null;
  // Never an app nested inside another app (helpers of an app live in its own Frameworks folder).
  if (parts.slice(1, n - 4).some((p) => p.endsWith(".app"))) return null;
  return parts.slice(0, n - 3).join("/");
}

/**
 * Runs one fixed system tool. Resolves `{ stdout, stderr }`; on failure rejects with an error that carries only
 * `exitCode` (a number, or null when the tool did not run to completion) and `stdout`.
 */
export type ProcessRunner = (
  file: string,
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export type BundleInfo = { readonly bundleId: string; readonly version: string; readonly executable: string };

/** Reads the app's identity, version and program name with the system tool (`plutil`), strictly. */
export async function readBundleInfo(run: ProcessRunner, appPath: string): Promise<BundleInfo> {
  const plist = join(appPath, "Contents", "Info.plist");
  const st = lstatSync(plist, { throwIfNoEntry: false });
  if (!st?.isFile()) throw new UpdateRefusedError("bad-package");
  let info: unknown;
  try {
    const { stdout } = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", plist]);
    info = JSON.parse(stdout);
  } catch {
    throw new UpdateRefusedError("bad-package");
  }
  if (typeof info !== "object" || info === null) throw new UpdateRefusedError("bad-package");
  const r = info as Record<string, unknown>;
  const bundleId = r.CFBundleIdentifier;
  const version = r.CFBundleShortVersionString;
  const executable = r.CFBundleExecutable;
  if (bundleId !== UPDATE_BUNDLE_ID) throw new UpdateRefusedError("bad-package");
  if (typeof version !== "string" || !parseSemver(version)) throw new UpdateRefusedError("bad-package");
  if (typeof executable !== "string" || !EXECUTABLE_RE.test(executable)) throw new UpdateRefusedError("bad-package");
  const exe = lstatSync(join(appPath, "Contents", "MacOS", executable), { throwIfNoEntry: false });
  if (!exe?.isFile()) throw new UpdateRefusedError("bad-package");
  return { bundleId, version, executable };
}

export type UpdateTarget = { readonly appPath: string };

/** Only an installed, writable app folder (not translocated, not the development runtime) can be replaced. */
export function checkUpdateTarget(input: {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly canWrite?: (p: string) => boolean;
}): UpdateTarget {
  if (input.platform !== "darwin") throw new UpdateRefusedError("not-mac");
  if (!input.isPackaged) throw new UpdateRefusedError("not-packaged");
  const appPath = resolveRunningAppBundle(input.execPath);
  if (!appPath) throw new UpdateRefusedError("not-packaged");
  if (appPath.includes("/AppTranslocation/")) throw new UpdateRefusedError("translocated");
  const st = lstatSync(appPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new UpdateRefusedError("not-packaged");
  const canWrite =
    input.canWrite ??
    ((p: string) => {
      try {
        accessSync(p, fsConstants.W_OK);
        return true;
      } catch {
        return false;
      }
    });
  if (!canWrite(dirname(appPath)) || !canWrite(appPath)) throw new UpdateRefusedError("not-writable");
  return { appPath };
}

// ---------------------------------------------------------------------------------------------------------------
// The renderer's requests: exactly zero arguments each
// ---------------------------------------------------------------------------------------------------------------

export const UPDATE_IPC_CHANNELS = [
  "update:get-state",
  "update:check",
  "update:install-feed",
  "update:pick-and-install",
] as const;
export type UpdateIpcChannel = (typeof UPDATE_IPC_CHANNELS)[number];

/** Every update channel takes no argument at all; anything passed (even `undefined`) is refused, never coerced. */
export function parseUpdateIpcArgs(channel: unknown, args: unknown): void {
  if (typeof channel !== "string" || !(UPDATE_IPC_CHANNELS as readonly string[]).includes(channel)) {
    throw new Error(UPDATE_TEXT.badRequest);
  }
  if (!Array.isArray(args) || args.length !== 0) throw new Error(UPDATE_TEXT.badRequest);
}

// ---------------------------------------------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------------------------------------------

export type UpdateStatus = "idle" | "latest" | "available" | "unsupported" | "busy" | "restarting" | "error" | "done";

export type UpdateProgressStage = "downloading" | "verifying" | "unpacking" | "preparing" | "restarting";

export type UpdateProgress = {
  readonly stage: UpdateProgressStage;
  readonly transferredBytes: number;
  readonly totalBytes: number;
  readonly percent: number | null;
  readonly bytesPerSecond: number | null;
  readonly etaSeconds: number | null;
};

export type UpdateState = {
  readonly currentVersion: string;
  readonly status: UpdateStatus;
  readonly label: string;
  readonly availableVersion: string | null;
  /** This copy can replace itself (installed, writable app). */
  readonly canInstall: boolean;
  /** Why this copy cannot replace itself (empty when it can, or when the label already says it). */
  readonly note: string;
  /** Live progress while an update is downloading, unpacking, or preparing to restart. */
  readonly progress?: UpdateProgress;
};

export type UpdatePlan = {
  readonly v: typeof UPDATE_PLAN_VERSION;
  readonly planId: string;
  readonly oldPid: number;
  readonly oldIdentity: string;
  readonly updatesDir: string;
  readonly stageDir: string;
  readonly stagedAppPath: string;
  readonly targetAppPath: string;
  readonly version: string;
  readonly relaunchEnv: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly readyTimeoutMs: number;
  /** One-time random value (32 bytes, hex); the helper's acknowledgement must carry it back. */
  readonly nonce: string;
};

/**
 * What main knows about the started helper: its process id (the acknowledgement must come from exactly that
 * process) and whether it has already exited (then no acknowledgement can come).
 */
export type UpdateHelperHandle = { readonly pid: number | undefined; readonly exited: () => boolean };

/** Outcomes the helper writes into `update-result.json`. */
export const UPDATE_OUTCOMES = ["updated", "rolled-back", "rollback-failed", "rollback-blocked", "aborted"] as const;

export type DownloadProgressCallback = (progress: { readonly transferredBytes: number; readonly totalBytes: number }) => void;

export type RemoteUpdateFeed = {
  readonly fetchManifest: () => Promise<UpdateManifest | null>;
  readonly downloadArchive: (manifest: UpdateManifest, destPath: string, onProgress?: DownloadProgressCallback) => Promise<void>;
};

export type UpdateServiceDeps = {
  readonly currentVersion: string;
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly execPath: string;
  /** The app's own data folder; private work folders live in `<dataDir>/updates`. */
  readonly dataDir: string;
  /** Release folder holding `latest-mac.json` (on this Mac only). */
  readonly updateDir: string;
  /** Optional public GitHub Releases feed used when no newer local package is present. */
  readonly remoteFeed?: RemoteUpdateFeed;
  /** Optional callback receiving live download/unpack/prepare progress (or null when idle). */
  readonly onProgress?: (progress: UpdateProgress | null) => void;
  readonly pid: number;
  readonly run: ProcessRunner;
  /** Starts the replacing helper (detached) — the new app's own program in helper mode. */
  readonly launchHelper: (helperProgram: string, planPath: string) => UpdateHelperHandle | undefined;
  /** Quits the running app normally (children are closed and the ledger is checkpointed). */
  readonly quit: () => void;
  /** The environment values passed on to the relaunched app (isolated test folders only). */
  readonly relaunchEnv?: Readonly<Record<string, string | undefined>>;
  readonly canWrite?: (p: string) => boolean;
  /** How long the helper waits for this app to exit. */
  readonly helperTimeoutMs?: number;
  /** How long the helper waits for the new app's ready receipt before it puts the old app back. */
  readonly readyTimeoutMs?: number;
  /** How long this app waits for the helper's acknowledgement before it gives up (and keeps running). */
  readonly ackTimeoutMs?: number;
  /** Only Developer ID signed packages (CHAOSLAND_REQUIRE_DEVELOPER_ID=1). */
  readonly requireDeveloperId?: boolean;
  readonly uid?: number | null;
  /** Replaces the system's `kill(pid, 0)` check of "no such process" (tests). */
  readonly probe?: ProcessProbe;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
};

/**
 * The environment of the replacing helper: a fixed minimal set, plus `CHAOSLAND_REQUIRE_DEVELOPER_ID` when this app
 * runs with it, so the helper's own final check of the copy applies exactly the same signing policy.
 */
export function helperEnvironment(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = { PATH: "/usr/bin:/bin" };
  for (const key of ["HOME", "TMPDIR", "USER", "LANG", REQUIRE_DEVELOPER_ID_ENV] as const) {
    const value = Object.hasOwn(env, key) ? env[key] : undefined;
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** Only the two isolated-folder switches, only absolute paths; everything else is dropped. */
export function pickRelaunchEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of RELAUNCH_ENV_KEYS) {
    const value = Object.hasOwn(env, key) ? env[key] : undefined;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused.
    if (typeof value === "string" && isAbsolute(value) && value.length <= 1024 && !/[\x00-\x1f]/.test(value)) {
      out[key] = value;
    }
  }
  return out;
}

function removeQuietly(p: string): void {
  try {
    rmSync(p, { recursive: true, force: true });
  } catch {
    console.error("update: cleanup-failed");
  }
}

export class UpdateService {
  readonly #d: UpdateServiceDeps;
  #busy = false;
  #restarting = false;
  #available: string | null = null;
  #lastResult: { outcome: string; version: string } | null = null;
  #progress: UpdateProgress | null = null;

  constructor(deps: UpdateServiceDeps) {
    if (!parseSemver(deps.currentVersion)) throw new Error("bad current version");
    this.#d = deps;
  }

  /** `<dataDir>/updates` as given (the canonical path is computed when the folder is checked). */
  get updatesDir(): string {
    return join(this.#d.dataDir, "updates");
  }

  #uid(): number | null {
    if (this.#d.uid !== undefined) return this.#d.uid;
    return typeof process.getuid === "function" ? process.getuid() : null;
  }

  #readIdentity = (pid: number): Promise<ProcessIdentity> =>
    readIdentityWith(this.#d.run, pid, this.#d.probe ? { probe: this.#d.probe } : {});

  async #self(): Promise<LockOwner> {
    const who = await this.#readIdentity(this.#d.pid);
    if (who.state !== "alive") throw new UpdateRefusedError("failed");
    return { pid: this.#d.pid, identity: who.identity };
  }

  /** The private updates folder when it exists and is safe; null when it does not exist; throws when unsafe. */
  #existingUpdatesDir(): string | null {
    if (!lstatSync(this.updatesDir, { throwIfNoEntry: false })) return null;
    return ensurePrivateUpdatesDir(this.#d.dataDir, { uid: this.#uid(), create: false });
  }

  /**
   * Startup: removes what an interrupted update left and reads the outcome the helper left behind (shown once) —
   * both only while holding the update lock, so nothing of an update still in progress (the helper is still running)
   * is read, removed or changed; then `pending` is true and main tries again later. `leftovers` counts what could not
   * be removed (reported, never silently ignored), including an unsafe updates folder.
   */
  async startup(): Promise<{ readonly leftovers: number; readonly pending: boolean }> {
    return this.cleanupLeftovers();
  }

  /** Later retry of the startup work (after an update still in progress has finished). */
  async cleanupLeftovers(): Promise<{ readonly leftovers: number; readonly pending: boolean }> {
    let updatesDir: string | null;
    try {
      updatesDir = this.#existingUpdatesDir();
    } catch {
      return { leftovers: 1, pending: false };
    }
    if (updatesDir === null) return { leftovers: 0, pending: false };
    return this.#cleanup(updatesDir);
  }

  /** Reads and removes `update-result.json`; called only while this app holds the update lock. */
  #readResult(updatesDir: string): number {
    const file = join(updatesDir, UPDATE_RESULT_FILE);
    try {
      const read = readPrivateFile(file, 4096, { uid: this.#uid() });
      if (!read) return 0;
      const r = JSON.parse(read.bytes.toString("utf8")) as { outcome?: unknown; version?: unknown };
      if (
        typeof r.outcome === "string" &&
        (UPDATE_OUTCOMES as readonly string[]).includes(r.outcome) &&
        typeof r.version === "string" &&
        parseSemver(r.version)
      ) {
        this.#lastResult = { outcome: r.outcome, version: r.version };
      }
      unlinkSync(file);
      return 0;
    } catch {
      return 1;
    }
  }

  async #cleanup(updatesDir: string): Promise<{ leftovers: number; pending: boolean }> {
    let folder: DirIdentity;
    try {
      folder = dirIdentity(updatesDir);
    } catch {
      return { leftovers: 1, pending: false };
    }
    const lockPath = join(updatesDir, LOCK_FILE);
    let self: LockOwner;
    try {
      self = await this.#self();
    } catch {
      return { leftovers: 0, pending: true };
    }
    const uid = this.#uid();
    try {
      assertSameDir(updatesDir, folder);
    } catch {
      return { leftovers: 1, pending: false };
    }
    const lease = await acquireLease(lockPath, { owner: self, readIdentity: this.#readIdentity, uid });
    if (lease.state !== "acquired") return { leftovers: 0, pending: true };
    let leftovers = 0;
    try {
      assertSameDir(updatesDir, folder);
      leftovers += this.#readResult(updatesDir);
      for (const name of readdirSync(updatesDir)) {
        if (!LEFTOVER_PATTERNS.some((re) => re.test(name))) continue;
        const full = join(updatesDir, name);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink()) {
            // Never followed and never removed automatically.
            leftovers += 1;
          } else if (st.isDirectory()) {
            rmSync(full, { recursive: true, force: true });
          } else {
            unlinkSync(full);
          }
        } catch {
          leftovers += 1;
        }
      }
    } catch {
      leftovers += 1;
    } finally {
      await releaseLease(lockPath, lease.token, { uid });
    }
    return { leftovers, pending: false };
  }

  /**
   * The relaunched new app reports it is ready (its services started and its window shown). The helper removes the
   * old app's backup only after this receipt. `txnId` comes from the helper (`CHAOSLAND_UPDATE_TXN`).
   */
  confirmReady(txnId: unknown): boolean {
    if (typeof txnId !== "string" || !UUID_RE.test(txnId)) return false;
    try {
      const updatesDir = this.#existingUpdatesDir();
      if (!updatesDir) return false;
      writeNewPrivateFile(
        join(updatesDir, `ready-${txnId}.json`),
        JSON.stringify({ planId: txnId, version: this.#d.currentVersion, pid: this.#d.pid }),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Empty when this copy can replace itself; otherwise the short reason. */
  #blocker(): string {
    try {
      this.#target();
      return "";
    } catch (error) {
      return updateErrorMessage(error);
    }
  }

  #target(): UpdateTarget {
    return checkUpdateTarget({
      platform: this.#d.platform,
      isPackaged: this.#d.isPackaged,
      execPath: this.#d.execPath,
      ...(this.#d.canWrite ? { canWrite: this.#d.canWrite } : {}),
    });
  }

  #emitProgress(progress: UpdateProgress | null): void {
    this.#progress = progress;
    try {
      this.#d.onProgress?.(progress);
    } catch {
      // Progress listeners are best-effort UI hooks and must never abort an update.
    }
  }

  #state(status: UpdateStatus, label: string): UpdateState {
    const blocker = this.#blocker();
    return {
      currentVersion: this.#d.currentVersion,
      status,
      label,
      availableVersion: this.#available,
      canInstall: blocker === "",
      note: blocker !== "" && blocker !== label ? blocker : "",
      ...(this.#progress ? { progress: this.#progress } : {}),
    };
  }

  /** What the card shows right now (no file is read except the one-time outcome of the last update). */
  getState(): UpdateState {
    if (this.#restarting) return this.#state("restarting", UPDATE_TEXT.restarting);
    if (this.#busy) return this.#state("busy", UPDATE_TEXT.busy);
    const last = this.#lastResult;
    if (last) {
      if (last.outcome === "updated" && last.version === this.#d.currentVersion) {
        return this.#state("done", UPDATE_TEXT.updated(last.version));
      }
      if (last.outcome === "rolled-back") return this.#state("error", UPDATE_TEXT.rolledBack);
      if (last.outcome === "rollback-failed" || last.outcome === "rollback-blocked") {
        return this.#state("error", UPDATE_TEXT.rollbackFailed);
      }
    }
    if (this.#available) return this.#state("available", UPDATE_TEXT.available(this.#available));
    try {
      this.#target();
    } catch (error) {
      return this.#state("unsupported", updateErrorMessage(error));
    }
    return this.#state("idle", "");
  }

  /** Reads the release folder on this Mac. Never connects anywhere. */
  check(): UpdateState {
    if (this.#restarting) return this.#state("restarting", UPDATE_TEXT.restarting);
    if (this.#busy) return this.#state("busy", UPDATE_TEXT.busy);
    this.#lastResult = null;
    let manifest: UpdateManifest | null;
    try {
      manifest = readUpdateManifest(this.#d.updateDir);
    } catch (error) {
      this.#available = null;
      return this.#state("error", updateErrorMessage(error));
    }
    if (!manifest || !isNewerVersion(manifest.version, this.#d.currentVersion)) {
      this.#available = null;
      return this.#state("latest", UPDATE_TEXT.latest);
    }
    this.#available = manifest.version;
    return this.#state("available", UPDATE_TEXT.available(manifest.version));
  }

  /** Checks local release folder first, then the remote public release feed if configured. */
  async checkWithRemote(): Promise<UpdateState> {
    if (this.#restarting) return this.#state("restarting", UPDATE_TEXT.restarting);
    if (this.#busy) return this.#state("busy", UPDATE_TEXT.busy);
    const local = this.check();
    if (local.status === "available" || local.status === "error" || !this.#d.remoteFeed) {
      return local;
    }
    let manifest: UpdateManifest | null;
    try {
      manifest = await this.#d.remoteFeed.fetchManifest();
    } catch (error) {
      this.#available = null;
      const msg =
        error instanceof UpdateRefusedError && error.code === "bad-package"
          ? UPDATE_TEXT.badPackage
          : UPDATE_TEXT.checkNetworkFailed;
      return this.#state("error", msg);
    }
    if (!manifest || !isNewerVersion(manifest.version, this.#d.currentVersion)) {
      this.#available = null;
      return this.#state("latest", UPDATE_TEXT.latest);
    }
    this.#available = manifest.version;
    return this.#state("available", UPDATE_TEXT.available(manifest.version));
  }

  /** Installs the newer version described in the local release folder or remote GitHub Release feed. */
  async installFromFeed(): Promise<UpdateState> {
    return this.#exclusive(async (target) =>
      this.#install(target, async (stageDir) => {
        const localManifest = readUpdateManifest(this.#d.updateDir);
        if (localManifest) {
          if (!isNewerVersion(localManifest.version, this.#d.currentVersion)) {
            if (!this.#d.remoteFeed) throw new UpdateRefusedError("not-newer");
          } else {
            const copied = copyArchiveNoFollow(join(this.#d.updateDir, localManifest.archive), join(stageDir, "package.zip"));
            if (copied.size !== localManifest.size || copied.sha256 !== localManifest.sha256) {
              throw new UpdateRefusedError("bad-package");
            }
            return localManifest.version;
          }
        }
        if (!this.#d.remoteFeed) throw new UpdateRefusedError("bad-package");
        const remoteManifest = await this.#d.remoteFeed.fetchManifest();
        if (!remoteManifest) throw new UpdateRefusedError("bad-package");
        if (!isNewerVersion(remoteManifest.version, this.#d.currentVersion)) throw new UpdateRefusedError("not-newer");
        const now = this.#d.now ?? Date.now;
        const startedAt = now();
        let lastEmitAt = 0;
        const emitDownload = (transferredBytes: number, totalBytes: number, force = false): void => {
          const ts = now();
          const done = totalBytes > 0 && transferredBytes >= totalBytes;
          if (!force && !done && ts - lastEmitAt < 150) return;
          lastEmitAt = ts;
          const elapsedSec = (ts - startedAt) / 1000;
          const bytesPerSecond = elapsedSec >= 0.5 && transferredBytes > 0 ? Math.round(transferredBytes / elapsedSec) : null;
          const remaining = Math.max(0, totalBytes - transferredBytes);
          const etaSeconds =
            bytesPerSecond && bytesPerSecond > 0 && totalBytes > 0 ? Math.ceil(remaining / bytesPerSecond) : null;
          const percent = totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((transferredBytes / totalBytes) * 100))) : null;
          this.#emitProgress({
            stage: "downloading",
            transferredBytes,
            totalBytes,
            percent,
            bytesPerSecond,
            etaSeconds,
          });
        };
        emitDownload(0, remoteManifest.size, true);
        await this.#d.remoteFeed.downloadArchive(
          remoteManifest,
          join(stageDir, "package.zip"),
          ({ transferredBytes, totalBytes }) => {
            emitDownload(transferredBytes, totalBytes);
          },
        );
        this.#emitProgress({
          stage: "verifying",
          transferredBytes: remoteManifest.size,
          totalBytes: remoteManifest.size,
          percent: 100,
          bytesPerSecond: null,
          etaSeconds: null,
        });
        return remoteManifest.version;
      }),
    );
  }

  /** Installs a package at a location main got from the system file dialog (no location comes from the page). */
  async installFromFile(archivePath: string): Promise<UpdateState> {
    return this.#exclusive(async (target) => this.#install(target, this.#copyPicked(archivePath)));
  }

  /**
   * Shows the system file dialog (through `pick`) while already holding the update lock of this app, so a second
   * click can never open a second dialog or start a second update; whatever the dialog throws becomes one fixed line.
   * `pick` resolves the chosen location, or null when the user cancelled.
   */
  async installFromPicker(pick: () => Promise<string | null>): Promise<UpdateState> {
    const result = await this.#exclusive(async (target) => {
      let chosen: string | null;
      try {
        chosen = await pick();
      } catch {
        throw new UpdateRefusedError("failed");
      }
      if (chosen === null) return null;
      return this.#install(target, this.#copyPicked(chosen));
    });
    return result ?? this.getState();
  }

  #copyPicked(archivePath: unknown): (stageDir: string) => Promise<string | null> {
    return async (stageDir) => {
      if (typeof archivePath !== "string" || !isAbsolute(archivePath) || !archivePath.toLowerCase().endsWith(".zip")) {
        throw new UpdateRefusedError("bad-package");
      }
      copyArchiveNoFollow(archivePath, join(stageDir, "package.zip"));
      return null;
    };
  }

  /** One update action at a time in this app; refused at once while another one (or a restart) is under way. */
  async #exclusive<T>(work: (target: UpdateTarget) => Promise<T>): Promise<T | UpdateState> {
    if (this.#restarting) return this.#state("restarting", UPDATE_TEXT.restarting);
    if (this.#busy) throw new UpdateRefusedError("busy");
    const target = this.#target();
    this.#busy = true;
    try {
      return await work(target);
    } finally {
      this.#busy = false;
    }
  }

  async #install(target: UpdateTarget, fetchPackage: (stageDir: string) => Promise<string | null>): Promise<UpdateState> {
    this.#lastResult = null;
    const uid = this.#uid();
    let updatesDir: string;
    let folder: DirIdentity;
    try {
      updatesDir = ensurePrivateUpdatesDir(this.#d.dataDir, { uid });
      folder = dirIdentity(updatesDir);
    } catch {
      throw new UpdateRefusedError("failed");
    }
    /** The updates folder is still the very one checked above (never swapped underneath). */
    const sameFolder = () => {
      try {
        assertSameDir(updatesDir, folder);
      } catch {
        throw new UpdateRefusedError("failed");
      }
    };
    const self = await this.#self();
    const id = randomUUID();
    const lockPath = join(updatesDir, LOCK_FILE);
    sameFolder();
    const lease = await acquireLease(lockPath, { owner: self, readIdentity: this.#readIdentity, uid });
    if (lease.state !== "acquired") throw new UpdateRefusedError("busy");
    const stageDir = join(updatesDir, `stage-${id}`);
    const planPath = join(updatesDir, `plan-${id}.json`);
    const ackPath = join(updatesDir, `ack-${id}.json`);
    let handedOver = false;
    try {
      sameFolder();
      mkdirSync(stageDir, { mode: 0o700 });
      chmodSync(stageDir, 0o700);
      const expectedVersion = await fetchPackage(stageDir);
      const archive = join(stageDir, "package.zip");

      // Unpacked by this app's own controlled unpacker: names, types and link targets checked before anything is
      // written, the real unpacked bytes counted while they are written (a lying package is stopped at once).
      sameFolder();
      this.#emitProgress({
        stage: "unpacking",
        transferredBytes: 0,
        totalBytes: 0,
        percent: null,
        bytesPerSecond: null,
        etaSeconds: null,
      });
      try {
        await safeUnzip(archive, stageDir, { top: UPDATE_APP_DIR_NAME });
      } catch {
        throw new UpdateRefusedError("bad-package");
      }
      unlinkSync(archive);
      const entries = readdirSync(stageDir);
      if (entries.length !== 1 || entries[0] !== UPDATE_APP_DIR_NAME) throw new UpdateRefusedError("bad-package");
      this.#emitProgress({
        stage: "preparing",
        transferredBytes: 0,
        totalBytes: 0,
        percent: null,
        bytesPerSecond: null,
        etaSeconds: null,
      });
      assertSafeStagingTree(stageDir);
      const stagedApp = join(stageDir, UPDATE_APP_DIR_NAME);

      const info = await readBundleInfo(this.#d.run, stagedApp);
      if (!isNewerVersion(info.version, this.#d.currentVersion)) throw new UpdateRefusedError("not-newer");
      if (expectedVersion !== null && info.version !== expectedVersion) throw new UpdateRefusedError("bad-package");
      try {
        await this.#d.run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--", stagedApp]);
      } catch {
        throw new UpdateRefusedError("bad-package");
      }
      // Never a weaker signer than the running app's; when the running app's own signature cannot be read, refuse.
      const current = await readSigningInfo(this.#d.run, target.appPath);
      if (current.kind === "unknown") throw new UpdateRefusedError("failed");
      const candidate = await readSigningInfo(this.#d.run, stagedApp);
      const verdict = checkSigningUpgrade(current, candidate, { requireDeveloperId: this.#d.requireDeveloperId === true });
      if (!verdict.ok) throw new UpdateRefusedError("bad-package");

      const plan: UpdatePlan = {
        v: UPDATE_PLAN_VERSION,
        planId: id,
        oldPid: self.pid,
        oldIdentity: self.identity,
        updatesDir,
        stageDir,
        stagedAppPath: stagedApp,
        targetAppPath: target.appPath,
        version: info.version,
        relaunchEnv: pickRelaunchEnv(this.#d.relaunchEnv ?? {}),
        timeoutMs: this.#d.helperTimeoutMs ?? 90_000,
        readyTimeoutMs: this.#d.readyTimeoutMs ?? 120_000,
        nonce: randomBytes(32).toString("hex"),
      };
      sameFolder();
      // Created exclusively, without following a link, with mode exactly 0600.
      writeNewPrivateFile(planPath, JSON.stringify(plan));
      // The lease is marked for exactly this plan's helper (state "handoff" + the plan's nonce) before it starts.
      sameFolder();
      if (!(await handoffLease(lockPath, { token: lease.token, nonce: plan.nonce, uid }))) {
        throw new UpdateRefusedError("failed");
      }
      const helperProgram = join(stagedApp, "Contents", "MacOS", info.executable);
      const helper = this.#d.launchHelper(helperProgram, planPath);
      // This app quits only once exactly the helper it started has checked the plan on its own and taken it over.
      const accepted = await this.#waitForAck({ ackPath, plan, planPath, helperProgram, helper, sameFolder });
      if (!accepted) throw new UpdateRefusedError("failed");
      handedOver = true;
      this.#restarting = true;
      this.#available = info.version;
      this.#emitProgress({
        stage: "restarting",
        transferredBytes: 0,
        totalBytes: 0,
        percent: 100,
        bytesPerSecond: null,
        etaSeconds: null,
      });
      this.#d.quit();
      return this.#state("restarting", UPDATE_TEXT.restarting);
    } finally {
      if (!handedOver) {
        this.#emitProgress(null);
        // A refused or failed update leaves nothing behind (a late helper finds no plan and stops).
        for (const p of [planPath, ackPath]) removeQuietly(p);
        removeQuietly(stageDir);
        // Only this very lease (its token) is ended: once the helper took it over, nothing is released here.
        await releaseLease(lockPath, lease.token, { uid });
      }
    }
  }

  /**
   * Waits for the helper's acknowledgement and accepts it only when it is a plain 0600 file of this user that says
   * "accepted" for this plan, carries this plan's `nonce`, comes from exactly the process this app started
   * (`helperPid`), and that process is — right now, by `ps` — the staged new app's own program started with this plan,
   * with the start time and command the helper reported.
   */
  async #waitForAck(input: {
    readonly ackPath: string;
    readonly plan: UpdatePlan;
    readonly planPath: string;
    readonly helperProgram: string;
    readonly helper: UpdateHelperHandle | undefined;
    readonly sameFolder: () => void;
  }): Promise<boolean> {
    const { ackPath, plan, planPath, helperProgram, helper, sameFolder } = input;
    const sleep = this.#d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const now = this.#d.now ?? Date.now;
    const deadline = now() + (this.#d.ackTimeoutMs ?? 15_000);
    const helperPid = helper?.pid;
    if (!Number.isSafeInteger(helperPid) || (helperPid as number) <= 1) return false;
    for (;;) {
      let read: { readonly bytes: Buffer } | null;
      try {
        sameFolder();
        read = readPrivateFile(ackPath, 4096, { uid: this.#uid(), exactMode: 0o600 });
      } catch {
        return false;
      }
      if (read) {
        let ack: Record<string, unknown>;
        try {
          ack = JSON.parse(read.bytes.toString("utf8")) as Record<string, unknown>;
        } catch {
          return false;
        }
        if (
          ack.status !== "accepted" ||
          ack.planId !== plan.planId ||
          typeof ack.nonce !== "string" ||
          !NONCE_RE.test(ack.nonce) ||
          ack.nonce !== plan.nonce ||
          ack.helperPid !== helperPid ||
          typeof ack.helperLstart !== "string" ||
          typeof ack.helperCommand !== "string"
        ) {
          return false;
        }
        const who = await this.#readIdentity(helperPid as number);
        const seen = who.state === "alive" ? splitIdentity(who.identity) : null;
        return (
          seen !== null &&
          seen.lstart === ack.helperLstart &&
          seen.command === ack.helperCommand &&
          seen.command === `${helperProgram} ${APPLY_UPDATE_SWITCH}${planPath}`
        );
      }
      if (helper?.exited() === true) return false;
      if (now() >= deadline) return false;
      await sleep(100);
    }
  }
}

/** Default release folder: `<data>/releases`, or `CHAOSLAND_UPDATE_DIR` (absolute) for an isolated test. */
export function resolveUpdateDir(dataDir: string, env: Readonly<Record<string, string | undefined>>): string {
  const override = Object.hasOwn(env, "CHAOSLAND_UPDATE_DIR") ? env.CHAOSLAND_UPDATE_DIR : undefined;
  if (typeof override === "string" && isAbsolute(override)) return override;
  return join(dataDir, "releases");
}

/** True for a work-folder name this service creates (`stage-<random id>`). */
export function isStageDirName(name: string): boolean {
  return STAGE_RE.test(name);
}
