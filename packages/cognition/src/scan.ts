import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isNoteTombstone, type NoteRevisionRecord, readLatestNoteRevision } from "@chaosland/ledger";
import { canonicalCaseOf, normalizeNotePath } from "./paths.js";

function walkFiles(notesDir: string, onFile: (relPath: string) => void): void {
  const walk = (dir: string, rel: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const name = String(entry.name);
      if (name.startsWith(".") || entry.isSymbolicLink()) continue;
      const relPath = rel === "" ? name : `${rel}/${name}`;
      if (entry.isDirectory()) walk(join(dir, name), relPath);
      else if (entry.isFile()) onFile(relPath);
    }
  };
  walk(notesDir, "");
}

/**
 * Managed note paths currently on disk (sorted). Uses the real directory entry names, so on a case-insensitive disk a
 * file named `theses/nvda.md` is NOT reported as `theses/NVDA.md` (see `listCaseVariantsOnDisk`). Hidden entries,
 * symlinks and files outside the 04b §1 layout are skipped.
 */
export function listNoteFilesOnDisk(notesDir: string): string[] {
  const out: string[] = [];
  walkFiles(notesDir, (relPath) => {
    try {
      out.push(normalizeNotePath(relPath));
    } catch {
      // outside the managed layout
    }
  });
  return out.sort();
}

export type CaseVariant = {
  /** The file as it is named on disk, e.g. `theses/nvda.md`. */
  readonly found: string;
  /** The managed name it differs from only by upper/lower case, e.g. `theses/NVDA.md`. */
  readonly expected: string;
};

/** Files whose name differs from a managed note name only by upper/lower case (renamed outside the app). Read-only. */
export function listCaseVariantsOnDisk(notesDir: string): CaseVariant[] {
  const out: CaseVariant[] = [];
  walkFiles(notesDir, (relPath) => {
    const expected = canonicalCaseOf(relPath);
    if (expected !== null) out.push({ found: relPath, expected });
  });
  return out.sort((a, b) => (a.found < b.found ? -1 : a.found > b.found ? 1 : 0));
}

export type LiveNote = { readonly notePath: string; readonly revision: NoteRevisionRecord };

/**
 * Notes that currently exist on disk, each paired with its latest saved revision (the citable version).
 * Files that have no history yet (or whose latest record says the file is gone) are skipped until the host's
 * startup check records them.
 */
export function collectLiveNotes(db: DatabaseSync, notesDir: string): LiveNote[] {
  const out: LiveNote[] = [];
  for (const notePath of listNoteFilesOnDisk(notesDir)) {
    const latest = readLatestNoteRevision(db, notePath);
    if (!latest || isNoteTombstone(latest)) continue;
    out.push({ notePath, revision: latest });
  }
  return out;
}
