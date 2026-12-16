import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { openReader, openWriter, pragma } from "@chaosland/host/db";

const [role, dbPath] = process.argv.slice(2);

function toPlainRows(rows) {
  return rows.map((row) => ({ ...row }));
}

function captureWriteError(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return {
      code: error?.code ?? null,
      errcode: error?.errcode ?? null,
      message: error?.message ?? String(error),
    };
  }
}

async function runWriter() {
  const db = openWriter(dbPath);
  const sqliteVersion = String(db.prepare("SELECT sqlite_version() AS v").get()?.v);
  const journalMode = String(pragma(db, "journal_mode"));
  const recursiveTriggers = Number(pragma(db, "recursive_triggers"));
  const secureDelete = Number(pragma(db, "secure_delete"));

  // Requirement 1 & 2 seed data + Requirement 3a recursive_triggers blocking INSERT OR REPLACE.
  db.exec(`
    CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO items (id, name) VALUES (1, 'alpha');

    CREATE TABLE append_only (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TRIGGER append_only_no_delete
      BEFORE DELETE ON append_only
    BEGIN
      SELECT RAISE(ABORT, 'no-delete');
    END;
    INSERT INTO append_only (id, payload) VALUES (1, 'v1');
  `);

  let replaceBlocked = null;
  try {
    db.exec("INSERT OR REPLACE INTO append_only (id, payload) VALUES (1, 'v2');");
  } catch (error) {
    replaceBlocked = error?.message ?? String(error);
  }

  // Requirement 3b: secure_delete zeroes deleted bytes in the main .db file after wal_checkpoint(TRUNCATE).
  const canary = "CHAOSLAND_ELECTRON_PROBE_CANARY_918273";
  db.exec("CREATE TABLE secrets (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");
  db.prepare("INSERT INTO secrets (id, body) VALUES (1, ?)").run(canary);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const hadCanaryBeforeDelete = readFileSync(dbPath).includes(Buffer.from(canary));
  db.exec("DELETE FROM secrets WHERE id = 1;");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const hasCanaryAfterDelete = readFileSync(dbPath).includes(Buffer.from(canary));

  // Requirement 4: FTS5 trigram substring queries (CJK + Latin).
  db.exec("CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize='trigram');");
  const insertNote = db.prepare("INSERT INTO notes_fts (title, body) VALUES (?, ?)");
  insertNote.run("半导体观察", "自由现金流改善");
  insertNote.run("Apple", "Services margin expansion");
  const ftsZh = db
    .prepare("SELECT title FROM notes_fts WHERE notes_fts MATCH ?")
    .all('"现金流"')
    .map((row) => row.title);
  const ftsEn = db
    .prepare("SELECT title FROM notes_fts WHERE notes_fts MATCH ?")
    .all('"arg"')
    .map((row) => row.title);

  // Requirement 5: Online backup via both VACUUM INTO and node:sqlite backup().
  const dir = dirname(dbPath);
  const vacuumPath = join(dir, "backup-vacuum.db");
  const apiBackupPath = join(dir, "backup-api.db");
  db.exec(`VACUUM INTO '${vacuumPath.replaceAll("'", "''")}';`);
  const backupPages = await backup(db, apiBackupPath);

  const readBackupRows = (path) => {
    const copy = new DatabaseSync(path, { readOnly: true });
    try {
      return toPlainRows(copy.prepare("SELECT id, name FROM items ORDER BY id").all());
    } finally {
      copy.close();
    }
  };

  const payload = {
    pid: process.pid,
    node: process.version,
    sqliteVersion,
    journalMode,
    recursiveTriggers,
    replaceBlocked,
    secureDelete,
    canaryCleared: hadCanaryBeforeDelete && !hasCanaryAfterDelete,
    ftsZh,
    ftsEn,
    vacuumRows: readBackupRows(vacuumPath),
    backupPages,
    backupRows: readBackupRows(apiBackupPath),
    sqliteIsBuiltin: isBuiltin("node:sqlite"),
  };

  process.parentPort.on("message", ({ data }) => {
    if (data?.type === "close") {
      db.close();
      process.exit(0);
    }
  });
  process.parentPort.postMessage({ type: "writer-ready", payload });
}

function runReader() {
  const reader = openReader(dbPath);
  const queryOnly = Number(pragma(reader, "query_only"));
  const rows = toPlainRows(reader.prepare("SELECT id, name FROM items ORDER BY id").all());

  const layer1WriteError = captureWriteError(() => {
    reader.exec("INSERT INTO items (id, name) VALUES (2, 'blocked-layer1');");
  });

  reader.exec("PRAGMA query_only = OFF;");
  const queryOnlyAfterOff = Number(pragma(reader, "query_only"));
  const layer2AfterQueryOnlyOffError = captureWriteError(() => {
    reader.exec("INSERT INTO items (id, name) VALUES (3, 'blocked-layer2');");
  });
  reader.close();

  const roUrl = pathToFileURL(dbPath);
  roUrl.searchParams.set("mode", "ro");
  const rawRo = new DatabaseSync(roUrl.href, { readOnly: true });
  const layer2RawRoError = captureWriteError(() => {
    rawRo.exec("INSERT INTO items (id, name) VALUES (4, 'blocked-raw-ro');");
  });
  rawRo.close();

  process.parentPort.postMessage({
    type: "reader-done",
    payload: {
      pid: process.pid,
      node: process.version,
      queryOnly,
      rows,
      layer1WriteError,
      queryOnlyAfterOff,
      layer2AfterQueryOnlyOffError,
      layer2RawRoError,
    },
  });
  process.exit(0);
}

try {
  if (role === "writer") {
    await runWriter();
  } else if (role === "reader") {
    runReader();
  } else {
    throw new Error(`unknown probe role: ${role}`);
  }
} catch (error) {
  process.parentPort.postMessage({
    type: "error",
    message: error instanceof Error ? error.stack || error.message : String(error),
  });
  process.exit(1);
}
