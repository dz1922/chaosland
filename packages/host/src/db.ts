import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/** The only way the host opens its writable ledger connection. See docs/decisions/0001-sqlite-library.md. */
export function openWriter(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA recursive_triggers = ON;
    PRAGMA secure_delete = ON;
  `);
  return db;
}

/** Read-only connection for every process other than the host. */
export function openReader(path: string): DatabaseSync {
  const url = pathToFileURL(path);
  url.searchParams.set("mode", "ro");
  const db = new DatabaseSync(url.href, { readOnly: true });
  db.exec("PRAGMA query_only = ON;");
  return db;
}

export function pragma(db: DatabaseSync, name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get();
  return row ? Object.values(row)[0] : undefined;
}
