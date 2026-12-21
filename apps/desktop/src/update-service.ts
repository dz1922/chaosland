import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// In-app update for the installed Mac app (no network, ever).
//
// - Where new versions come from: this Mac only. A release folder (`<data>/releases`, or `CHAOSLAND_UPDATE_DIR` for an
//   isolated test) holding `latest-mac.json` + the package it names, or one package the user picks in the system file
//   dialog. Nothing is ever downloaded.
// - Everything is checked while the old version is still running: the description file (strict fields, no folder
//   names), the package itself (read through one opened handle that refuses links / pipes, copied into a private
//   folder while its fingerprint is computed), every entry name inside it, the unpacked app (identity, version newer
//   than the running one, intact signature, same signer as the running app) and the place it will replace (a real,
//   writable app folder). Only then is the replacing helper started and the app quits normally.
// - The replacing itself (`scripts/apply-mac-update.mjs`) swaps the app folder with two renames in the same folder
//   and puts the old one back if the second rename fails. User data (ledger, notes, screenshots, settings, keychain
//   items) lives outside the app folder and is never touched.
//
// No Electron import: the shell passes its own pieces in, so every rule here is unit-tested on any platform.

export const UPDATE_BUNDLE_ID = "com.chaosland.desktop";
export const UPDATE_ARCH = "arm64";
export const UPDATE_MANIFEST_NAME = "latest-mac.json";
export const UPDATE_APP_DIR_NAME = "chaosland.app";
export const UPDATE_PLAN_VERSION = 1;
/** Command-line switch of the replacing helper (the new app started in helper mode). */
export const APPLY_UPDATE_SWITCH = "--chaosland-apply-update=";
export const UPDATE_RESULT_FILE = "update-result.json";

const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 200_000;
const MAX_TREE_ENTRIES = 200_000;
const SEMVER_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const ARCHIVE_RE = /^[A-Za-z0-9._-]+\.zip$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const STAGE_RE = /^stage-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EXECUTABLE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const RELAUNCH_ENV_KEYS = ["CHAOSLAND_DATA_DIR", "CHAOSLAND_UPDATE_DIR"] as const;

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
  badRequest: "请求无效",
} as const;

export type UpdateRefusal =
  "not-mac" | "not-packaged" | "not-writable" | "translocated" | "not-newer" | "bad-package" | "busy" | "failed";

const REFUSAL_TEXT: Record<UpdateRefusal, string> = {
  "not-mac": UPDATE_TEXT.notMac,
  "not-packaged": UPDATE_TEXT.devBuild,
  "not-writable": UPDATE_TEXT.noPermission,
  translocated: UPDATE_TEXT.translocated,
  "not-newer": UPDATE_TEXT.notNewer,
  "bad-package": UPDATE_TEXT.badPackage,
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

export type UpdateManifest = {
  readonly version: string;
  readonly publishedAt: string | null;
  readonly arch: typeof UPDATE_ARCH;
  readonly bundleId: typeof UPDATE_BUNDLE_ID;
  readonly archive: string;
  readonly sha256: string;
  readonly size: number;
  readonly signing: "adhoc" | "developer-id" | null;
  readonly notes: string | null;
};

const MANIFEST_REQUIRED = ["version", "arch", "bundleId", "archive", "sha256", "size"] as const;
const MANIFEST_OPTIONAL = ["publishedAt", "signing", "notes"] as const;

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
  let signing: UpdateManifest["signing"] = null;
  if (v.signing !== undefined) {
    if (v.signing !== "adhoc" && v.signing !== "developer-id") throw bad();
    signing = v.signing;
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

/**
 * Every entry name inside the package must belong to `chaosland.app/` (or its sequestered side data), with no
 * absolute name, no `..`, no backslash and no control character.
 */
export function assertSafeArchiveEntries(names: readonly string[]): void {
  if (names.length === 0 || names.length > MAX_ARCHIVE_ENTRIES) throw new UpdateRefusedError("bad-package");
  let sawApp = false;
  for (const name of names) {
    if (name.length === 0 || name.length > 1024) throw new UpdateRefusedError("bad-package");
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused here.
    if (name.startsWith("/") || name.includes("\\") || /[\x00-\x1f\x7f]/.test(name)) {
      throw new UpdateRefusedError("bad-package");
    }
    const parts = name.split("/");
    if (parts.some((p) => p === ".." || p === ".")) throw new UpdateRefusedError("bad-package");
    const top = parts[0] === "__MACOSX" ? parts[1] : parts[0];
    if (top !== UPDATE_APP_DIR_NAME) throw new UpdateRefusedError("bad-package");
    if (parts[0] === UPDATE_APP_DIR_NAME) sawApp = true;
  }
  if (!sawApp) throw new UpdateRefusedError("bad-package");
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && rel.split(sep)[0] !== "..");
}

/**
 * The unpacked app: a real folder (not a link), with only plain files, folders and links that stay inside the app
 * (no pipe, socket or device; no link pointing outside or to an absolute place).
 */
export function assertSafeAppTree(appPath: string): void {
  const st = lstatSync(appPath);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new UpdateRefusedError("bad-package");
  const root = resolve(appPath);
  let count = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      count += 1;
      if (count > MAX_TREE_ENTRIES) throw new UpdateRefusedError("bad-package");
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const link = readlinkSync(full);
        if (isAbsolute(link) || !isInside(root, resolve(dir, link))) throw new UpdateRefusedError("bad-package");
      } else if (entry.isDirectory()) {
        stack.push(full);
      } else if (!entry.isFile()) {
        throw new UpdateRefusedError("bad-package");
      }
    }
  }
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

