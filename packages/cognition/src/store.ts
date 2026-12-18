import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  type Dirent,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type Instant, instantFromDate, parseInstant } from "@chaosland/kernel";
import {
  isNoteTombstone,
  type LedgerRepository,
  type NoteRevisionEventKind,
  type NoteRevisionMeta,
  type NoteRevisionRecord,
  type NoteRevisionSource,
  sha256Hex,
} from "@chaosland/ledger";
import { type DiffLine, diffLines, type LineDiffSummary, summarizeDiff } from "./diff.js";
import { CognitionError } from "./errors.js";
import {
  archivedThesisPath,
  canonicalCaseOf,
  INDEX_DIR_NAME,
  normalizeNotePath,
  physicalLookup,
  resolveNoteFile,
  STATE_DIR_NAME,
  thesisPath,
} from "./paths.js";
import type { CaseVariant } from "./scan.js";
import { NotesSearchIndexWriter, SEARCH_INDEX_FILE_NAME } from "./search.js";
import { parseThesis, serializeField, splitLines } from "./thesis.js";

/** Steps of one save, in order. Exposed so crash tests can stop the process at an exact point. */
export type SaveStep =
  "after-temp-write" | "after-temp-fsync" | "after-intent" | "after-rename" | "after-dir-fsync" | "after-revision";

/** Steps of one archive move, in order (see `archiveThesis`). */
export type ArchiveStep = "archive-after-intent" | "archive-after-write" | "archive-after-unlink" | "archive-after-revision";

export type NoteStoreOptions = {
  /** Absolute `notes/` directory (04b §1). Created if missing (mode 0700). */
  readonly notesDir: string;
  /** Host-owned writable ledger connection (the only writer of `note_revision`). */
  readonly ledger: { readonly db: DatabaseSync; readonly repo: LedgerRepository };
  readonly now?: () => Instant;
  /** Keep `<notesDir>/.index/` up to date after saves, archives and the startup check (best effort). Default true. */
  readonly maintainSearchIndex?: boolean;
  /** Test hook, called after each save step. */
  readonly onSaveStep?: (step: SaveStep, notePath: string) => void;
  /** Test hook, called after each archive step. */
  readonly onArchiveStep?: (step: ArchiveStep, fromPath: string) => void;
};

/** Sources a caller may save with; `external_edit` is only ever assigned by the store when it finds outside changes. */
export type SaveSource = Extract<NoteRevisionSource, "user" | "proposal_accepted" | "migration">;

export type SaveNoteInput = {
  readonly notePath: string;
  readonly content: string;
  readonly source: SaveSource;
  readonly summary?: string | null;
  /**
   * Optimistic concurrency: the latest revision number the caller based its change on (0 = no revision yet).
   * If the note moved on (including an outside edit found right now), the save is refused.
   */
  readonly expectedBaseRevision?: number;
  /** Optional: the content hash of that base revision; refused if the latest revision has another content. */
  readonly expectedBaseSha256?: string | null;
};

export type SaveNoteResult = {
  readonly revision: NoteRevisionRecord;
  /** True when the content was identical to the latest revision, so nothing was written. */
  readonly unchanged: boolean;
  /** Outside edits found and preserved as their own revision right before this save. */
  readonly preserved: readonly NoteRevisionRecord[];
};

export type CaseFix = { readonly from: string; readonly to: string };

export type StartupCheckReport = {
  readonly removedTempFiles: readonly string[];
  /** Revisions recorded because the file on disk differed from history (outside edits, interrupted saves or moves). */
  readonly recorded: readonly NoteRevisionRecord[];
  /** Files present in `notes/` that are not part of the managed layout (left untouched). */
  readonly ignoredFiles: readonly string[];
  readonly clearedPendingMarkers: number;
  /** Archive moves that were interrupted and have now been completed. */
  readonly recoveredArchives: readonly { readonly fromPath: string; readonly toPath: string }[];
  /** Files renamed outside the app only by upper/lower case, put back under their managed name. */
  readonly caseFixes: readonly CaseFix[];
  /** Case-only name differences that could not be fixed safely (e.g. both spellings exist); left untouched. */
  readonly caseConflicts: readonly CaseVariant[];
};

export type NoteRevisionLookup = { readonly revision: number } | { readonly knownAt: Instant };

export type NoteDiff = {
  readonly notePath: string;
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly lines: readonly DiffLine[];
  readonly summary: LineDiffSummary;
};

type SaveIntent = {
  readonly kind: "save";
  readonly file: string;
  readonly notePath: string;
  readonly sha256: string;
  readonly source: SaveSource;
  readonly summary: string | null;
  readonly backupFile: string | null;
};

/** Written before an archive move starts; replayed by the startup check if the move was interrupted. */
type ArchiveIntent = {
  readonly kind: "archive";
  readonly file: string;
  readonly fromPath: string;
  readonly toPath: string;
  /** Exact content of the archived copy. */
  readonly content: string;
  readonly contentSha256: string;
  /** When the move was started (informational; ledger rows use the time they are actually committed). */
  readonly recordedAt: Instant;
  readonly source: SaveSource;
  readonly summary: string | null;
  /** Latest revision numbers of both paths when the move started. */
  readonly fromExpectedRevision: number;
  readonly toExpectedRevision: number;
};

type RollbackIntent = {
  readonly kind: "rollback";
  readonly file: string;
  readonly notePath: string;
  readonly backupFile: string;
  readonly proposalSha256: string;
};

type PendingIntent = SaveIntent | ArchiveIntent | RollbackIntent;

const TEMP_FILE_PATTERN = /^\..+\.[0-9a-f]{16}\.tmp$/;
const BACKUP_FILE_PATTERN = /^\..+\.[0-9a-f]{16}\.bak$/;
const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const PENDING_DIR = "pending";
const SAVE_SOURCES: readonly string[] = ["user", "proposal_accepted", "migration"];

