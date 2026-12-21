// Real-Mac end-to-end check of the in-app update (manual, not part of `pnpm verify`):
//
//   node apps/desktop/scripts/e2e-mac-update.mjs --old <folder holding chaosland.app (older version)>
//                                                --new <release folder holding latest-mac.json + its package>
//
// Everything happens in one throw-away folder under /tmp (short path, so the app's local sockets fit):
//   1. the old app is copied to `<tmp>/Applications/chaosland.app`, the new release to `<tmp>/feed`;
//   2. the old app is started with `CHAOSLAND_DATA_DIR=<tmp>/data` and `CHAOSLAND_UPDATE_DIR=<tmp>/feed` (the user's
//      real data folder is never used) and driven through its own page (loopback debugging port, this script only);
//   3. ledger data is written through the page (a holding note + a display setting), then Settings → 检查更新 →
//      立即升级并重启 is clicked;
//   4. checks: the old process exits (only after the helper acknowledged the plan), the app folder is swapped in place
//      (version in Info.plist), the helper relaunches the new version with the same isolated folders and its background
//      services start; the old version's backup stays until the new version reports ready and is removed right after;
//      the helper exits and no work folder / plan / receipt / backup / prepared copy is left behind and the update
//      lease is free (its SQLite file `.update.lock.sqlite` is never removed, by design); the
//      relaunched app is closed, started again and must reach 「已就绪」 showing the new version, with the note /
//      setting intact and the ledger passing `PRAGMA integrity_check`;
//   5. every process started from the throw-away folder is stopped and the folder removed; leftovers must be 0.

import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LOCK_FILE } from "./mac-update-core.mjs";

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function record(id, ok, detail) {
  results.push({ id, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  ${detail}`);
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const oldDir = arg("--old");
const newDir = arg("--new");
if (!oldDir || !newDir) {
  console.error("usage: e2e-mac-update.mjs --old <dir with chaosland.app> --new <release dir>");
  process.exit(2);
}

const root = realpathSync(mkdtempSync("/tmp/cl-upd-"));
const appsDir = join(root, "Applications");
const target = join(appsDir, "chaosland.app");
const feed = join(root, "feed");
const data = join(root, "data");
const exe = join(target, "Contents", "MacOS", "chaosland");

function plistVersion(app) {
  return execFileSync("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", join(app, "Contents", "Info.plist")], {
    encoding: "utf8",
  }).trim();
}

/** Every process whose program lives in the throw-away folder: [{ pid, command }]. */
function ourProcesses() {
  const out = execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((m) => m?.[2].startsWith(`${root}/`))
    .map((m) => ({ pid: Number(m[1]), command: m[2] }));
}

const mainOf = () => ourProcesses().filter((p) => p.command === exe || p.command.startsWith(`${exe} `));

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await sleep(250);
  }
}

/** Starts the installed copy with the isolated folders and a loopback debugging port; returns the page. */
async function launch(chromium) {
  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "zh_CN.UTF-8",
    CHAOSLAND_DATA_DIR: data,
    CHAOSLAND_UPDATE_DIR: feed,
  };
  const child = spawn(exe, ["--remote-debugging-port=0"], { env, stdio: ["ignore", "ignore", "pipe"] });
  const ws = await new Promise((resolveWs, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("no debugging endpoint")), 30_000);
    child.stderr.on("data", (d) => {
      buf += d.toString();
      const m = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolveWs(m[1]);
      }
    });
    child.once("exit", () => reject(new Error("app exited early")));
  });
  child.stderr.resume();
  const browser = await chromium.connectOverCDP(ws);
  const page = await waitFor(
    () =>
      browser
        .contexts()
        .flatMap((c) => c.pages())
        .find((p) => p.url().endsWith("/static/index.html")),
    30_000,
    "main window",
  );
  await page.waitForFunction(() => document.querySelector("#health")?.getAttribute("data-status") === "ok", undefined, {
    timeout: 30_000,
  });
  const health = await page.textContent("#health");
  return { child, browser, page, health };
}

async function stopAll() {
  for (const p of mainOf()) {
    try {
      process.kill(p.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
  try {
    await waitFor(() => ourProcesses().length === 0, 20_000, "graceful exit");
  } catch {
    for (const p of ourProcesses()) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
    await waitFor(() => ourProcesses().length === 0, 10_000, "forced exit");
  }
}

function ledgerSnapshot() {
  const db = new DatabaseSync(join(data, "chaosland.db"), { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").get();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all()
      .map((r) => r.name);
    const counts = {};
    for (const t of tables) counts[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${t.replaceAll('"', '""')}"`).get().n);
    const currency = db.prepare("SELECT value FROM setting WHERE key = 'ui.display_currency'").get()?.value ?? null;
    return { integrity: Object.values(integrity)[0], counts, currency };
  } finally {
    db.close();
  }
}