/** The signer's team of an app (`null` for a local signature without a team). */
export async function readSigningTeam(run: ProcessRunner, appPath: string): Promise<string | null> {
  const { stdout, stderr } = await run("/usr/bin/codesign", ["-d", "--verbose=2", "--", appPath]);
  const m = /^TeamIdentifier=(.+)$/m.exec(`${stdout}\n${stderr}`);
  const team = m?.[1]?.trim();
  return team && team !== "not set" && /^[A-Z0-9]{10}$/.test(team) ? team : null;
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

export type UpdateState = {
  readonly currentVersion: string;
  readonly status: UpdateStatus;
  readonly label: string;
  readonly availableVersion: string | null;
  /** This copy can replace itself (installed, writable app). */
  readonly canInstall: boolean;
  /** Why this copy cannot replace itself (empty when it can, or when the label already says it). */
  readonly note: string;
};

export type UpdatePlan = {
  readonly v: typeof UPDATE_PLAN_VERSION;
  readonly pid: number;
  readonly identity: string;
  readonly updatesDir: string;
  readonly stageDir: string;
  readonly stagedApp: string;
  readonly target: string;
  readonly version: string;
  readonly relaunchEnv: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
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
  readonly pid: number;
  readonly run: ProcessRunner;
  /** Starts the replacing helper (detached) — the new app's own program in helper mode. */
  readonly launchHelper: (helperProgram: string, planPath: string) => void;
  /** Quits the running app normally (children are closed and the ledger is checkpointed). */
  readonly quit: () => void;
  /** The environment values passed on to the relaunched app (isolated test folders only). */
  readonly relaunchEnv?: Readonly<Record<string, string | undefined>>;
  readonly canWrite?: (p: string) => boolean;
  readonly helperTimeoutMs?: number;
};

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

function makePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new UpdateRefusedError("failed");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new UpdateRefusedError("failed");
}

