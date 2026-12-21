// Pre-release checks on a real Mac (P7-b2): `pnpm verify:mac`.
//
//   V15-MAC-1  cold start ×5 of the real app (not the smoke mode) → p95 < 2000 ms to "ready + first screen usable"
//   V7-MAC-1   a synthetic canary variable never reaches an assistant child process (allow-list only)
//   V12-MAC    the local data service only listens on 127.0.0.1 and has no outside connection
//   V16        read-only: full-disk encryption status, Gatekeeper, signing / notarization prerequisites
//
// Everything runs against a throw-away data folder that is removed on exit. No environment value is ever printed:
// only key counts and PASS / FAIL lines.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { buildAdapterLaunchConfig, DEFAULT_CHILD_ENV_ALLOWLIST } from "@chaosland/ai";
import { _electron } from "playwright-core";

const execFileAsync = promisify(execFile);
const APP_DIR = join(import.meta.dirname, "..");
const electronPath = createRequire(import.meta.url)("electron");
const RUNS = 5;
const P95_LIMIT_MS = 2000;
const CANARY_KEY = "CHAOSLAND_ENV_CANARY_TEST";
// Added by macOS itself to every new process (text-encoding id, not user data); chaosland never hands it over.
const OS_INJECTED_KEYS = new Set(["__CF_USER_TEXT_ENCODING"]);

const results = [];
const tempDirs = [];
let activeApp = null;

function record(id, status, detail) {
  results.push({ id, status, detail });
  console.log(`${status.padEnd(7)} ${id}  ${detail}`);
}

function cleanup() {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

async function closeApp() {
  const app = activeApp;
  activeApp = null;
  if (!app) return;
  try {
    await Promise.race([app.close(), new Promise((r) => setTimeout(r, 10_000))]);
  } catch {
    // already gone
  }
  try {
    app.process()?.kill("SIGKILL");
  } catch {
    // already gone
  }
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void closeApp().finally(() => {
      cleanup();
      process.exit(130);
    });
  });
}

