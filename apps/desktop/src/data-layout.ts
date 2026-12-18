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
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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
  /** Non-secret data-source list. Secrets live only in the system keychain (live) or process memory (demo). */
  readonly connectorsFile: string;
  readonly reportsDir: string;
  readonly tasksFile: string;
  /** Per-slot run records of the scheduled tasks (`taskId:date` → pending / running / ok / missed / failed). */
  readonly taskRunsFile: string;
};

export function ledgerLayout(dataDir: string, mode: LedgerMode): LedgerLayout {
  if (mode === "demo") {
    return {
      mode,
      dbPath: join(dataDir, "demo-ledger.db"),
      notesDir: join(dataDir, "demo-notes"),
      screenshotsDir: join(dataDir, "demo-screenshots"),
      connectorsFile: join(dataDir, "demo-connectors.json"),
      reportsDir: join(dataDir, "demo-reports"),
      tasksFile: join(dataDir, "demo-analysis-tasks.json"),
      taskRunsFile: join(dataDir, "demo-analysis-task-runs.json"),
    };
  }
  return {
    mode,
    dbPath: join(dataDir, "chaosland.db"),
    notesDir: join(dataDir, "notes"),
    screenshotsDir: join(dataDir, "screenshots"),
    connectorsFile: join(dataDir, "connectors.json"),
    reportsDir: join(dataDir, "reports"),
    tasksFile: join(dataDir, "analysis-tasks.json"),
    taskRunsFile: join(dataDir, "analysis-task-runs.json"),
  };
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
  "connectorsFile",
  "reportsDir",
  "tasksFile",
  "taskRunsFile",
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

function physicalId(path: string, realRoot: string): PhysicalId | null {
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
      const id = physicalId(path, realRoot);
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
}

/** Read-only helper: parses a small structured file, or returns `fallback` when it does not exist or is damaged. */
export function readStructuredFile<T>(path: string, fallback: T, guard: (value: unknown) => value is T): T {
  if (!existsSync(path)) return fallback;
  let fd: number | null = null;
  try {
    // Never follow a link planted in place of a data file, and never read a file that also lives elsewhere: the
    // file is opened without following links and the opened handle itself must be a plain, single-name file.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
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
