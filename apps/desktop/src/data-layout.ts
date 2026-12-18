import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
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
  };
}

/** Read-only helper: parses a small structured file, or returns `fallback` when it does not exist or is damaged. */
export function readStructuredFile<T>(path: string, fallback: T, guard: (value: unknown) => value is T): T {
  if (!existsSync(path)) return fallback;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return guard(parsed) ? parsed : fallback;
  } catch {
    return fallback;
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
