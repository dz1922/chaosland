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
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const DESKTOP_DIR = join(REPO_ROOT, "apps", "desktop");
const desktopRequire = createRequire(join(DESKTOP_DIR, "package.json"));

const FEATURES = ["startup-health", "window-tray-lifecycle", "host-socket-boundary", "sqlite-runtime"];
const READY_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 10_000;
const SECOND_INSTANCE_TIMEOUT_MS = 15_000;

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
      `  drive-chaosland.mjs verify --feature <${FEATURES.join("|")}> --out <evidence-dir>`,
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
          error: "Electron binary not yet installed (path.txt missing); run pnpm smoke or pnpm probe:sqlite once to download it",
        };
      }
    } else {
      electronPath = desktopRequire("electron");
    }
    if (typeof electronPath !== "string" || electronPath.length === 0) {
      return { ok: false, path: null, error: "electron package did not return a binary path" };
    }
    accessSync(electronPath, constants.X_OK);
    return { ok: true, path: electronPath };
  } catch (error) {
    return { ok: false, path: null, error: error instanceof Error ? error.message : String(error) };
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

function isPidAlive(pid) {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function sleep(ms) {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function pollUntil(predicate, { timeoutMs = READY_TIMEOUT_MS, intervalMs = 100, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await predicate();
    if (lastValue) return lastValue;
    await sleep(intervalMs);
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

async function getUtilityProcesses(electronApp) {
  return electronApp.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .filter((metric) => metric.type === "Utility")
      .map(({ pid, name, serviceName }) => ({ pid, name, serviceName })),
  );
}

async function getWindowState(electronApp) {
  return electronApp.evaluate(({ BrowserWindow }) => {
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
  });
}

async function launchIsolatedApp(electronPath, dataDir, trackedPids) {
  const { _electron } = desktopRequire("playwright-core");
  const config = getLaunchConfig(electronPath, dataDir);
  const electronApp = await _electron.launch(config);
  const mainPid = electronApp.process().pid;
  if (mainPid) trackedPids.add(mainPid);

  const page = await electronApp.firstWindow({ timeout: READY_TIMEOUT_MS });
  const healthOutput = page.locator('#health[data-status="ok"]');
  await healthOutput.waitFor({ timeout: READY_TIMEOUT_MS });

  const utilities = await pollUntil(
    async () => {
      const procs = await getUtilityProcesses(electronApp);
      const names = procs.map((proc) => proc.name);
      return names.includes("chaosland-host") && names.includes("chaosland-mcp") ? procs : null;
    },
    { timeoutMs: READY_TIMEOUT_MS, label: "chaosland-host and chaosland-mcp utility processes" },
  );

  for (const proc of utilities) {
    if (proc.pid) trackedPids.add(proc.pid);
  }

  return { electronApp, page, config, mainPid, utilities };
}

async function teardownTrackedResources({ electronApp, trackedPids, dataDir }) {
  if (electronApp) {
    try {
      await Promise.race([
        electronApp.close(),
        sleep(CLOSE_TIMEOUT_MS).then(() => {
          throw new Error("electronApp.close() timed out");
        }),
      ]);
    } catch {
      // Fallback to targeted PID termination below.
    }
  }

  // Wait briefly for graceful child teardown after main exits.
  const gracefulDeadline = Date.now() + 3000;
  while (Date.now() < gracefulDeadline && [...trackedPids].some((pid) => isPidAlive(pid))) {
    await sleep(100);
  }

  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited.
      }
    }
  }

  const termDeadline = Date.now() + 2000;
  while (Date.now() < termDeadline && [...trackedPids].some((pid) => isPidAlive(pid))) {
    await sleep(100);
  }

  for (const pid of trackedPids) {
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }

  await sleep(100);
  const aliveAfterTeardown = [...trackedPids].filter((pid) => isPidAlive(pid));

  if (dataDir && existsSync(dataDir)) {
    rmSync(dataDir, { recursive: true, force: true });
  }
  const dataDirRemoved = !dataDir || !existsSync(dataDir);

  return {
    trackedPids: [...trackedPids],
    aliveAfterTeardown,
    dataDir,
    dataDirRemoved,
  };
}

async function captureUiEvidence(page, outDir, baseName) {
  const ariaPath = join(outDir, `${baseName}.aria.txt`);
  const pngPath = join(outDir, `${baseName}.png`);
  const ariaText = await page.ariaSnapshot();
  writeFileSync(ariaPath, `${ariaText}\n`, "utf8");
  await page.screenshot({ path: pngPath });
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
  const trackedPids = new Set();
  let electronApp;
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
    const launched = await launchIsolatedApp(electronPath, dataDir, trackedPids);
    electronApp = launched.electronApp;
    const { page, mainPid, utilities } = launched;

    const windowTitle = await page.title();
    const headingVisible = await page.getByRole("heading", { name: "chaosland" }).isVisible();
    const healthLocator = page.locator('#health[data-status="ok"]');
    const healthText = (await healthLocator.textContent())?.trim() ?? "";
    const healthPidAttr = await healthLocator.getAttribute("data-pid");

    const hostProc = utilities.find((proc) => proc.name === "chaosland-host");
    const mcpProc = utilities.find((proc) => proc.name === "chaosland-mcp");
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
      hostUtilityAlive: Boolean(hostProc) && isPidAlive(hostProc.pid),
      mcpUtilityAlive: Boolean(mcpProc) && isPidAlive(mcpProc.pid),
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
    result.cleanup = await teardownTrackedResources({ electronApp, trackedPids, dataDir });
    if (!result.cleanup.dataDirRemoved || result.cleanup.aliveAfterTeardown.length > 0) {
      result.ok = false;
    }
  }

  return result;
}

