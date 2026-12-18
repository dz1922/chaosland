import { CognitionError } from "./errors.js";
import { normalizeNotePath } from "./paths.js";

export type NoteRef = {
  readonly notePath: string;
  readonly revision: number;
  readonly line: number | null;
};

const NOTE_URI = /^note:\/\/(.+)@([1-9]\d*)(?:#L([1-9]\d*))?$/;

/** Clickable citation back to one line of one saved revision, e.g. `note://theses/NVDA.md@3#L12` (04b §2). */
export function noteUri(notePath: string, revision: number, line?: number | null): string {
  const path = normalizeNotePath(notePath);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new CognitionError("REVISION_NOT_FOUND", "找不到这个历史版本");
  }
  if (line === undefined || line === null) return `note://${path}@${revision}`;
  if (!Number.isSafeInteger(line) || line < 1) {
    throw new CognitionError("INVALID_NOTE_PATH", "行号不正确");
  }
  return `note://${path}@${revision}#L${line}`;
}

export function parseNoteUri(uri: string): NoteRef {
  const match = typeof uri === "string" ? NOTE_URI.exec(uri) : null;
  if (!match) throw new CognitionError("INVALID_NOTE_PATH", "引用格式不正确");
  const notePath = normalizeNotePath(match[1]);
  const revision = Number(match[2]);
  const line = match[3] !== undefined ? Number(match[3]) : null;
  if (!Number.isSafeInteger(revision) || (line !== null && !Number.isSafeInteger(line))) {
    throw new CognitionError("INVALID_NOTE_PATH", "引用格式不正确");
  }
  return { notePath, revision, line };
}