function fsyncDirBestEffort(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems refuse fsync on directories; rename is still atomic.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function sha256File(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function writeFileDurably(path: string, content: string, onWritten?: () => void): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    const buffer = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }
    onWritten?.();
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function tempNameFor(target: string): string {
  return join(dirname(target), `.${basename(target)}.${randomBytes(8).toString("hex")}.tmp`);
}

function backupLinkFor(target: string): string {
  return join(dirname(target), `.${basename(target)}.${randomBytes(8).toString("hex")}.bak`);
}

function assertContent(content: unknown): string {
  if (typeof content !== "string" || content.length === 0 || content.includes("\u0000")) {
    throw new CognitionError("INVALID_THESIS", "持仓逻辑的内容不能为空");
  }
  if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) {
    throw new CognitionError("INVALID_THESIS", "持仓逻辑太长了");
  }
  return content;
}

function staleError(): CognitionError {
  return new CognitionError("STALE_BASE_REVISION", "这份持仓逻辑在此期间已被修改，请重新查看后再确认");
}

function nameConflict(): CognitionError {
  return new CognitionError(
    "NAME_CONFLICT",
    "这份持仓逻辑的文件名在本应用之外被改了大小写，而且没法自动改回来，请把它改回原来的名字后再试",
  );
}

/** Content the history says is at the path right now, or null when the history says there is no file. */
function liveContentSha(rev: NoteRevisionRecord | null): string | null {
  return rev && !isNoteTombstone(rev) ? rev.contentSha256 : null;
}

/**
 * Current "持仓逻辑" files on disk plus their full history in the ledger's append-only `note_revision` table (04b §3, 04 §8-Q).
 *
 * Save order (survives being killed at any point):
 *   1. write a random temp file in the same folder, fsync it;
 *   2. write a small "pending save" marker (so a recovered save keeps its real source);
 *   3. re-check that the file on disk is still exactly what history says (an outside edit is kept, never overwritten);
 *   4. atomically rename the temp file over the note, fsync the folder (best effort);
 *   5. append the revision to `note_revision` (one SQLite transaction), then drop the marker.
 * `startupCheck()` removes orphan temp files, finishes interrupted archive moves and records any file whose content
 * differs from its latest revision.
 */
export class NoteStore {
  readonly notesDir: string;
  private readonly db: DatabaseSync;
  private readonly repo: LedgerRepository;
  private readonly nowFn: () => Instant;
  private readonly maintainSearchIndex: boolean;
  private readonly onSaveStep: ((step: SaveStep, notePath: string) => void) | undefined;
  private readonly onArchiveStep: ((step: ArchiveStep, fromPath: string) => void) | undefined;

  constructor(options: NoteStoreOptions) {
    this.notesDir = options.notesDir;
    this.db = options.ledger.db;
    this.repo = options.ledger.repo;
    this.nowFn = options.now ?? (() => instantFromDate(new Date()));
    this.maintainSearchIndex = options.maintainSearchIndex ?? true;
    this.onSaveStep = options.onSaveStep;
    this.onArchiveStep = options.onArchiveStep;
    mkdirSync(this.notesDir, { recursive: true, mode: 0o700 });
  }

  private get pendingDir(): string {
    return join(this.notesDir, STATE_DIR_NAME, PENDING_DIR);
  }

  private step(step: SaveStep, notePath: string): void {
    this.onSaveStep?.(step, notePath);
  }

  private archiveStep(step: ArchiveStep, fromPath: string): void {
    this.onArchiveStep?.(step, fromPath);
  }

  private now(): Instant {
    const parsed = parseInstant(this.nowFn());
    if (!parsed.ok) throw new CognitionError("INVALID_DATE", "时间不正确");
    return parsed.value;
  }

  /**
   * Ensures the current wall clock has not stepped behind any existing revision of `notePaths`.
   * Rejects backwards clocks before touching the disk so a save never updates files with an invisible timestamp.
   */
  private assertNotBeforeLatest(notePaths: readonly string[], at = this.now()): Instant {
    for (const notePath of notePaths) {
      const latest = this.repo.getLatestNoteRevision(notePath);
      if (latest && at < latest.recordedAt) {
        throw new CognitionError("CLOCK_SKEW", "当前时间早于已有历史版本，已停止保存以保护历史记录");
      }
    }
    return at;
  }

  /**
   * Reconciliation fallback timestamp: for an outside edit already on disk, never fails startup check if the wall
   * clock stepped backwards; aligns to the path's latest instant instead of pushing into the future.
   */
  private reconcileInstantFor(notePaths: readonly string[], at = this.now()): Instant {
    let out = at;
    for (const notePath of notePaths) {
      const latest = this.repo.getLatestNoteRevision(notePath);
      if (latest && latest.recordedAt > out) out = latest.recordedAt;
    }
    return out;
  }

  private append(
    notePath: string,
    content: string,
    source: NoteRevisionSource,
    summary: string | null,
    eventKind: NoteRevisionEventKind = "upsert",
    recordedAt?: Instant,
  ): NoteRevisionRecord {
    return this.repo.insertNoteRevision({
      notePath,
      content,
      source,
      summary,
      eventKind,
      recordedAt: recordedAt ?? this.reconcileInstantFor([notePath]),
    });
  }

