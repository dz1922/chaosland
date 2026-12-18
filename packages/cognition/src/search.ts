import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Instant, parseInstant } from "@chaosland/kernel";
import { readNoteRevisionAt, readNoteRevisionPaths } from "@chaosland/ledger";
import { CognitionError } from "./errors.js";
import { INDEX_DIR_NAME, instrumentFromPath, isArchivedPath, normalizeNotePath } from "./paths.js";
import { collectLiveNotes } from "./scan.js";
import { splitLines } from "./thesis.js";
import { noteUri } from "./uri.js";

export const SEARCH_INDEX_FILE_NAME = "notes-search.sqlite";
const INDEX_SCHEMA_VERSION = "1";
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

export type NoteSearchResult = {
  readonly query: string;
  /** `index`: full-text index (>= 3 characters); `scan`: line-by-line scan (short queries or a past known-at). */
  readonly mode: "index" | "scan";
  readonly includeArchived: boolean;
  readonly knownAt: Instant | null;
  readonly hits: readonly NoteSearchHit[];
  readonly truncated: boolean;
};

export type NotesSearchIndexOptions = {
  readonly notesDir: string;
  /** Ledger connection used to read `note_revision` (a read-only reader is enough). */
  readonly ledgerDb: DatabaseSync;
  /** Defaults to `<notesDir>/.index/notes-search.sqlite`. */
  readonly indexPath?: string;
};

const INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS indexed_note (
  note_path TEXT PRIMARY KEY,
  revision INTEGER NOT NULL,
  content_sha256 TEXT NOT NULL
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

function snippetOf(text: string, query: string): string {
  const chars = [...text];
  if (chars.length <= SNIPPET_CHARS) return text;
  const at = text.toLowerCase().indexOf(query.toLowerCase());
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
  const needle = query.toLowerCase();
  const lines = splitLines(content);
  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i] ?? "";
    if (text.toLowerCase().includes(needle)) {
      if (out.length >= limit) return true;
      out.push(makeHit(notePath, revision, i + 1, text, query));
    }
  }
  return false;
}

/**
 * Rebuildable full-text index over the user's notes (04b §4): SQLite FTS5 with the trigram tokenizer (works for
 * Chinese and English substrings) in its own file, never in the ledger. Queries shorter than 3 characters fall back
 * to an exact line-by-line scan. The index can be deleted at any time and is rebuilt from the notes.
 */
export class NotesSearchIndex {
  readonly notesDir: string;
  readonly indexPath: string;
  private readonly ledgerDb: DatabaseSync;
  private db: DatabaseSync | null = null;

  constructor(options: NotesSearchIndexOptions) {
    this.notesDir = options.notesDir;
    this.ledgerDb = options.ledgerDb;
    this.indexPath = options.indexPath ?? join(options.notesDir, INDEX_DIR_NAME, SEARCH_INDEX_FILE_NAME);
  }

  private removeIndexFiles(): void {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${this.indexPath}${suffix}`, { force: true });
  }

  private openFresh(): DatabaseSync {
    mkdirSync(dirname(this.indexPath), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(this.indexPath);
    chmodSync(this.indexPath, 0o600);
    db.exec(INDEX_SCHEMA_SQL);
    db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('schema_version', ?)").run(INDEX_SCHEMA_VERSION);
    return db;
  }

  /** Opens (or recreates) the index file. A damaged or outdated index is thrown away and rebuilt. */
  private ensureOpen(): DatabaseSync {
    if (this.db) return this.db;
    let db: DatabaseSync | null = null;
    try {
      mkdirSync(dirname(this.indexPath), { recursive: true, mode: 0o700 });
      db = new DatabaseSync(this.indexPath);
      const check = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
      if (!check || Object.values(check)[0] !== "ok") throw new Error("index damaged");
      db.exec(INDEX_SCHEMA_SQL);
      const version = db.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get() as
        | { value: string }
        | undefined;
      if (version && version.value !== INDEX_SCHEMA_VERSION) throw new Error("index outdated");
      if (!version) {
        db.prepare("INSERT INTO index_meta (key, value) VALUES ('schema_version', ?)").run(INDEX_SCHEMA_VERSION);
      }
    } catch {
      try {
        db?.close();
      } catch {
        // ignore
      }
      this.removeIndexFiles();
      db = this.openFresh();
    }
    this.db = db;
    return db;
  }

  /** Deletes the index file and rebuilds it from the notes on disk. Returns the number of indexed notes. */
  rebuild(): number {
    this.close();
    this.removeIndexFiles();
    this.db = this.openFresh();
    return this.refresh().indexedNotes;
  }

  /** Brings the index in line with the notes on disk (only changed notes are re-indexed). */
  refresh(): { readonly indexedNotes: number; readonly reindexed: number; readonly removed: number } {
    const db = this.ensureOpen();
    const live = collectLiveNotes(this.ledgerDb, this.notesDir);
    const wanted = new Map(live.map((n) => [n.notePath, n.revision]));
    const existing = db.prepare("SELECT note_path, revision, content_sha256 FROM indexed_note").all() as Array<{
      note_path: string;
      revision: number;
      content_sha256: string;
    }>;
    let reindexed = 0;
    let removed = 0;
    db.exec("BEGIN IMMEDIATE;");
    try {
      const delLines = db.prepare("DELETE FROM note_line WHERE note_path = ?");
      const delNote = db.prepare("DELETE FROM indexed_note WHERE note_path = ?");
      const insLine = db.prepare("INSERT INTO note_line (note_path, revision, line_no, text) VALUES (?, ?, ?, ?)");
      const insNote = db.prepare("INSERT INTO indexed_note (note_path, revision, content_sha256) VALUES (?, ?, ?)");
      const seen = new Set<string>();
      for (const row of existing) {
        seen.add(row.note_path);
        const want = wanted.get(row.note_path);
        if (!want || want.revision !== row.revision || want.contentSha256 !== row.content_sha256) {
          delLines.run(row.note_path);
          delNote.run(row.note_path);
          if (!want) removed += 1;
          else seen.delete(row.note_path);
        }
      }
      for (const [notePath, rev] of wanted) {
        if (seen.has(notePath)) continue;
        const lines = splitLines(rev.content);
        for (let i = 0; i < lines.length; i += 1) {
          const text = lines[i] ?? "";
          if (text.trim().length === 0) continue;
          insLine.run(notePath, rev.revision, i + 1, text);
        }
        insNote.run(notePath, rev.revision, rev.contentSha256);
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
        if (!rev || rev.content.length === 0) continue;
        if (scanContent(notePath, rev.revision, rev.content, q, hits, limit)) {
          truncated = true;
          break;
        }
      }
      return { query: q, mode: "scan", includeArchived, knownAt, hits, truncated };
    }

    if ([...q].length < MIN_TRIGRAM_CHARS) {
      for (const note of collectLiveNotes(this.ledgerDb, this.notesDir)) {
        if (!includeArchived && isArchivedPath(note.notePath)) continue;
        if (scanContent(note.notePath, note.revision.revision, note.revision.content, q, hits, limit)) {
          truncated = true;
          break;
        }
      }
      return { query: q, mode: "scan", includeArchived, knownAt, hits, truncated };
    }

    this.refresh();
    const db = this.ensureOpen();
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
    for (const row of rows) {
      if (hits.length >= limit) {
        truncated = true;
        break;
      }
      hits.push(makeHit(row.note_path, Number(row.revision), Number(row.line_no), row.text, q));
    }
    return { query: q, mode: "index", includeArchived, knownAt, hits, truncated };
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }
}
