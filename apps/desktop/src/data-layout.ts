import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { LedgerMode } from "./desktop-protocol.js";

/**
 * Per-mode on-disk layout. The live (正式) and demo (演示) ledgers never share a single file or folder:
 * every path below is derived from the mode, so no code path can write demo data into the live layout.
 */
export type LedgerLayout = {
  readonly mode: LedgerMode;
  readonly dbPath: string;
  readonly notesDir: string;
  /** Content-addressed screenshot store (`blobs/<sha256>` lives inside). */
  readonly screenshotsDir: string;
  /** `screenshotsDir/blobs`: the kept original pictures. */
  readonly screenshotBlobsDir: string;
  /** `screenshotsDir/evidence`: which original pictures belong to which committed snapshot. */
  readonly screenshotEvidenceDir: string;
  /** Non-secret data-source list. Secrets live only in the system keychain (live) or process memory (demo). */
  readonly connectorsFile: string;
  readonly reportsDir: string;
  readonly tasksFile: string;
  /** Per-slot run records of the scheduled tasks (`taskId:date` → pending / running / ok / missed / failed). */
  readonly taskRunsFile: string;
  readonly chatFile: string;
};

export function ledgerLayout(dataDir: string, mode: LedgerMode): LedgerLayout {
  if (mode === "demo") {
    return {
      mode,
      dbPath: join(dataDir, "demo-ledger.db"),
      notesDir: join(dataDir, "demo-notes"),
      screenshotsDir: join(dataDir, "demo-screenshots"),
      screenshotBlobsDir: join(dataDir, "demo-screenshots", "blobs"),
      screenshotEvidenceDir: join(dataDir, "demo-screenshots", "evidence"),
      connectorsFile: join(dataDir, "demo-connectors.json"),
      reportsDir: join(dataDir, "demo-reports"),
      tasksFile: join(dataDir, "demo-analysis-tasks.json"),
      taskRunsFile: join(dataDir, "demo-analysis-task-runs.json"),
      chatFile: join(dataDir, "demo-chat-threads.json"),
    };
  }
  return {
    mode,
    dbPath: join(dataDir, "chaosland.db"),
    notesDir: join(dataDir, "notes"),
    screenshotsDir: join(dataDir, "screenshots"),
    screenshotBlobsDir: join(dataDir, "screenshots", "blobs"),
    screenshotEvidenceDir: join(dataDir, "screenshots", "evidence"),
    connectorsFile: join(dataDir, "connectors.json"),
    reportsDir: join(dataDir, "reports"),
    tasksFile: join(dataDir, "analysis-tasks.json"),
    taskRunsFile: join(dataDir, "analysis-task-runs.json"),
    chatFile: join(dataDir, "chat-threads.json"),
  };
}

/** Device-level system preferences (not part of either ledger): start at login, dock icon, first-run guide. */
export const SYSTEM_PREFS_FILE_NAME = "system-prefs.json";

export function systemPrefsPath(dataDir: string): string {
  return join(dataDir, SYSTEM_PREFS_FILE_NAME);
}

/** Device-level network proxy settings (non-secret fields only; optional password lives in the system keychain). */
export const NETWORK_PROXY_FILE_NAME = "network-proxy.json";

export function networkProxyPath(dataDir: string): string {
  return join(dataDir, NETWORK_PROXY_FILE_NAME);
}

/** Device-level choice of the user's own assistants (never any key, password or sign-in data). */
export const AI_PROVIDERS_FILE_NAME = "ai-providers.json";

export function aiProvidersPath(dataDir: string): string {
  return join(dataDir, AI_PROVIDERS_FILE_NAME);
}

export class DataLayoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataLayoutError";
  }
}

const LAYOUT_KEYS = [
  "dbPath",
  "notesDir",
  "screenshotsDir",
  "screenshotBlobsDir",
  "screenshotEvidenceDir",
  "connectorsFile",
  "reportsDir",
  "tasksFile",
  "taskRunsFile",
  "chatFile",
] as const;

/**
 * Walks every path component from `dataDir` (exclusive) down to `target` (inclusive) and refuses any component that
 * is a symbolic link. Components that do not exist yet are fine (they will be created as plain folders / files later),
 * but nothing below a missing component is checked because nothing can exist there.
 */
