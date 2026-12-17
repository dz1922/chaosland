#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const DESKTOP_DIR = join(REPO_ROOT, "apps", "desktop");
const desktopRequire = createRequire(join(DESKTOP_DIR, "package.json"));

const FEATURES = ["startup-health", "window-tray-lifecycle", "host-socket-boundary", "sqlite-runtime"];
const READY_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
const SECOND_INSTANCE_TIMEOUT_MS = 15_000;
const SQLITE_PROBE_TIMEOUT_MS = 120_000;
const ELECTRON_INSTALL_REMEDIATION = "pnpm exec install-electron";

const PS_IDENTITY_RE = /^(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;
const PS_PGID_RE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

const REQUIRED_DIST_FILES = [
  "apps/desktop/dist/main.js",
  "apps/desktop/dist/preload.cjs",
  "packages/host/dist/process.js",
  "packages/host/dist/protocol.js",
  "packages/mcp/dist/process.js",
];

function printUsage() {
  console.error(
    [
      "Usage:",
      "  drive-chaosland.mjs doctor [--data-dir <dir>]",
      `  drive-chaosland.mjs verify --feature <${FEATURES.join("|")}> [--out <new-evidence-dir>]`,
    ].join("\n"),
  );
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command !== "doctor" && command !== "verify") {
    throw new Error(`Unknown command: ${command ?? "(none)"}`);
  }

  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--data-dir" || arg === "--feature" || arg === "--out") {
      const value = rest[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      options[arg.slice(2)] = value;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  return { command, options };
}

function checkNodeVersion() {
  const raw = process.versions.node;
  const [majorStr, minorStr] = raw.split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const ok = Number.isFinite(major) && Number.isFinite(minor) && (major > 22 || (major === 22 && minor >= 18));
  return { ok, current: raw, required: ">=22.18" };
}

function resolveElectronBinary({ readOnly = false } = {}) {
  try {
    let electronPath;
    if (readOnly) {
      const electronPkgDir = dirname(desktopRequire.resolve("electron/package.json"));
      const pathFile = join(electronPkgDir, "path.txt");
      const relativeExecutable = existsSync(pathFile) ? readFileSync(pathFile, "utf8").trim() : "";
      if (process.env.ELECTRON_OVERRIDE_DIST_PATH) {
        electronPath = join(process.env.ELECTRON_OVERRIDE_DIST_PATH, relativeExecutable || "electron");
      } else if (relativeExecutable) {
        electronPath = join(electronPkgDir, "dist", relativeExecutable);
      } else {
        return {
          ok: false,
          path: null,
          error: "Electron binary not yet downloaded (Electron 45 downloads its binary lazily on first use).",
          remediation: ELECTRON_INSTALL_REMEDIATION,
        };
      }
    } else {
      electronPath = desktopRequire("electron");
    }
    if (typeof electronPath !== "string" || electronPath.length === 0) {
      return {
        ok: false,
        path: null,
        error: "electron package did not return a binary path",
        remediation: ELECTRON_INSTALL_REMEDIATION,
      };
    }
    accessSync(electronPath, constants.X_OK);
    return { ok: true, path: electronPath };
  } catch (error) {
    return {
      ok: false,
      path: null,
      error: error instanceof Error ? error.message : String(error),
      remediation: ELECTRON_INSTALL_REMEDIATION,
    };
  }
}

function resolvePlaywrightCore() {
  try {
    const resolved = desktopRequire.resolve("playwright-core");
    return { ok: true, path: resolved };
  } catch (error) {
    return { ok: false, path: null, error: error instanceof Error ? error.message : String(error) };
  }
}

function whichBinary(name) {
  const result = spawnSync("which", [name], { encoding: "utf8" });
  if (result.status === 0 && result.stdout.trim().length > 0) {
    return { ok: true, path: result.stdout.trim() };
  }
  return { ok: false, path: null };
}

function checkLinuxTooling() {
  if (process.platform !== "linux") {
    return { ok: true, status: "not-required", platform: process.platform };
  }
  const xvfb = whichBinary("xvfb-run");
  const dbus = whichBinary("dbus-run-session");
  const dbusConfPath = join(DESKTOP_DIR, "test", "dbus-session.conf");
  const dbusConfExists = existsSync(dbusConfPath);
  return {
    ok: xvfb.ok && dbus.ok && dbusConfExists,
    status: xvfb.ok && dbus.ok && dbusConfExists ? "ok" : "missing-dependencies",
    platform: process.platform,
    xvfbRun: xvfb,
    dbusRunSession: dbus,
    dbusConfig: { ok: dbusConfExists, path: dbusConfPath },
  };
}

function checkDistArtifacts() {
  const files = REQUIRED_DIST_FILES.map((relativePath) => {
    const absPath = join(REPO_ROOT, relativePath);
    if (!existsSync(absPath)) {
      return { path: relativePath, ok: false, reason: "missing" };
    }
    const stat = statSync(absPath);
    return { path: relativePath, ok: stat.isFile() && stat.size > 0, size: stat.size };
  });
  return { ok: files.every((entry) => entry.ok), files };
}

function inspectPrivatePath(targetPath, expectedType, expectedMode) {
  if (!existsSync(targetPath)) {
    return { ok: false, path: targetPath, error: "missing" };
  }
  const stat = lstatSync(targetPath);
  const mode = stat.mode & 0o777;
  const octalMode = `0${mode.toString(8).padStart(3, "0")}`;
  const isSymlink = stat.isSymbolicLink();
  const typeMatch = expectedType === "dir" ? stat.isDirectory() : stat.isSocket();
  const uidMatch = typeof process.getuid === "function" ? stat.uid === process.getuid() : true;
  const modeMatch = mode === expectedMode;
  return {
    ok: !isSymlink && typeMatch && uidMatch && modeMatch,
    path: targetPath,
    type: expectedType,
    isSymlink,
    typeMatch,
    uidMatch,
    mode: octalMode,
    expectedMode: `0${expectedMode.toString(8).padStart(3, "0")}`,
  };
}

async function loadHostProtocol() {
  const protocolPath = join(REPO_ROOT, "packages", "host", "dist", "protocol.js");
  return import(pathToFileURL(protocolPath).href);
}

async function runDoctor(dataDirArg) {
  const node = checkNodeVersion();
  const dist = checkDistArtifacts();
  const electron = resolveElectronBinary({ readOnly: true });
  const playwright = resolvePlaywrightCore();
  const linuxTooling = checkLinuxTooling();

  const report = {
    command: "doctor",
    timestamp: new Date().toISOString(),
    repoRoot: REPO_ROOT,
    platform: process.platform,
    arch: process.arch,
    checks: {
      node,
      dist,
      electron,
      playwright,
      linuxTooling,
    },
  };

  let allOk = node.ok && dist.ok && electron.ok && playwright.ok && linuxTooling.ok;

  if (dataDirArg) {
    const dataDir = resolve(dataDirArg);
    const runDir = join(dataDir, "run");
    const socketPath = join(runDir, "host.sock");

    const dataDirPerm = inspectPrivatePath(dataDir, "dir", 0o700);
    const runDirPerm = inspectPrivatePath(runDir, "dir", 0o700);
    const socketPerm = inspectPrivatePath(socketPath, "socket", 0o600);

    let healthCheck;
    if (!dist.ok) {
      healthCheck = { ok: false, error: "cannot query host.sock before pnpm build generates packages/host/dist/protocol.js" };
    } else if (!socketPerm.ok) {
      healthCheck = { ok: false, error: `host socket unavailable or wrong permissions: ${socketPath}` };
    } else {
      try {
        const { requestHost } = await loadHostProtocol();
        const health = await requestHost(socketPath, "health");
        healthCheck = {
          ok: health.status === "ok" && health.db.journalMode === "wal" && health.mcp === "attached",
          health,
        };
      } catch (error) {
        healthCheck = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    const liveInstance = {
      ok: dataDirPerm.ok && runDirPerm.ok && socketPerm.ok && healthCheck.ok,
      dataDir: dataDirPerm,
      runDir: runDirPerm,
      socket: socketPerm,
      health: healthCheck,
    };
    report.checks.liveInstance = liveInstance;
    allOk = allOk && liveInstance.ok;
  }

  report.ok = allOk;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(allOk ? 0 : 1);
}

function sendRawSocketPayload(socketPath, rawLine, timeoutMs = 5000) {
  return new Promise((resolvePromise, reject) => {
    const socket = connect(socketPath);
    let data = "";
    let settled = false;

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn(value);
    };

    const timer = setTimeout(() => {
      finish(reject, new Error(`raw host socket command timed out after ${timeoutMs} ms`));
    }, timeoutMs);

    socket.on("error", (error) => finish(reject, error instanceof Error ? error : new Error(String(error))));
    socket.on("connect", () => {
      socket.write(rawLine);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("close", () => {
      try {
        finish(resolvePromise, JSON.parse(data.trim()));
      } catch (error) {
        finish(reject, new Error(`failed to parse host response "${data.trim()}": ${error}`));
      }
    });
  });
}

function isAllowedDarwinSystemSymlink(ancestorPath, stat) {
  if (process.platform !== "darwin") return false;
  if (stat.uid !== 0) return false;
  if (ancestorPath === "/tmp") {
    return realpathSync(ancestorPath) === "/private/tmp";
  }
  if (ancestorPath === "/var") {
    return realpathSync(ancestorPath) === "/private/var";
  }
  return false;
}

function validateAncestorChain(parentDir) {
  const normalized = resolve(parentDir);
  const parts = normalized.split(sep).filter(Boolean);
  let current = sep;

  for (const part of parts) {
    current = join(current, part);
    let st;
    try {
      st = lstatSync(current);
    } catch {
      throw new Error(`Parent directory does not exist for --out path: ${current}`);
    }
    if (st.isSymbolicLink()) {
      if (!isAllowedDarwinSystemSymlink(current, st)) {
        throw new Error(`Refusing to follow symlink ancestor in --out path: ${current}`);
      }
      continue;
    }
    if (!st.isDirectory()) {
      throw new Error(`Non-directory ancestor in --out path: ${current}`);
    }
  }
}

function validateCreatedPrivateDir(targetPath) {
  const st = lstatSync(targetPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Output directory validation failed (not a real directory): ${targetPath}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Output directory validation failed (unexpected owner UID ${st.uid}): ${targetPath}`);
  }
  const mode = st.mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(
      `Output directory validation failed (expected mode 0700, got 0${mode.toString(8).padStart(3, "0")}): ${targetPath}`,
    );
  }
  if (realpathSync(targetPath) !== targetPath) {
    throw new Error(`Output directory validation failed (canonical path mismatch): ${targetPath}`);
  }
}

function createExclusiveOutDir(outArg, feature) {
  if (!outArg) {
    const baseDir = realpathSync(tmpdir());
    const created = mkdtempSync(join(baseDir, `chaosland-verify-${feature}-`));
    validateCreatedPrivateDir(created);
    return created;
  }

  if (typeof outArg !== "string" || outArg.trim().length === 0 || outArg.includes("\0")) {
    throw new Error("Invalid --out path");
  }

  const resolved = resolve(outArg);
  const parentDir = dirname(resolved);
  const leafName = basename(resolved);
  if (!leafName || leafName === "." || leafName === ".." || parentDir === resolved) {
    throw new Error(`Invalid --out path: ${outArg}`);
  }

  validateAncestorChain(parentDir);

  const canonicalParent = realpathSync(parentDir);
  const parentStat = lstatSync(canonicalParent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Parent path is not a real directory: ${canonicalParent}`);
  }

  const targetPath = join(canonicalParent, leafName);
  try {
    // Atomic exclusive creation: fails with EEXIST if target exists (dir, file, or symlink).
    mkdirSync(targetPath, { mode: 0o700 });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      throw new Error(`Refusing to reuse or overwrite existing --out path: ${targetPath}`);
    }
    throw error;
  }

  validateCreatedPrivateDir(targetPath);
  return targetPath;
}

function writeExclusiveFile(filePath, content) {
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
}

function readProcessIdentity(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const result = spawnSync("ps", ["-o", "stat=,lstart=,command=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return null;
  const line = result.stdout.trim();
  if (!line) return null;
  const match = PS_IDENTITY_RE.exec(line);
  if (!match) return null;
  const [, stat, lstart, commandRaw] = match;
  const command = commandRaw.trim();
  if (!command || stat.startsWith("Z")) return null;
  return { pid, stat, lstart, command };
}

function registerTrackedProcess(trackedProcesses, pid, role) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const existing = trackedProcesses.get(pid);
  if (existing?.identity) return existing;
  const identity = readProcessIdentity(pid);
  const entry = {
    pid,
    role,
    identity: identity ? { lstart: identity.lstart, command: identity.command } : null,
  };
  trackedProcesses.set(pid, entry);
  return entry;
}

function isTrackedProcessAlive(entry) {
  if (!entry?.identity) return false;
  const current = readProcessIdentity(entry.pid);
  if (!current) return false;
  return current.lstart === entry.identity.lstart && current.command === entry.identity.command;
}

function signalTrackedProcess(entry, signal) {
  if (!isTrackedProcessAlive(entry)) return false;
  try {
    process.kill(entry.pid, signal);
    return true;
  } catch {
    return false;
  }
}

function listProcessGroupMembers(pgid, minStartMs) {
  if (typeof pgid !== "number" || !Number.isSafeInteger(pgid) || pgid <= 0) return [];
  const result = spawnSync("ps", ["-eo", "pid=,pgid=,stat=,lstart=,command="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    timeout: 5000,
  });
  if (result.error || result.status !== 0) return [];
  const members = [];
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const match = PS_PGID_RE.exec(rawLine);
    if (!match) continue;
    const pid = Number(match[1]);
    const memberPgid = Number(match[2]);
    const stat = match[3];
    const lstart = match[4];
    const command = match[5].trim();
    if (memberPgid !== pgid || stat.startsWith("Z")) continue;
    const parsedStart = Date.parse(lstart);
    if (Number.isFinite(minStartMs) && Number.isFinite(parsedStart) && parsedStart < minStartMs) {
      continue;
    }
    members.push({ pid, pgid: memberPgid, stat, lstart, command });
  }
  return members;
}

async function terminateProcessGroup(pgid, minStartMs, graceMs = 2000) {
  if (typeof pgid !== "number" || !Number.isSafeInteger(pgid) || pgid <= 0) {
    return [];
  }
  const initialMembers = listProcessGroupMembers(pgid, minStartMs);
  if (initialMembers.length === 0) return [];

  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    // Process group already exited.
  }

  const termDeadline = Date.now() + graceMs;
  while (Date.now() < termDeadline) {
    if (listProcessGroupMembers(pgid, minStartMs).length === 0) {
      return [];
    }
    await sleep(100);
  }

  if (listProcessGroupMembers(pgid, minStartMs).length > 0) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Process group already exited.
    }
    await sleep(200);
  }

  return listProcessGroupMembers(pgid, minStartMs).map((member) => member.pid);
}

