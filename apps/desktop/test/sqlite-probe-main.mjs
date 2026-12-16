import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, utilityProcess } from "electron";

// Reproducible Electron 45 dual-utilityProcess 7-item SQLite probe for ADR 0001.

const WORKER_PATH = join(import.meta.dirname, "sqlite-probe-worker.mjs");
const STEP_TIMEOUT_MS = 15_000;

function waitForMessage(proc, expectedType, label) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      proc.removeListener("message", onMessage);
      proc.removeListener("exit", onExit);
    };
    const onMessage = (message) => {
      if (message?.type === "error") {
        cleanup();
        reject(new Error(`${label} error: ${message.message}`));
        return;
      }
      if (message?.type === expectedType) {
        cleanup();
        resolve(message.payload);
      }
    };
    const onExit = (code) => {
      cleanup();
      reject(new Error(`${label} exited unexpectedly with code ${code}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`${label} timed out waiting for ${expectedType}`));
    }, STEP_TIMEOUT_MS);

    proc.on("message", onMessage);
    proc.on("exit", onExit);
  });
}

function waitForExit(proc, label) {
  return new Promise((resolve, reject) => {
    const onExit = (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(code);
      } else {
        reject(new Error(`${label} exited with non-zero code ${code}`));
      }
    };
    const timer = setTimeout(() => {
      proc.removeListener("exit", onExit);
      reject(new Error(`${label} did not exit within ${STEP_TIMEOUT_MS} ms`));
    }, STEP_TIMEOUT_MS);
    proc.once("exit", onExit);
  });
}

async function runProbe() {
  if (process.platform === "darwin") app.dock?.hide();
  const dir = mkdtempSync(join(tmpdir(), "chaosland-sqlite-probe-"));
  const dbPath = join(dir, "probe.db");
  let writer;
  let reader;

  try {
    writer = utilityProcess.fork(WORKER_PATH, ["writer", dbPath], { serviceName: "sqlite-probe-writer" });
    const writerResult = await waitForMessage(writer, "writer-ready", "sqlite-probe-writer");

    reader = utilityProcess.fork(WORKER_PATH, ["reader", dbPath], { serviceName: "sqlite-probe-reader" });
    const readerResult = await waitForMessage(reader, "reader-done", "sqlite-probe-reader");
    await waitForExit(reader, "sqlite-probe-reader");

    writer.postMessage({ type: "close" });
    await waitForExit(writer, "sqlite-probe-writer");

    // Assert all 7 ADR requirements programmatically.
    assert.equal(writerResult.journalMode, "wal", "1. WAL mode must be enabled");
    assert.equal(readerResult.queryOnly, 1, "2a. Second utilityProcess must enable PRAGMA query_only");
    assert.deepEqual(readerResult.rows, [{ id: 1, name: "alpha" }], "2b. Second utilityProcess must read writer rows");
    assert.equal(readerResult.layer1WriteError?.code, "ERR_SQLITE_ERROR", "2c. Reader must reject writes with query_only");
    assert.equal(readerResult.layer1WriteError?.errcode, 8, "2d. Reader write error code must be SQLITE_READONLY (8)");
    assert.equal(readerResult.queryOnlyAfterOff, 0, "2e. PRAGMA query_only = OFF toggle must be observed");
    assert.equal(
      readerResult.layer2AfterQueryOnlyOffError?.errcode,
      8,
      "2f. mode=ro + readOnly must block writes after query_only = OFF",
    );
    assert.equal(readerResult.layer2RawRoError?.errcode, 8, "2g. Raw mode=ro + readOnly probe must block writes");
    assert.equal(writerResult.recursiveTriggers, 1, "3a. recursive_triggers must be ON");
    assert.equal(writerResult.replaceBlocked, "no-delete", "3b. INSERT OR REPLACE must be blocked by BEFORE DELETE trigger");
    assert.equal(writerResult.secureDelete, 1, "3c. secure_delete must be ON");
    assert.equal(writerResult.canaryCleared, true, "3d. Deleted canary bytes must be zeroed after wal_checkpoint(TRUNCATE)");
    assert.deepEqual(writerResult.ftsZh, ["半导体观察"], "4a. FTS5 trigram must match CJK substring");
    assert.deepEqual(writerResult.ftsEn, ["Apple"], "4b. FTS5 trigram must match Latin substring");
    assert.deepEqual(writerResult.vacuumRows, [{ id: 1, name: "alpha" }], "5a. VACUUM INTO backup must match source rows");
    assert.ok(writerResult.backupPages > 0, "5b. node:sqlite backup() must copy pages");
    assert.deepEqual(writerResult.backupRows, [{ id: 1, name: "alpha" }], "5c. backup() copy must match source rows");
    assert.ok(
      writerResult.pid > 0 && readerResult.pid > 0 && writerResult.pid !== readerResult.pid,
      "6. Writer and reader must be distinct utilityProcesses",
    );
    assert.equal(writerResult.sqliteIsBuiltin, true, "7a. node:sqlite must load as a Node built-in without native addons");
    const macosArm64Verified = process.platform === "darwin" && process.arch === "arm64";

    const report = {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      arch: process.arch,
      platform: process.platform,
      macosArm64Verified,
      checksPassed: macosArm64Verified ? 7 : 6,
      writer: writerResult,
      reader: readerResult,
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    try {
      reader?.kill();
    } catch {
      // Ignore already exited reader.
    }
    try {
      writer?.kill();
    } catch {
      // Ignore already exited writer.
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

app
  .whenReady()
  .then(runProbe)
  .then(() => app.exit(0))
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