export function assertNoSymlinkBelow(dataDir: string, target: string): void {
  if (!isAbsolute(dataDir) || !isAbsolute(target)) throw new DataLayoutError("数据文件夹位置不正确");
  const root = resolve(dataDir);
  const rel = relative(root, resolve(target));
  if (rel === "") return;
  if (rel.startsWith("..") || isAbsolute(rel)) throw new DataLayoutError("数据文件不在应用的数据文件夹里");
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (st.isSymbolicLink()) throw new DataLayoutError("数据文件夹里有指向别处的快捷方式，为保护账本已停止打开");
  }
}

type PhysicalId = { readonly real: string; readonly dev: number; readonly ino: number };

function physicalId(path: string, realRoot: string, mustBeFile: boolean): PhysicalId | null {
  let st: ReturnType<typeof statSync>;
  let real: string;
  try {
    st = statSync(path);
    real = realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  // The real location must stay inside the data folder (no alias of any kind may lead outside).
  const rel = relative(realRoot, real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new DataLayoutError("数据文件不在应用的数据文件夹里");
  if (mustBeFile && !st.isFile()) throw new DataLayoutError("数据记录必须是普通文件，为保护账本已停止打开");
  // A data file with a second name (hard link) could be the same file as something outside, or as the other ledger.
  if (st.isFile() && st.nlink !== 1) throw new DataLayoutError("数据文件同时存在于别的位置，为保护账本已停止打开");
  return { real, dev: st.dev, ino: st.ino };
}

/**
 * Verifies the live and demo layouts before anything is opened:
 * - the data folder itself is a real folder (not a link);
 * - no path component below it is a symbolic link;
 * - every existing path really lives inside the data folder (full real-path check) and no data file has a second
 *   name (hard link);
 * - no live path and demo path resolve to the same physical folder / file (same real path, or the same
 *   device + inode pair).
 */
export function assertSafeDataLayout(dataDir: string): void {
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(dataDir);
  } catch {
    throw new DataLayoutError("找不到应用的数据文件夹");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new DataLayoutError("应用的数据文件夹位置不正确");
  const realRoot = realpathSync(dataDir);
  const live = ledgerLayout(dataDir, "live");
  const demo = ledgerLayout(dataDir, "demo");
  const ids: { readonly mode: LedgerMode; readonly key: string; readonly id: PhysicalId }[] = [];
  for (const layout of [live, demo]) {
    for (const key of LAYOUT_KEYS) {
      const path = layout[key];
      assertNoSymlinkBelow(dataDir, path);
      const id = physicalId(path, realRoot, key === "chatFile");
      if (id) ids.push({ mode: layout.mode, key, id });
    }
  }
  for (const a of ids) {
    for (const b of ids) {
      if (a === b || a.mode === b.mode) continue;
      if (a.id.real === b.id.real || (a.id.dev === b.id.dev && a.id.ino === b.id.ino)) {
        throw new DataLayoutError("演示数据和正式数据指向了同一个位置，为保护账本已停止打开");
      }
    }
  }
  // The device preferences file: a plain single-name file inside the data folder, never the same file as ledger data.
  const prefsPath = systemPrefsPath(dataDir);
  assertNoSymlinkBelow(dataDir, prefsPath);
  const prefsId = physicalId(prefsPath, realRoot, true);
  if (prefsId && ids.some((x) => x.id.real === prefsId.real || (x.id.dev === prefsId.dev && x.id.ino === prefsId.ino))) {
    throw new DataLayoutError("本机设置和账本数据指向了同一个位置，为保护账本已停止打开");
  }
}

export type StructuredFileState<T> =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly value: T }
  /** Present but unusable: not a plain single-name file, unreadable, not valid, or not the expected shape. */
  | { readonly kind: "damaged" };

/**
 * Read-only helper that tells "not there yet" apart from "there but damaged" (callers that hand out numbers must
 * never treat a damaged file as an empty one). Links are never followed and a file with a second name is refused.
 */
export function readStructuredFileState<T>(path: string, guard: (value: unknown) => value is T): StructuredFileState<T> {
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "damaged" };
  }
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return { kind: "damaged" };
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return guard(parsed) ? { kind: "ok", value: parsed } : { kind: "damaged" };
  } catch {
    return { kind: "damaged" };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Read-only helper: parses a small structured file, or returns `fallback` when it does not exist or is damaged. */
export function readStructuredFile<T>(path: string, fallback: T, guard: (value: unknown) => value is T): T {
  if (!existsSync(path)) return fallback;
  let fd: number | null = null;
  try {
    // Never follow a link planted in place of a data file, never block on a FIFO, and never read a file that also
    // lives elsewhere: open without following links or blocking, then verify the opened handle is a plain file.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) return fallback;
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return guard(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Host-only: durable atomic replace (temp file in the same folder, fsync, rename), private permissions. */
export function writeStructuredFileAtomic(path: string, value: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
  const data = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  let fd: number | null = openSync(temp, "wx", 0o600);
  try {
    let offset = 0;
    while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(temp, path);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(temp);
    } catch {
      // temp already gone
    }
    throw error;
  }
}

/** Folder name of the screenshot store of each ledger (live / demo). */
export function screenshotsFolderName(mode: LedgerMode): string {
  return basename(ledgerLayout("/", mode).screenshotsDir);
}

/**
 * Verifies (and, when `create` is set, creates one plain private folder at a time) the folder chain from `root` down
 * to `dir`: every component is a real folder owned by this user, never a link, and the real location of `dir` is
 * exactly inside the real location of `root`. Returns the verified real folder (null when it does not exist and
 * `create` is not set).
 */
export function verifiedFolderInside(root: string, dir: string, create: boolean): string | null {
  if (!isAbsolute(root) || !isAbsolute(dir)) throw new DataLayoutError("数据文件夹位置不正确");
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw new DataLayoutError("找不到应用的数据文件夹");
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new DataLayoutError("应用的数据文件夹位置不正确");
  const realRoot = realpathSync(root);
  const rel = relative(resolve(root), resolve(dir));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new DataLayoutError("数据文件不在应用的数据文件夹里");
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let current = resolve(root);
  for (const part of rel === "" ? [] : rel.split(sep)) {
    current = join(current, part);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) return null;
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
      }
      st = lstatSync(current);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new DataLayoutError("数据文件夹里有指向别处的快捷方式，为保护账本已停止写入");
    }
    if (uid !== undefined && st.uid !== uid) throw new DataLayoutError("数据文件夹不属于当前用户");
  }
  const realDir = realpathSync(dir);
  if (realDir !== (rel === "" ? realRoot : join(realRoot, rel))) {
    throw new DataLayoutError("数据文件夹指向了别的位置，为保护账本已停止写入");
  }
  return realDir;
}