function writeNewPrivateFile(filePath: string, text: string): void {
  const fd = openSync(filePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally {
    closeSync(fd);
  }
}

export class UpdateService {
  readonly #d: UpdateServiceDeps;
  readonly #updatesDir: string;
  #busy = false;
  #restarting = false;
  #available: string | null = null;
  #lastResult: { outcome: string; version: string } | null = null;

  constructor(deps: UpdateServiceDeps) {
    if (!parseSemver(deps.currentVersion)) throw new Error("bad current version");
    this.#d = deps;
    this.#updatesDir = join(deps.dataDir, "updates");
  }

  get updatesDir(): string {
    return this.#updatesDir;
  }

  /**
   * Startup: removes work folders left by an interrupted update and reads the outcome the helper left behind (shown
   * once). Returns the folders that could not be removed (reported, never silently ignored).
   */
  startup(): { readonly leftovers: number } {
    let leftovers = 0;
    let entries: string[] = [];
    try {
      entries = readdirSync(this.#updatesDir);
    } catch {
      return { leftovers };
    }
    for (const name of entries) {
      if (!STAGE_RE.test(name)) continue;
      const full = join(this.#updatesDir, name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isDirectory()) unlinkSync(full);
        else rmSync(full, { recursive: true, force: true });
      } catch {
        leftovers += 1;
      }
    }
    try {
      const raw = readRegularFileNoFollow(join(this.#updatesDir, UPDATE_RESULT_FILE), 4096);
      if (raw) {
        const r = JSON.parse(raw.toString("utf8")) as { outcome?: unknown; version?: unknown };
        if (
          (r.outcome === "updated" || r.outcome === "rolled-back" || r.outcome === "aborted") &&
          typeof r.version === "string" &&
          parseSemver(r.version)
        ) {
          this.#lastResult = { outcome: r.outcome, version: r.version };
        }
        unlinkSync(join(this.#updatesDir, UPDATE_RESULT_FILE));
      }
    } catch {
      leftovers += 1;
    }
    return { leftovers };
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

  #state(status: UpdateStatus, label: string): UpdateState {
    const blocker = this.#blocker();
    return {
      currentVersion: this.#d.currentVersion,
      status,
      label,
      availableVersion: this.#available,
      canInstall: blocker === "",
      note: blocker !== "" && blocker !== label ? blocker : "",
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

  /** Installs the newer version described in the release folder (everything is checked again right now). */
  async installFromFeed(): Promise<UpdateState> {
    return this.#install(async (stageDir) => {
      const manifest = readUpdateManifest(this.#d.updateDir);
      if (!manifest) throw new UpdateRefusedError("bad-package");
      if (!isNewerVersion(manifest.version, this.#d.currentVersion)) throw new UpdateRefusedError("not-newer");
      const copied = copyArchiveNoFollow(join(this.#d.updateDir, manifest.archive), join(stageDir, "package.zip"));
      if (copied.size !== manifest.size || copied.sha256 !== manifest.sha256) throw new UpdateRefusedError("bad-package");
      return manifest.version;
    });
  }

  /** Installs a package the user chose in the system file dialog (shown by main; no location comes from the page). */
  async installFromFile(archivePath: string): Promise<UpdateState> {
    return this.#install(async (stageDir) => {
      if (typeof archivePath !== "string" || !isAbsolute(archivePath) || !archivePath.toLowerCase().endsWith(".zip")) {
        throw new UpdateRefusedError("bad-package");
      }
      copyArchiveNoFollow(archivePath, join(stageDir, "package.zip"));
      return null;
    });
  }

  async #install(fetchPackage: (stageDir: string) => Promise<string | null>): Promise<UpdateState> {
    if (this.#restarting) return this.#state("restarting", UPDATE_TEXT.restarting);
    if (this.#busy) throw new UpdateRefusedError("busy");
    const target = this.#target();
    this.#busy = true;
    this.#lastResult = null;
    const stageDir = join(this.#updatesDir, `stage-${randomUUID()}`);
    let handedOver = false;
    try {
      makePrivateDir(this.#updatesDir);
      mkdirSync(stageDir, { mode: 0o700 });
      const expectedVersion = await fetchPackage(stageDir);
      const archive = join(stageDir, "package.zip");

      // Every entry name is checked before anything is unpacked.
      let listing: string;
      try {
        listing = (await this.#d.run("/usr/bin/zipinfo", ["-1", "--", archive])).stdout;
      } catch {
        throw new UpdateRefusedError("bad-package");
      }
      assertSafeArchiveEntries(listing.split("\n").filter((line) => line.length > 0));
      try {
        await this.#d.run("/usr/bin/ditto", ["-x", "-k", "--", archive, stageDir]);
      } catch {
        throw new UpdateRefusedError("bad-package");
      }
      unlinkSync(archive);
      const entries = readdirSync(stageDir);
      if (entries.length !== 1 || entries[0] !== UPDATE_APP_DIR_NAME) throw new UpdateRefusedError("bad-package");
      const stagedApp = join(stageDir, UPDATE_APP_DIR_NAME);
      assertSafeAppTree(stagedApp);

      const info = await readBundleInfo(this.#d.run, stagedApp);
      if (!isNewerVersion(info.version, this.#d.currentVersion)) throw new UpdateRefusedError("not-newer");
      if (expectedVersion !== null && info.version !== expectedVersion) throw new UpdateRefusedError("bad-package");
      try {
        await this.#d.run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--", stagedApp]);
      } catch {
        throw new UpdateRefusedError("bad-package");
      }
      // A properly signed install only accepts a package from the same signer.
      const currentTeam = await readSigningTeam(this.#d.run, target.appPath).catch(() => null);
      if (currentTeam !== null) {
        const newTeam = await readSigningTeam(this.#d.run, stagedApp).catch(() => null);
        if (newTeam !== currentTeam) throw new UpdateRefusedError("bad-package");
      }

      const identity = await this.#selfIdentity();
      const plan: UpdatePlan = {
        v: UPDATE_PLAN_VERSION,
        pid: this.#d.pid,
        identity,
        updatesDir: this.#updatesDir,
        stageDir,
        stagedApp,
        target: target.appPath,
        version: info.version,
        relaunchEnv: pickRelaunchEnv(this.#d.relaunchEnv ?? {}),
        timeoutMs: this.#d.helperTimeoutMs ?? 90_000,
      };
      const planPath = join(stageDir, "plan.json");
      writeNewPrivateFile(planPath, JSON.stringify(plan));
      this.#d.launchHelper(join(stagedApp, "Contents", "MacOS", info.executable), planPath);
      handedOver = true;
      this.#restarting = true;
      this.#available = info.version;
      this.#d.quit();
      return this.#state("restarting", UPDATE_TEXT.restarting);
    } finally {
      this.#busy = false;
      if (!handedOver) {
        // A refused or failed update leaves nothing behind; a cleanup failure is reported, never ignored.
        try {
          rmSync(stageDir, { recursive: true, force: true });
        } catch {
          console.error("update: cleanup-failed");
        }
      }
    }
  }

  async #selfIdentity(): Promise<string> {
    const { stdout } = await this.#d.run("/bin/ps", ["-o", "lstart=", "-o", "command=", "-p", String(this.#d.pid)]);
    const line = stdout.trim();
    if (!line) throw new UpdateRefusedError("failed");
    return line;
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