async function sleep(ms) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function withTimeout(promise, timeoutMs, label) {
  const wrapped = Promise.resolve(promise);
  // Suppress unhandled rejection if the underlying promise rejects after timeout wins.
  wrapped.catch(() => {});
  if (timeoutMs <= 0) {
    return Promise.reject(new Error(`Timed out waiting for ${label}`));
  }
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${label} after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  return Promise.race([wrapped, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

async function pollUntil(predicate, { timeoutMs = READY_TIMEOUT_MS, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      break;
    }
    lastValue = await withTimeout(
      Promise.resolve().then(() => predicate(remainingMs)),
      remainingMs,
      label,
    );
    if (lastValue) return lastValue;
    const sleepMs = Math.min(intervalMs, deadline - Date.now());
    if (sleepMs <= 0) {
      break;
    }
    await sleep(sleepMs);
  }
  throw new Error(`Timed out waiting for ${label} within ${timeoutMs} ms (last value: ${JSON.stringify(lastValue)})`);
}

function getLaunchConfig(electronPath, dataDir) {
  const isLinux = process.platform === "linux";
  const noSandbox = isLinux && (Boolean(process.env.CI) || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1");
  const args = noSandbox ? ["--no-sandbox", DESKTOP_DIR] : [DESKTOP_DIR];
  const env = { ...process.env, CHAOSLAND_DATA_DIR: dataDir };
  // Never rely on test-only global hooks for verification runs.
  delete env.CHAOSLAND_SMOKE_TEST;
  return { executablePath: electronPath, args, env };
}

async function getUtilityProcesses(electronApp, timeoutMs = READY_TIMEOUT_MS) {
  return withTimeout(
    electronApp.evaluate(({ app }) =>
      app
        .getAppMetrics()
        .filter((metric) => metric.type === "Utility")
        .map(({ pid, name, serviceName }) => ({ pid, name, serviceName })),
    ),
    timeoutMs,
    "app.getAppMetrics() utility processes",
  );
}

async function getWindowState(electronApp, timeoutMs = READY_TIMEOUT_MS) {
  return withTimeout(
    electronApp.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows();
      const primary = windows[0];
      if (!primary) {
        return { count: 0, exists: false, destroyed: true, visible: false, focused: false, title: null };
      }
      return {
        count: windows.length,
        exists: true,
        destroyed: primary.isDestroyed(),
        visible: primary.isVisible(),
        focused: primary.isFocused(),
        title: primary.getTitle(),
      };
    }),
    timeoutMs,
    "BrowserWindow state",
  );
}

async function launchIsolatedApp(electronPath, dataDir, resources) {
  const { _electron } = desktopRequire("playwright-core");
  const config = getLaunchConfig(electronPath, dataDir);
  const electronApp = await _electron.launch(config);

  // Register immediately before any window/health wait so outer finally always closes it.
  resources.electronApp = electronApp;
  const mainPid = electronApp.process()?.pid;
  const mainEntry = mainPid ? registerTrackedProcess(resources.trackedProcesses, mainPid, "electron-main") : null;

  const page = await electronApp.firstWindow({ timeout: READY_TIMEOUT_MS });
  const healthOutput = page.locator('#health[data-status="ok"]');
  await healthOutput.waitFor({ timeout: READY_TIMEOUT_MS });

  const utilities = await pollUntil(
    async (remainingMs) => {
      const procs = await getUtilityProcesses(electronApp, remainingMs);
      for (const proc of procs) {
        if (proc.pid) {
          registerTrackedProcess(resources.trackedProcesses, proc.pid, proc.name || "electron-utility");
        }
      }
      const names = procs.map((proc) => proc.name);
      return names.includes("chaosland-host") && names.includes("chaosland-mcp") ? procs : null;
    },
    { timeoutMs: READY_TIMEOUT_MS, label: "chaosland-host and chaosland-mcp utility processes" },
  );

  return { electronApp, page, config, mainPid, mainEntry, utilities };
}

async function teardownTrackedResources(resources) {
  const { electronApp, trackedProcesses, dataDir } = resources;
  let closeError = null;

  if (electronApp) {
    // Best-effort discovery of any utility processes that started before a startup failure.
    try {
      const procs = await getUtilityProcesses(electronApp, 1500);
      for (const proc of procs) {
        if (proc.pid) {
          registerTrackedProcess(trackedProcesses, proc.pid, proc.name || "electron-utility");
        }
      }
    } catch {
      // App may already be closing or unresponsive.
    }

    try {
      await withTimeout(electronApp.close(), CLOSE_TIMEOUT_MS, "electronApp.close()");
    } catch (error) {
      closeError = error instanceof Error ? error.message : String(error);
    }
  }

  const entries = [...trackedProcesses.values()];

  // Wait briefly for graceful child teardown after main exits.
  const gracefulDeadline = Date.now() + 3000;
  while (Date.now() < gracefulDeadline && entries.some((entry) => isTrackedProcessAlive(entry))) {
    await sleep(100);
  }

  for (const entry of entries) {
    signalTrackedProcess(entry, "SIGTERM");
  }

  const termDeadline = Date.now() + 2000;
  while (Date.now() < termDeadline && entries.some((entry) => isTrackedProcessAlive(entry))) {
    await sleep(100);
  }

  for (const entry of entries) {
    signalTrackedProcess(entry, "SIGKILL");
  }

  await sleep(100);
  const aliveAfterTeardown = entries.filter((entry) => isTrackedProcessAlive(entry)).map((entry) => entry.pid);

  let dataDirRemoveError = null;
  let dataDirRemoved = false;
  if (!dataDir) {
    dataDirRemoved = true;
  } else {
    try {
      if (existsSync(dataDir)) {
        rmSync(dataDir, { recursive: true, force: true });
      }
      dataDirRemoved = !existsSync(dataDir);
    } catch (error) {
      dataDirRemoveError = error instanceof Error ? error.message : String(error);
      try {
        dataDirRemoved = !existsSync(dataDir);
      } catch {
        dataDirRemoved = false;
      }
    }
  }

  return {
    trackedPids: entries.map((entry) => entry.pid),
    aliveAfterTeardown,
    dataDir,
    dataDirRemoved,
    ...(closeError ? { closeError } : {}),
    ...(dataDirRemoveError ? { dataDirRemoveError } : {}),
  };
}

async function captureUiEvidence(page, outDir, baseName) {
  const ariaPath = join(outDir, `${baseName}.aria.txt`);
  const pngPath = join(outDir, `${baseName}.png`);
  const ariaText = await withTimeout(page.ariaSnapshot(), READY_TIMEOUT_MS, `${baseName} ariaSnapshot`);
  writeExclusiveFile(ariaPath, `${ariaText}\n`);
  await withTimeout(page.screenshot({ path: pngPath }), READY_TIMEOUT_MS, `${baseName} screenshot`);
  return {
    ariaPath,
    ariaBytes: statSync(ariaPath).size,
    pngPath,
    pngBytes: statSync(pngPath).size,
    ariaPreview: ariaText,
  };
}

async function verifyStartupHealth(electronPath, outDir) {
  const dataDir = mkdtempSync(join(tmpdir(), "chaosland-v-"));
  const resources = {
    electronApp: null,
    trackedProcesses: new Map(),
    dataDir,
  };
  const result = {
    feature: "startup-health",
    timestamp: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    smokeTestHookUsed: false,
    artifacts: {},
    assertions: {},
    ok: false,
  };

  try {
    const { requestHost } = await loadHostProtocol();
    const { page, mainPid, utilities } = await launchIsolatedApp(electronPath, dataDir, resources);

    const windowTitle = await page.title();
    const headingVisible = await page.getByRole("heading", { name: "chaosland" }).isVisible();
    const healthLocator = page.locator('#health[data-status="ok"]');
    const healthText = (await healthLocator.textContent())?.trim() ?? "";
    const healthPidAttr = await healthLocator.getAttribute("data-pid");

    const hostProc = utilities.find((proc) => proc.name === "chaosland-host");
    const mcpProc = utilities.find((proc) => proc.name === "chaosland-mcp");
    const hostEntry = hostProc?.pid ? resources.trackedProcesses.get(hostProc.pid) : null;
    const mcpEntry = mcpProc?.pid ? resources.trackedProcesses.get(mcpProc.pid) : null;

    const socketPath = join(dataDir, "run", "host.sock");
    const dbPath = join(dataDir, "chaosland.db");
    const hostHealth = await requestHost(socketPath, "health");

    const captured = await captureUiEvidence(page, outDir, "startup-health");
    result.artifacts.ui = captured;

    const checks = {
      windowTitleIsChaosland: windowTitle === "chaosland",
      headingVisible,
      uiStatusTextReady: healthText === "已就绪",
      uiPidMatchesHostPid: Boolean(hostProc) && healthPidAttr === String(hostProc.pid),
      hostUtilityAlive: isTrackedProcessAlive(hostEntry),
      mcpUtilityAlive: isTrackedProcessAlive(mcpEntry),
      ledgerFileCreated: existsSync(dbPath) && statSync(dbPath).isFile(),
      socketHealthOk:
        hostHealth.status === "ok" &&
        hostHealth.pid === hostProc?.pid &&
        hostHealth.db.journalMode === "wal" &&
        hostHealth.mcp === "attached",
      ariaSnapshotNonEmpty: captured.ariaBytes > 0 && captured.ariaPreview.includes("chaosland"),
      screenshotNonEmpty: captured.pngBytes > 0,
    };

    result.observed = {
      mainPid,
      windowTitle,
      healthText,
      healthPidAttr,
      utilities,
      hostHealth,
      dbExists: existsSync(dbPath),
    };
    result.assertions = checks;
    result.ok = Object.values(checks).every(Boolean);
    if (!result.ok) {
      throw new Error(`startup-health assertions failed: ${JSON.stringify(checks)}`);
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.ok = false;
  } finally {
    try {
      result.cleanup = await teardownTrackedResources(resources);
    } catch (cleanupError) {
      result.cleanup = {
        trackedPids: [...resources.trackedProcesses.keys()],
        aliveAfterTeardown: [],
        dataDir,
        dataDirRemoved: false,
        teardownError: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      };
    }
    if (!result.cleanup.dataDirRemoved || result.cleanup.aliveAfterTeardown.length > 0 || result.cleanup.teardownError) {
      result.ok = false;
    }
  }

  return result;
}

async function spawnSecondInstance(config, trackedProcesses) {
  const startedAt = Date.now();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(config.executablePath, config.args, {
      env: config.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) {
      registerTrackedProcess(trackedProcesses, child.pid, "electron-second-instance");
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const entry = child.pid ? trackedProcesses.get(child.pid) : null;
      if (entry?.identity) {
        signalTrackedProcess(entry, "SIGTERM");
      } else if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore already-exited child.
        }
      }
      reject(new Error(`Second instance did not exit within ${SECOND_INSTANCE_TIMEOUT_MS} ms`));
    }, SECOND_INSTANCE_TIMEOUT_MS);

    child.on("spawn", () => {
      if (child.pid) {
        registerTrackedProcess(trackedProcesses, child.pid, "electron-second-instance");
      }
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({
        pid: child.pid ?? null,
        exitCode: code,
        signal,
        elapsedMs: Date.now() - startedAt,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

async function verifyWindowTrayLifecycle(electronPath, outDir) {
  const dataDir = mkdtempSync(join(tmpdir(), "chaosland-v-"));
  const resources = {
    electronApp: null,
    trackedProcesses: new Map(),
    dataDir,
  };
  const result = {
    feature: "window-tray-lifecycle",
    timestamp: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    smokeTestHookUsed: false,
    artifacts: {},
    assertions: {},
    ok: false,
  };

  try {
    const { requestHost } = await loadHostProtocol();
    const { electronApp, page, config, mainPid, mainEntry, utilities } = await launchIsolatedApp(
      electronPath,
      dataDir,
      resources,
    );
    const socketPath = join(dataDir, "run", "host.sock");
    const hostProc = utilities.find((proc) => proc.name === "chaosland-host");
    const mcpProc = utilities.find((proc) => proc.name === "chaosland-mcp");
    const hostEntry = hostProc?.pid ? resources.trackedProcesses.get(hostProc.pid) : null;
    const mcpEntry = mcpProc?.pid ? resources.trackedProcesses.get(mcpProc.pid) : null;

    const beforeCloseState = await getWindowState(electronApp);
    const beforeEvidence = await captureUiEvidence(page, outDir, "before-close");
    result.artifacts.beforeClose = beforeEvidence;

    // Trigger real BrowserWindow close event (same path as user clicking window close button).
    await withTimeout(
      electronApp.evaluate(({ BrowserWindow }) => {
        const [win] = BrowserWindow.getAllWindows();
        if (!win) throw new Error("Expected primary BrowserWindow before close");
        win.close();
      }),
      READY_TIMEOUT_MS,
      "BrowserWindow.close()",
    );

    const afterCloseState = await pollUntil(
      async (remainingMs) => {
        const state = await getWindowState(electronApp, remainingMs);
        return state.exists && !state.destroyed && !state.visible ? state : null;
      },
      { timeoutMs: 5000, label: "BrowserWindow hidden after close" },
    );

    const healthWhileHidden = await requestHost(socketPath, "health");
    const aliveWhileHidden = {
      main: isTrackedProcessAlive(mainEntry),
      host: isTrackedProcessAlive(hostEntry),
      mcp: isTrackedProcessAlive(mcpEntry),
    };

    // Launch a real second Electron instance with the exact same CHAOSLAND_DATA_DIR.
    const secondInstance = await spawnSecondInstance(config, resources.trackedProcesses);

    const afterRestoreState = await pollUntil(
      async (remainingMs) => {
        const state = await getWindowState(electronApp, remainingMs);
        return state.exists && !state.destroyed && state.visible ? state : null;
      },
      { timeoutMs: READY_TIMEOUT_MS, label: "BrowserWindow restored by second-instance launch" },
    );

    const restoredText = (await page.locator('#health[data-status="ok"]').textContent())?.trim() ?? "";
    const restoredPidAttr = await page.locator('#health[data-status="ok"]').getAttribute("data-pid");
    const healthAfterRestore = await requestHost(socketPath, "health");
    const afterEvidence = await captureUiEvidence(page, outDir, "after-restore");
    result.artifacts.afterRestore = afterEvidence;

    const checks = {
      initiallyVisible: beforeCloseState.exists && beforeCloseState.visible && !beforeCloseState.destroyed,
      hiddenOnCloseNotDestroyed:
        afterCloseState.count === 1 && afterCloseState.exists && !afterCloseState.destroyed && !afterCloseState.visible,
      processesAliveWhileHidden: aliveWhileHidden.main && aliveWhileHidden.host && aliveWhileHidden.mcp,
      hostHealthyWhileHidden: healthWhileHidden.status === "ok" && healthWhileHidden.pid === hostProc?.pid,
      secondInstanceExitedCleanly: secondInstance.exitCode === 0,
      windowRestoredVisible: afterRestoreState.count === 1 && afterRestoreState.visible && !afterRestoreState.destroyed,
      sameHostInstancePreserved:
        restoredText === "已就绪" && restoredPidAttr === String(hostProc?.pid) && healthAfterRestore.pid === hostProc?.pid,
      beforeEvidenceNonEmpty: beforeEvidence.ariaBytes > 0 && beforeEvidence.pngBytes > 0,
      afterEvidenceNonEmpty: afterEvidence.ariaBytes > 0 && afterEvidence.pngBytes > 0,
    };

    result.observed = {
      mainPid,
      hostPid: hostProc?.pid ?? null,
      mcpPid: mcpProc?.pid ?? null,
      beforeCloseState,
      afterCloseState,
      aliveWhileHidden,
      healthWhileHidden,
      secondInstance,
      afterRestoreState,
      restoredText,
      restoredPidAttr,
      healthAfterRestore,
    };
    result.assertions = checks;
    result.ok = Object.values(checks).every(Boolean);
    if (!result.ok) {
      throw new Error(`window-tray-lifecycle assertions failed: ${JSON.stringify(checks)}`);
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.ok = false;
  } finally {
    try {
      result.cleanup = await teardownTrackedResources(resources);
    } catch (cleanupError) {
      result.cleanup = {
        trackedPids: [...resources.trackedProcesses.keys()],
        aliveAfterTeardown: [],
        dataDir,
        dataDirRemoved: false,
        teardownError: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      };
    }
    if (!result.cleanup.dataDirRemoved || result.cleanup.aliveAfterTeardown.length > 0 || result.cleanup.teardownError) {
      result.ok = false;
    }
  }

  return result;
}

async function verifyHostSocketBoundary(electronPath, outDir) {
  const dataDir = mkdtempSync(join(tmpdir(), "chaosland-v-"));
  const resources = {
    electronApp: null,
    trackedProcesses: new Map(),
    dataDir,
  };
  const result = {
    feature: "host-socket-boundary",
    timestamp: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    smokeTestHookUsed: false,
    artifacts: {},
    assertions: {},
    ok: false,
  };

  try {
    const { requestHost } = await loadHostProtocol();
    const { page, utilities } = await launchIsolatedApp(electronPath, dataDir, resources);

    const runDir = join(dataDir, "run");
    const socketPath = join(runDir, "host.sock");
    const hostProc = utilities.find((proc) => proc.name === "chaosland-host");

    const dataDirPerm = inspectPrivatePath(dataDir, "dir", 0o700);
    const runDirPerm = inspectPrivatePath(runDir, "dir", 0o700);
    const socketPerm = inspectPrivatePath(socketPath, "socket", 0o600);

    const health = await requestHost(socketPath, "health");
    const sessionOpenResp = await sendRawSocketPayload(socketPath, `${JSON.stringify({ id: 1, cmd: "session.open" })}\n`);
    const sessionCloseResp = await sendRawSocketPayload(socketPath, `${JSON.stringify({ id: 2, cmd: "session.close" })}\n`);
    const badJsonResp = await sendRawSocketPayload(socketPath, "not-json\n");

    const uiPidAttr = await page.locator('#health[data-status="ok"]').getAttribute("data-pid");
    const rendererGlobals = await withTimeout(
      page.evaluate(() => {
        const chaosland = window.chaosland;
        const chaoslandKeys = chaosland && typeof chaosland === "object" ? Object.keys(chaosland).sort() : [];
        return {
          chaoslandKeys,
          onlyHealthExposed:
            chaoslandKeys.length === 1 && chaoslandKeys[0] === "health" && typeof chaosland?.health === "function",
          hasRequire: typeof window.require !== "undefined",
          hasProcess: typeof window.process !== "undefined",
          hasModule: typeof window.module !== "undefined",
        };
      }),
      READY_TIMEOUT_MS,
      "renderer preload API and global checks",
    );

    const captured = await captureUiEvidence(page, outDir, "host-socket-boundary");
    result.artifacts.ui = captured;

    const checks = {
      dataDirMode0700: dataDirPerm.ok,
      runDirMode0700: runDirPerm.ok,
      socketMode0600: socketPerm.ok,
      healthAuthorizedAndWal:
        health.status === "ok" &&
        health.pid === hostProc?.pid &&
        String(health.pid) === uiPidAttr &&
        health.db.journalMode === "wal" &&
        health.mcp === "attached",
      sessionOpenRejected:
        sessionOpenResp.id === 1 &&
        sessionOpenResp.ok === false &&
        sessionOpenResp.error?.code === "unknown-command" &&
        sessionOpenResp.error?.message === "session.open",
      sessionCloseRejected:
        sessionCloseResp.id === 2 &&
        sessionCloseResp.ok === false &&
        sessionCloseResp.error?.code === "unknown-command" &&
        sessionCloseResp.error?.message === "session.close",
      malformedJsonRejected: badJsonResp.id === -1 && badJsonResp.ok === false && badJsonResp.error?.code === "bad-request",
      preloadApiAndNoNodeGlobals:
        rendererGlobals.onlyHealthExposed &&
        !rendererGlobals.hasRequire &&
        !rendererGlobals.hasProcess &&
        !rendererGlobals.hasModule,
      evidenceNonEmpty: captured.ariaBytes > 0 && captured.pngBytes > 0,
    };

    result.observed = {
      permissions: { dataDir: dataDirPerm, runDir: runDirPerm, socket: socketPerm },
      health,
      rejections: { sessionOpenResp, sessionCloseResp, badJsonResp },
      rendererGlobals,
    };
    result.assertions = checks;
    result.ok = Object.values(checks).every(Boolean);
    if (!result.ok) {
      throw new Error(`host-socket-boundary assertions failed: ${JSON.stringify(checks)}`);
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.ok = false;
  } finally {
    try {
      result.cleanup = await teardownTrackedResources(resources);
    } catch (cleanupError) {
      result.cleanup = {
        trackedPids: [...resources.trackedProcesses.keys()],
        aliveAfterTeardown: [],
        dataDir,
        dataDirRemoved: false,
        teardownError: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      };
    }
    if (!result.cleanup.dataDirRemoved || result.cleanup.aliveAfterTeardown.length > 0 || result.cleanup.teardownError) {
      result.ok = false;
    }
  }

  return result;
}

function extractTrailingJson(output) {
  const lines = output.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === "{") {
      const candidate = lines.slice(i).join("\n").trim();
      try {
        return JSON.parse(candidate);
      } catch {
        // Keep scanning for a valid JSON object.
      }
    }
  }
  throw new Error("Could not parse JSON report from pnpm probe:sqlite stdout");
}

async function runDetachedProcessGroup(command, args, { cwd, env, timeoutMs }) {
  const startedAtMs = Date.now() - 2000;
  let pgid = null;
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let exitCode = null;
  let exitSignal = null;
  let spawnError = null;

  try {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pgid = child.pid ?? null;

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    await new Promise((resolvePromise) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolvePromise();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        void terminateProcessGroup(pgid, startedAtMs).finally(finish);
      }, timeoutMs);

      child.on("error", (error) => {
        spawnError = error;
        finish();
      });
      child.on("close", (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        finish();
      });
    });
  } finally {
    const aliveAfterTeardown = await terminateProcessGroup(pgid, startedAtMs);
    if (aliveAfterTeardown.length > 0 && !spawnError) {
      spawnError = new Error(`Process group ${pgid} still had live members after teardown: ${aliveAfterTeardown.join(", ")}`);
    }
  }

  const aliveAfterTeardown = listProcessGroupMembers(pgid, startedAtMs).map((member) => member.pid);
  return { pgid, stdout, stderr, exitCode, exitSignal, timedOut, spawnError, aliveAfterTeardown };
}

async function verifySqliteRuntime(outDir) {
  const result = {
    feature: "sqlite-runtime",
    timestamp: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    command: "pnpm probe:sqlite",
    artifacts: {},
    assertions: {},
    ok: false,
  };

  try {
    const env = { ...process.env };
    delete env.CHAOSLAND_SMOKE_TEST;

    const proc = await runDetachedProcessGroup("pnpm", ["probe:sqlite"], {
      cwd: REPO_ROOT,
      env,
      timeoutMs: SQLITE_PROBE_TIMEOUT_MS,
    });

    const stdoutPath = join(outDir, "sqlite-probe.stdout.txt");
    const stderrPath = join(outDir, "sqlite-probe.stderr.txt");
    writeExclusiveFile(stdoutPath, proc.stdout ?? "");
    writeExclusiveFile(stderrPath, proc.stderr ?? "");

    result.artifacts.stdoutPath = stdoutPath;
    result.artifacts.stdoutBytes = statSync(stdoutPath).size;
    result.artifacts.stderrPath = stderrPath;
    result.artifacts.stderrBytes = statSync(stderrPath).size;
    result.exitCode = proc.exitCode;
    result.cleanup = {
      pgid: proc.pgid,
      timedOut: proc.timedOut,
      aliveAfterTeardown: proc.aliveAfterTeardown,
    };

    if (proc.timedOut) {
      throw new Error(`pnpm probe:sqlite timed out after ${SQLITE_PROBE_TIMEOUT_MS} ms (process group ${proc.pgid} terminated)`);
    }
    if (proc.spawnError) {
      throw proc.spawnError;
    }
    if (proc.exitCode !== 0) {
      throw new Error(`pnpm probe:sqlite exited with status ${proc.exitCode} (signal: ${proc.exitSignal ?? "none"})`);
    }

    const report = extractTrailingJson(proc.stdout ?? "");
    const reportPath = join(outDir, "sqlite-probe.report.json");
    writeExclusiveFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    result.artifacts.reportPath = reportPath;

    const expectedMinChecks = process.platform === "darwin" && process.arch === "arm64" ? 7 : 6;
    const checks = {
      exitCodeZero: proc.exitCode === 0,
      processGroupClean: proc.aliveAfterTeardown.length === 0,
      stderrLogExists: existsSync(stderrPath),
      walEnabled: report.writer?.journalMode === "wal",
      readerQueryOnly: report.reader?.queryOnly === 1,
      readerLayer1Blocked: report.reader?.layer1WriteError?.errcode === 8,
      readerLayer2Blocked:
        report.reader?.layer2AfterQueryOnlyOffError?.errcode === 8 && report.reader?.layer2RawRoError?.errcode === 8,
      recursiveTriggersAndSecureDelete:
        report.writer?.recursiveTriggers === 1 &&
        report.writer?.replaceBlocked === "no-delete" &&
        report.writer?.secureDelete === 1 &&
        report.writer?.canaryCleared === true,
      fts5TrigramCjkAndLatin:
        Array.isArray(report.writer?.ftsZh) &&
        report.writer.ftsZh.includes("半导体观察") &&
        Array.isArray(report.writer?.ftsEn) &&
        report.writer.ftsEn.includes("Apple"),
      onlineBackupsVerified:
        Number(report.writer?.backupPages) > 0 &&
        Array.isArray(report.writer?.vacuumRows) &&
        report.writer.vacuumRows.length === 1 &&
        Array.isArray(report.writer?.backupRows) &&
        report.writer.backupRows.length === 1,
      distinctUtilityProcesses:
        Number(report.writer?.pid) > 0 && Number(report.reader?.pid) > 0 && report.writer.pid !== report.reader.pid,
      builtinNodeSqlite: report.writer?.sqliteIsBuiltin === true,
      checksPassedMeetsPlatform: Number(report.checksPassed) >= expectedMinChecks,
    };

    result.observed = {
      electron: report.electron,
      node: report.node,
      sqliteVersion: report.writer?.sqliteVersion,
      macosArm64Verified: report.macosArm64Verified,
      checksPassed: report.checksPassed,
    };
    result.assertions = checks;
    result.ok = Object.values(checks).every(Boolean);
    if (!result.ok) {
      throw new Error(`sqlite-runtime assertions failed: ${JSON.stringify(checks)}`);
    }
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.ok = false;
  }

  return result;
}

async function runVerify(feature, outArg) {
  if (!FEATURES.includes(feature)) {
    throw new Error(`Invalid --feature "${feature ?? ""}". Expected one of: ${FEATURES.join(", ")}`);
  }

  const dist = checkDistArtifacts();
  if (!dist.ok && feature !== "sqlite-runtime") {
    throw new Error("Missing built dist artifacts. Run `pnpm build` before running verify.");
  }

  const electron = resolveElectronBinary({ readOnly: true });
  if (!electron.ok) {
    const hint = electron.remediation ? ` Run \`${electron.remediation}\` first.` : "";
    throw new Error(`Electron binary unavailable: ${electron.error}.${hint}`);
  }

  const outDir = createExclusiveOutDir(outArg, feature);

  let report;
  if (feature === "startup-health") {
    report = await verifyStartupHealth(electron.path, outDir);
  } else if (feature === "window-tray-lifecycle") {
    report = await verifyWindowTrayLifecycle(electron.path, outDir);
  } else if (feature === "host-socket-boundary") {
    report = await verifyHostSocketBoundary(electron.path, outDir);
  } else {
    report = await verifySqliteRuntime(outDir);
  }

  const evidencePath = join(outDir, "evidence.json");
  report.outDir = outDir;
  report.evidencePath = evidencePath;
  writeExclusiveFile(evidencePath, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exit(report.ok ? 0 : 1);
}

try {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    process.exit(0);
  }
  if (command === "doctor") {
    await runDoctor(options["data-dir"]);
  } else {
    await runVerify(options.feature, options.out);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  printUsage();
  process.exit(1);
}
