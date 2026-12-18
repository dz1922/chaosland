import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Instant, parseInstant } from "@chaosland/kernel";
import { LedgerValidationError } from "./errors.js";
import type { NoteRevisionEventKind, NoteRevisionMeta, NoteRevisionRecord, NoteRevisionSource } from "./types.js";

/**
 * Read helpers for the append-only `note_revision` table (migration v3, 04 §8-Q).
 * They work on any connection (host writer or read-only reader) and never write.
 */

export const NOTE_REVISION_SOURCES: readonly NoteRevisionSource[] = ["user", "proposal_accepted", "external_edit", "migration"];

export const NOTE_REVISION_EVENT_KINDS: readonly NoteRevisionEventKind[] = ["upsert", "deleted", "archived"];

const NOTE_PATH_CHARS = /^[A-Za-z0-9._/-]+$/;
const SEGMENT_START = /^[A-Za-z0-9]/;
const LOWER_CASE = /[a-z]/;

const TOP_LEVEL_NOTE_FILES = new Set(["principles.md", "profile.md"]);
const TOP_LEVEL_NOTE_DIRS = new Set(["theses", "archive", "journal", "reviews"]);

/**
 * Mirrors the SQL `notePathCheck` (schema.ts) exactly, so callers get a typed error before touching SQLite and the
 * file layer (`@chaosland/cognition` paths) and the ledger agree on what a note path is.
 */
export function isCanonicalNotePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 4 || value.length > 512) return false;
  if (!NOTE_PATH_CHARS.test(value)) return false;
  const segments = value.split("/");
  for (const segment of segments) {
    if (!SEGMENT_START.test(segment)) return false;
  }
  if (!/[A-Za-z0-9]\.md$/.test(value)) return false;
  const head = segments[0] ?? "";
  if (segments.length === 1) {
    return TOP_LEVEL_NOTE_FILES.has(head);
  }
  if (!TOP_LEVEL_NOTE_DIRS.has(head)) return false;
  const thesisName = (prefix: string): string | null => (value.startsWith(prefix) ? value.slice(prefix.length, -3) : null);
  for (const prefix of ["theses/", "archive/theses/"]) {
    const name = thesisName(prefix);
    if (name === null) continue;
    if (name.includes("/") || LOWER_CASE.test(name) || name.length < 1 || name.length > 32) return false;
  }
  return true;
}

export function assertNotePath(value: unknown, field = "note_revision.notePath"): string {
  if (!isCanonicalNotePath(value)) {
    throw new LedgerValidationError(
      `${field} must be a canonical relative note path ending in .md (ASCII letters/digits/'._-' segments starting with a letter or digit, no leading '/', upper-case thesis names)`,
      "INVALID_STRING",
      field,
    );
  }
  return value;
}

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

type NoteRevisionRow = {
  readonly id: number;
  readonly note_path: string;
  readonly revision: number;
  readonly recorded_at: string;
  readonly source: NoteRevisionSource;
  readonly content_sha256: string;
  readonly content?: string;
  readonly summary: string | null;
  readonly event_kind: NoteRevisionEventKind;
};

function toMeta(row: NoteRevisionRow): NoteRevisionMeta {
  return {
    id: row.id,
    notePath: row.note_path,
    revision: row.revision,
    recordedAt: row.recorded_at as Instant,
    source: row.source,
    contentSha256: row.content_sha256,
    summary: row.summary,
    eventKind: row.event_kind,
  };
}

function toRecord(row: NoteRevisionRow): NoteRevisionRecord {
  return { ...toMeta(row), content: row.content ?? "" };
}

const FULL_COLUMNS = "id, note_path, revision, recorded_at, source, content_sha256, content, summary, event_kind";
const META_COLUMNS = "id, note_path, revision, recorded_at, source, content_sha256, summary, event_kind";

function assertKnownAt(value: unknown): Instant {
  if (typeof value !== "string") {
    throw new LedgerValidationError("knownAt must be a valid Instant string", "INVALID_INSTANT", "knownAt");
  }
  const parsed = parseInstant(value);
  if (!parsed.ok) {
    throw new LedgerValidationError(`knownAt must be a valid Instant, got '${value}'`, "INVALID_INSTANT", "knownAt");
  }
  return parsed.value;
}

function assertRevisionNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new LedgerValidationError("revision must be a positive safe integer", "INVALID_ID", "revision");
  }
  return value;
}

export function readLatestNoteRevision(db: DatabaseSync, notePath: string): NoteRevisionRecord | null {
  const path = assertNotePath(notePath);
  const row = db
    .prepare(`SELECT ${FULL_COLUMNS} FROM note_revision WHERE note_path = ? ORDER BY revision DESC LIMIT 1`)
    .get(path) as NoteRevisionRow | undefined;
  return row ? toRecord(row) : null;
}

export function readNoteRevision(db: DatabaseSync, notePath: string, revision: number): NoteRevisionRecord | null {
  const path = assertNotePath(notePath);
  const rev = assertRevisionNumber(revision);
  const row = db.prepare(`SELECT ${FULL_COLUMNS} FROM note_revision WHERE note_path = ? AND revision = ?`).get(path, rev) as
    | NoteRevisionRow
    | undefined;
  return row ? toRecord(row) : null;
}

/**
 * Bitemporal read: the newest revision whose `recorded_at <= knownAt` (inclusive). Several revisions may share one
 * millisecond; the highest revision number among them wins, so a save is visible as soon as it is committed.
 */
export function readNoteRevisionAt(db: DatabaseSync, notePath: string, knownAt: Instant): NoteRevisionRecord | null {
  const path = assertNotePath(notePath);
  const at = assertKnownAt(knownAt);
  const row = db
    .prepare(`SELECT ${FULL_COLUMNS} FROM note_revision WHERE note_path = ? AND recorded_at <= ? ORDER BY revision DESC LIMIT 1`)
    .get(path, at) as NoteRevisionRow | undefined;
  return row ? toRecord(row) : null;
}

/** All revisions (metadata only) of one note, oldest first. */
export function readNoteRevisionList(db: DatabaseSync, notePath: string): NoteRevisionMeta[] {
  const path = assertNotePath(notePath);
  const rows = db
    .prepare(`SELECT ${META_COLUMNS} FROM note_revision WHERE note_path = ? ORDER BY revision ASC`)
    .all(path) as unknown as NoteRevisionRow[];
  return rows.map(toMeta);
}

/** Every note path that has at least one revision, sorted. */
export function readNoteRevisionPaths(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT DISTINCT note_path FROM note_revision ORDER BY note_path ASC").all() as Array<{
    note_path: string;
  }>;
  return rows.map((row) => row.note_path);
}

/** True when the revision says the file no longer exists at its path (deleted or moved to the archive). */
export function isNoteTombstone(rev: { readonly eventKind: NoteRevisionEventKind }): boolean {
  return rev.eventKind !== "upsert";
}
