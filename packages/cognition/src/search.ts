import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Instant, parseInstant } from "@chaosland/kernel";
import { isNoteTombstone, readNoteRevisionAt, readNoteRevisionPaths } from "@chaosland/ledger";
import { CognitionError } from "./errors.js";
import { INDEX_DIR_NAME, instrumentFromPath, isArchivedPath, normalizeNotePath, resolveNoteFile } from "./paths.js";
import { collectLiveNotes, type LiveNote } from "./scan.js";
import { splitLines } from "./thesis.js";
import { noteUri } from "./uri.js";

export const SEARCH_INDEX_FILE_NAME = "notes-search.sqlite";
const INDEX_SCHEMA_VERSION = "2";
const MIN_TRIGRAM_CHARS = 3;
const MAX_QUERY_CHARS = 200;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const SNIPPET_CHARS = 160;

export type NoteSearchHit = {
  readonly notePath: string;
  readonly instrument: string | null;
  readonly archived: boolean;
  readonly revision: number;
  /** 1-based line within that revision. */
  readonly line: number;
  readonly snippet: string;
  /** `note://<path>@<revision>#L<line>`. */
  readonly noteUri: string;
};

export type NoteSearchOptions = {
  /** Include `archive/` (exited theses). Default false (04b §4). */
  readonly includeArchived?: boolean;
  /** Search the notes as they were known at this instant (history, line scan). Default: latest. */
  readonly knownAt?: Instant | null;
  readonly limit?: number;
};

/** Why a search did not use the full-text index (it then scans line by line; results are the same). */
export type NoteSearchFallback = "short_query" | "history" | "index_missing" | "index_stale" | "index_unavailable";

export type NoteSearchResult = {
  readonly query: string;
  /** `index`: full-text index (>= 3 characters, fresh index); `scan`: line-by-line scan. */
  readonly mode: "index" | "scan";
  readonly fallback: NoteSearchFallback | null;
  readonly includeArchived: boolean;
  readonly knownAt: Instant | null;
  readonly hits: readonly NoteSearchHit[];
  readonly truncated: boolean;
};

export type NotesSearchIndexOptions = {
  readonly notesDir: string;
  /** Ledger connection used to read `note_revision` (a read-only reader is enough). */
  readonly ledgerDb: DatabaseSync;
};

const INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS indexed_note (
  note_path TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL,
  file_mtime_ms REAL NOT NULL,
  file_size INTEGER NOT NULL
) WITHOUT ROWID;
CREATE VIRTUAL TABLE IF NOT EXISTS note_line USING fts5(
  note_path UNINDEXED,
  revision UNINDEXED,
  line_no UNINDEXED,
  text,
  tokenize = 'trigram'
);
`;

function validateQuery(query: unknown): string {
  if (typeof query !== "string") throw new CognitionError("INVALID_QUERY", "请输入要搜索的文字");
  const trimmed = query.trim().normalize("NFC");
  if (trimmed.length === 0 || trimmed.includes("\u0000")) throw new CognitionError("INVALID_QUERY", "请输入要搜索的文字");
  if ([...trimmed].length > MAX_QUERY_CHARS) throw new CognitionError("INVALID_QUERY", "搜索的文字太长了");
  return trimmed;
}

function validateLimit(limit: unknown): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1) {
    throw new CognitionError("INVALID_QUERY", "结果数量不正确");
  }
  return Math.min(limit, MAX_LIMIT);
}

/** Per-code-point simple lowercase folding, matching SQLite FTS5 trigram (e.g. final Greek Σ -> σ, not ς). */
function foldSimpleLower(text: string): string {
  let out = "";
  for (const ch of text) out += ch.toLowerCase();
  return out;
}

function snippetOf(text: string, query: string): string {
  const chars = [...text];
  if (chars.length <= SNIPPET_CHARS) return text;
  const at = foldSimpleLower(text).indexOf(foldSimpleLower(query));
  const startChar = at < 0 ? 0 : Math.max(0, [...text.slice(0, at)].length - Math.floor(SNIPPET_CHARS / 3));
  const piece = chars.slice(startChar, startChar + SNIPPET_CHARS).join("");
  return `${startChar > 0 ? "…" : ""}${piece}${startChar + SNIPPET_CHARS < chars.length ? "…" : ""}`;
}

function makeHit(notePath: string, revision: number, line: number, text: string, query: string): NoteSearchHit {
  return {
    notePath,
    instrument: instrumentFromPath(notePath),
    archived: isArchivedPath(notePath),
    revision,
    line,
    snippet: snippetOf(text, query),
    noteUri: noteUri(notePath, revision, line),
  };
}

function scanContent(
  notePath: string,
  revision: number,
  content: string,
  query: string,
  out: NoteSearchHit[],
  limit: number,
): boolean {
  const needle = foldSimpleLower(query);
  const lines = splitLines(content);
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i] ?? "";
    if (foldSimpleLower(text).includes(needle)) {
      if (out.length >= limit) return true;
      out.push(makeHit(notePath, revision, i + 1, text, query));
    }
  }
  return false;
}

type FileStamp = { readonly mtimeMs: number; readonly size: number };

function stampOf(notesDir: string, notePath: string): FileStamp | null {
  try {
    const st = statSync(resolveNoteFile(notesDir, notePath));
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

function isInsideDir(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

function defaultIndexPath(notesDir: string): string {
  return join(resolve(notesDir), INDEX_DIR_NAME, SEARCH_INDEX_FILE_NAME);
}

const INDEX_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "ascii");

/**
 * Proves the index folder, file and any existing SQLite sidecars are real (no symlinks) and resolve inside
 * `<notesDir>/.index/`. Returns false if the folder or main index file does not exist yet.
 */
function checkIndexLocation(notesDir: string, indexPath: string): boolean {
  const indexDir = dirname(indexPath);
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(indexDir);
  } catch {
    return false;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new CognitionError("PATH_ESCAPE", "搜索索引的位置不正确");
  }
  const realIndexDir = realpathSync(indexDir);
  if (realIndexDir !== join(realpathSync(resolve(notesDir)), INDEX_DIR_NAME)) {
    throw new CognitionError("PATH_ESCAPE", "搜索索引的位置不正确");
  }
  for (const suffix of INDEX_SIDECAR_SUFFIXES) {
    const sidecar = `${indexPath}${suffix}`;
    let sideStat: ReturnType<typeof lstatSync>;
    try {
      sideStat = lstatSync(sidecar);
    } catch {
      continue;
    }
    if (sideStat.isSymbolicLink() || !sideStat.isFile() || !isInsideDir(realIndexDir, realpathSync(sidecar))) {
      throw new CognitionError("PATH_ESCAPE", "搜索索引的位置不正确");
    }
  }
  let fileStat: ReturnType<typeof lstatSync>;
  try {
    fileStat = lstatSync(indexPath);
  } catch {
    return false;
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile() || !isInsideDir(realIndexDir, realpathSync(indexPath))) {
    throw new CognitionError("PATH_ESCAPE", "搜索索引的位置不正确");
  }
  return true;
}

/**
 * Checks that opening `indexPath` read-only will not create any SQLite sidecar files (`-wal`/`-shm`/`-journal`):
 * rejects WAL-header databases (bytes 18/19 == 2) and rejects databases with leftover sidecars.
 */
function isSafeZeroWriteSqlite(indexPath: string): boolean {
  for (const suffix of INDEX_SIDECAR_SUFFIXES) {
    if (existsSync(`${indexPath}${suffix}`)) return false;
  }
  let fd: number | null = null;
  try {
    fd = openSync(indexPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return false;
    const header = Buffer.alloc(20);
    const bytes = readSync(fd, header, 0, 20, 0);
    if (bytes < 20) return false;
    if (!header.subarray(0, 16).equals(SQLITE_MAGIC)) return false;
    if (header[18] === 2 || header[19] === 2) return false;
    return true;
  } catch {
    return false;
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

type IndexedRow = {
  note_path: string;
  revision: number;
  content_sha256: string;
  file_mtime_ms: number;
  file_size: number;
};

/**
 * Read side of the rebuildable full-text index over the user's notes (04b §4), used by the AI tool `notes_search`.
 *
 * It never writes: no folder or file is created, nothing is refreshed. It opens an existing index read-only, checks
 * that it is fresh (same notes, revisions, content hashes and file stamps as right now) and only then uses it.
 * If the index is missing, outdated, damaged, locked by a writer, or the folder is read-only, it falls back to an
 * exact line-by-line scan of the saved revisions, which gives the same results. Keeping the index up to date is the
 * host's job (`NotesSearchIndexWriter`, called by `NoteStore` after saves and at startup).
 */
export class NotesSearchIndex {
  readonly notesDir: string;
  readonly indexPath: string;
  private readonly ledgerDb: DatabaseSync;

  constructor(options: NotesSearchIndexOptions) {
    this.notesDir = options.notesDir;
    this.ledgerDb = options.ledgerDb;
    this.indexPath = defaultIndexPath(options.notesDir);
  }

  private liveNotes(): LiveNote[] {
    return collectLiveNotes(this.ledgerDb, this.notesDir);
  }

  /** Runs the indexed query if the index is usable and fresh; otherwise returns the reason it is not. */
  private tryIndexed(
    q: string,
    live: readonly LiveNote[],
    includeArchived: boolean,
    limit: number,
  ): { readonly hits: NoteSearchHit[]; readonly truncated: boolean } | NoteSearchFallback {
    let exists: boolean;
    try {
      exists = checkIndexLocation(this.notesDir, this.indexPath);
    } catch {
      return "index_unavailable";
    }
    if (!exists) return "index_missing";
    if (!isSafeZeroWriteSqlite(this.indexPath)) return "index_unavailable";
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.indexPath, { readOnly: true });
      db.exec("PRAGMA query_only = ON;");
      const version = db.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get() as
        | { value: string }
        | undefined;
      if (!version || version.value !== INDEX_SCHEMA_VERSION) return "index_stale";
      const indexed = db
        .prepare("SELECT note_path, revision, content_sha256, file_mtime_ms, file_size FROM indexed_note")
        .all() as unknown as IndexedRow[];
      if (indexed.length !== live.length) return "index_stale";
      const byPath = new Map(indexed.map((row) => [row.note_path, row]));
      for (const note of live) {
        const row = byPath.get(note.notePath);
        const stamp = stampOf(this.notesDir, note.notePath);
        if (
          !row ||
          !stamp ||
          Number(row.revision) !== note.revision.revision ||
          row.content_sha256 !== note.revision.contentSha256 ||
          Number(row.file_mtime_ms) !== stamp.mtimeMs ||
          Number(row.file_size) !== stamp.size
        ) {
          return "index_stale";
        }
      }
      const phrase = `"${q.replaceAll('"', '""')}"`;
      const rows = db
        .prepare(
          `SELECT note_path, revision, line_no, text FROM note_line
           WHERE note_line MATCH ? AND (? = 1 OR note_path NOT LIKE 'archive/%')
           ORDER BY note_path ASC, line_no ASC
           LIMIT ?`,
        )
        .all(phrase, includeArchived ? 1 : 0, limit + 1) as Array<{
        note_path: string;
        revision: number;
        line_no: number;
        text: string;
      }>;
      const hits: NoteSearchHit[] = [];
      let truncated = false;
      for (const row of rows) {
        if (hits.length >= limit) {
          truncated = true;
          break;
        }
        hits.push(makeHit(row.note_path, Number(row.revision), Number(row.line_no), row.text, q));
      }
      return { hits, truncated };
    } catch {
      // Damaged file, a writer holding the lock, a leftover journal we may not roll back, ...: scan instead.
      return "index_unavailable";
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  search(query: string, options: NoteSearchOptions = {}): NoteSearchResult {
    const q = validateQuery(query);
    const limit = validateLimit(options.limit);
    const includeArchived = options.includeArchived === true;
    let knownAt: Instant | null = null;
    if (options.knownAt !== undefined && options.knownAt !== null) {
      const parsed = parseInstant(options.knownAt);
      if (!parsed.ok) throw new CognitionError("INVALID_DATE", "时间不正确");
      knownAt = parsed.value;
    }
    const hits: NoteSearchHit[] = [];
    let truncated = false;

    if (knownAt !== null) {
      // History: scan each note as it was known at that instant (reproducible reports).
      for (const rawPath of readNoteRevisionPaths(this.ledgerDb)) {
        let notePath: string;
        try {
          notePath = normalizeNotePath(rawPath);
        } catch {
          continue;
        }
        if (!includeArchived && isArchivedPath(notePath)) continue;
        const rev = readNoteRevisionAt(this.ledgerDb, notePath, knownAt);
        if (!rev || isNoteTombstone(rev)) continue;
        if (scanContent(notePath, rev.revision, rev.content, q, hits, limit)) {
          truncated = true;
          break;
        }
      }
      return { query: q, mode: "scan", fallback: "history", includeArchived, knownAt, hits, truncated };
    }

    const live = this.liveNotes();
    let fallback: NoteSearchFallback = "short_query";
    if ([...q].length >= MIN_TRIGRAM_CHARS) {
      const indexed = this.tryIndexed(q, live, includeArchived, limit);
      if (typeof indexed !== "string") {
        return { query: q, mode: "index", fallback: null, includeArchived, knownAt, ...indexed };
      }
      fallback = indexed;
    }
    for (const note of live) {
      if (!includeArchived && isArchivedPath(note.notePath)) continue;
      if (scanContent(note.notePath, note.revision.revision, note.revision.content, q, hits, limit)) {
        truncated = true;
        break;
      }
    }
    return { query: q, mode: "scan", fallback, includeArchived, knownAt, hits, truncated };
  }

  /** Kept for callers that manage lifetimes; the read side holds no open handle between searches. */
  close(): void {}
}

