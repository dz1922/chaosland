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

  it("allows concurrent read-only access and enforces both query_only and mode=ro/readOnly layers across processes", () => {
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
        import { openReader, pragma } from "@chaosland/host/db";

        const dbPath = process.argv[1];
        const reader = openReader(dbPath);
        const queryOnly = pragma(reader, "query_only");
        const rows = reader.prepare("SELECT id, name FROM items").all().map((row) => ({ ...row }));

        let layer1WriteError = null;
        try {
          reader.exec("INSERT INTO items (id, name) VALUES (3, 'cross-process-write')");
        } catch (error) {
          layer1WriteError = { code: error.code, errcode: error.errcode, message: error.message };
        }

        // Layer 2a: even if PRAGMA query_only is turned OFF on openReader, mode=ro + readOnly still blocks writes.
        reader.exec("PRAGMA query_only = OFF;");
        const queryOnlyAfterOff = pragma(reader, "query_only");
        let layer2AfterQueryOnlyOffError = null;
        try {
          reader.exec("INSERT INTO items (id, name) VALUES (4, 'after-query-only-off')");
        } catch (error) {
          layer2AfterQueryOnlyOffError = { code: error.code, errcode: error.errcode, message: error.message };
        }
        reader.close();

        // Layer 2b: standalone probe with mode=ro + readOnly: true and without PRAGMA query_only.
        const roUrl = pathToFileURL(dbPath);
        roUrl.searchParams.set("mode", "ro");
        const rawRo = new DatabaseSync(roUrl.href, { readOnly: true });
        const rawQueryOnly = Object.values(rawRo.prepare("PRAGMA query_only").get())[0];
        let layer2RawRoError = null;
        try {
          rawRo.exec("INSERT INTO items (id, name) VALUES (5, 'raw-ro-write')");
        } catch (error) {
          layer2RawRoError = { code: error.code, errcode: error.errcode, message: error.message };
        }
        rawRo.close();

        process.stdout.write(
          JSON.stringify({
            queryOnly,
            rows,
            layer1WriteError,
            queryOnlyAfterOff,
            layer2AfterQueryOnlyOffError,
            rawQueryOnly,
            layer2RawRoError,
          }),
        );
      `;
      const output = execFileSync(process.execPath, ["--conditions=source", "--input-type=module", "-e", childScript, dbPath], {
        cwd: join(import.meta.dirname, ".."),
        encoding: "utf8",
      });
      const parsed = JSON.parse(output) as {
        queryOnly: number;
        rows: Array<{ id: number; name: string }>;
        layer1WriteError: { code: string; errcode: number; message: string } | null;
        queryOnlyAfterOff: number;
        layer2AfterQueryOnlyOffError: { code: string; errcode: number; message: string } | null;
        rawQueryOnly: number;
        layer2RawRoError: { code: string; errcode: number; message: string } | null;
      };
      expect(parsed.queryOnly).toBe(1);
      expect(parsed.rows).toEqual([{ id: 1, name: "sample-holding" }]);
      expect(parsed.layer1WriteError).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 8 });
      expect(parsed.queryOnlyAfterOff).toBe(0);
      expect(parsed.layer2AfterQueryOnlyOffError).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 8 });
      expect(parsed.rawQueryOnly).toBe(0);
      expect(parsed.layer2RawRoError).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 8 });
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
