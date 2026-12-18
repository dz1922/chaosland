import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { type Instant, parseInstant } from "@chaosland/kernel";
import { LedgerValidationError } from "./errors.js";
import type { NoteRevisionMeta, NoteRevisionRecord, NoteRevisionSource } from "./types.js";

/**
 * Read helpers for the append-only `note_revision` table (migration v3, 04 §8-Q).
 * They work on any connection (host writer or read-only reader) and never write.
 */

export const NOTE_REVISION_SOURCES: readonly NoteRevisionSource[] = ["user", "proposal_accepted", "external_edit", "migration"];

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what we reject
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Mirrors the SQL `notePathCheck` so callers get a typed error before touching SQLite. */
export function isCanonicalNotePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length < 4 || value.length > 512) return false;
  if (CONTROL_CHARS.test(value) || value.includes("\\")) return false;
  if (value.startsWith("/") || value.endsWith("/") || value.includes("//")) return false;
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment.startsWith(".")) return false;
  }
  const last = segments[segments.length - 1] ?? "";
  return last.length > 3 && last.endsWith(".md");
}

export function assertNotePath(value: unknown, field = "note_revision.notePath"): string {
  if (!isCanonicalNotePath(value)) {
    throw new LedgerValidationError(
      `${field} must be a canonical relative note path ending in .md (no leading '/', no '.'/'..' segments, no backslash/NUL)`,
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
  };
}

function toRecord(row: NoteRevisionRow): NoteRevisionRecord {
  return { ...toMeta(row), content: row.content ?? "" };
}

const FULL_COLUMNS = "id, note_path, revision, recorded_at, source, content_sha256, content, summary";
const META_COLUMNS = "id, note_path, revision, recorded_at, source, content_sha256, summary";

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

/** Bitemporal read: the newest revision whose `recorded_at <= knownAt` (inclusive). */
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
