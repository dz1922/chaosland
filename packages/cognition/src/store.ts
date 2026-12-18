import { randomBytes } from "node:crypto";
import {
  closeSync,
  type Dirent,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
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
  type LedgerRepository,
  type NoteRevisionMeta,
  type NoteRevisionRecord,
  type NoteRevisionSource,
  sha256Hex,
} from "@chaosland/ledger";
import { type DiffLine, diffLines, type LineDiffSummary, summarizeDiff } from "./diff.js";
import { CognitionError } from "./errors.js";
import { archivedThesisPath, INDEX_DIR_NAME, normalizeNotePath, resolveNoteFile, STATE_DIR_NAME, thesisPath } from "./paths.js";
import { parseThesis, serializeField, splitLines } from "./thesis.js";

/** Steps of one save, in order. Exposed so crash tests can stop the process at an exact point. */
export type SaveStep =
  "after-temp-write" | "after-temp-fsync" | "after-intent" | "after-rename" | "after-dir-fsync" | "after-revision";

export type NoteStoreOptions = {
  /** Absolute `notes/` directory (04b §1). Created if missing (mode 0700). */
  readonly notesDir: string;
  /** Host-owned writable ledger connection (the only writer of `note_revision`). */
  readonly ledger: { readonly db: DatabaseSync; readonly repo: LedgerRepository };
  readonly now?: () => Instant;
  /** Test hook, called after each save step. */
  readonly onSaveStep?: (step: SaveStep, notePath: string) => void;
};

/** Sources a caller may save with; `external_edit` is only ever assigned by the startup check. */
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
};

export type SaveNoteResult = {
  readonly revision: NoteRevisionRecord;
  /** True when the content was identical to the latest revision, so nothing was written. */
  readonly unchanged: boolean;
  /** Outside edits found and preserved as their own revision right before this save. */
  readonly preserved: readonly NoteRevisionRecord[];
};

export type StartupCheckReport = {
  readonly removedTempFiles: readonly string[];
  /** Revisions recorded because the file on disk differed from history (outside edits or a save interrupted after the file was replaced). */
  readonly recorded: readonly NoteRevisionRecord[];
  /** Files present in `notes/` that are not part of the managed layout (left untouched). */
  readonly ignoredFiles: readonly string[];
  readonly clearedPendingMarkers: number;
};

export type NoteRevisionLookup = { readonly revision: number } | { readonly knownAt: Instant };

export type NoteDiff = {
  readonly notePath: string;
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly lines: readonly DiffLine[];
  readonly summary: LineDiffSummary;
};

type PendingIntent = {
  readonly file: string;
  readonly notePath: string;
  readonly sha256: string;
  readonly source: SaveSource;
  readonly summary: string | null;
};

const TEMP_FILE_PATTERN = /^\..+\.[0-9a-f]{16}\.tmp$/;
const MAX_NOTE_BYTES = 5 * 1024 * 1024;
const PENDING_DIR = "pending";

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

