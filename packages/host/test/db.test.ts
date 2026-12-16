import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openReader, openWriter, pragma } from "../src/db.js";

const tempDirs: string[] = [];

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-db-test-"));
  tempDirs.push(dir);
  return { dir, dbPath: join(dir, "ledger.db") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SQLite ledger connection (node:sqlite)", () => {
  it("enables WAL, foreign keys, recursive_triggers, and secure_delete on openWriter", () => {
    const { dbPath } = createTempDbPath();
    const db = openWriter(dbPath);
    try {
      expect(pragma(db, "journal_mode")).toBe("wal");
      expect(pragma(db, "foreign_keys")).toBe(1);
      expect(pragma(db, "recursive_triggers")).toBe(1);
      expect(pragma(db, "secure_delete")).toBe(1);
    } finally {
      db.close();
    }
  });

  it("blocks INSERT OR REPLACE via BEFORE DELETE trigger when recursive_triggers is ON", () => {
    const { dbPath } = createTempDbPath();
    const db = openWriter(dbPath);
    try {
      db.exec(`
        CREATE TABLE append_only (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TRIGGER append_only_no_delete
          BEFORE DELETE ON append_only
        BEGIN
          SELECT RAISE(ABORT, 'append-only: delete forbidden');
        END;
        INSERT INTO append_only (id, payload) VALUES (1, 'v1');
      `);
      expect(() => db.exec("INSERT OR REPLACE INTO append_only (id, payload) VALUES (1, 'v2');")).toThrow(
        /append-only: delete forbidden/,
      );
      const row = db.prepare("SELECT payload FROM append_only WHERE id = 1").get() as { payload: string };
      expect(row.payload).toBe("v1");
    } finally {
      db.close();
    }
  });

  it("zeroes deleted payload bytes on disk when secure_delete is ON", () => {
    const { dbPath } = createTempDbPath();
    const db = openWriter(dbPath);
    const canary = "CHAOSLAND_SECURE_DELETE_CANARY_847291";
    try {
      db.exec("CREATE TABLE secrets (id INTEGER PRIMARY KEY, body TEXT NOT NULL);");
      db.prepare("INSERT INTO secrets (id, body) VALUES (1, ?)").run(canary);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      expect(readFileSync(dbPath).includes(Buffer.from(canary))).toBe(true);

      db.exec("DELETE FROM secrets WHERE id = 1;");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      expect(readFileSync(dbPath).includes(Buffer.from(canary))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("allows concurrent read-only access and rejects writes in both openReader and a second process", () => {
    const { dbPath } = createTempDbPath();
    const writer = openWriter(dbPath);
    const reader = openReader(dbPath);
    try {
      writer.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);");
      writer.prepare("INSERT INTO items (id, name) VALUES (1, ?)").run("sample-holding");

      expect(pragma(reader, "query_only")).toBe(1);
      expect(reader.prepare("SELECT id, name FROM items").all()).toEqual([{ id: 1, name: "sample-holding" }]);
      expect(() => reader.exec("INSERT INTO items (id, name) VALUES (2, 'blocked')")).toThrow(/readonly|query_only/i);
      expect(() => reader.exec("UPDATE items SET name = 'blocked' WHERE id = 1")).toThrow(/readonly|query_only/i);
      expect(() => reader.exec("DELETE FROM items WHERE id = 1")).toThrow(/readonly|query_only/i);
      expect(() => reader.exec("CREATE TABLE rogue (id INTEGER)")).toThrow(/readonly|query_only/i);

      const childScript = `
        import { DatabaseSync } from "node:sqlite";
        import { pathToFileURL } from "node:url";
        const url = pathToFileURL(process.argv[1]);
        url.searchParams.set("mode", "ro");
        const db = new DatabaseSync(url.href, { readOnly: true });
        db.exec("PRAGMA query_only = ON;");
        const queryOnly = Object.values(db.prepare("PRAGMA query_only").get())[0];
        const rows = db.prepare("SELECT id, name FROM items").all().map((row) => ({ ...row }));
        let writeError = null;
        try {
          db.exec("INSERT INTO items (id, name) VALUES (3, 'cross-process-write')");
        } catch (error) {
          writeError = { code: error.code, errcode: error.errcode, message: error.message };
        }
        db.close();
        process.stdout.write(JSON.stringify({ queryOnly, rows, writeError }));
      `;
      const output = execFileSync(process.execPath, ["--input-type=module", "-e", childScript, dbPath], {
        encoding: "utf8",
      });
      const parsed = JSON.parse(output) as {
        queryOnly: number;
        rows: Array<{ id: number; name: string }>;
        writeError: { code: string; errcode: number; message: string } | null;
      };
      expect(parsed.queryOnly).toBe(1);
      expect(parsed.rows).toEqual([{ id: 1, name: "sample-holding" }]);
      expect(parsed.writeError).toMatchObject({
        code: "ERR_SQLITE_ERROR",
        errcode: 8,
      });
    } finally {
      reader.close();
      writer.close();
    }
  });

  it("supports FTS5 with trigram tokenizer for CJK and Latin substring queries", () => {
    const { dbPath } = createTempDbPath();
    const db = openWriter(dbPath);
    try {
      db.exec("CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize='trigram');");
      const insert = db.prepare("INSERT INTO notes_fts (title, body) VALUES (?, ?)");
      insert.run("半导体观察", "先进制程与自由现金流持续改善");
      insert.run("Apple Thesis", "Services margin expansion supports valuation");

      const zhHits = db
        .prepare("SELECT title FROM notes_fts WHERE notes_fts MATCH ?")
        .all('"现金流"')
        .map((row) => (row as { title: string }).title);
      const enHits = db
        .prepare("SELECT title FROM notes_fts WHERE notes_fts MATCH ?")
        .all('"arg"')
        .map((row) => (row as { title: string }).title);

      expect(zhHits).toEqual(["半导体观察"]);
      expect(enHits).toEqual(["Apple Thesis"]);
    } finally {
      db.close();
    }
  });

  it("supports online backup via both VACUUM INTO and node:sqlite backup()", async () => {
    const { dir, dbPath } = createTempDbPath();
    const vacuumBackupPath = join(dir, "backup-vacuum.db");
    const apiBackupPath = join(dir, "backup-api.db");
    const db = openWriter(dbPath);
    try {
      db.exec("CREATE TABLE ledger_rows (id INTEGER PRIMARY KEY, label TEXT NOT NULL, amount TEXT NOT NULL);");
      const insert = db.prepare("INSERT INTO ledger_rows (id, label, amount) VALUES (?, ?, ?)");
      insert.run(1, "USD cash", "1000.00");
      insert.run(2, "Sample Equity", "2500.50");

      const escapedPath = vacuumBackupPath.replaceAll("'", "''");
      db.exec(`VACUUM INTO '${escapedPath}';`);
      const pagesCopied = await backup(db, apiBackupPath);
      expect(pagesCopied).toBeGreaterThan(0);

      for (const candidatePath of [vacuumBackupPath, apiBackupPath]) {
        const verified = new DatabaseSync(candidatePath, { readOnly: true });
        try {
          expect(verified.prepare("SELECT id, label, amount FROM ledger_rows ORDER BY id").all()).toEqual([
            { id: 1, label: "USD cash", amount: "1000.00" },
            { id: 2, label: "Sample Equity", amount: "2500.50" },
          ]);
        } finally {
          verified.close();
        }
      }
    } finally {
      db.close();
    }
  });
});