  private readDiskFile(absolute: string): string | null {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(absolute);
    } catch {
      return null;
    }
    if (!stat.isFile()) return null;
    if (stat.size > MAX_NOTE_BYTES) {
      throw new CognitionError("INVALID_THESIS", "持仓逻辑太长了");
    }
    return readFileSync(absolute, "utf8");
  }

  /**
   * File content under its exact managed name, or null if there is no such file. A file whose name differs only in
   * upper/lower case is never read as this note (a case-insensitive disk would otherwise hand it back silently).
   */
  private readNoteOnDisk(notePath: string): string | null {
    const absolute = resolveNoteFile(this.notesDir, notePath);
    if (physicalLookup(this.notesDir, notePath).status !== "present") return null;
    return this.readDiskFile(absolute);
  }

  /** Content hash of the file on disk ("variant" if only a case-only renamed file is there). */
  private diskFingerprint(notePath: string): string | null | "variant" {
    const look = physicalLookup(this.notesDir, notePath);
    if (look.status === "variant") return "variant";
    if (look.status === "absent") return null;
    const content = this.readDiskFile(resolveNoteFile(this.notesDir, notePath));
    return content === null ? null : sha256Hex(content);
  }

  /**
   * If a managed note exists on disk only under a case-only different name (renamed outside the app, e.g.
   * `theses/nvda.md`), renames it back to its managed name with one atomic rename. Returns what happened.
   */
  private fixCase(notePath: string, fixes?: CaseFix[]): "present" | "fixed" | "absent" | "conflict" {
    const segments = notePath.split("/");
    let fixed = false;
    for (let guard = 0; guard <= segments.length; guard += 1) {
      const look = physicalLookup(this.notesDir, notePath);
      if (look.status === "present") return fixed ? "fixed" : "present";
      if (look.status === "absent") return "absent";
      if (look.variants.length !== 1) return "conflict";
      const parent = join(this.notesDir, ...segments.slice(0, look.index));
      const actual = look.variants[0] ?? "";
      const wanted = segments[look.index] ?? "";
      const from = join(parent, actual);
      const isLast = look.index === segments.length - 1;
      const st = lstatSync(from);
      if (st.isSymbolicLink() || (isLast ? !st.isFile() : !st.isDirectory())) return "conflict";
      try {
        renameSync(from, join(parent, wanted));
      } catch {
        // e.g. a read-only folder: leave it, it is reported and never read under the managed name
        return "conflict";
      }
      fsyncDirBestEffort(parent);
      fixed = true;
      fixes?.push({
        from: [...segments.slice(0, look.index), actual].join("/"),
        to: segments.slice(0, look.index + 1).join("/"),
      });
    }
    return "conflict";
  }

  private parseIntentFile(file: string, rawFile: string): PendingIntent | null {
    try {
      const parsed = JSON.parse(readFileSync(rawFile, "utf8")) as Record<string, unknown>;
      if (
        parsed.kind === "rollback" &&
        typeof parsed.notePath === "string" &&
        typeof parsed.backupFile === "string" &&
        typeof parsed.proposalSha256 === "string" &&
        !parsed.backupFile.includes("/") &&
        BACKUP_FILE_PATTERN.test(parsed.backupFile)
      ) {
        return {
          kind: "rollback",
          file,
          notePath: normalizeNotePath(parsed.notePath),
          backupFile: parsed.backupFile,
          proposalSha256: parsed.proposalSha256,
        };
      }
      const source = parsed.source;
      const summary = typeof parsed.summary === "string" ? parsed.summary : null;
      if (typeof source === "string" && SAVE_SOURCES.includes(source)) {
        if (
          parsed.kind === "archive" &&
          typeof parsed.fromPath === "string" &&
          typeof parsed.toPath === "string" &&
          typeof parsed.content === "string" &&
          typeof parsed.contentSha256 === "string" &&
          sha256Hex(parsed.content) === parsed.contentSha256 &&
          typeof parsed.recordedAt === "string" &&
          parseInstant(parsed.recordedAt).ok &&
          Number.isSafeInteger(parsed.fromExpectedRevision) &&
          Number.isSafeInteger(parsed.toExpectedRevision)
        ) {
          return {
            kind: "archive",
            file,
            fromPath: normalizeNotePath(parsed.fromPath),
            toPath: normalizeNotePath(parsed.toPath),
            content: parsed.content,
            contentSha256: parsed.contentSha256,
            recordedAt: parsed.recordedAt as Instant,
            source: source as SaveSource,
            summary,
            fromExpectedRevision: parsed.fromExpectedRevision as number,
            toExpectedRevision: parsed.toExpectedRevision as number,
          };
        }
        if (
          (parsed.kind === undefined || parsed.kind === "save") &&
          typeof parsed.notePath === "string" &&
          typeof parsed.sha256 === "string"
        ) {
          const backupFile =
            typeof parsed.backupFile === "string" &&
            !parsed.backupFile.includes("/") &&
            BACKUP_FILE_PATTERN.test(parsed.backupFile)
              ? parsed.backupFile
              : null;
          return {
            kind: "save",
            file,
            notePath: normalizeNotePath(parsed.notePath),
            sha256: parsed.sha256,
            source: source as SaveSource,
            summary,
            backupFile,
          };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  private loadIntents(): PendingIntent[] {
    if (!existsSync(this.pendingDir)) return [];
    const out: PendingIntent[] = [];
    const seen = new Set<string>();
    const names = readdirSync(this.pendingDir).sort();
    for (const name of names) {
      if (!name.endsWith(".json") && !name.endsWith(".json.bak")) continue;
      const baseName = name.endsWith(".json.bak") ? name.slice(0, -4) : name;
      if (seen.has(baseName)) continue;
      seen.add(baseName);
      const file = join(this.pendingDir, baseName);
      const backup = `${file}.bak`;
      const primary = existsSync(file) ? this.parseIntentFile(file, file) : null;
      if (primary) {
        out.push(primary);
        continue;
      }
      const recovered = existsSync(backup) ? this.parseIntentFile(file, backup) : null;
      if (recovered) {
        out.push(recovered);
        continue;
      }
      rmSync(file, { force: true });
      rmSync(backup, { force: true });
    }
    return out;
  }

  private hasLiveBackup(intent: SaveIntent): boolean {
    if (intent.backupFile === null) return false;
    const target = resolveNoteFile(this.notesDir, intent.notePath);
    return existsSync(join(dirname(target), intent.backupFile));
  }

  private saveIntents(): SaveIntent[] {
    return this.loadIntents().filter((it): it is SaveIntent => it.kind === "save" && !this.hasLiveBackup(it));
  }

  /** Durably writes a pending marker: temp file + fsync + atomic rename + folder fsync (+ mirror for archives). */
  private writeIntent(payload: Record<string, unknown>, mirror = false): string {
    mkdirSync(this.pendingDir, { recursive: true, mode: 0o700 });
    const id = randomBytes(8).toString("hex");
    const finalPath = join(this.pendingDir, `${id}.json`);
    const body = `${JSON.stringify(payload)}\n`;
    const temp = join(this.pendingDir, `.${id}.json.${randomBytes(8).toString("hex")}.tmp`);
    writeFileDurably(temp, body);
    renameSync(temp, finalPath);
    if (mirror) {
      const bakPath = `${finalPath}.bak`;
      const bakTemp = join(this.pendingDir, `.${id}.json.bak.${randomBytes(8).toString("hex")}.tmp`);
      writeFileDurably(bakTemp, body);
      renameSync(bakTemp, bakPath);
    }
    fsyncDirBestEffort(this.pendingDir);
    return finalPath;
  }

  private dropIntent(file: string): void {
    rmSync(file, { force: true });
    rmSync(`${file}.bak`, { force: true });
    fsyncDirBestEffort(this.pendingDir);
  }

  /** temp file + fsync + atomic rename + folder fsync. */
  private writeNoteAtomically(notePath: string, content: string): void {
    const absolute = resolveNoteFile(this.notesDir, notePath);
    const dir = dirname(absolute);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    resolveNoteFile(this.notesDir, notePath);
    const temp = tempNameFor(absolute);
    try {
      writeFileDurably(temp, content);
      renameSync(temp, absolute);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    fsyncDirBestEffort(dir);
  }

  /**
   * Makes history match the file for one note: records the file content (or its removal) if it differs from the
   * latest revision. Uses a matching pending-save marker to keep the original source; otherwise `external_edit`.
   * An emptied file (0 bytes) is recorded as an empty version, never as a removal.
   */
  private reconcilePath(notePath: string, intents: readonly SaveIntent[]): NoteRevisionRecord | null {
    // Only a case-only renamed copy is there (and could not be put back): neither a removal nor this note's content.
    if (physicalLookup(this.notesDir, notePath).status === "variant") return null;
    const disk = this.readNoteOnDisk(notePath);
    const latest = this.repo.getLatestNoteRevision(notePath);
    if (disk === null) {
      if (latest && !isNoteTombstone(latest)) {
        return this.append(notePath, "", "external_edit", "文件已不在原位置", "deleted");
      }
      return null;
    }
    const sha = sha256Hex(disk);
    if (liveContentSha(latest) === sha) return null;
    const intent = intents.find((it) => it.notePath === notePath && it.sha256 === sha);
    if (intent) {
      return this.append(notePath, disk, intent.source, intent.summary);
    }
    return this.append(notePath, disk, "external_edit", disk.length === 0 ? "在本应用之外清空了内容" : "在本应用之外修改");
  }

  /** Runs inside a single SQLite transaction so a check either fully lands or not at all. */
  private inTransaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const out = fn();
      this.db.exec("COMMIT;");
      return out;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // already rolled back
      }
      throw error;
    }
  }

  private walk(
    dir: string,
    rel: string,
    onFile: (relPath: string, absolute: string) => void,
    onTemp: (abs: string) => void,
  ): void {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = String(entry.name);
      const absolute = join(dir, name);
      const relPath = rel === "" ? name : `${rel}/${name}`;
      if (name.startsWith(".")) {
        if (entry.isFile() && (TEMP_FILE_PATTERN.test(name) || BACKUP_FILE_PATTERN.test(name))) onTemp(absolute);
        if (entry.isDirectory() && rel === "" && name === STATE_DIR_NAME) this.walkTempOnly(absolute, onTemp);
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        this.walk(absolute, relPath, onFile, onTemp);
      } else if (entry.isFile()) {
        onFile(relPath, absolute);
      }
    }
  }

  private walkTempOnly(dir: string, onTemp: (abs: string) => void): void {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = String(entry.name);
      const absolute = join(dir, name);
      if (entry.isDirectory()) this.walkTempOnly(absolute, onTemp);
      else if (entry.isFile() && TEMP_FILE_PATTERN.test(name)) onTemp(absolute);
    }
  }

  /** Lists managed note paths currently present on disk under their exact managed names (sorted). */
  listNotePathsOnDisk(): string[] {
    const out: string[] = [];
    this.walk(
      this.notesDir,
      "",
      (relPath) => {
        try {
          out.push(normalizeNotePath(relPath));
        } catch {
          // not part of the managed layout
        }
      },
      () => {},
    );
    return out.sort();
  }

  /** Puts case-only renamed files back under their managed names; reports what could not be fixed safely. */
  private fixCaseVariants(): { readonly fixes: CaseFix[]; readonly conflicts: CaseVariant[] } {
    const fixes: CaseFix[] = [];
    const conflicts: CaseVariant[] = [];
    const candidates: CaseVariant[] = [];
    this.walk(
      this.notesDir,
      "",
      (relPath) => {
        const expected = canonicalCaseOf(relPath);
        if (expected !== null) candidates.push({ found: relPath, expected });
      },
      () => {},
    );
    for (const candidate of candidates.sort((a, b) => (a.found < b.found ? -1 : 1))) {
      this.fixCase(candidate.expected, fixes);
      // Still there under its own spelling: both spellings exist side by side (or the rename was unsafe). Report it.
      if (this.entryExistsExactly(candidate.found)) conflicts.push(candidate);
    }
    return { fixes, conflicts };
  }

  /** True when every segment of `relPath` is a real directory entry with exactly this spelling. */
  private entryExistsExactly(relPath: string): boolean {
    let dir = this.notesDir;
    for (const segment of relPath.split("/")) {
      let names: string[];
      try {
        names = readdirSync(dir).map((n) => String(n));
      } catch {
        return false;
      }
      if (!names.includes(segment)) return false;
      dir = join(dir, segment);
    }
    return true;
  }

  /**
   * Startup self-check (04b §3): put case-only renamed files back, remove orphan temp files, finish interrupted
   * archive moves, then compare every managed file with its latest revision and record differences (outside edits,
   * new files, emptied files, removals, saves interrupted after the file was replaced).
   */
  startupCheck(): StartupCheckReport {
    const { fixes: caseFixes, conflicts: caseConflicts } = this.fixCaseVariants();

    const preIntents = this.loadIntents();
    const protectedBackups = new Set<string>();
    const protectedIntentFiles = new Set<string>();
    const blockedRollbackPaths = new Set<string>();
    const pendingRollback = (notePath: string, backupFile: string, proposalSha256: string, intentFile: string) => {
      const target = resolveNoteFile(this.notesDir, notePath);
      const backup = join(dirname(target), backupFile);
      if (!existsSync(backup)) {
        this.dropIntent(intentFile);
        return;
      }
      // Restore the preserved original inode whenever the target still holds the unverified proposal (or is missing).
      let currentSha: string | null = null;
      try {
        currentSha = existsSync(target) ? sha256File(target) : null;
      } catch {
        protectedBackups.add(backup);
        protectedIntentFiles.add(intentFile);
        blockedRollbackPaths.add(notePath);
        return;
      }
      if (currentSha === null || currentSha === proposalSha256) {
        try {
          renameSync(backup, target);
          fsyncDirBestEffort(dirname(target));
          this.dropIntent(intentFile);
        } catch {
          // Keep both the backup hardlink and the marker for the next recovery attempt.
          protectedBackups.add(backup);
          protectedIntentFiles.add(intentFile);
          blockedRollbackPaths.add(notePath);
        }
      } else {
        this.dropIntent(intentFile);
      }
    };
    for (const intent of preIntents) {
      if (intent.kind === "rollback") {
        pendingRollback(intent.notePath, intent.backupFile, intent.proposalSha256, intent.file);
      } else if (intent.kind === "save" && intent.backupFile !== null) {
        const target = resolveNoteFile(this.notesDir, intent.notePath);
        const backup = join(dirname(target), intent.backupFile);
        if (existsSync(backup)) {
          pendingRollback(intent.notePath, intent.backupFile, intent.sha256, intent.file);
        }
      }
    }

    const removedTempFiles: string[] = [];
    this.walk(
      this.notesDir,
      "",
      () => {},
      (absolute) => {
        if (protectedBackups.has(absolute)) return;
        rmSync(absolute, { force: true });
        removedTempFiles.push(absolute);
      },
    );
    if (removedTempFiles.length > 0) {
      for (const dir of new Set(removedTempFiles.map((f) => dirname(f)))) fsyncDirBestEffort(dir);
    }

    const intents = this.loadIntents();
    const saveIntents = intents.filter(
      (it): it is SaveIntent => it.kind === "save" && !protectedIntentFiles.has(it.file) && !this.hasLiveBackup(it),
    );
    const recorded: NoteRevisionRecord[] = [];
    const recoveredArchives: Array<{ fromPath: string; toPath: string }> = [];
    const archives = intents
      .filter((it): it is ArchiveIntent => it.kind === "archive")
      .sort((a, b) => (a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : 0));
    for (const intent of archives) {
      const result = this.completeArchive(intent, saveIntents);
      recorded.push(...result.written);
      recoveredArchives.push({ fromPath: intent.fromPath, toPath: intent.toPath });
    }

    const diskPaths: string[] = [];
    const ignoredFiles: string[] = [];
    this.walk(
      this.notesDir,
      "",
      (relPath) => {
        try {
          diskPaths.push(normalizeNotePath(relPath));
        } catch {
          ignoredFiles.push(relPath);
        }
      },
      () => {},
    );

    recorded.push(
      ...this.inTransaction(() => {
        const out: NoteRevisionRecord[] = [];
        const onDisk = new Set(diskPaths);
        for (const notePath of [...diskPaths].sort()) {
          if (blockedRollbackPaths.has(notePath)) continue;
          const rec = this.reconcilePath(notePath, saveIntents);
          if (rec) out.push(rec);
        }
        for (const notePath of this.repo.listNoteRevisionPaths()) {
          if (onDisk.has(notePath)) continue;
          let canonical: string;
          try {
            canonical = normalizeNotePath(notePath);
          } catch {
            continue;
          }
          if (blockedRollbackPaths.has(canonical)) continue;
          const rec = this.reconcilePath(canonical, saveIntents);
          if (rec) out.push(rec);
        }
        return out;
      }),
    );

    for (const intent of saveIntents) rmSync(intent.file, { force: true });
    if (saveIntents.length > 0) fsyncDirBestEffort(this.pendingDir);
    this.refreshSearchIndexQuietly();
    return {
      removedTempFiles,
      recorded,
      ignoredFiles: ignoredFiles.sort(),
      clearedPendingMarkers: saveIntents.length + archives.length,
      recoveredArchives,
      caseFixes,
      caseConflicts,
    };
  }

  /**
   * Records outside changes of one note (edit, emptied file, removal, case-only rename) as their own revision before
   * anything else happens to it. Returns the preserved revision, or null if the file already matches history.
   */
  recordOutsideChanges(notePath: string): NoteRevisionRecord | null {
    const path = normalizeNotePath(notePath);
    if (this.fixCase(path) === "conflict") throw nameConflict();
    resolveNoteFile(this.notesDir, path);
    const intents = this.saveIntents();
    return this.inTransaction(() => this.reconcilePath(path, intents));
  }

  /**
   * Saves a note atomically and appends exactly one revision (or none if the content is unchanged).
   * Any outside edit found on disk first is preserved as its own revision, never overwritten silently; an outside
   * edit that lands while the save is in flight is detected right before the file is replaced and also preserved.
   */
  save(input: SaveNoteInput): SaveNoteResult {
    const notePath = normalizeNotePath(input.notePath);
    const content = assertContent(input.content);
    const summary = input.summary ?? null;
    if (!SAVE_SOURCES.includes(input.source as string)) {
      throw new CognitionError("INVALID_PATCH", "保存来源不正确");
    }
    // Check wall clock BEFORE any disk rename or ledger reconciliation so a backwards clock causes zero side effects.
    const initialAt = this.assertNotBeforeLatest([notePath]);
    if (this.fixCase(notePath) === "conflict") throw nameConflict();
    const absolute = resolveNoteFile(this.notesDir, notePath);
    const dir = dirname(absolute);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    resolveNoteFile(this.notesDir, notePath);

    const intents = this.saveIntents();
    const preserved: NoteRevisionRecord[] = [];
    const before = this.inTransaction(() => this.reconcilePath(notePath, intents));
    if (before) preserved.push(before);

    const latest = this.repo.getLatestNoteRevision(notePath);
    const latestRevision = latest?.revision ?? 0;
    if (input.expectedBaseRevision !== undefined && input.expectedBaseRevision !== latestRevision) {
      throw staleError();
    }
    if (input.expectedBaseSha256 !== undefined && input.expectedBaseSha256 !== (latest?.contentSha256 ?? null)) {
      throw staleError();
    }
    const sha = sha256Hex(content);
    if (latest && !isNoteTombstone(latest) && latest.contentSha256 === sha) {
      return { revision: latest, unchanged: true, preserved };
    }
    // Reuse initialAt when nothing was reconciled (single clock read per save); re-read only if reconcile advanced history.
    const commitAt = before ? this.assertNotBeforeLatest([notePath]) : this.assertNotBeforeLatest([notePath], initialAt);
    const expectedOnDisk = liveContentSha(latest);
    const guardConcurrentOverwrite =
      (input.expectedBaseRevision !== undefined || input.expectedBaseSha256 !== undefined) && expectedOnDisk !== null;

    const temp = tempNameFor(absolute);
    let prevLink: string | null = null;
    let preservePrevLink = false;
    let intentFile: string | null = null;
    let renamed = false;
    const restorePrevLink = (): boolean => {
      if (prevLink === null) return false;
      const linkPath = prevLink;
      try {
        renameSync(linkPath, absolute);
        prevLink = null;
        fsyncDirBestEffort(dir);
        if (intentFile) {
          this.dropIntent(intentFile);
          intentFile = null;
        }
        return true;
      } catch {
        // Rollback rename itself failed: never unlink the preserved original hardlink; record a rollback marker so
        // startupCheck() atomically restores it, and only drop the save marker once the rollback marker is durable
        // (the save marker itself also carries backupFile as a fallback rollback pointer).
        preservePrevLink = true;
        let rollbackRecorded = false;
        try {
          this.writeIntent({ kind: "rollback", notePath, backupFile: basename(linkPath), proposalSha256: sha }, true);
          rollbackRecorded = true;
        } catch {
          // Keep the save marker (which already records backupFile) so startupCheck() still rolls back.
        }
        if (rollbackRecorded && intentFile) {
          try {
            this.dropIntent(intentFile);
            intentFile = null;
          } catch {
            // Best effort.
          }
        }
        return false;
      }
    };
    try {
      writeFileDurably(temp, content, () => this.step("after-temp-write", notePath));
      this.step("after-temp-fsync", notePath);
      if (guardConcurrentOverwrite) {
        const candidateLink = backupLinkFor(absolute);
        try {
          linkSync(absolute, candidateLink);
          prevLink = candidateLink;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw staleError();
          }
          throw error;
        }
      }
      intentFile = this.writeIntent({
        kind: "save",
        notePath,
        sha256: sha,
        source: input.source,
        summary,
        ...(prevLink !== null ? { backupFile: basename(prevLink) } : {}),
      });
      this.step("after-intent", notePath);
      // Write boundary: the file must still be exactly what history says. Otherwise keep the outside edit.
      if (this.diskFingerprint(notePath) !== expectedOnDisk) {
        rmSync(temp, { force: true });
        this.dropIntent(intentFile);
        intentFile = null;
        this.fixCase(notePath);
        const kept = this.inTransaction(() => this.reconcilePath(notePath, intents));
        if (kept) preserved.push(kept);
        this.refreshSearchIndexQuietly();
        throw staleError();
      }
      renameSync(temp, absolute);
      renamed = true;
      // Check whether the replaced inode was modified in place right before renameSync; if so (or if reading the
      // preserved hardlink fails with an I/O error), atomically restore the original inode so the proposal never stays on disk.
      if (prevLink !== null) {
        let replacedSha: string | null;
        try {
          replacedSha = sha256File(prevLink);
        } catch (err) {
          restorePrevLink();
          throw err;
        }
        if (replacedSha !== expectedOnDisk) {
          const restored = restorePrevLink();
          if (restored) {
            try {
              const kept = this.inTransaction(() => this.reconcilePath(notePath, intents));
              if (kept) preserved.push(kept);
            } catch {
              // Outside edit may exceed MAX_NOTE_BYTES; the original file is already safely restored on disk.
            }
            this.refreshSearchIndexQuietly();
          }
          throw staleError();
        }
        rmSync(prevLink, { force: true });
        prevLink = null;
      }
      this.step("after-rename", notePath);
      fsyncDirBestEffort(dir);
      this.step("after-dir-fsync", notePath);
    } catch (error) {
      if (!renamed) rmSync(temp, { force: true });
      if (!renamed && intentFile) this.dropIntent(intentFile);
      throw error;
    } finally {
      if (!preservePrevLink && prevLink !== null) rmSync(prevLink, { force: true });
    }

    const revision = this.append(notePath, content, input.source, summary, "upsert", commitAt);
    this.step("after-revision", notePath);
    if (intentFile) this.dropIntent(intentFile);
    this.refreshSearchIndexQuietly();
    return { revision, unchanged: false, preserved };
  }

  private archiveLedgerDone(intent: ArchiveIntent): {
    readonly toDone: boolean;
    readonly fromDone: boolean;
    readonly toLatest: NoteRevisionRecord | null;
    readonly fromLatest: NoteRevisionRecord | null;
  } {
    const toLatest = this.repo.getLatestNoteRevision(intent.toPath);
    const fromHistory = this.repo.listNoteRevisions(intent.fromPath);
    const fromArchivedMeta =
      [...fromHistory]
        .reverse()
        .find(
          (r) => r.revision > intent.fromExpectedRevision && r.eventKind === "archived" && r.recordedAt >= intent.recordedAt,
        ) ?? null;
    const fromArchived = fromArchivedMeta ? this.repo.getNoteRevision(intent.fromPath, fromArchivedMeta.revision) : null;
    const toDone =
      toLatest !== null &&
      toLatest.revision > intent.toExpectedRevision &&
      toLatest.recordedAt >= intent.recordedAt &&
      toLatest.contentSha256 === intent.contentSha256 &&
      !isNoteTombstone(toLatest);
    const fromDone = fromArchived !== null && (!toDone || fromArchived.recordedAt === toLatest.recordedAt);
    return { toDone, fromDone, toLatest, fromLatest: fromArchived };
  }

  /**
   * Ledger part of an archive move, idempotent per intent: in one SQLite transaction, records the archived copy at
   * `toPath` (unless this intent already recorded it) and an `archived` tombstone at `fromPath` (unless this intent
   * already recorded it), both with `intent.recordedAt` so any known-at read sees the move entirely or not at all.
   */
  private applyArchiveLedger(intent: ArchiveIntent): {
    archived: NoteRevisionRecord;
    removed: NoteRevisionRecord;
    written: NoteRevisionRecord[];
  } {
    return this.inTransaction(() => {
      const written: NoteRevisionRecord[] = [];
      const state = this.archiveLedgerDone(intent);
      const at = this.reconcileInstantFor([intent.fromPath, intent.toPath], intent.recordedAt);
      if (!state.toDone) {
        written.push(this.append(intent.toPath, intent.content, intent.source, intent.summary, "upsert", at));
      }
      if (!state.fromDone) {
        written.push(this.append(intent.fromPath, "", intent.source, intent.summary, "archived", at));
      }
      const archived = this.repo.getLatestNoteRevision(intent.toPath);
      const removed = this.repo.getLatestNoteRevision(intent.fromPath);
      if (!archived || !removed) throw new CognitionError("NOTE_NOT_FOUND", "找不到这份持仓逻辑");
      return { archived, removed, written };
    });
  }

  /**
   * Runs (or replays after a crash) the remaining steps of an archive move until it has fully happened:
   * archived copy on disk, original removed, both history records written, marker dropped.
   * If both ledger records for this intent were already committed before a crash, never deletes a newly created
   * file at `fromPath` — simply drops the stale marker and lets reconciliation record any new file.
   */
  private completeArchive(
    intent: ArchiveIntent,
    saveIntents: readonly SaveIntent[],
  ): { archived: NoteRevisionRecord; removed: NoteRevisionRecord; written: NoteRevisionRecord[] } {
    const written: NoteRevisionRecord[] = [];
    const ledgerState = this.archiveLedgerDone(intent);
    if (ledgerState.toDone && ledgerState.fromDone && ledgerState.toLatest && ledgerState.fromLatest) {
      this.dropIntent(intent.file);
      return { archived: ledgerState.toLatest, removed: ledgerState.fromLatest, written };
    }
    if (this.fixCase(intent.fromPath) === "conflict" || this.fixCase(intent.toPath) === "conflict") {
      throw nameConflict();
    }
    // 1. archived copy: (re)write it unless it is already exactly the intended content.
    const toDisk = this.readNoteOnDisk(intent.toPath);
    const fromDisk = this.readNoteOnDisk(intent.fromPath);
    const toMatches = toDisk !== null && sha256Hex(toDisk) === intent.contentSha256;
    if (!toMatches && (fromDisk !== null || toDisk === null)) {
      this.writeNoteAtomically(intent.toPath, intent.content);
    }
    this.archiveStep("archive-after-write", intent.fromPath);
    // 2. original: keep any outside edit in its history first, then remove it.
    if (fromDisk !== null) {
      const kept = this.inTransaction(() => this.reconcilePath(intent.fromPath, saveIntents));
      if (kept) written.push(kept);
      const absolute = resolveNoteFile(this.notesDir, intent.fromPath);
      try {
        unlinkSync(absolute);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      fsyncDirBestEffort(dirname(absolute));
    }
    this.archiveStep("archive-after-unlink", intent.fromPath);
    // 3. history: both records in one transaction (idempotent per intent).
    const result = this.applyArchiveLedger(intent);
    written.push(...result.written);
    this.archiveStep("archive-after-revision", intent.fromPath);
    // 4. done.
    this.dropIntent(intent.file);
    return { archived: result.archived, removed: result.removed, written };
  }

  /**
   * Moves a thesis to `archive/theses/` (04b §4: exited theses are searchable but not given to the AI by default).
   * Marks it `exited` if needed; history of both paths is kept. The move is one recoverable operation: a durable
   * marker is written first, and if the app is killed midway the startup check finishes it, so the original and the
   * archived copy never both remain and history never shows a half-done move.
   */
  archiveThesis(
    instrument: string,
    summary = "归档",
  ): { readonly archived: NoteRevisionRecord; readonly removed: NoteRevisionRecord } {
    const from = thesisPath(instrument);
    const to = archivedThesisPath(instrument);
    // Reject backwards clock before any case rename or outside-edit ledger reconciliation.
    const initialAt = this.assertNotBeforeLatest([from, to]);
    const preFromRev = this.repo.getLatestNoteRevision(from)?.revision ?? 0;
    const preToRev = this.repo.getLatestNoteRevision(to)?.revision ?? 0;
    const current = this.readCurrent(from);
    if (!current) throw new CognitionError("NOTE_NOT_FOUND", "找不到这份持仓逻辑");
    // Keep any outside edit of an existing archived copy before it is replaced.
    this.recordOutsideChanges(to);
    let content = current.content;
    const parsed = parseThesis(content);
    if (parsed.ok && parsed.value.frontmatter.status !== "exited") {
      const span = parsed.value.fields.status;
      if (span) {
        const lines = splitLines(content);
        const replacement = serializeField("status", { ...parsed.value.frontmatter, status: "exited" });
        lines.splice(span.startLine - 1, span.endLine - span.startLine + 1, ...replacement);
        content = `${lines.join("\n")}\n`;
      }
    }
    if (Buffer.byteLength(content, "utf8") > MAX_NOTE_BYTES) throw new CognitionError("INVALID_THESIS", "持仓逻辑太长了");
    const fromLatest = this.repo.getLatestNoteRevision(from);
    const toLatest = this.repo.getLatestNoteRevision(to);
    const reconciled = (fromLatest?.revision ?? 0) !== preFromRev || (toLatest?.revision ?? 0) !== preToRev;
    const recordedAt = reconciled ? this.assertNotBeforeLatest([from, to]) : this.assertNotBeforeLatest([from, to], initialAt);
    const payload = {
      kind: "archive",
      fromPath: from,
      toPath: to,
      content,
      contentSha256: sha256Hex(content),
      recordedAt,
      source: "user" as const,
      summary,
      fromExpectedRevision: fromLatest?.revision ?? 0,
      toExpectedRevision: toLatest?.revision ?? 0,
    };
    const file = this.writeIntent(payload, true);
    this.archiveStep("archive-after-intent", from);
    const result = this.completeArchive({ ...payload, kind: "archive", file }, this.saveIntents());
    this.refreshSearchIndexQuietly();
    return { archived: result.archived, removed: result.removed };
  }

  /**
   * Current content on disk with the revision it corresponds to. Returns null if the note does not exist.
   * An emptied file is returned as empty content (it still exists). The file is matched by its exact managed name;
   * a case-only renamed file is first put back under that name (and any content change recorded).
   */
  readCurrent(notePath: string): { readonly content: string; readonly revision: NoteRevisionRecord } | null {
    const path = normalizeNotePath(notePath);
    if (this.fixCase(path) === "conflict") throw nameConflict();
    resolveNoteFile(this.notesDir, path);
    const disk = this.readNoteOnDisk(path);
    if (disk === null) return null;
    const latest = this.repo.getLatestNoteRevision(path);
    if (liveContentSha(latest) !== sha256Hex(disk)) {
      // Not yet in history (outside edit since the last check): record it now so it can be cited.
      const rec = this.inTransaction(() => this.reconcilePath(path, this.saveIntents()));
      if (rec) return { content: disk, revision: rec };
    }
    const now = this.repo.getLatestNoteRevision(path);
    if (!now || isNoteTombstone(now)) return null;
    return { content: disk, revision: now };
  }

  latest(notePath: string): NoteRevisionRecord | null {
    return this.repo.getLatestNoteRevision(normalizeNotePath(notePath));
  }

  /** Restores a note as it was at a revision number or at a known-at instant (bitemporal, `recorded_at <= knownAt`). */
  revisionAt(notePath: string, lookup: NoteRevisionLookup): NoteRevisionRecord | null {
    const path = normalizeNotePath(notePath);
    if ("revision" in lookup) return this.repo.getNoteRevision(path, lookup.revision);
    return this.repo.getNoteRevisionAt(path, lookup.knownAt);
  }

  history(notePath: string): NoteRevisionMeta[] {
    return this.repo.listNoteRevisions(normalizeNotePath(notePath));
  }

  /** Line-by-line comparison between any two revisions of one note. */
  diff(notePath: string, fromRevision: number, toRevision: number): NoteDiff {
    const path = normalizeNotePath(notePath);
    const from = this.repo.getNoteRevision(path, fromRevision);
    const to = this.repo.getNoteRevision(path, toRevision);
    if (!from || !to) throw new CognitionError("REVISION_NOT_FOUND", "找不到这个历史版本");
    const lines = diffLines(from.content, to.content);
    return { notePath: path, fromRevision, toRevision, lines, summary: summarizeDiff(lines) };
  }

  /** Absolute path of the rebuildable search index file (kept out of the ledger). */
  get searchIndexPath(): string {
    return join(this.notesDir, INDEX_DIR_NAME, SEARCH_INDEX_FILE_NAME);
  }

  /** Host-side search index maintenance: brings `<notesDir>/.index/` in line with the notes. */
  refreshSearchIndex(options: { readonly rebuild?: boolean } = {}): { readonly indexedNotes: number } {
    const writer = new NotesSearchIndexWriter({ notesDir: this.notesDir, ledgerDb: this.db });
    if (options.rebuild) return { indexedNotes: writer.rebuild() };
    return writer.refresh();
  }

  private refreshSearchIndexQuietly(): void {
    if (!this.maintainSearchIndex) return;
    try {
      this.refreshSearchIndex();
    } catch {
      // The index is only a speed-up; searches fall back to a line scan until the next refresh.
    }
  }

  /** True if the file exists under its exact managed name and is a regular file. */
  exists(notePath: string): boolean {
    try {
      const path = normalizeNotePath(notePath);
      if (physicalLookup(this.notesDir, path).status !== "present") return false;
      return statSync(resolveNoteFile(this.notesDir, path)).isFile();
    } catch {
      return false;
    }
  }
}