function writeFileDurably(path: string, content: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    const buffer = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function tempNameFor(target: string): string {
  return join(dirname(target), `.${basename(target)}.${randomBytes(8).toString("hex")}.tmp`);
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

function addOneMs(at: string): Instant {
  return new Date(Date.parse(at) + 1).toISOString() as Instant;
}

/**
 * Current "持仓逻辑" files on disk plus their full history in the ledger's append-only `note_revision` table (04b §3, 04 §8-Q).
 *
 * Save order (survives being killed at any point):
 *   1. write a random temp file in the same folder, fsync it;
 *   2. write a small "pending save" marker (so a recovered save keeps its real source);
 *   3. atomically rename the temp file over the note, fsync the folder (best effort);
 *   4. append the revision to `note_revision` (one SQLite transaction), then drop the marker.
 * `startupCheck()` removes orphan temp files and records any file whose content differs from its latest revision.
 */
export class NoteStore {
  readonly notesDir: string;
  private readonly db: DatabaseSync;
  private readonly repo: LedgerRepository;
  private readonly nowFn: () => Instant;
  private readonly onSaveStep: ((step: SaveStep, notePath: string) => void) | undefined;

  constructor(options: NoteStoreOptions) {
    this.notesDir = options.notesDir;
    this.db = options.ledger.db;
    this.repo = options.ledger.repo;
    this.nowFn = options.now ?? (() => instantFromDate(new Date()));
    this.onSaveStep = options.onSaveStep;
    mkdirSync(this.notesDir, { recursive: true, mode: 0o700 });
  }

  private get pendingDir(): string {
    return join(this.notesDir, STATE_DIR_NAME, PENDING_DIR);
  }

  private step(step: SaveStep, notePath: string): void {
    this.onSaveStep?.(step, notePath);
  }

  private recordedAtFor(notePath: string): Instant {
    const raw = this.nowFn();
    const parsed = parseInstant(raw);
    if (!parsed.ok) throw new CognitionError("INVALID_DATE", "时间不正确");
    const latest = this.repo.getLatestNoteRevision(notePath);
    if (latest && latest.recordedAt >= parsed.value) return addOneMs(latest.recordedAt);
    return parsed.value;
  }

  private append(notePath: string, content: string, source: NoteRevisionSource, summary: string | null): NoteRevisionRecord {
    return this.repo.insertNoteRevision({
      notePath,
      content,
      source,
      summary,
      recordedAt: this.recordedAtFor(notePath),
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

  private loadIntents(): PendingIntent[] {
    if (!existsSync(this.pendingDir)) return [];
    const out: PendingIntent[] = [];
    for (const name of readdirSync(this.pendingDir)) {
      const file = join(this.pendingDir, name);
      if (!name.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PendingIntent>;
        if (
          typeof parsed.notePath === "string" &&
          typeof parsed.sha256 === "string" &&
          (parsed.source === "user" || parsed.source === "proposal_accepted" || parsed.source === "migration")
        ) {
          out.push({
            file,
            notePath: normalizeNotePath(parsed.notePath),
            sha256: parsed.sha256,
            source: parsed.source,
            summary: typeof parsed.summary === "string" ? parsed.summary : null,
          });
          continue;
        }
      } catch {
        // fall through: unreadable marker is useless, remove it
      }
      rmSync(file, { force: true });
    }
    return out;
  }

  private writeIntent(notePath: string, sha256: string, source: SaveSource, summary: string | null): string {
    mkdirSync(this.pendingDir, { recursive: true, mode: 0o700 });
    const id = randomBytes(8).toString("hex");
    const finalPath = join(this.pendingDir, `${id}.json`);
    const temp = join(this.pendingDir, `.${id}.json.${randomBytes(8).toString("hex")}.tmp`);
    writeFileDurably(temp, `${JSON.stringify({ notePath, sha256, source, summary })}\n`);
    renameSync(temp, finalPath);
    fsyncDirBestEffort(this.pendingDir);
    return finalPath;
  }

  /**
   * Makes history match the file for one note: records the file content (or a removal) if it differs from
   * the latest revision. Uses a matching pending-save marker to keep the original source; otherwise `external_edit`.
   */
  private reconcilePath(notePath: string, intents: readonly PendingIntent[]): NoteRevisionRecord | null {
    const absolute = resolveNoteFile(this.notesDir, notePath);
    const disk = this.readDiskFile(absolute);
    const latest = this.repo.getLatestNoteRevision(notePath);
    if (disk === null || disk.length === 0) {
      if (latest && latest.content.length > 0) {
        return this.append(notePath, "", "external_edit", "文件已不在原位置");
      }
      return null;
    }
    const sha = sha256Hex(disk);
    if (latest && latest.contentSha256 === sha) return null;
    const intent = intents.find((it) => it.notePath === notePath && it.sha256 === sha);
    if (intent) {
      return this.append(notePath, disk, intent.source, intent.summary);
    }
    return this.append(notePath, disk, "external_edit", "在本应用之外修改");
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
        if (entry.isFile() && TEMP_FILE_PATTERN.test(name)) onTemp(absolute);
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

  /** Lists managed note paths currently present on disk (sorted). */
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

  /**
   * Startup self-check (04b §3): remove orphan temp files, then compare every managed file with its latest
   * revision and record differences (outside edits, new files, removals, saves interrupted after the file was replaced).
   */
  startupCheck(): StartupCheckReport {
    const removedTempFiles: string[] = [];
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
      (absolute) => {
        rmSync(absolute, { force: true });
        removedTempFiles.push(absolute);
      },
    );
    if (removedTempFiles.length > 0) {
      for (const dir of new Set(removedTempFiles.map((f) => dirname(f)))) fsyncDirBestEffort(dir);
    }

    const intents = this.loadIntents();
    const recorded = this.inTransaction(() => {
      const out: NoteRevisionRecord[] = [];
      const onDisk = new Set(diskPaths);
      for (const notePath of [...diskPaths].sort()) {
        const rec = this.reconcilePath(notePath, intents);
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
        const rec = this.reconcilePath(canonical, intents);
        if (rec) out.push(rec);
      }
      return out;
    });

    for (const intent of intents) rmSync(intent.file, { force: true });
    return { removedTempFiles, recorded, ignoredFiles: ignoredFiles.sort(), clearedPendingMarkers: intents.length };
  }

  /**
   * Saves a note atomically and appends exactly one revision (or none if the content is unchanged).
   * Any outside edit found on disk first is preserved as its own revision, never overwritten silently.
   */
  save(input: SaveNoteInput): SaveNoteResult {
    const notePath = normalizeNotePath(input.notePath);
    const content = assertContent(input.content);
    const summary = input.summary ?? null;
    if (input.source !== "user" && input.source !== "proposal_accepted" && input.source !== "migration") {
      throw new CognitionError("INVALID_PATCH", "保存来源不正确");
    }
    const absolute = resolveNoteFile(this.notesDir, notePath);
    const dir = dirname(absolute);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    resolveNoteFile(this.notesDir, notePath);

    const intents = this.loadIntents();
    const preserved: NoteRevisionRecord[] = [];
    const before = this.inTransaction(() => this.reconcilePath(notePath, intents));
    if (before) preserved.push(before);

    const latest = this.repo.getLatestNoteRevision(notePath);
    const latestRevision = latest?.revision ?? 0;
    if (input.expectedBaseRevision !== undefined && input.expectedBaseRevision !== latestRevision) {
      throw new CognitionError("STALE_BASE_REVISION", "这份持仓逻辑在此期间已被修改，请重新查看后再确认");
    }
    const sha = sha256Hex(content);
    if (latest && latest.contentSha256 === sha) {
      return { revision: latest, unchanged: true, preserved };
    }

    const temp = tempNameFor(absolute);
    let intentFile: string | null = null;
    let renamed = false;
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        const buffer = Buffer.from(content, "utf8");
        let offset = 0;
        while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
        this.step("after-temp-write", notePath);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      this.step("after-temp-fsync", notePath);
      intentFile = this.writeIntent(notePath, sha, input.source, summary);
      this.step("after-intent", notePath);
      renameSync(temp, absolute);
      renamed = true;
      this.step("after-rename", notePath);
      fsyncDirBestEffort(dir);
      this.step("after-dir-fsync", notePath);
    } catch (error) {
      if (!renamed) rmSync(temp, { force: true });
      if (!renamed && intentFile) rmSync(intentFile, { force: true });
      throw error;
    }

    const revision = this.append(notePath, content, input.source, summary);
    this.step("after-revision", notePath);
    if (intentFile) rmSync(intentFile, { force: true });
    return { revision, unchanged: false, preserved };
  }

  /**
   * Moves a thesis to `archive/theses/` (04b §4: exited theses are searchable but not given to the AI by default).
   * Marks it `exited` if needed; history of both paths is kept.
   */
  archiveThesis(
    instrument: string,
    summary = "归档",
  ): { readonly archived: NoteRevisionRecord; readonly removed: NoteRevisionRecord } {
    const from = thesisPath(instrument);
    const to = archivedThesisPath(instrument);
    const current = this.readCurrent(from);
    if (!current) throw new CognitionError("NOTE_NOT_FOUND", "找不到这份持仓逻辑");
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
    const archived = this.save({ notePath: to, content, source: "user", summary }).revision;
    const absolute = resolveNoteFile(this.notesDir, from);
    unlinkSync(absolute);
    fsyncDirBestEffort(dirname(absolute));
    const removed = this.append(from, "", "user", summary);
    return { archived, removed };
  }

  /** Current content on disk with the revision it corresponds to. Returns null if the note does not exist. */
  readCurrent(notePath: string): { readonly content: string; readonly revision: NoteRevisionRecord } | null {
    const path = normalizeNotePath(notePath);
    const absolute = resolveNoteFile(this.notesDir, path);
    const disk = this.readDiskFile(absolute);
    if (disk === null || disk.length === 0) return null;
    const latest = this.repo.getLatestNoteRevision(path);
    if (!latest || latest.contentSha256 !== sha256Hex(disk)) {
      // Not yet in history (outside edit since the last check): record it now so it can be cited.
      const rec = this.inTransaction(() => this.reconcilePath(path, this.loadIntents()));
      if (rec) return { content: disk, revision: rec };
    }
    const now = this.repo.getLatestNoteRevision(path);
    if (!now) return null;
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
    return join(this.notesDir, INDEX_DIR_NAME, "notes-search.sqlite");
  }

  /** True if the on-disk file exists and is a regular file. */
  exists(notePath: string): boolean {
    try {
      return statSync(resolveNoteFile(this.notesDir, normalizeNotePath(notePath))).isFile();
    } catch {
      return false;
    }
  }
}