async function spawnSecondInstance(config, trackedPids) {
  const startedAt = Date.now();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(config.executablePath, config.args, {
      env: config.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) trackedPids.add(child.pid);

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child.
      }
      reject(new Error(`Second instance did not exit within ${SECOND_INSTANCE_TIMEOUT_MS} ms`));
    }, SECOND_INSTANCE_TIMEOUT_MS);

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
  const trackedPids = new Set();
  let electronApp;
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
    const launched = await launchIsolatedApp(electronPath, dataDir, trackedPids);
    electronApp = launched.electronApp;
    const { page, config, mainPid, utilities } = launched;
    const socketPath = join(dataDir, "run", "host.sock");
    const hostProc = utilities.find((proc) => proc.name === "chaosland-host");
    const mcpProc = utilities.find((proc) => proc.name === "chaosland-mcp");

    const beforeCloseState = await getWindowState(electronApp);
    const beforeEvidence = await captureUiEvidence(page, outDir, "before-close");
    result.artifacts.beforeClose = beforeEvidence;

    // Trigger real BrowserWindow close event (same path as user clicking window close button).
    await electronApp.evaluate(({ BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows();
      if (!win) throw new Error("Expected primary BrowserWindow before close");
      win.close();
    });

    const afterCloseState = await pollUntil(
      async () => {
        const state = await getWindowState(electronApp);
        return state.exists && !state.destroyed && !state.visible ? state : null;
      },
      { timeoutMs: 5000, label: "BrowserWindow hidden after close" },
    );

    const healthWhileHidden = await requestHost(socketPath, "health");
    const aliveWhileHidden = {
      main: isPidAlive(mainPid),
      host: Boolean(hostProc) && isPidAlive(hostProc.pid),
      mcp: Boolean(mcpProc) && isPidAlive(mcpProc.pid),
    };

    // Launch a real second Electron instance with the exact same CHAOSLAND_DATA_DIR.
    const secondInstance = await spawnSecondInstance(config, trackedPids);

    const afterRestoreState = await pollUntil(
      async () => {
        const state = await getWindowState(electronApp);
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
    result.cleanup = await teardownTrackedResources({ electronApp, trackedPids, dataDir });
    if (!result.cleanup.dataDirRemoved || result.cleanup.aliveAfterTeardown.length > 0) {
      result.ok = false;
    }
  }

  return result;
}

async function verifyHostSocketBoundary(electronPath, outDir) {
  const dataDir = mkdtempSync(join(tmpdir(), "chaosland-v-"));
  const trackedPids = new Set();
  let electronApp;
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
    const launched = await launchIsolatedApp(electronPath, dataDir, trackedPids);
    electronApp = launched.electronApp;
    const { page, utilities } = launched;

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
    const rendererGlobals = await page.evaluate(() => ({
      hasChaoslandBridge: typeof window.chaosland === "object" && typeof window.chaosland.health === "function",
      hasRequire: typeof window.require !== "undefined",
      hasProcess: typeof window.process !== "undefined",
    }));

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
      rendererSandboxed: rendererGlobals.hasChaoslandBridge && !rendererGlobals.hasRequire && !rendererGlobals.hasProcess,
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
    result.cleanup = await teardownTrackedResources({ electronApp, trackedPids, dataDir });
    if (!result.cleanup.dataDirRemoved || result.cleanup.aliveAfterTeardown.length > 0) {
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

    const proc = spawnSync("pnpm", ["probe:sqlite"], {
      cwd: REPO_ROOT,
      env,
      encoding: "utf8",
      timeout: 120_000,
    });

    const stdoutPath = join(outDir, "sqlite-probe.stdout.txt");
    const stderrPath = join(outDir, "sqlite-probe.stderr.txt");
    writeFileSync(stdoutPath, proc.stdout ?? "", "utf8");
    writeFileSync(stderrPath, proc.stderr ?? "", "utf8");

    result.artifacts.stdoutPath = stdoutPath;
    result.artifacts.stderrPath = stderrPath;
    result.exitCode = proc.status;

    if (proc.error) {
      throw proc.error;
    }
    if (proc.status !== 0) {
      throw new Error(`pnpm probe:sqlite exited with status ${proc.status}`);
    }

    const report = extractTrailingJson(proc.stdout ?? "");
    const reportPath = join(outDir, "sqlite-probe.report.json");
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    result.artifacts.reportPath = reportPath;

    const expectedMinChecks = process.platform === "darwin" && process.arch === "arm64" ? 7 : 6;
    const checks = {
      exitCodeZero: proc.status === 0,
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
  if (!outArg) {
    throw new Error("Missing required --out <evidence-dir>");
  }

  const outDir = resolve(outArg);
  mkdirSync(outDir, { recursive: true });

  const dist = checkDistArtifacts();
  if (!dist.ok && feature !== "sqlite-runtime") {
    throw new Error("Missing built dist artifacts. Run `pnpm build` before running verify.");
  }

  const electron = resolveElectronBinary();
  if (!electron.ok) {
    throw new Error(`Electron binary unavailable: ${electron.error}`);
  }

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
  report.evidencePath = evidencePath;
  writeFileSync(evidencePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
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