/**
 * Host-side maintenance of the search index (the only code that writes `<notesDir>/.index/`). It refuses to follow
 * symlinks for the folder or the file, so the index can never be written outside `notes/.index/`.
 */
export class NotesSearchIndexWriter {
  readonly notesDir: string;
  readonly indexPath: string;
  private readonly ledgerDb: DatabaseSync;

  constructor(options: NotesSearchIndexOptions) {
    this.notesDir = options.notesDir;
    this.ledgerDb = options.ledgerDb;
    this.indexPath = defaultIndexPath(options.notesDir);
  }

  private removeIndexFiles(): void {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const file = `${this.indexPath}${suffix}`;
      try {
        // unlink never follows a symlink: a planted link is removed, its target is untouched.
        if (lstatSync(file)) unlinkSync(file);
      } catch {
        // missing
      }
    }
  }

  private prepareLocation(): void {
    const indexDir = dirname(this.indexPath);
    try {
      const st = lstatSync(indexDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        // Never write through a planted link or a stray file: drop it (not its target) and recreate a real folder.
        unlinkSync(indexDir);
      }
    } catch {
      // missing
    }
    mkdirSync(indexDir, { recursive: true, mode: 0o700 });
    for (const suffix of ["", ...INDEX_SIDECAR_SUFFIXES]) {
      const candidate = `${this.indexPath}${suffix}`;
      try {
        const st = lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isFile()) {
          unlinkSync(candidate);
        }
      } catch {
        // missing
      }
    }
    checkIndexLocation(this.notesDir, this.indexPath);
  }

  private openFresh(): DatabaseSync {
    this.removeIndexFiles();
    const db = new DatabaseSync(this.indexPath);
    chmodSync(this.indexPath, 0o600);
    db.exec("PRAGMA journal_mode = DELETE;");
    db.exec(INDEX_SCHEMA_SQL);
    db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('schema_version', ?)").run(INDEX_SCHEMA_VERSION);
    return db;
  }

  /** Opens the index for writing; a damaged or outdated index is thrown away and rebuilt. */
  private open(): DatabaseSync {
    this.prepareLocation();
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.indexPath);
      const check = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
      if (!check || Object.values(check)[0] !== "ok") throw new Error("index damaged");
      const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'index_meta'").get();
      const version = hasMeta
        ? (db.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get() as { value: string } | undefined)
        : undefined;
      if (!version || version.value !== INDEX_SCHEMA_VERSION) throw new Error("index outdated");
      db.exec("PRAGMA journal_mode = DELETE;");
      return db;
    } catch {
      try {
        db?.close();
      } catch {
        // ignore
      }
      return this.openFresh();
    }
  }

  /** Deletes the index and rebuilds it from the notes. Returns the number of indexed notes. */
  rebuild(): number {
    this.prepareLocation();
    this.openFresh().close();
    return this.refresh().indexedNotes;
  }

  /** Brings the index in line with the notes on disk (only changed notes are re-indexed). */
  refresh(): { readonly indexedNotes: number; readonly reindexed: number; readonly removed: number } {
    const db = this.open();
    try {
      const live = collectLiveNotes(this.ledgerDb, this.notesDir);
      const wanted = new Map(live.map((n) => [n.notePath, { rev: n.revision, stamp: stampOf(this.notesDir, n.notePath) }]));
      const existing = db
        .prepare("SELECT note_path, revision, content_sha256, file_mtime_ms, file_size FROM indexed_note")
        .all() as unknown as IndexedRow[];
      let reindexed = 0;
      let removed = 0;
      db.exec("BEGIN IMMEDIATE;");
      try {
        const delLines = db.prepare("DELETE FROM note_line WHERE note_path = ?");
        const delNote = db.prepare("DELETE FROM indexed_note WHERE note_path = ?");
        const insLine = db.prepare("INSERT INTO note_line (note_path, revision, line_no, text) VALUES (?, ?, ?, ?)");
        const insNote = db.prepare(
          "INSERT INTO indexed_note (note_path, revision, content_sha256, file_mtime_ms, file_size) VALUES (?, ?, ?, ?, ?)",
        );
        const kept = new Set<string>();
        for (const row of existing) {
          const want = wanted.get(row.note_path);
          const same =
            want?.stamp &&
            Number(row.revision) === want.rev.revision &&
            row.content_sha256 === want.rev.contentSha256 &&
            Number(row.file_mtime_ms) === want.stamp.mtimeMs &&
            Number(row.file_size) === want.stamp.size;
          if (same) {
            kept.add(row.note_path);
            continue;
          }
          delLines.run(row.note_path);
          delNote.run(row.note_path);
          if (!want) removed += 1;
        }
        for (const [notePath, { rev, stamp }] of wanted) {
          if (kept.has(notePath) || !stamp) continue;
          const lines = splitLines(rev.content);
          for (let i = 0; i < lines.length; i += 1) {
            const text = lines[i] ?? "";
            if (text.trim().length === 0) continue;
            insLine.run(notePath, rev.revision, i + 1, text);
          }
          insNote.run(notePath, rev.revision, rev.contentSha256, stamp.mtimeMs, stamp.size);
          reindexed += 1;
        }
        db.exec("COMMIT;");
      } catch (error) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // ignore
        }
        throw error;
      }
      return { indexedNotes: wanted.size, reindexed, removed };
    } finally {
      db.close();
    }
  }
}