/** Environment for the real app: inherited as-is, minus the test switches; the data folder is the throw-away one. */
function appEnv(dataDir) {
  const env = { ...process.env, CHAOSLAND_DATA_DIR: dataDir };
  delete env.CHAOSLAND_SMOKE_TEST;
  delete env.CHAOSLAND_DEMO_MODE;
  delete env[CANARY_KEY];
  return env;
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

async function launchOnce(dataDir) {
  const started = performance.now();
  const app = await _electron.launch({ executablePath: electronPath, args: [APP_DIR], env: appEnv(dataDir) });
  activeApp = app;
  const page = await app.firstWindow();
  await page.waitForFunction(
    () => {
      const health = document.querySelector("#health");
      if (health?.getAttribute("data-status") !== "ok" || document.readyState !== "complete") return false;
      const empty = document.querySelector("#empty-live-state");
      const populated = document.querySelector("#portfolio-populated");
      const firstScreen = (empty && !empty.hidden) || (populated && !populated.hidden);
      const workbench = document.querySelector("#workbench");
      return Boolean(firstScreen) && workbench && !workbench.inert;
    },
    undefined,
    { timeout: 30_000, polling: 10 },
  );
  return { app, page, ms: performance.now() - started };
}

async function coldStartAndNetwork() {
  const dataDir = mkdtempSync(join(tmpdir(), "chaosland-verify-mac-"));
  tempDirs.push(dataDir);
  const times = [];
  let network = null;
  for (let i = 0; i < RUNS; i += 1) {
    const { app, ms } = await launchOnce(dataDir);
    times.push(ms);
    if (i === RUNS - 1) network = await auditMcpNetwork(app);
    await closeApp();
  }
  const p95 = percentile(times, 95);
  const detail = `runs=${times.map((t) => Math.round(t)).join("/")} ms · p50=${Math.round(percentile(times, 50))} ms · p95=${Math.round(p95)} ms (limit ${P95_LIMIT_MS})`;
  record("V15-MAC-1", p95 < P95_LIMIT_MS ? "PASS" : "FAIL", detail);
  if (network) record("V12-MAC", network.ok ? "PASS" : "FAIL", network.detail);
}

async function auditMcpNetwork(app) {
  const metrics = await app.evaluate(({ app: electronApp }) =>
    electronApp
      .getAppMetrics()
      .filter((m) => m.type === "Utility")
      .map((m) => ({ pid: m.pid, name: m.name })),
  );
  // utilityProcess children report the serviceName given at fork time as `name`.
  const mcp = metrics.find((m) => m.name === "chaosland-mcp");
  const host = metrics.find((m) => m.name === "chaosland-host");
  if (!mcp) return { ok: false, detail: "chaosland-mcp not running" };
  const lines = await lsofInternet(mcp.pid);
  const listens = [];
  const outside = [];
  for (const line of lines) {
    const name = line.split(/\s+/).slice(8).join(" ");
    if (/\(LISTEN\)/.test(name)) {
      listens.push(name);
      if (!/^127\.0\.0\.1:\d+ \(LISTEN\)$/.test(name)) outside.push(name);
    } else {
      // Any connection: both ends must be this computer.
      const ends = name.replace(/\s*\(.*\)$/, "").split("->");
      if (!ends.every((e) => /^127\.0\.0\.1:\d+$/.test(e))) outside.push(name);
    }
  }
  const hostLines = host ? await lsofInternet(host.pid) : [];
  const hostOutside = hostLines.filter((l) => {
    const name = l.split(/\s+/).slice(8).join(" ");
    return !/^127\.0\.0\.1:\d+(->127\.0\.0\.1:\d+)?( \(.*\))?$/.test(name);
  }).length;
  const ok = listens.length > 0 && outside.length === 0;
  return {
    ok,
    detail: `mcp listen=${listens.length} (all 127.0.0.1: ${outside.length === 0}) · mcp outside connections=${outside.length} · host outside connections=${hostOutside} (no sources configured)`,
  };
}

async function lsofInternet(pid) {
  try {
    const { stdout } = await execFileAsync("/usr/sbin/lsof", ["-nP", "-i", "-a", "-p", String(pid)], {
      timeout: 10_000,
      env: { PATH: "/usr/bin:/bin:/usr/sbin" },
    });
    return stdout
      .split("\n")
      .slice(1)
      .filter((l) => l.trim().length > 0);
  } catch (error) {
    // lsof exits 1 when nothing matched.
    if (error && error.code === 1) return [];
    throw error;
  }
}

async function envAllowList() {
  // Synthetic value, set only for this check; it is never printed.
  process.env[CANARY_KEY] = `canary-${Math.random().toString(36).slice(2)}`;
  try {
    const config = buildAdapterLaunchConfig({
      provider: "claude",
      mcpUrl: "http://127.0.0.1:9/mcp",
      sessionToken: "verify-mac-session-0123456789",
      sourceEnv: process.env,
      bundledNodePath: process.execPath,
      adapterEntryPath: "probe",
    });
    // The probe prints only the names of the variables it can see (never a value).
    const probe = "process.stdout.write(JSON.stringify(Object.keys(process.env)))";
    const keys = await new Promise((resolve, reject) => {
      const child = spawn(config.executable, ["-e", probe], { env: config.env, stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (c) => {
        out += c;
      });
      child.on("error", reject);
      child.on("close", () => {
        try {
          resolve(JSON.parse(out));
        } catch (e) {
          reject(e);
        }
      });
    });
    const allowed = new Set(DEFAULT_CHILD_ENV_ALLOWLIST);
    // What chaosland hands to the child must be allow-list only; what the child sees may add only OS-injected keys.
    const handedExtra = Object.keys(config.env).filter((k) => !allowed.has(k));
    const seenExtra = keys.filter((k) => !allowed.has(k) && !OS_INJECTED_KEYS.has(k));
    const osInjected = keys.filter((k) => OS_INJECTED_KEYS.has(k)).length;
    const canarySeen = keys.includes(CANARY_KEY) || Object.hasOwn(config.env, CANARY_KEY);
    const ok = !canarySeen && handedExtra.length === 0 && seenExtra.length === 0;
    record(
      "V7-MAC-1",
      ok ? "PASS" : "FAIL",
      `canary visible=${canarySeen} · handed keys=${Object.keys(config.env).length} (outside allow-list=${handedExtra.length}) · child keys=${keys.length} (outside allow-list=${seenExtra.length}, added by macOS=${osInjected})`,
    );
  } finally {
    delete process.env[CANARY_KEY];
  }
}

async function readOnlyMacChecks() {
  let fde = "unknown";
  try {
    const { stdout } = await execFileAsync("/usr/bin/fdesetup", ["status"], { timeout: 3000, env: { PATH: "/usr/bin:/bin" } });
    fde = /FileVault is On\b/.test(stdout) ? "on" : /FileVault is Off\b/.test(stdout) ? "off" : "unknown";
  } catch {
    fde = "unknown";
  }
  record(
    "V16-FDE",
    fde === "unknown" ? "INFO" : "PASS",
    `status read OK · full-disk encryption: ${fde}${fde === "off" ? " (the app suggests turning it on)" : ""}`,
  );

  let gatekeeper = "unknown";
  try {
    const { stdout } = await execFileAsync("/usr/sbin/spctl", ["--status"], { timeout: 3000, env: { PATH: "/usr/bin:/bin" } });
    gatekeeper = /enabled/.test(stdout) ? "enabled" : /disabled/.test(stdout) ? "disabled" : "unknown";
  } catch (error) {
    const text = String(error?.stdout ?? "");
    gatekeeper = /disabled/.test(text) ? "disabled" : "unknown";
  }
  let identities = 0;
  try {
    const { stdout } = await execFileAsync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], {
      timeout: 5000,
      env: { PATH: "/usr/bin:/bin" },
    });
    identities = (stdout.match(/"Developer ID Application:/g) ?? []).length;
  } catch {
    identities = 0;
  }
  const packaged = ["dist/chaosland.app", "out/chaosland-darwin-arm64/chaosland.app"].some((p) => existsSync(join(APP_DIR, p)));
  record(
    "V16-MAC-1",
    "PENDING",
    `Gatekeeper=${gatekeeper} · Developer ID signing identities=${identities} · packaged app=${packaged ? "found" : "not built yet"} (signing / notarization needs the release build)`,
  );
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("SKIP    verify:mac only runs on macOS");
    return 0;
  }
  console.log("chaosland · Mac readiness checks (throw-away data folder, removed on exit)\n");
  await envAllowList();
  await coldStartAndNetwork();
  await readOnlyMacChecks();
  const failed = results.filter((r) => r.status === "FAIL");
  const passed = results.filter((r) => r.status === "PASS").length;
  const other = results.length - passed - failed.length;
  console.log(`\nPASS ${passed} | FAIL ${failed.length} | OTHER ${other}`);
  return failed.length === 0 ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (error) {
  console.error(`FAIL    ${error instanceof Error ? error.message : "unexpected error"}`);
  code = 1;
} finally {
  await closeApp();
  cleanup();
}
process.exit(code);