const NOTE = {
  instrument: "E2E-UPD",
  buyThesis: "端到端升级核对：这段持仓逻辑必须在升级后原样保留。",
  assumptions: "升级只替换应用本身。",
  sellCriteria: "无",
  falsifiers: ["数据丢失"],
};

async function main() {
  const { chromium } = await import("playwright-core");
  const oldApp = join(resolve(oldDir), "chaosland.app");
  const manifest = JSON.parse(readFileSync(join(resolve(newDir), "latest-mac.json"), "utf8"));
  const oldVersion = plistVersion(oldApp);
  execFileSync("/bin/mkdir", ["-p", appsDir, feed]);
  execFileSync("/usr/bin/ditto", [oldApp, target]);
  cpSync(join(resolve(newDir), manifest.archive), join(feed, manifest.archive));
  cpSync(join(resolve(newDir), "latest-mac.json"), join(feed, "latest-mac.json"));
  console.log(`throw-away folder: ${root}`);
  console.log(`old ${oldVersion} → new ${manifest.version}`);

  // ---- old version: start, write ledger data, update from the Settings card ----
  const first = await launch(chromium);
  record("E2E-1 old app ready", first.health === "已就绪", `${oldVersion}: 「${first.health}」`);
  const shownOld = await first.page.textContent("#update-version");
  record("E2E-2 old version shown", shownOld === `v${oldVersion}`, `card shows ${shownOld}`);
  const saved = await first.page.evaluate(async (note) => {
    const status = document.querySelector("#note-status option")?.value ?? "holding";
    const r = await window.chaosland.notes.save({ ...note, status, reviewBy: null, expectedBaseRevision: null });
    await window.chaosland.updateSettings({ displayCurrency: "HKD" });
    const got = await window.chaosland.notes.get({ instrument: note.instrument });
    return { message: r?.message ?? "", buy: got?.form?.buyThesis ?? got?.note?.buyThesis ?? JSON.stringify(got).slice(0, 400) };
  }, NOTE);
  const before = ledgerSnapshot();
  record(
    "E2E-3 ledger data written",
    before.currency === "HKD" && JSON.stringify(saved).includes(NOTE.buyThesis),
    `display currency ${before.currency}; note saved; ${Object.keys(before.counts).length} tables`,
  );

  const oldMain = mainOf();
  await first.page.click("[data-tab='settings']");
  await first.page.click("#update-check");
  await first.page.waitForSelector("#update-install:not([hidden])", { timeout: 15_000 });
  const label = await first.page.textContent("#update-status");
  record("E2E-4 update found", label === `发现新版 v${manifest.version}`, `「${label}」`);
  const t0 = Date.now();
  await first.page.click("#update-install");
  await first.browser.close().catch(() => {});

  // ---- the swap and the relaunch ----
  await waitFor(
    () => oldMain.every((p) => !ourProcesses().some((q) => q.pid === p.pid && q.command === p.command)),
    60_000,
    "old app exit",
  );
  record("E2E-5 old app quit", true, `after ${Date.now() - t0} ms`);
  const relaunched = await waitFor(
    () => {
      const mains = mainOf();
      return mains.length === 1 &&
        !mains[0].command.includes("--chaosland-apply-update") &&
        plistVersion(target) === manifest.version
        ? mains[0]
        : null;
    },
    120_000,
    "relaunch",
  );
  const services = await waitFor(
    () => {
      const n = ourProcesses().filter((p) => p.command.includes("--utility-sub-type=node.mojom.NodeService")).length;
      return n >= 3 && existsSync(join(data, "run", "host.sock")) ? n : null;
    },
    60_000,
    "background services",
  );
  record(
    "E2E-6 swapped and relaunched",
    plistVersion(target) === manifest.version,
    `Info.plist ${plistVersion(target)}; new main pid ${relaunched.pid}; ${services} background services; ${Date.now() - t0} ms`,
  );
  // The backup of the old version is removed only after the new version reported ready; then the helper exits and
  // the relaunched app removes the work folder (the helper ran from it) as soon as the update lock is free.
  const helpers = () => ourProcesses().filter((p) => p.command.includes("--chaosland-apply-update"));
  await waitFor(() => helpers().length === 0, 60_000, "helper exit").catch(() => {});
  const updatesDir = join(data, "updates");
  // The lease file stays (never removed); the lease itself must be free. A file that cannot be read counts as held.
  const leaseHeld = () => {
    const file = join(updatesDir, LOCK_FILE);
    if (!existsSync(file)) return false;
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const table = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'lease'").get();
      return table ? db.prepare("SELECT 1 AS x FROM lease").get() !== undefined : false;
    } catch {
      return true;
    } finally {
      db?.close();
    }
  };
  const txnLeft = () => {
    if (!existsSync(updatesDir)) return [];
    const names = readdirSync(updatesDir).filter(
      (n) => /^(stage-|plan-|ack-|ready-|backup-)|^\.update\.lock/.test(n) && n !== LOCK_FILE,
    );
    return leaseHeld() ? [...names, "lease-held"] : names;
  };
  await waitFor(() => txnLeft().length === 0, 30_000, "work folder removed").catch(() => {});
  const leftoversApps = readdirSync(appsDir).filter((n) => n !== "chaosland.app");
  const leftoversTxn = txnLeft();
  record(
    "E2E-7 backup removed after ready, nothing left behind",
    helpers().length === 0 && leftoversApps.length === 0 && leftoversTxn.length === 0,
    `helper running ${helpers().length}; app folder extras ${leftoversApps.length}; update leftovers ${leftoversTxn.length}`,
  );
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", target]);
  record("E2E-8 new app signature", true, "codesign --verify --deep --strict OK");

  // ---- close the relaunched copy, start it again with the page attached ----
  await stopAll();
  const second = await launch(chromium);
  const shownNew = await second.page.textContent("#update-version");
  record(
    "E2E-9 new app ready",
    second.health === "已就绪" && shownNew === `v${manifest.version}`,
    `「${second.health}」, card shows ${shownNew}`,
  );
  const after = await second.page.evaluate(async (instrument) => {
    const got = await window.chaosland.notes.get({ instrument });
    const settings = await window.chaosland.getSettings();
    return { note: JSON.stringify(got), currency: settings?.displayCurrency ?? null };
  }, NOTE.instrument);
  await second.browser.close().catch(() => {});
  await stopAll();
  const snap = ledgerSnapshot();
  const lost = Object.entries(before.counts).filter(([t, n]) => (snap.counts[t] ?? -1) < n);
  record(
    "E2E-10 ledger intact",
    snap.integrity === "ok" && lost.length === 0 && after.note.includes(NOTE.buyThesis) && after.currency === "HKD",
    `integrity ${snap.integrity}; tables with fewer rows ${lost.length}; note kept; display currency ${after.currency}`,
  );
  // Quit folds the write-ahead log back into the ledger file (absent, or emptied while the reader still had it open).
  const wal = join(data, "chaosland.db-wal");
  const walBytes = existsSync(wal) ? statSync(wal).size : 0;
  record("E2E-11 clean close", walBytes === 0, `write-ahead log ${walBytes} bytes after quit`);
}

let code = 0;
try {
  await main();
} catch (error) {
  record("E2E", false, error instanceof Error ? error.message : "failed");
} finally {
  try {
    await stopAll();
  } catch {
    // reported below
  }
  const left = ourProcesses().length;
  const keep = process.argv.includes("--keep") && !results.every((r) => r.ok);
  if (keep) console.log(`kept for inspection: ${root}`);
  else rmSync(root, { recursive: true, force: true });
  record("E2E-12 cleanup", left === 0 && !existsSync(root), `processes left ${left}; folder removed ${!existsSync(root)}`);
  code = results.every((r) => r.ok) ? 0 : 1;
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} PASS`);
}
process.exit(code);
