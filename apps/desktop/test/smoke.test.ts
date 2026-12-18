import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HostResponse, type McpSession, requestHost } from "@chaosland/host/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { _electron, type ElectronApplication } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startStatusNotifierWatcher } from "./status-notifier-watcher.js";

const APP_DIR = join(import.meta.dirname, "..");
const electronPath = createRequire(import.meta.url)("electron") as string;
const isLinux = process.platform === "linux";

let watcher: Awaited<ReturnType<typeof startStatusNotifierWatcher>> | undefined;
let app: ElectronApplication;
let dataDir: string;

beforeAll(async () => {
  if (isLinux) {
    watcher = await startStatusNotifierWatcher();
  }
  dataDir = mkdtempSync(join(tmpdir(), "chaosland-smoke-"));
  const launchArgs =
    isLinux && (process.env.CI || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1") ? ["--no-sandbox", APP_DIR] : [APP_DIR];
  app = await _electron.launch({
    executablePath: electronPath,
    args: launchArgs,
    env: { ...process.env, CHAOSLAND_DATA_DIR: dataDir, CHAOSLAND_SMOKE_TEST: "1" },
  });
});

afterAll(async () => {
  await app?.close();
  watcher?.close();
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

const inspectTray = () =>
  app.evaluate(({ Tray }) => {
    const tray = (globalThis as Record<symbol, unknown>)[Symbol.for("chaosland.desktop.tray")];
    if (!(tray instanceof Tray)) {
      return { exists: false, destroyed: true, bounds: { x: 0, y: 0, width: 0, height: 0 } };
    }
    return {
      exists: true,
      destroyed: tray.isDestroyed(),
      bounds: tray.getBounds(),
    };
  });

const utilityProcesses = () =>
  app.evaluate(({ app }) =>
    app
      .getAppMetrics()
      .filter((metric) => metric.type === "Utility")
      .map(({ pid, name, serviceName }) => ({ pid, name, serviceName })),
  );

const openMcpSession = (ttlMs?: number) =>
  app.evaluate(async (_electronApi, requestedTtl) => {
    const control = (globalThis as Record<symbol, unknown>)[Symbol.for("chaosland.desktop.sessions")] as {
      openSession(options?: { ttlMs?: number }): Promise<McpSession>;
    };
    return control.openSession(requestedTtl === undefined ? undefined : { ttlMs: requestedTtl });
  }, ttlMs);

const closeMcpSession = (sessionId: string) =>
  app.evaluate(async (_electronApi, targetSessionId) => {
    const control = (globalThis as Record<symbol, unknown>)[Symbol.for("chaosland.desktop.sessions")] as {
      closeSession(id: string): Promise<void>;
    };
    await control.closeSession(targetSessionId);
  }, sessionId);

const socketPath = () => join(dataDir, "run", "host.sock");

function sendRawHostCommand(path: string, payload: unknown): Promise<HostResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let data = "";
    socket.on("error", reject);
    socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("close", () => {
      try {
        resolve(JSON.parse(data.trim()) as HostResponse);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function callMcpHealth(url: string, token: string): Promise<Record<string, unknown>> {
  const client = new Client({ name: "smoke", version: "0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["health"]);
    const result = await client.callTool({ name: "health", arguments: {} });
    const [content] = result.content as { type: string; text: string }[];
    return JSON.parse(content?.text ?? "{}") as Record<string, unknown>;
  } finally {
    await client.close();
  }
}

describe("desktop shell", () => {
  it("shows a tray icon", async () => {
    await expect.poll(inspectTray, { timeout: 15_000 }).toMatchObject({ exists: true, destroyed: false });
    if (isLinux) {
      await expect.poll(() => watcher?.registered.length ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
    } else if (process.platform === "darwin") {
      const state = await inspectTray();
      expect(state.bounds.width).toBeGreaterThan(0);
      expect(state.bounds.height).toBeGreaterThan(0);
    }
  });

  it("runs host and mcp as live utility processes", async () => {
    await expect
      .poll(async () => (await utilityProcesses()).map((p) => p.name).sort(), { timeout: 15_000 })
      .toEqual(expect.arrayContaining(["chaosland-host", "chaosland-mcp"]));
    for (const { name, pid } of await utilityProcesses()) {
      if (name?.startsWith("chaosland-")) expect(() => process.kill(pid, 0)).not.toThrow();
    }
  });

  it("delivers host health to the window over the socket", async () => {
    const page = await app.firstWindow();
    const output = page.locator('#health[data-status="ok"]');
    await output.waitFor({ timeout: 15_000 });
    const host = (await utilityProcesses()).find((p) => p.name === "chaosland-host");
    expect(await output.getAttribute("data-pid")).toBe(String(host?.pid));
    expect(await output.textContent()).toBe("已就绪");
    expect((await requestHost(socketPath(), "health")).db.journalMode).toBe("wal");
  });

  it("rejects session.open on host.sock and enforces MCP session isolation, revocation, and TTL expiry", async () => {
    const rejected = await sendRawHostCommand(socketPath(), { id: 1, cmd: "session.open" });
    expect(rejected).toEqual({
      id: 1,
      ok: false,
      error: { code: "unknown-command", message: "session.open" },
    });

    const sessionA = await openMcpSession();
    const sessionB = await openMcpSession();
    expect(sessionA.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(sessionB.url).toBe(sessionA.url);
    expect(sessionA.sessionId).not.toBe(sessionB.sessionId);

    const post = (url: string, headers: Record<string, string>) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });

    expect((await post(sessionA.url, {})).status).toBe(401);
    expect((await post(sessionA.url, { authorization: "Bearer not-a-session" })).status).toBe(401);

    const mcp = (await utilityProcesses()).find((p) => p.name === "chaosland-mcp");
    const healthA = await callMcpHealth(sessionA.url, sessionA.token);
    const healthB = await callMcpHealth(sessionB.url, sessionB.token);
    expect(healthA).toMatchObject({ status: "ok", pid: mcp?.pid, sessionId: sessionA.sessionId, ledger: { queryOnly: true } });
    expect(healthB).toMatchObject({ status: "ok", pid: mcp?.pid, sessionId: sessionB.sessionId, ledger: { queryOnly: true } });

    await closeMcpSession(sessionA.sessionId);
    expect((await post(sessionA.url, { authorization: `Bearer ${sessionA.token}` })).status).toBe(401);
    expect((await post(sessionB.url, { authorization: `Bearer ${sessionB.token}` })).status).toBe(200);
    await closeMcpSession(sessionB.sessionId);

    // Invalid TTL must be rejected without crashing the mcp utilityProcess.
    await expect(openMcpSession(-1)).rejects.toThrow(/positive finite integer/);

    const shortLived = await openMcpSession(120);
    expect(shortLived.expiresAt).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await post(shortLived.url, { authorization: `Bearer ${shortLived.token}` })).status).toBe(401);
  });

  it("renders P3-a main UI with 4-way grouping, currency/date switching (<100ms), V2 display conservation, lineage drawer, sync & settings", async () => {
    const page = await app.firstWindow();

    // Wait for initial seeded portfolio overview to load
    const totalEl = page.locator("#summary-total-display");
    await expect.poll(async () => (await totalEl.textContent()) ?? "", { timeout: 15_000 }).toMatch(/^\$/);

    // Gap banner should be visible on latest date 2026-06-18 (A-share timeout carried forward, never zeroed)
    expect(await page.locator("#gaps-section").isVisible()).toBe(true);
    expect(await page.locator("#gaps-list").textContent()).toContain("A 股证券账户");
    expect(await page.locator("#summary-completeness").getAttribute("data-incomplete")).toBe("true");

    // Verify 4 grouping modes work and preserve exact total display value
    const initialTotalDecimal = await totalEl.getAttribute("data-decimal");
    expect(initialTotalDecimal).toBeTruthy();

    for (const mode of ["account", "market", "assetClass", "instrument"] as const) {
      await page.locator(`button[data-group-by="${mode}"]`).click();
      await expect
        .poll(async () => await page.locator(`button[data-group-by="${mode}"]`).getAttribute("aria-pressed"), {
          timeout: 5_000,
        })
        .toBe("true");
      const groupCount = await page.locator("#holdings-groups .group-card").count();
      expect(groupCount).toBeGreaterThan(0);
      expect(await totalEl.getAttribute("data-decimal")).toBe(initialTotalDecimal);
    }

    // Switch display currency USD -> CNY and verify display-layer V2 conservation (sum of row deltas === total delta)
    await page.locator("#currency-select").selectOption("CNY");
    await expect.poll(async () => (await totalEl.textContent()) ?? "", { timeout: 10_000 }).toMatch(/^¥/);

    const verifyDisplayedDailyChangesConservation = async () => {
      const { rowDeltas, totalDelta, matchFlag } = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll<HTMLButtonElement>("#changes-list button[data-change-delta]"));
        return {
          rowDeltas: btns.map((b) => b.dataset.changeDelta ?? "0"),
          totalDelta: document.getElementById("changes-total")?.dataset.decimal ?? "0",
          matchFlag: document.getElementById("changes-match-pill")?.dataset.matched ?? "false",
        };
      });
      expect(rowDeltas.length).toBeGreaterThan(0);
      expect(matchFlag).toBe("true");
      const toCents = (s: string) => Math.round(Number(s) * 100);
      const sumCents = rowDeltas.reduce((acc, v) => acc + toCents(v), 0);
      expect(sumCents).toBe(toCents(totalDelta));
    };

    await verifyDisplayedDailyChangesConservation();

    // Historical date switching + hot-read UI response latency (< 100ms)
    // Warm up one switch first, then measure switching across historical dates
    await page.locator("#date-select").selectOption("2026-06-17");
    await expect
      .poll(async () => (await page.locator("#summary-date-caption").textContent()) ?? "", { timeout: 5_000 })
      .toContain("2026-06-17");
    await verifyDisplayedDailyChangesConservation();

    const switchLatencyMs = await page.evaluate(async () => {
      const select = document.getElementById("date-select") as HTMLSelectElement;
      const caption = document.getElementById("summary-date-caption") as HTMLElement;
      const start = performance.now();
      select.value = "2026-06-16";
      select.dispatchEvent(new Event("change"));
      await new Promise<void>((resolve) => {
        const check = () => {
          if (caption.textContent?.includes("2026-06-16")) {
            resolve();
            return;
          }
          requestAnimationFrame(check);
        };
        check();
      });
      return performance.now() - start;
    });
    expect(switchLatencyMs).toBeLessThan(100);
    expect(await page.locator("#gaps-section").isVisible()).toBe(false);
    await verifyDisplayedDailyChangesConservation();

    // Click a displayed number to open the lineage drawer and verify full provenance fields
    await page.locator("#holdings-groups button[data-lineage-id]").first().click();
    await expect.poll(async () => await page.locator("#lineage-drawer").isVisible(), { timeout: 5_000 }).toBe(true);
    expect((await page.locator("#lineage-title").textContent())?.length).toBeGreaterThan(0);
    expect(await page.locator("#lineage-ref").textContent()).toContain("快照");
    expect(await page.locator("#lineage-breakdown li").count()).toBeGreaterThan(0);
    await page.locator("#lineage-close").click();
    await expect.poll(async () => await page.locator("#lineage-drawer").isVisible(), { timeout: 5_000 }).toBe(false);

    // Navigate to Sync tab and trigger a manual sync
    await page.locator('button[data-tab="sync"]').click();
    expect(await page.locator("#page-sync").isVisible()).toBe(true);
    await expect
      .poll(async () => await page.locator("#sync-runs-list .sync-run-card").count(), { timeout: 5_000 })
      .toBeGreaterThan(0);
    const runsBefore = await page.locator("#sync-runs-list .sync-run-card").count();
    await page.locator("#sync-trigger-btn").click();
    await expect
      .poll(async () => await page.locator("#sync-runs-list .sync-run-card").count(), { timeout: 10_000 })
      .toBe(runsBefore + 1);

    // Navigate to Settings tab, save default display currency & snapshot time, and verify persistence
    await page.locator('button[data-tab="settings"]').click();
    expect(await page.locator("#page-settings").isVisible()).toBe(true);
    await expect.poll(async () => await page.locator("#settings-currency").inputValue(), { timeout: 5_000 }).toBeTruthy();
    await page.locator("#settings-currency").selectOption("HKD");
    await page.locator("#settings-snapshot-time").fill("06:00");
    await page.locator("#settings-save-btn").click();
    await expect
      .poll(async () => (await page.locator("#settings-feedback").textContent()) ?? "", { timeout: 5_000 })
      .toContain("已保存");
    expect(await page.locator("#currency-select").inputValue()).toBe("HKD");
  });
});
