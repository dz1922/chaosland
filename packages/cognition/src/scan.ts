import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type NoteRevisionRecord, readLatestNoteRevision } from "@chaosland/ledger";
import { normalizeNotePath } from "./paths.js";

/** Managed note paths currently on disk (sorted). Hidden entries, symlinks and files outside the 04b §1 layout are skipped. */
export function listNoteFilesOnDisk(notesDir: string): string[] {
  const out: string[] = [];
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
      if (entry.isDirectory()) {
        walk(join(dir, name), relPath);
      } else if (entry.isFile()) {
        try {
          out.push(normalizeNotePath(relPath));
        } catch {
          // outside the managed layout
        }
      }
    }
  };
  walk(notesDir, "");
  return out.sort();
}

export type LiveNote = { readonly notePath: string; readonly revision: NoteRevisionRecord };

/**
 * Notes that currently exist on disk, each paired with its latest saved revision (the citable version).
 * Files that have no history yet are skipped until the host's startup check records them.
 */
export function collectLiveNotes(db: DatabaseSync, notesDir: string): LiveNote[] {
  const out: LiveNote[] = [];
  for (const notePath of listNoteFilesOnDisk(notesDir)) {
    const latest = readLatestNoteRevision(db, notePath);
    if (!latest || latest.content.length === 0) continue;
    out.push({ notePath, revision: latest });
  }
  return out;
}