/**
 * A verified folder held open (P1-3): its identity (device + inode) and verified root are fixed when checked, and
 * every later step re-checks that the open handle and the path still name that same plain folder of this user inside
 * the same root. Note: Node.js `node:fs` does not expose POSIX `*at` (`openat`/`renameat`/`unlinkat`) syscalls, so
 * holding `O_DIRECTORY | O_NOFOLLOW` and re-verifying identity + `O_NOFOLLOW` + `nlink === 1` + `uid` around every
 * step inside the user-private `0o700` data directory is the strongest pure-Node defense available without native addons.
 */
type AnchoredFolder = {
  readonly realRoot: string;
  readonly realDir: string;
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
};

const FOLDER_SWAPPED_MESSAGE = "数据文件夹在使用过程中被替换了，为保护账本已停止";

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function assertPlainFileName(name: string): string {
  if (name.length === 0 || name === "." || name === ".." || /[/\\\0]/.test(name)) {
    throw new DataLayoutError("数据文件名不正确");
  }
  return name;
}

function anchorFolder(root: string, dir: string, create: boolean): AnchoredFolder | null {
  const realDir = verifiedFolderInside(root, dir, create);
  if (realDir === null) return null;
  const realRoot = realpathSync(root);
  const before = lstatSync(realDir);
  if (before.isSymbolicLink() || !before.isDirectory()) throw new DataLayoutError(FOLDER_SWAPPED_MESSAGE);
  const fd = openSync(realDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    const uid = currentUid();
    if (!st.isDirectory() || st.dev !== before.dev || st.ino !== before.ino || (uid !== undefined && st.uid !== uid)) {
      throw new DataLayoutError(FOLDER_SWAPPED_MESSAGE);
    }
    const anchor = { realRoot, realDir, fd, dev: st.dev, ino: st.ino };
    assertAnchorIntact(anchor);
    return anchor;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** The held folder is still the one checked: same identity through the handle and through its (real) path inside root. */
function assertAnchorIntact(anchor: AnchoredFolder): void {
  let viaHandle: ReturnType<typeof fstatSync>;
  let viaPath: ReturnType<typeof lstatSync>;
  let currentRealDir: string;
  let currentRealRoot: string;
  try {
    viaHandle = fstatSync(anchor.fd);
    viaPath = lstatSync(anchor.realDir);
    currentRealDir = realpathSync(anchor.realDir);
    currentRealRoot = realpathSync(anchor.realRoot);
  } catch {
    throw new DataLayoutError(FOLDER_SWAPPED_MESSAGE);
  }
  if (
    viaPath.isSymbolicLink() ||
    !viaPath.isDirectory() ||
    viaHandle.dev !== anchor.dev ||
    viaHandle.ino !== anchor.ino ||
    viaPath.dev !== anchor.dev ||
    viaPath.ino !== anchor.ino ||
    currentRealDir !== anchor.realDir ||
    currentRealRoot !== anchor.realRoot ||
    (currentRealDir !== currentRealRoot && !currentRealDir.startsWith(`${currentRealRoot}${sep}`))
  ) {
    throw new DataLayoutError(FOLDER_SWAPPED_MESSAGE);
  }
}

function releaseAnchor(anchor: AnchoredFolder): void {
  try {
    closeSync(anchor.fd);
  } catch {
    // already closed
  }
}

/** A file opened inside the held folder: plain, single name, this user's, and on the folder's device. */
function assertAnchoredFile(anchor: AnchoredFolder, st: ReturnType<typeof fstatSync>): void {
  const uid = currentUid();
  if (!st.isFile() || st.nlink !== 1 || st.dev !== anchor.dev || (uid !== undefined && st.uid !== uid)) {
    throw new DataLayoutError("数据文件被替换成了快捷方式或文件别名，为保护账本已停止写入");
  }
}

/**
 * Host-only: like `writeStructuredFileAtomic`, anchored to a verified folder below `root` that is held open for the
 * whole write. The folder chain is checked (no link anywhere, real location inside `root`), the folder's identity is
 * fixed and re-checked before the rename and after it, the temporary file is created without following links, an
 * existing target must be a plain single-name file, the data and the folder entry are flushed to disk, and after the
 * rename the target is reopened without following links and must be exactly the file just written.
 */
export function writeStructuredFileInside(root: string, path: string, value: unknown): void {
  assertNoParentTraversal(path);
  const name = assertPlainFileName(basename(path));
  const anchor = anchorFolder(root, dirname(path), true);
  if (anchor === null) throw new DataLayoutError("数据文件夹位置不正确");
  try {
    writeAnchored(anchor, name, value);
  } finally {
    releaseAnchor(anchor);
  }
}

function writeAnchored(anchor: AnchoredFolder, name: string, value: unknown): void {
  const target = join(anchor.realDir, name);
  const uid = currentUid();
  try {
    const existing = lstatSync(target);
    if (
      existing.isSymbolicLink() ||
      !existing.isFile() ||
      existing.nlink !== 1 ||
      existing.dev !== anchor.dev ||
      (uid !== undefined && existing.uid !== uid)
    ) {
      throw new DataLayoutError("数据文件被替换成了快捷方式或文件别名，为保护账本已停止写入");
    }
  } catch (error) {
    if (error instanceof DataLayoutError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  assertAnchorIntact(anchor);
  const temp = join(anchor.realDir, `.${randomBytes(8).toString("hex")}.tmp`);
  const data = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  let fd: number | null = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  let renamed = false;
  try {
    const tempStat = fstatSync(fd);
    assertAnchoredFile(anchor, tempStat);
    let offset = 0;
    while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    assertAnchorIntact(anchor);
    renameSync(temp, target);
    renamed = true;
    assertAnchorIntact(anchor);
    const check = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(check);
      assertAnchoredFile(anchor, st);
      if (st.ino !== tempStat.ino || st.dev !== tempStat.dev || st.size !== data.length) {
        throw new DataLayoutError("数据文件写入后被替换了，为保护账本已停止");
      }
    } finally {
      closeSync(check);
    }
    // The new folder entry itself is made durable through the held folder handle.
    fsyncSync(anchor.fd);
    assertAnchorIntact(anchor);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (!renamed) {
      try {
        assertAnchorIntact(anchor);
        unlinkSync(temp);
      } catch {
        // temp already gone or folder swapped (refuse to unlink outside the verified folder)
      }
    }
  }
}

/**
 * Host-only: removes one plain single-name file inside a verified, held folder (used to roll back a file written
 * just before a ledger write that then failed). A missing file is fine; anything else unexpected is refused.
 */
export function removeFileInside(root: string, path: string): void {
  const name = assertPlainFileName(basename(path));
  const anchor = anchorFolder(root, dirname(path), false);
  if (anchor === null) return;
  let fd: number | null = null;
  try {
    const target = join(anchor.realDir, name);
    try {
      // O_NONBLOCK prevents hanging if a FIFO is planted at `target`; assertAnchoredFile immediately rejects non-files.
      fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code === "ELOOP") throw new DataLayoutError("数据文件被替换成了快捷方式或文件别名，为保护账本已停止");
      throw error;
    }
    const viaHandle = fstatSync(fd);
    assertAnchoredFile(anchor, viaHandle);
    const viaPath = lstatSync(target);
    if (viaPath.isSymbolicLink() || viaPath.dev !== viaHandle.dev || viaPath.ino !== viaHandle.ino) {
      throw new DataLayoutError("数据文件被替换成了快捷方式或文件别名，为保护账本已停止");
    }
    closeSync(fd);
    fd = null;
    assertAnchorIntact(anchor);
    unlinkSync(target);
    fsyncSync(anchor.fd);
    assertAnchorIntact(anchor);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    releaseAnchor(anchor);
  }
}

/**
 * Read-only twin of `writeStructuredFileInside`: the folder chain is verified first (nothing is created), the folder
 * is held open and its identity re-checked after reading, the file is opened without following links and must be a
 * plain single-name file of this user on the folder's device, and the path must still name the opened file after
 * reading (nothing swapped in between). A missing file gives `fallback`; strict readers reject other failures.
 */
function assertNoParentTraversal(path: string): void {
  if (path.split(sep).includes("..")) throw new DataLayoutError("数据文件位置不正确");
}

export function readStructuredFileInside<T>(
  root: string,
  path: string,
  fallback: T,
  guard: (value: unknown) => value is T,
  options?: { readonly strict: boolean; readonly maxBytes: number },
): T {
  let name: string;
  let anchor: AnchoredFolder | null;
  try {
    assertNoParentTraversal(path);
    name = assertPlainFileName(basename(path));
    anchor = anchorFolder(root, dirname(path), false);
  } catch (error) {
    if (options?.strict) throw error;
    return fallback;
  }
  if (anchor === null) return fallback;
  let fd: number | null = null;
  try {
    const target = join(anchor.realDir, name);
    // O_NONBLOCK prevents hanging if a FIFO is planted at `target`; assertAnchoredFile immediately rejects non-files.
    fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd);
    assertAnchoredFile(anchor, before);
    if (options && before.size > options.maxBytes) throw new DataLayoutError("数据记录太大，暂时无法打开");
    const text = readFileSync(fd, "utf8");
    const after = fstatSync(fd);
    const viaPath = lstatSync(target);
    assertAnchorIntact(anchor);
    if (
      after.ino !== before.ino ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.nlink !== 1 ||
      viaPath.isSymbolicLink() ||
      viaPath.dev !== before.dev ||
      viaPath.ino !== before.ino
    ) {
      throw new DataLayoutError(FOLDER_SWAPPED_MESSAGE);
    }
    const parsed: unknown = JSON.parse(text);
    if (guard(parsed)) return parsed;
    throw new DataLayoutError("数据记录格式不正确");
  } catch (error) {
    if (options?.strict && !(fd === null && (error as NodeJS.ErrnoException).code === "ENOENT")) throw error;
    return fallback;
  } finally {
    if (fd !== null) closeSync(fd);
    releaseAnchor(anchor);
  }
}
