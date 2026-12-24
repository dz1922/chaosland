import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HostResponse, type McpSession, requestHost } from "@chaosland/host/protocol";
import { asUntrusted, parseCurrency, parseDecimal, parseInstant } from "@chaosland/kernel";
import { createLedgerRepository, openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { _electron, type ElectronApplication } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";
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

const killHostProcess = () =>
  app.evaluate(() => {
    const proc = (globalThis as Record<symbol, unknown>)[Symbol.for("chaosland.desktop.hostProc")] as
      | { kill(): boolean }
      | undefined;
    return proc ? proc.kill() : false;
  });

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
const readerSocketPath = () => join(dataDir, "run", "reader.sock");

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

  it("runs host, independent reader, and mcp as live utility processes", async () => {
    await expect
      .poll(async () => (await utilityProcesses()).map((p) => p.name).sort(), { timeout: 15_000 })
      .toEqual(expect.arrayContaining(["chaosland-host", "chaosland-mcp", "chaosland-reader"]));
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

    await expect(openMcpSession(-1)).rejects.toThrow(/positive finite integer/);

    const shortLived = await openMcpSession(120);
    expect(shortLived.expiresAt).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await post(shortLived.url, { authorization: `Bearer ${shortLived.token}` })).status).toBe(401);
  });

  it("starts with empty real ledger, switches to isolated demo ledger, verifies 4-way grouping/V2/lineage/sync/settings, and keeps reading history after host crash", async () => {
    const page = await app.firstWindow();

    // Blocker 1: Fresh live ledger starts empty, demo-ledger.db does not exist yet
    await expect.poll(async () => await page.locator("#empty-live-state").isVisible(), { timeout: 15_000 }).toBe(true);
    expect(await page.locator("#empty-live-state").textContent()).toContain("还没有账户");
    expect(existsSync(join(dataDir, "demo-ledger.db"))).toBe(false);

    // Triggering sync in live mode does NOT fabricate fake snapshots
    await page.locator('button[data-tab="sync"]').click();
    await page.locator("#sync-trigger-btn").click();
    await expect
      .poll(async () => (await page.locator("#sync-feedback").textContent()) ?? "", { timeout: 5_000 })
      .toContain("未连接来源");
    expect(await page.locator("#sync-runs-list .sync-run-card").count()).toBe(0);

    // Switch back to portfolio tab and enter isolated demo mode explicitly
    await page.locator('button[data-tab="portfolio"]').click();
    await page.locator("#enter-demo-btn").click();

    await expect.poll(async () => await page.locator("#demo-mode-banner").isVisible(), { timeout: 15_000 }).toBe(true);
    expect(existsSync(join(dataDir, "demo-ledger.db"))).toBe(true);

    const totalEl = page.locator("#summary-total-display");
    await expect.poll(async () => (await totalEl.textContent()) ?? "", { timeout: 15_000 }).toMatch(/^\$/);

    // Gap banner visible on latest demo date 2026-06-18 (A-share account failed & carried forward)
    expect(await page.locator("#gaps-section").isVisible()).toBe(true);
    expect(await page.locator("#gaps-list").textContent()).toContain("演示 A 股账户");

    // Verify 4 grouping modes preserve exact total display value
    const initialTotalDecimal = await totalEl.getAttribute("data-decimal");
    expect(initialTotalDecimal).toBeTruthy();
    for (const mode of ["account", "market", "assetClass", "instrument"] as const) {
      await page.locator(`button[data-group-by="${mode}"]`).click();
      await expect
        .poll(async () => await page.locator(`button[data-group-by="${mode}"]`).getAttribute("aria-pressed"), {
          timeout: 5_000,
        })
        .toBe("true");
      expect(await page.locator("#holdings-groups .group-card").count()).toBeGreaterThan(0);
      expect(await totalEl.getAttribute("data-decimal")).toBe(initialTotalDecimal);
    }

    // Switch display currency USD -> CNY and verify independent 4-figure V2 closure
    await page.locator("#currency-select").selectOption("CNY");
    await expect.poll(async () => (await totalEl.textContent()) ?? "", { timeout: 10_000 }).toMatch(/^¥/);

    const verifyDisplayedDailyChangesConservation = async () => {
      const { prevTotal, currTotal, rowDeltas, sumDisplay, totalDelta, matchFlag } = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll<HTMLButtonElement>("#changes-list button[data-change-delta]"));
        return {
          prevTotal: document.getElementById("changes-prev-total")?.dataset.decimal ?? "0",
          currTotal: document.getElementById("changes-curr-total")?.dataset.decimal ?? "0",
          rowDeltas: btns.map((b) => b.dataset.changeDelta ?? "0"),
          sumDisplay: document.getElementById("changes-sum")?.dataset.decimal ?? "0",
          totalDelta: document.getElementById("changes-total")?.dataset.decimal ?? "0",
          matchFlag: document.getElementById("changes-match-pill")?.dataset.matched ?? "false",
        };
      });
      expect(rowDeltas.length).toBeGreaterThan(0);
      expect(matchFlag).toBe("true");
      const toCents = (s: string) => Math.round(Number(s) * 100);
      const sumCents = rowDeltas.reduce((acc, v) => acc + toCents(v), 0);
      expect(toCents(currTotal) - toCents(prevTotal)).toBe(toCents(totalDelta));
      expect(sumCents).toBe(toCents(sumDisplay));
      expect(sumCents).toBe(toCents(totalDelta));
    };

    await verifyDisplayedDailyChangesConservation();

    // Historical date switching + hot-read UI response latency (< 100ms)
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

    // Important I7: Unauthenticated same-machine socket clients must NOT read holdings or trigger writes!
    const unauthOverview = await sendRawHostCommand(readerSocketPath(), { id: 101, cmd: "portfolio.overview" });
    expect(unauthOverview).toEqual({
      id: 101,
      ok: false,
      error: { code: "unauthorized", message: "未经授权的访问" },
    });
    const unauthLineage = await sendRawHostCommand(readerSocketPath(), {
      id: 102,
      cmd: "portfolio.lineage",
      params: { lineageKey: "val:instrument:inst:1" },
    });
    expect(unauthLineage).toEqual({
      id: 102,
      ok: false,
      error: { code: "unauthorized", message: "未经授权的访问" },
    });
    const unauthSync = await sendRawHostCommand(socketPath(), { id: 103, cmd: "sync.trigger" });
    expect(unauthSync).toEqual({
      id: 103,
      ok: false,
      error: { code: "unauthorized", message: "未经授权的访问" },
    });
    // Health probe on reader.sock remains public for diagnostics.
    const readerHealth = await sendRawHostCommand(readerSocketPath(), { id: 104, cmd: "health" });
    expect(readerHealth.ok).toBe(true);

    // Lazy lineage drawer with per-account entries + Important I5 row-bound snapshot context check
    const firstLineageBtn = page.locator("#holdings-groups button[data-lineage-key]").first();
    expect(await firstLineageBtn.getAttribute("data-snapshot-date")).toBe("2026-06-16");
    expect(await firstLineageBtn.getAttribute("data-snapshot-currency")).toBe("CNY");
    expect(await firstLineageBtn.getAttribute("data-snapshot-ledger-mode")).toBe("demo");
    await firstLineageBtn.click();
    await expect.poll(async () => await page.locator("#lineage-drawer").isVisible(), { timeout: 5_000 }).toBe(true);
    expect(await page.locator("#lineage-accounts .lineage-account-card").count()).toBeGreaterThan(0);
    await page.locator("#lineage-close").click();
    await expect.poll(async () => await page.locator("#lineage-drawer").isVisible(), { timeout: 5_000 }).toBe(false);

    // Demo sync tab
    await page.locator('button[data-tab="sync"]').click();
    await expect
      .poll(async () => await page.locator("#sync-runs-list .sync-run-card").count(), { timeout: 5_000 })
      .toBeGreaterThan(0);
    const runsBefore = await page.locator("#sync-runs-list .sync-run-card").count();
    await page.locator("#sync-trigger-btn").click();
    await expect
      .poll(async () => await page.locator("#sync-runs-list .sync-run-card").count(), { timeout: 10_000 })
      .toBe(runsBefore + 1);

    // Settings tab persistence in demo ledger
    await page.locator('button[data-tab="settings"]').click();
    await expect.poll(async () => await page.locator("#settings-currency").inputValue(), { timeout: 5_000 }).toBeTruthy();
    await page.locator("#settings-currency").selectOption("HKD");
    await page.locator("#settings-snapshot-time").fill("06:00");
    await page.locator("#settings-save-btn").click();
    await expect
      .poll(async () => (await page.locator("#settings-feedback").textContent()) ?? "", { timeout: 5_000 })
      .toContain("已保存");
    expect(await page.locator("#currency-select").inputValue()).toBe("HKD");

    // Ledger mode controls live in Settings, not in the minimal sidebar footer.
    expect(await page.locator(".sidebar-footer #ledger-mode-toggle-btn").count()).toBe(0);
    expect(await page.locator(".sidebar-footer #sidebar-theme").count()).toBe(0);
    expect(await page.locator("#ledger-current").textContent()).toBe("演示账本");
    expect(await page.locator("#ledger-mode-toggle-btn").isVisible()).toBe(true);
    expect(await page.locator("#ledger-mode-toggle-btn").textContent()).toBe("返回正式账本");

    // Exit demo mode via demo banner -> real ledger is still completely untouched and empty!
    await page.locator('button[data-tab="portfolio"]').click();
    await page.locator("#exit-demo-btn").click();
    await expect.poll(async () => await page.locator("#empty-live-state").isVisible(), { timeout: 10_000 }).toBe(true);
    await page.locator('button[data-tab="settings"]').click();
    expect(await page.locator("#ledger-current").textContent()).toBe("正式账本");
    expect(await page.locator("#ledger-mode-toggle-btn").isVisible()).toBe(true);
    expect(await page.locator("#ledger-mode-toggle-btn").textContent()).toBe("试试演示");

    // Re-enter demo mode via Settings toggle, then KILL chaosland-host and prove independent chaosland-reader keeps serving!
    await page.locator("#ledger-mode-toggle-btn").click();
    await expect.poll(async () => await page.locator("#demo-mode-banner").isVisible(), { timeout: 10_000 }).toBe(true);
    expect(await page.locator("#ledger-current").textContent()).toBe("演示账本");
    expect(await page.locator("#ledger-mode-toggle-btn").textContent()).toBe("返回正式账本");
    await page.locator('button[data-tab="portfolio"]').click();

    expect(await killHostProcess()).toBe(true);
    await expect
      .poll(async () => (await utilityProcesses()).some((p) => p.name === "chaosland-host"), { timeout: 10_000 })
      .toBe(false);

    // Even with chaosland-host dead, date switching, currency switching, grouping, and lineage drawer work via chaosland-reader!
    await page.locator("#date-select").selectOption("2026-06-17");
    await expect
      .poll(async () => (await page.locator("#summary-date-caption").textContent()) ?? "", { timeout: 5_000 })
      .toContain("2026-06-17");
    await page.locator("#currency-select").selectOption("USD");
    await expect.poll(async () => (await totalEl.textContent()) ?? "", { timeout: 5_000 }).toMatch(/^\$/);
    await page.locator('button[data-group-by="account"]').click();
    await expect
      .poll(async () => await page.locator('button[data-group-by="account"]').getAttribute("aria-pressed"), { timeout: 5_000 })
      .toBe("true");
    await page.locator("#holdings-groups button[data-lineage-key]").first().click();
    await expect.poll(async () => await page.locator("#lineage-drawer").isVisible(), { timeout: 5_000 }).toBe(true);
    expect(await page.locator("#lineage-accounts .lineage-account-card").count()).toBeGreaterThan(0);
  });

  it("AI workbench: theme, history isolation, undo, provenance, and explicit guarded actions", async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "chaosland-ai-smoke-"));
    let isolatedApp: ElectronApplication | undefined;
    try {
      const args =
        isLinux && (process.env.CI || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1") ? ["--no-sandbox", APP_DIR] : [APP_DIR];
      isolatedApp = await _electron.launch({
        executablePath: electronPath,
        args,
        env: { ...process.env, CHAOSLAND_DATA_DIR: isolatedDir, CHAOSLAND_SMOKE_TEST: "1" },
      });
      const page = await isolatedApp.firstWindow();
      const chat = page.locator("#chat-messages");
      const input = page.locator("#chat-input");
      const rows = page.locator("#chat-list [data-thread-id]");
      const send = async (text: string) => {
        await input.fill(text);
        await input.press("Enter");
      };
      const theme = () => page.locator("html").getAttribute("data-theme");
      const visibleText = async () => (await chat.textContent()) ?? "";
      const attribute = (selector: string, name: string) => page.locator(selector).getAttribute(name);
      await page.locator('#health[data-status="ok"]').waitFor();
      expect(await page.locator("#chat-ready").isVisible()).toBe(true);
      await expect
        // "ok" when an assistant is signed in on this machine, "offline" otherwise. The check itself may take up to 20 s.
        .poll(async () => (await page.locator("#chat-ready").getAttribute("data-status")) ?? "", { timeout: 30_000 })
        .toMatch(/^(ok|offline)$/);
      expect(await page.locator(".workbench-sidebar").evaluate((node) => node.clientWidth)).toBe(243);
      expect(await page.locator("#ai-panel").evaluate((node) => node.clientWidth)).toBe(359);
      expect(await page.locator(".workbench-workspace").isVisible()).toBe(true);

      // Real Electron Sync form: Futu OpenD port rejects non-digit scientific notation ("1e4") and credential inputs carry form-control.
      await page.locator('button[data-tab="sync"]').click();
      await page.locator("#sources-add-toggle").click();
      await page.locator("#sources-kind").selectOption("twelvedata");
      expect(await page.locator("#sources-fields input[type=password]").first().getAttribute("class")).toContain("form-control");
      await page.locator("#sources-kind").selectOption("futu-opend");
      const portInput = page.locator("#sources-fields input[name=port]");
      await portInput.fill("1e4");
      await page.locator("#sources-save-btn").click();
      await expect
        .poll(async () => (await page.locator("#sources-feedback").textContent()) ?? "", { timeout: 5_000 })
        .toContain("端口不正确");
      await page.locator("#sources-add-toggle").click();
      await page.locator('button[data-tab="portfolio"]').click();
      await page.locator("#chat-collapse").click();
      expect(await page.locator("#ai-panel").isVisible()).toBe(false);
      await page.locator("#chat-expand").click();
      expect(await page.locator("#ai-panel").isVisible()).toBe(true);

      // Without holdings, no list on the 投资顾问 page collapses into an empty control.
      await page.locator('button[data-tab="advisor"]').click();
      const lynchList = page.locator("#lynch-instrument");
      await expect.poll(async () => ((await lynchList.textContent()) ?? "").trim()).toBe("暂无可选标的");
      expect(await lynchList.isDisabled()).toBe(true);
      const box = await lynchList.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(160);
      expect(box?.height).toBe(32);
      // Portfolio scheduled analysis remains available even without single-stock holdings.
      expect(await page.locator("#task-time").isVisible()).toBe(true);
      expect(await page.locator("#task-focus").isVisible()).toBe(true);
      expect(await page.locator("#task-add-btn").isEnabled()).toBe(true);

      expect(await page.locator("#sidebar-theme").count()).toBe(0);
      await page.locator('button[data-tab="settings"]').click();
      await page.locator("#settings-theme").selectOption("dark");
      expect(await theme()).toBe("dark");
      await page.locator("#settings-theme").selectOption("light");
      expect(await theme()).toBe("light");
      await page.locator("#settings-theme").selectOption("system");
      expect(await theme()).toBe(
        await page.evaluate(() => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")),
      );
      await page.locator('button[data-tab="portfolio"]').click();

      await send("打开设置");
      await expect.poll(visibleText).toContain("已切到设置");
      const formalId = await rows.first().getAttribute("data-thread-id");
      expect(formalId).toBeTruthy();
      await page.locator("#chat-new").click();
      await expect.poll(() => rows.count()).toBe(2);
      expect(await visibleText()).not.toContain("打开设置");
      await rows.getByText("打开设置", { exact: true }).click();
      await expect.poll(visibleText).toContain("已切到设置");
      await input.fill("不要带到演示账本的草稿");
      await page.locator("#ledger-mode-toggle-btn").click();
      await page.locator("#demo-mode-banner").waitFor();
      await expect.poll(() => rows.count()).toBe(0);
      expect(await input.inputValue()).toBe("");
      expect(await visibleText()).not.toContain("打开设置");
      const formalFile = join(isolatedDir, "chat-threads.json");
      const demoFile = join(isolatedDir, "demo-chat-threads.json");
      const formal = readFileSync(formalFile, "utf8");

      await page.locator('button[data-tab="portfolio"]').click();
      await page.locator("#holdings-groups button[data-lineage-key]").first().waitFor();
      // A pending card is intentionally not written to disk, even the first time a chat is used.
      await send("立即同步一次");
      await chat.locator('.ai-action[data-status="pending"]').waitFor();
      expect(existsSync(demoFile)).toBe(false);
      expect(await visibleText()).toContain("演示账本 · 刷新演示账本");
      await chat.getByRole("button", { name: "取消" }).click();
      await chat.locator('.ai-action[data-status="cancelled"]').waitFor();
      expect(readFileSync(demoFile, "utf8")).toContain('"cancelled"');

      await send("按市场分组");
      await expect.poll(() => attribute('[data-group-by="market"]', "aria-pressed")).toBe("true");
      await chat.getByRole("button", { name: "撤销" }).click();
      await expect.poll(() => attribute('[data-group-by="instrument"]', "aria-pressed")).toBe("true");
      await expect.poll(visibleText).toContain("已恢复之前的视图");
      const holding = page.locator('tr[data-holding-symbol="AAPL"]');
      await holding.locator(".holding-select").click();
      expect(await page.locator("#chat-context").textContent()).toContain("苹果");
      // R3 F3: switching to non-holding tabs or notes with no open thesis never leaks Portfolio's selected holding.
      await page.locator('button[data-tab="sync"]').click();
      expect(await page.locator("#chat-context").textContent()).toBe("当前：同步");
      expect(await page.locator("#chat-current").isDisabled()).toBe(true);
      await page.locator('button[data-tab="notes"]').click();
      expect(await page.locator("#chat-context").textContent()).toBe("当前：持仓逻辑");
      expect(await page.locator("#chat-current").isDisabled()).toBe(true);
      await page.locator('button[data-tab="advisor"]').click();
      await expect
        .poll(async () => (await page.locator("#lynch-instrument").inputValue()) ?? "", { timeout: 5_000 })
        .toBeTruthy();
      expect(await page.locator("#chat-context").textContent()).toContain("当前：投资顾问 · ");
      await page.locator('button[data-tab="portfolio"]').click();
      expect(await page.locator("#chat-context").textContent()).toContain("苹果");
      await send("评估当前选中标的的林奇分数");
      await chat.locator("button[data-fact-id]").first().waitFor();
      await holding.locator(".holding-ai-tag").waitFor();
      await chat.locator("button[data-fact-id]").first().click();
      await page.locator("#lineage-drawer").waitFor();
      expect(await attribute("#source-tab", "aria-selected")).toBe("true");
      await page.locator("#lineage-close").click();
      expect(await page.locator("#lineage-drawer").isVisible()).toBe(false);

      await send("帮我保存刚才的林奇报告");
      await chat.locator('.ai-action[data-status="pending"]').waitFor();
      const before = readFileSync(demoFile, "utf8");
      expect(before).not.toContain("保存刚才的林奇报告");
      await chat.getByRole("button", { name: "执行", exact: true }).click();
      await chat.locator('.ai-action[data-status="confirmed"]').waitFor();
      expect(readFileSync(demoFile, "utf8")).toContain('"confirmed"');
      expect(readdirSync(join(isolatedDir, "demo-reports")).length).toBeGreaterThan(0);
      expect(readFileSync(formalFile, "utf8")).toBe(formal);

      await send("帮我买入苹果");
      await expect.poll(visibleText).toContain("仅用于研究和记账");
      expect(await chat.locator('.ai-action[data-status="pending"]').count()).toBe(0);

      await send("立即同步一次");
      await chat.locator('.ai-action[data-status="pending"]').waitFor();
      const beforeSwitch = readFileSync(demoFile, "utf8");
      const oldGuard = await page.evaluate(async () => {
        const bridge = (window as Window & { chaosland?: { getModeState(): Promise<{ mode: string; modeEpoch: number }> } })
          .chaosland;
        if (!bridge) throw new Error("missing bridge");
        const mode = await bridge.getModeState();
        return { expectedMode: mode.mode, modeEpoch: mode.modeEpoch };
      });
      await page.locator('button[data-tab="settings"]').click();
      await page.locator("#ledger-mode-toggle-btn").click();
      await expect.poll(() => rows.count()).toBe(2);
      expect(await chat.locator('.ai-action[data-status="pending"]').count()).toBe(0);
      expect(await visibleText()).not.toContain("买入苹果");
      expect(await input.inputValue()).toBe("");
      const refused = await page.evaluate(async (guard) => {
        const bridge = (window as Window & { chaosland?: { chat: { updateAction(p: object): Promise<unknown> } } }).chaosland;
        if (!bridge) throw new Error("missing bridge");
        try {
          await bridge.chat.updateAction({
            ...guard,
            actionId: "stale-demo-action",
            threadId: null,
            command: "sync.trigger",
            decision: "confirm",
            args: {},
            question: "立即同步一次",
            detail: "只更新演示账本。",
          });
          return "unexpected success";
        } catch (err) {
          return String(err);
        }
      }, oldGuard);
      expect(refused).toContain("账本模式刚刚切换");
      expect(readFileSync(demoFile, "utf8")).toBe(beforeSwitch);
      expect(readFileSync(formalFile, "utf8")).toBe(formal);
      await rows.getByText("打开设置", { exact: true }).click();
      await expect.poll(visibleText).toContain("已切到设置");
    } finally {
      await isolatedApp?.close();
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  }, 90_000);

  it("AI panel: drafts survive failures, live progress is never saved, scope, width, unread mark and pictures", async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "chaosland-ai-panel-"));
    let isolatedApp: ElectronApplication | undefined;
    try {
      const args =
        isLinux && (process.env.CI || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1") ? ["--no-sandbox", APP_DIR] : [APP_DIR];
      isolatedApp = await _electron.launch({
        executablePath: electronPath,
        args,
        env: { ...process.env, CHAOSLAND_DATA_DIR: isolatedDir, CHAOSLAND_SMOKE_TEST: "1" },
      });
      const page = await isolatedApp.firstWindow();
      await page.locator('#health[data-status="ok"]').waitFor();
      await page.locator('button[data-tab="settings"]').click();
      await page.locator("#ledger-mode-toggle-btn").click();
      await page.locator("#demo-mode-banner").waitFor();
      await page.locator('button[data-tab="portfolio"]').click();
      await page.locator('tr[data-holding-symbol="AAPL"]').waitFor();
      const demoFile = join(isolatedDir, "demo-chat-threads.json");
      const input = page.locator("#chat-input");
      const live = page.locator("#chat-live-slot");
      const saved = page.locator("#chat-msgs");
      const context = async () => (await page.locator("#chat-context").textContent()) ?? "";

      // ---- What the question is about ----
      expect(await page.locator("#chat-scope").isVisible()).toBe(false);
      await page.locator('tr[data-holding-symbol="AAPL"] .holding-select').click();
      expect(await context()).toContain("当前：持仓与变化 · ");
      expect(await context()).toContain("苹果");
      expect(await page.locator(".ai-scope-name").textContent()).toContain("关于 ");
      expect(await input.getAttribute("placeholder")).toContain("苹果");
      expect((await page.locator(".suggestion-btn").allTextContents()).join()).toContain("占我总资产多少");
      await page.locator(".ai-scope-clear").click();
      expect(await page.locator(".ai-scope-name").textContent()).toBe("全局（全部持仓）");
      expect(await context()).toBe("当前：持仓与变化 · 全部持仓");
      expect(await input.getAttribute("placeholder")).toBe("提问或下指令...");
      await page.locator('button[data-tab="settings"]').click();
      await page.locator('button[data-tab="portfolio"]').click();
      expect(await context()).toContain("苹果");

      // ---- A scripted assistant: the test decides when and how each question ends ----
      await isolatedApp.evaluate(({ ipcMain, BrowserWindow }) => {
        type Asked = { clientId: string; attemptId: string; modeEpoch: number; question: string; view: object };
        type Scripted = {
          asked: Asked[];
          settle: ((v: { answer?: object; error?: string }) => void)[];
          say: (s: object) => void;
        };
        const scripted: Scripted = {
          asked: [],
          settle: [],
          say: (status) => {
            const last = scripted.asked.at(-1);
            for (const w of BrowserWindow.getAllWindows())
              w.webContents.send("chaosland:chat-status", {
                attemptId: last?.attemptId,
                modeEpoch: last?.modeEpoch,
                ...status,
              });
          },
        };
        (globalThis as Record<string, unknown>).scripted = scripted;
        ipcMain.removeHandler("feature:host:advisor.ask");
        ipcMain.handle("feature:host:advisor.ask", (_event, params: Asked) => {
          scripted.asked.push(params);
          return new Promise((resolve, reject) => {
            scripted.settle.push((v) => (v.error ? reject(new Error(v.error)) : resolve(v.answer)));
          });
        });
      });
      type Bridge = { asked: Record<string, unknown>[]; settle: ((v: object) => void)[]; say: (s: object) => void };
      const electron = isolatedApp;
      const asked = () => electron.evaluate(() => (globalThis as unknown as { scripted: Bridge }).scripted.asked);
      const say = (status: object) =>
        electron.evaluate((_e, s) => (globalThis as unknown as { scripted: Bridge }).scripted.say(s), status);
      const settle = (i: number, value: object) =>
        electron.evaluate((_e, v) => (globalThis as unknown as { scripted: Bridge }).scripted.settle[v.i]?.(v.value), {
          i,
          value,
        });

      // ---- Working: text kept and locked, progress shown, nothing saved ----
      const question = "这只标的\n最近怎么样？";
      await input.fill(question);
      await input.press("Enter");
      await expect.poll(async () => (await asked()).length).toBe(1);
      expect((await asked())[0]?.view).toMatchObject({ symbol: "AAPL" });
      expect(await input.inputValue()).toBe(question);
      expect(await input.evaluate((n: HTMLTextAreaElement) => ({ readOnly: n.readOnly, disabled: n.disabled }))).toEqual({
        readOnly: true,
        disabled: false,
      });
      expect(await page.locator("#chat-send").getAttribute("aria-busy")).toBe("true");
      await live.locator(".ai-card.is-live").evaluate((n) => n.setAttribute("data-same", "1"));
      await say({ stage: "tool", label: "查看持仓" });
      await expect.poll(() => live.textContent()).toContain("正在使用「查看持仓」");
      await say({ stage: "writing", draft: "占比约 ···" });
      await expect.poll(() => live.textContent()).toContain("整理中，即将核对数字出处");
      expect(await live.locator('[data-same="1"]').count()).toBe(1);
      await live.getByText("正在整理回复，请稍候…").waitFor({ timeout: 8_000 });
      expect(existsSync(demoFile)).toBe(false);

      // ---- Failure: reason shown, text still there, sent again with one click under the same number ----
      await settle(0, { error: "暂时没有完成，请稍后再试。" });
      await live.locator(".ai-card.is-failed").waitFor();
      expect(await live.textContent()).toContain("暂时没有完成，请稍后再试。");
      expect(await input.inputValue()).toBe(question);
      expect(await input.evaluate((n: HTMLTextAreaElement) => n.readOnly)).toBe(false);
      expect(existsSync(demoFile)).toBe(false);
      // Switching selection before clicking Retry must keep the original question context (AAPL) and use a new attemptId.
      await page.locator('tr[data-holding-symbol="MSFT"] .holding-select').click();
      await live.getByRole("button", { name: "再试一次" }).click();
      await expect.poll(async () => (await asked()).length).toBe(2);
      const [first, second] = await asked();
      expect(second?.clientId).toBe(first?.clientId);
      expect(second?.attemptId).not.toBe(first?.attemptId);
      expect(second?.view).toMatchObject({ symbol: "AAPL" });
      const { ledgerMode } = await page.evaluate(() =>
        (window as unknown as { chaosland: { chat: { list(): Promise<{ ledgerMode: string }> } } }).chaosland.chat.list(),
      );
      const answer = {
        ledgerMode,
        answered: true,
        verified: true,
        paragraphs: [
          [{ type: "text", text: "**重点**如下：" }],
          [{ type: "text", text: "1. 先看基本面" }],
          [{ type: "text", text: "2. 再看 https://example.com/a**b 的说明" }],
          [{ type: "text", text: "<img src=x onerror=alert(1)>" }],
        ],
        factDetails: {},
        footer: "数据截止至测试时间",
        modeLabel: "演示账本",
        usage: "测试",
        toolTraces: [
          { tool: "holdings_get", label: "查看持仓", ok: true },
          { tool: "calc", label: "精确计算", ok: false },
        ],
      };
      await settle(1, { answer });
      await saved.locator(".ai-reply ol li").nth(1).waitFor();
      expect(await input.inputValue()).toBe("");
      expect(await live.locator(".ai-card").count()).toBe(0);
      expect(await page.locator("#chat-holdings-slot *").count()).toBe(0);
      expect(await page.locator("#shot-workspace").isVisible()).toBe(false);
      expect(await saved.locator(".ai-reply strong").first().textContent()).toBe("重点");
      expect(await saved.locator(".ai-reply img").count()).toBe(0);
      expect(await saved.locator("a.ai-link").count()).toBe(0);
      expect(await saved.locator(".ai-trace").allTextContents()).toEqual(["✓ 查看持仓", "× 未执行：精确计算"]);
      expect(await saved.locator(".ai-day").allTextContents()).toEqual(["今天"]);
      const file = readFileSync(demoFile, "utf8");
      expect(file).not.toContain("占比约");
      expect(file).not.toContain("暂时没有完成");
      expect(JSON.parse(file).threads[0].turns).toHaveLength(1);

      // ---- The log is only added to; a reply while the panel is folded leaves a mark ----
      await saved
        .locator(".ai-card")
        .first()
        .evaluate((n) => n.setAttribute("data-kept", "1"));
      await input.fill("再说一点");
      await input.press("Enter");
      await expect.poll(async () => (await asked()).length).toBe(3);
      await page.locator("#chat-collapse").click();
      expect(await page.locator("#chat-unread").isVisible()).toBe(false);
      await settle(2, {
        answer: {
          ...answer,
          paragraphs: Array.from({ length: 40 }, (_, i) => [{ type: "text", text: `段落${"甲乙丙丁"[i % 4]}` }]),
        },
      });
      await page.locator("#chat-unread").waitFor();
      expect(await page.locator("#chat-expand").textContent()).toContain("有新回复");
      await page.locator("#chat-expand").click();
      expect(await page.locator("#chat-unread").isVisible()).toBe(false);
      expect(await saved.locator('[data-kept="1"]').count()).toBe(1);
      expect(await saved.locator(".ai-card").count()).toBe(4);

      // ---- A reader who scrolled up stays there ----
      const box = page.locator("#chat-messages");
      const gap = () => box.evaluate((n) => n.scrollHeight - n.scrollTop - n.clientHeight);
      await expect.poll(gap).toBeLessThan(40);
      await box.evaluate((n) => {
        n.scrollTop = 0;
      });
      await page.locator("#chat-bottom").waitFor();
      await page.locator("#chat-bottom").click();
      await expect.poll(gap).toBeLessThan(40);
      expect(await page.locator("#chat-bottom").isVisible()).toBe(false);

      // ---- Long silence: says when it last moved; asking again wins over the late answer ----
      await page.evaluate("CHAT_TIMINGS.quietMs = 300");
      await input.fill("还在吗");
      await input.press("Enter");
      await live.getByText(/暂时还没有回复，最后一次动静在 \d{2}:\d{2}/).waitFor();
      await page.evaluate("CHAT_TIMINGS.quietMs = 120000");
      await live.getByRole("button", { name: "再试一次" }).click();
      await expect.poll(async () => (await asked()).length).toBe(5);
      await settle(3, { answer: { ...answer, paragraphs: [[{ type: "text", text: "迟到的回复" }]] } });
      await settle(4, { answer: { ...answer, paragraphs: [[{ type: "text", text: "新的回复" }]] } });
      await expect.poll(() => saved.textContent()).toContain("新的回复");
      expect(await saved.textContent()).not.toContain("迟到的回复");

      // ---- Width: dragged, by keyboard, kept in range, remembered, reset by a double click ----
      const width = () => page.locator("#ai-panel").evaluate((n) => n.clientWidth);
      const handle = page.locator("#ai-resizer");
      expect(await width()).toBe(359);
      await handle.focus();
      await handle.press("ArrowLeft");
      expect(await width()).toBe(383);
      await handle.press("Shift+ArrowRight");
      expect(await width()).toBe(300);
      const at = await handle.boundingBox();
      if (!at) throw new Error("no divider");
      await page.mouse.move(at.x + 4, 400);
      await page.mouse.down();
      await page.mouse.move(at.x + 4 - 60, 400, { steps: 4 });
      await page.mouse.up();
      expect(await width()).toBe(360);
      await handle.press("Home");
      expect(await page.locator(".workbench-workspace").evaluate((n) => n.clientWidth)).toBeGreaterThanOrEqual(480);
      expect(await handle.getAttribute("aria-valuenow")).toBe(String(await width()));
      expect(await page.evaluate(() => localStorage.getItem("chaosland.ai-panel-width"))).toBe(String(await width()));
      await handle.dblclick();
      expect(await width()).toBe(359);

      // ---- Pictures: a real one becomes a draft card, a disguised one is refused ----
      await input.evaluate((node) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 8;
        const bytes = Uint8Array.from(atob(canvas.toDataURL("image/png").split(",")[1] ?? ""), (c) => c.charCodeAt(0));
        const data = new DataTransfer();
        data.items.add(new File([bytes], "holding.png", { type: "image/png" }));
        data.items.add(new File(["plain words"], "fake.png", { type: "image/png" }));
        node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      });
      await expect.poll(async () => (await page.locator("#chat-feedback").textContent()) ?? "").toContain("fake.png");
      expect(await page.locator(".ai-file").count()).toBe(1);
      expect(await page.locator(".ai-file img").getAttribute("src")).toMatch(/^data:image\/png/);
      await input.press("Enter");
      const card = page.locator(".holdings-card");
      await expect.poll(() => card.textContent(), { timeout: 10_000 }).toContain("没能自动识别");
      expect(await page.locator("#chat-files").isVisible()).toBe(false);
      expect(await card.locator(".holdings-commit").isDisabled()).toBe(true);
      // The page on the left stays where it is until 「展开完整核对页」 opens the very same draft there.
      expect(await page.locator("#page-screenshot").isVisible()).toBe(false);
      await card.locator(".holdings-expand").click();
      await expect.poll(() => page.locator("#shot-pending-list [data-image-id]").count(), { timeout: 10_000 }).toBe(1);

      // ---- Nothing typed, picked or half-answered follows into the other ledger ----
      await page.locator('button[data-tab="portfolio"]').click();
      await input.fill("还没发出去的问题");
      await input.press("Enter");
      await live.locator(".ai-card.is-live").waitFor();
      await page.locator("#exit-demo-btn").click();
      await page.locator("#demo-mode-banner").waitFor({ state: "hidden" });
      await settle(5, { answer });
      await expect.poll(() => input.isEditable()).toBe(true);
      expect(await input.inputValue()).toBe("");
      expect(await live.locator(".ai-card").count()).toBe(0);
      expect(await saved.locator(".ai-card").count()).toBe(0);
      expect(readFileSync(demoFile, "utf8")).not.toContain("还没发出去的问题");
    } finally {
      await isolatedApp?.close();
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  }, 90_000);

  it("holdings told in the chat: draft card → check → correction → commit, and the same draft on the full page", async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "chaosland-chat-holdings-"));
    let isolatedApp: ElectronApplication | undefined;
    try {
      const launchArgs =
        isLinux && (process.env.CI || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1") ? ["--no-sandbox", APP_DIR] : [APP_DIR];
      isolatedApp = await _electron.launch({
        executablePath: electronPath,
        args: launchArgs,
        env: { ...process.env, CHAOSLAND_DATA_DIR: isolatedDir, CHAOSLAND_SMOKE_TEST: "1" },
      });
      const page = await isolatedApp.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      const input = page.locator("#chat-input");
      await expect.poll(() => input.isEditable(), { timeout: 15_000 }).toBe(true);
      const card = page.locator(".holdings-card");
      const row = (n: number) => card.locator(`.holdings-row[data-line-no="${n}"]`);
      const cell = (n: number, field: string) => row(n).locator(`[data-focus-key="cell-${n}-${field}"]`);
      const send = async (words: string) => {
        await expect.poll(() => input.isEditable()).toBe(true);
        await input.fill(words);
        await input.press("Enter");
      };
      const captures = () => {
        const db = openLedgerReader(join(isolatedDir, "chaosland.db"));
        try {
          return Number((db.prepare("SELECT COUNT(*) AS c FROM capture").get() as { c: number }).c);
        } finally {
          db.close();
        }
      };

      // ---- Told in one sentence: a new account from the text, two rows to check, nothing written ----
      await send("示例证券：贵州茅台 200 股 现价 1500，腾讯控股 300 股 市值 120000 港元");
      await expect.poll(() => card.locator(".holdings-row").count(), { timeout: 10_000 }).toBe(2);
      expect(await input.inputValue()).toBe("");
      expect(await page.locator("#chat-holdings-account option:checked").textContent()).toBe("示例证券（写入时新建）");
      expect(await cell(1, "price").textContent()).toBe("1500");
      expect(await cell(2, "marketValue").textContent()).toBe("120000 港元");
      expect(await card.locator(".holdings-commit").isDisabled()).toBe(true);
      expect(await card.locator(".holdings-confirm-ready").isDisabled()).toBe(true);
      expect(captures()).toBe(0);
      expect(findP7ForbiddenTerms((await card.textContent()) ?? "")).toEqual([]);

      // ---- One more row and a correction, both by just saying so ----
      await send("再加一条：苹果 50 股 现价 220 美元");
      await expect.poll(() => card.locator(".holdings-row").count(), { timeout: 10_000 }).toBe(3);
      await send("把苹果数量改为 60");
      await expect.poll(() => card.locator(".holdings-preview").textContent()).toContain("50 → 60");
      expect(await cell(3, "qty").textContent()).toBe("50");
      await card.getByRole("button", { name: "应用修改" }).click();
      await expect.poll(() => cell(3, "qty").textContent()).toBe("60");
      expect(await card.locator(".holdings-preview").count()).toBe(0);

      // ---- Edited in place, codes picked by hand, then every clear row at once ----
      await cell(1, "price").click();
      await row(1).locator(".cell-input").fill("1510");
      await row(1).locator(".cell-input").press("Enter");
      await expect.poll(() => cell(1, "price").textContent()).toBe("1510");
      for (const [n, code] of [
        [1, "600519.SS"],
        [2, "0700.HK"],
        [3, "AAPL"],
      ] as const) {
        await row(n).locator(".candidate-btn", { hasText: code }).first().click();
        await expect.poll(() => row(n).locator(".code-confirmed").textContent()).toContain(code);
      }
      expect(await card.locator(".holdings-commit").isDisabled()).toBe(true);
      await card.locator(".holdings-confirm-ready").click();
      await expect.poll(() => card.locator(".holdings-row.status-confirmed").count()).toBe(3);

      // ---- Another account by a sentence, then the same draft on the full page and back ----
      await send("改到示例二号账户");
      await expect.poll(() => page.locator("#chat-holdings-account option:checked").textContent()).toBe("示例二号（写入时新建）");
      await card.locator(".holdings-expand").click();
      await expect.poll(() => page.locator("#shot-account-label").textContent()).toContain("示例二号");
      expect(await page.locator("#shot-rows .shot-row").count()).toBe(3);
      await page.locator('#shot-rows [data-line-no="3"][data-field="qty"]').click();
      await page.locator("#shot-rows .cell-input").fill("70");
      await page.locator("#shot-rows .cell-input").press("Enter");
      await expect.poll(() => cell(3, "qty").textContent()).toBe("70");
      expect(await card.locator(".holdings-commit").isDisabled()).toBe(true);
      await row(3).locator(".holdings-confirm-row").click();
      await expect.poll(() => card.locator(".holdings-commit").isEnabled()).toBe(true);
      expect(await page.locator("#shot-commit-btn").isEnabled()).toBe(true);
      expect(captures()).toBe(0);

      // ---- Written only now; the conversation keeps a short note and the portfolio shows it ----
      await card.locator(".holdings-commit").click();
      await expect.poll(() => card.count(), { timeout: 10_000 }).toBe(0);
      expect(captures()).toBe(1);
      await expect.poll(() => page.locator("#chat-msgs").textContent()).toContain("已写入账本：「示例二号」新增一份 3 行");
      expect(await page.locator("#shot-workspace").isVisible()).toBe(false);
      await page.locator('button[data-tab="portfolio"]').click();
      await expect.poll(() => page.locator("#holdings-groups").textContent()).toContain("贵州茅台");

      // ---- Picked in the system dialog: waits above the box, then a draft; given up on the full page ----
      const picture = join(isolatedDir, "picked.png");
      writeFileSync(
        picture,
        Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"),
      );
      await isolatedApp.evaluate(({ dialog }, file) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
      }, realpathSync(picture));
      await page.locator("#chat-screenshot").click();
      await expect.poll(() => page.locator(".ai-file").count()).toBe(1);
      expect(await page.locator("#page-portfolio").isVisible()).toBe(true);
      await page.locator("#chat-send").click();
      await expect.poll(() => card.textContent(), { timeout: 10_000 }).toContain("没能自动识别");
      await card.locator(".holdings-expand").click();
      await expect.poll(() => page.locator("#shot-pending-list [data-image-id]").count()).toBe(1);
      await page.locator("#shot-discard-btn").click();
      await expect.poll(() => card.count()).toBe(0);
      expect(captures()).toBe(1);

      // ---- Text without any holding leaves no card and stays in the box ----
      await send("帮我录入 3 份 45 元");
      await expect.poll(() => page.locator("#chat-feedback").textContent()).toContain("没有从这段文字里找到持仓");
      expect(await card.count()).toBe(0);
      expect(await input.inputValue()).toBe("帮我录入 3 份 45 元");
    } finally {
      await isolatedApp?.close();
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  }, 90_000);

  it("Blocker regression: corrupted demo-ledger.db never blocks healthy chaosland.db startup or crashes reader/host", async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "chaosland-corrupt-demo-"));
    let isolatedApp: ElectronApplication | undefined;
    try {
      // Seed a healthy live ledger (`chaosland.db`) with 1 real holding.
      const liveDbPath = join(isolatedDir, "chaosland.db");
      const { db } = await openLedgerWriter(liveDbPath);
      const repo = createLedgerRepository(db);
      const atRes = parseInstant("2026-06-18T12:00:00.000Z");
      const ccyRes = parseCurrency("USD");
      const qtyRes = parseDecimal("10");
      const valRes = parseDecimal("2500");
      if (!atRes.ok || !ccyRes.ok || !qtyRes.ok || !valRes.ok) throw new Error("failed to parse seed values");
      const acc = repo.insertAccount({ source: { kind: "manual" }, label: "健康正式账户", createdAt: atRes.value });
      const instRec = repo.insertInstrument(
        { class: "equity", symbol: "AAPL", venue: "NASDAQ", market: "US", currency: ccyRes.value, name: "苹果公司" },
        atRes.value,
      );
      const alias = repo.insertAlias({
        scope: { kind: "account", ref: String(acc.id) },
        rawKey: "AAPL",
        rawName: asUntrusted("Apple"),
      });
      repo.insertAliasBinding({ aliasId: alias.id, recordedAt: atRes.value, instrumentId: instRec.id, by: { kind: "user" } });
      repo.insertCapture({
        accountId: acc.id,
        asOf: atRes.value,
        sourceAsOf: atRes.value,
        recordedAt: atRes.value,
        origin: { kind: "import", draftId: "healthy-live" },
        outcome: {
          status: "ok",
          lines: [
            {
              aliasId: alias.id,
              bucket: "main",
              qty: qtyRes.value,
              reportedValue: { amount: valRes.value, currency: ccyRes.value },
            },
          ],
        },
      });
      db.close();

      // Place corrupted non-SQLite bytes in `demo-ledger.db` in the same userData directory!
      writeFileSync(join(isolatedDir, "demo-ledger.db"), "CORRUPTED_NON_SQLITE_BYTES_0123456789_INVALID_HEADER");

      const launchArgs =
        isLinux && (process.env.CI || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1") ? ["--no-sandbox", APP_DIR] : [APP_DIR];
      isolatedApp = await _electron.launch({
        executablePath: electronPath,
        args: launchArgs,
        env: { ...process.env, CHAOSLAND_DATA_DIR: isolatedDir, CHAOSLAND_SMOKE_TEST: "1" },
      });

      const page = await isolatedApp.firstWindow();
      await page.waitForLoadState("domcontentloaded");

      // Healthy live ledger boots cleanly, hides empty onboarding, and displays $2,500.00!
      await expect
        .poll(async () => (await page.locator("#summary-total-display").textContent()) ?? "", { timeout: 15_000 })
        .toBe("$2,500.00");
      expect(await page.locator("#holdings-groups").textContent()).toContain("苹果公司");
      expect(await page.locator("#empty-live-state").isVisible()).toBe(false);

      // The ledger mode toggle remains accessible in Settings even when real holdings exist.
      await page.locator('button[data-tab="settings"]').click();
      const toggleBtn = page.locator("#ledger-mode-toggle-btn");
      expect(await toggleBtn.isVisible()).toBe(true);
      expect(await toggleBtn.textContent()).toBe("试试演示");

      // Both utility processes stay alive and healthy; capture exact PIDs to prove zero crash/restart.
      const launchedApp = isolatedApp;
      const readUtilityPids = async () =>
        await launchedApp.evaluate(({ app }) => {
          const map: Record<string, number> = {};
          for (const metric of app.getAppMetrics()) {
            if (metric.type === "Utility" && metric.name) {
              map[metric.name] = metric.pid;
            }
          }
          return map;
        });
      const pidsBefore = await readUtilityPids();
      expect(pidsBefore["chaosland-host"]).toBeGreaterThan(0);
      expect(pidsBefore["chaosland-reader"]).toBeGreaterThan(0);

      // Clicking the persistent "体验演示账本" button in the UI triggers a friendly Chinese error banner
      // and NEVER crashes or restarts chaosland-reader or chaosland-host!
      await toggleBtn.click();
      await expect.poll(async () => await page.locator("#error-banner").isVisible(), { timeout: 10_000 }).toBe(true);
      expect(await page.locator("#error-banner-text").textContent()).toContain("演示账本文件已损坏");
      expect(await page.locator("#demo-mode-banner").isVisible()).toBe(false);

      const pidsAfter = await readUtilityPids();
      expect(pidsAfter["chaosland-host"]).toBe(pidsBefore["chaosland-host"]);
      expect(pidsAfter["chaosland-reader"]).toBe(pidsBefore["chaosland-reader"]);
      expect(await page.locator("#summary-total-display").textContent()).toBe("$2,500.00");
      expect(await toggleBtn.isEnabled()).toBe(true);
      expect(await toggleBtn.textContent()).toBe("试试演示");
    } finally {
      await isolatedApp?.close();
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });
  it("P7 demo end-to-end: screenshot import → confirm → commit, notes & history, Lynch report with source jumps, Q&A, data sources", async () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), "chaosland-p7-e2e-"));
    let isolatedApp: ElectronApplication | undefined;
    try {
      const launchArgs =
        isLinux && (process.env.CI || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1") ? ["--no-sandbox", APP_DIR] : [APP_DIR];
      isolatedApp = await _electron.launch({
        executablePath: electronPath,
        args: launchArgs,
        env: { ...process.env, CHAOSLAND_DATA_DIR: isolatedDir, CHAOSLAND_SMOKE_TEST: "1" },
      });
      const page = await isolatedApp.firstWindow();
      await page.waitForLoadState("domcontentloaded");
      const visibleTextIsPlain = async () => {
        const text = await page.evaluate(() => document.body.textContent ?? "");
        const found = findP7ForbiddenTerms(text);
        const context = found.map((term) => {
          const at = text.toLowerCase().indexOf(term.toLowerCase());
          return `${term}: …${text.slice(Math.max(0, at - 60), at + 40)}…`;
        });
        expect(context).toEqual([]);
      };

      // Cold-start live ledger: keyboard ArrowDown navigation, ARIA tab/tabpanel wiring, and Advisor empty callout.
      await page.locator("#tab-portfolio").focus();
      expect(await page.locator("#tab-portfolio").getAttribute("aria-controls")).toBe("page-portfolio");
      expect(await page.locator("#page-portfolio").getAttribute("role")).toBe("tabpanel");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect.poll(async () => await page.locator("#page-advisor").isVisible(), { timeout: 5_000 }).toBe(true);
      expect(await page.locator("#advisor-empty-callout").isVisible()).toBe(true);
      expect(await page.locator("#lynch-category").isDisabled()).toBe(true);
      await page.locator("#tab-portfolio").click();

      // Cold-start R4 F2 check (empty live ledger, BEFORE opening the AI popover):
      // First-run guide (#first-run-copilot, #first-run-claude) and Settings (#system-ai .health-badge)
      // must reflect live advisor.providers (matched by p.provider, showing real login statusLabel).
      await expect
        .poll(
          async () =>
            await page.evaluate(async () => {
              const api = (
                window as unknown as {
                  chaosland: {
                    advisor: {
                      providers: () => Promise<{ providers: Array<{ provider: string; status: string; statusLabel: string }> }>;
                    };
                  };
                }
              ).chaosland;
              const { providers } = await api.advisor.providers();
              const byProvider = new Map(providers.map((p) => [p.provider, p]));
              const guideMatches = (["copilot", "claude"] as const).every((id) => {
                const node = document.querySelector(`#first-run-${id}`);
                const liveProvider = byProvider.get(id);
                return Boolean(node && liveProvider && (node.textContent ?? "").trim() === liveProvider.statusLabel);
              });
              const badges = Array.from(document.querySelectorAll("#system-ai .health-badge")).map((n) => ({
                text: (n.textContent ?? "").trim(),
                tone: (n as HTMLElement).dataset.status ?? "",
              }));
              const expectedOrder = [
                { id: "claude", name: "Claude" },
                { id: "codex", name: "Codex" },
                { id: "copilot", name: "Copilot" },
              ] as const;
              const systemMatches =
                badges.length === 3 &&
                expectedOrder.every((item, idx) => {
                  const liveProvider = byProvider.get(item.id);
                  const badge = badges[idx];
                  if (!liveProvider || !badge) return false;
                  const expectedTone =
                    liveProvider.status === "logged_in"
                      ? "ok"
                      : liveProvider.status === "not_logged_in" || liveProvider.status === "probe_error"
                        ? "degraded"
                        : "offline";
                  return badge.text === `${item.name} · ${liveProvider.statusLabel}` && badge.tone === expectedTone;
                });
              return guideMatches && systemMatches;
            }),
          { timeout: 20_000 },
        )
        .toBe(true);

      // ---- AI 服务：聊天栏选择器 → 设置卡片 → 保存立即生效 ----
      const pill = page.locator("#chat-ai-pill-text");
      await expect.poll(async () => (await pill.textContent()) ?? "", { timeout: 20_000 }).toBe("自动 · Claude");
      await page.locator("#chat-ai-pill").click();
      expect(await page.locator("#chat-ai-picker .ai-picker-service").allTextContents()).toEqual([
        "自动选择优先 Claude",
        "Claude已就绪",
      ]);
      await page.locator("#chat-ai-service-claude").click();
      await page.locator("#chat-ai-model").selectOption("opus");
      await page.locator("#chat-ai-effort-high").click();
      expect(await page.locator("#chat-ai-picker").isVisible()).toBe(true);
      expect(await pill.textContent()).toBe("Claude · Opus · 深度");
      await visibleTextIsPlain();
      await page.locator("#chat-ai-manage").click();
      expect(await page.locator("#chat-ai-picker").isVisible()).toBe(false);
      await expect.poll(async () => await page.locator("#ai-providers-card").isVisible(), { timeout: 5_000 }).toBe(true);
      const service = (id: string) => page.locator(`.ai-service[data-provider="${id}"]`);
      expect(await page.locator(".ai-service h3").allTextContents()).toEqual([
        "Claude",
        "Copilot",
        "Codex",
        "DeepSeek",
        "OpenAI",
        "Anthropic（密钥直连）",
        "通义千问",
        "Kimi",
        "智谱清言",
        "自定义兼容服务",
      ]);
      expect(
        await Promise.all(
          (["claude", "copilot", "codex"] as const).map((id) => service(id).locator(".health-badge").textContent()),
        ),
      ).toEqual(["已就绪", "未安装", "暂未开放"]);
      expect(await page.locator('.ai-api-service[data-api-provider="deepseek"] .health-badge').textContent()).toBe("已停用");
      expect(await service("codex").locator(".switch").isDisabled()).toBe(true);
      expect(await service("claude").locator("details").getAttribute("open")).toBeNull();
      const saved = () => JSON.parse(readFileSync(join(isolatedDir, "ai-providers.json"), "utf8"));
      const enabled = () => page.locator("#ai-claude-check").isEnabled();
      await page.locator("#ai-claude-effort-low").click();
      await expect.poll(async () => existsSync(join(isolatedDir, "ai-providers.json")) && (await enabled())).toBe(true);
      expect(saved().providers.claude.effort).toBe("low");
      // A program place that leads nowhere is refused with a plain reason, and the settings stay as they were.
      await service("claude").locator("summary").click();
      await page.locator("#ai-claude-path").fill("/nowhere/claude");
      await page.locator("#ai-claude-path-save").click();
      await expect
        .poll(async () => (await page.locator("#ai-providers-feedback").textContent()) ?? "", { timeout: 10_000 })
        .toContain("找不到可用的 Claude 程序");
      expect(await page.locator("#ai-claude-path").inputValue()).toBe("/nowhere/claude");
      expect(saved().providers.claude.binaryPath).toBe("");
      // Switched off: the card, the chat and the older status list all say so at once.
      await expect.poll(enabled).toBe(true);
      await page.locator("#ai-claude-enabled").click();
      await expect
        .poll(async () => await service("claude").locator(".health-badge").textContent(), { timeout: 10_000 })
        .toBe("已停用");
      expect(saved().providers.claude.enabled).toBe(false);
      await expect.poll(async () => await pill.textContent(), { timeout: 10_000 }).toBe("AI 未就绪");
      await expect
        .poll(async () => await page.locator("#system-ai .health-badge").allTextContents(), { timeout: 10_000 })
        .toContain("Claude · 已停用");
      await expect.poll(enabled).toBe(true);
      await page.locator("#ai-claude-enabled").click();
      await expect.poll(async () => await pill.textContent(), { timeout: 10_000 }).toBe("自动 · Claude · 深度");

      // Enter the isolated demo ledger from Settings, then inspect portfolio holdings.
      await page.locator("#ledger-mode-toggle-btn").click();
      await expect.poll(async () => await page.locator("#demo-mode-banner").isVisible(), { timeout: 20_000 }).toBe(true);
      await page.locator("#tab-portfolio").click();
      await expect
        .poll(async () => await page.locator("#holdings-groups .holding-note-btn").count(), { timeout: 15_000 })
        .toBeGreaterThan(0);

      // P1-1 (review): an action that still carries the previous ledger's mode / generation is refused, so a page left
      // over from the 正式 ledger can never write into the 演示 ledger (or the other way round).
      const stale = await page.evaluate(async () => {
        const api = (window as unknown as { chaosland: Record<string, (p?: unknown) => Promise<unknown>> }).chaosland;
        try {
          await api.updateSettings?.({ displayCurrency: "HKD", dailySnapshotTime: "16:00", expectedMode: "live", modeEpoch: 1 });
          return "accepted";
        } catch (error) {
          return String((error as Error).message);
        }
      });
      expect(stale).toContain("账本模式刚刚切换");
      // P1-3 (review): no channel takes a file location from the window; a dropped picture must be picture bytes.
      const dropped = await page.evaluate(async () => {
        const shot = (window as unknown as { chaosland: { screenshot: Record<string, unknown> } }).chaosland.screenshot;
        const results: string[] = [typeof shot.registerDropped];
        try {
          await (shot.dropImage as (p: unknown) => Promise<unknown>)({
            name: "/etc/passwd",
            bytes: new TextEncoder().encode("SQLite format 3"),
          });
          results.push("accepted");
        } catch (error) {
          results.push(String((error as Error).message));
        }
        return results;
      });
      expect(dropped[0]).toBe("undefined");
      expect(dropped[1]).toContain("PNG");

      // ---- 截图导入 ----
      await page.locator('.nav-tab[data-tab="screenshot"]').click();
      await expect
        .poll(async () => (await page.locator("#shot-account-select").textContent()) ?? "", { timeout: 10_000 })
        .toContain("演示手动账户");
      await page.locator("#shot-new-account").fill("端到端测试账户");
      await page.locator("#shot-start-btn").click();
      await expect.poll(async () => await page.locator("#shot-sample-btn").isVisible(), { timeout: 10_000 }).toBe(true);
      await page.locator("#shot-sample-btn").click();
      await expect.poll(async () => await page.locator("#shot-rows tr.shot-row").count(), { timeout: 15_000 }).toBe(4);
      await expect
        .poll(async () => (await page.locator("#shot-pages").textContent()) ?? "", { timeout: 10_000 })
        .toContain("第 2 张");
      expect(await page.locator("#shot-commit-btn").isDisabled()).toBe(true);
      expect(await page.locator("#shot-rows").textContent()).toContain("待确认");
      await visibleTextIsPlain();

      await page.locator("#shot-correction-input").fill("把小米集团-W数量改为 2000 股");
      await page.locator("#shot-correction-preview-btn").click();
      await expect
        .poll(async () => (await page.locator("#shot-correction-text").textContent()) ?? "", { timeout: 10_000 })
        .toContain("2000");
      await page.locator("#shot-correction-apply-btn").click();
      await expect.poll(async () => await page.locator("#shot-correction-preview").isVisible(), { timeout: 10_000 }).toBe(false);

      const codes: Record<string, string> = {
        "美团-W": "3690.HK",
        "小米集团-W": "1810.HK",
        盈富基金: "2800.HK",
        友邦保险: "1299.HK",
      };
      for (let i = 0; i < 12; i += 1) {
        const candidate = page.locator("#shot-rows .candidate-btn").first();
        const codeInput = page.locator("#shot-rows .code-input").first();
        if ((await candidate.count()) > 0) {
          const before = await page.locator("#shot-rows .code-confirmed").count();
          await candidate.click();
          await expect
            .poll(async () => await page.locator("#shot-rows .code-confirmed").count(), { timeout: 10_000 })
            .toBe(before + 1);
        } else if ((await codeInput.count()) > 0) {
          const row = page.locator("#shot-rows tr.shot-row", { has: page.locator(".code-input") }).first();
          const name = ((await row.locator(".cell-primary").first().textContent()) ?? "").trim();
          const before = await page.locator("#shot-rows .code-confirmed").count();
          await row.locator(".code-input").fill(codes[name] ?? "0001.HK");
          await row.locator("button", { hasText: "确认代码" }).click();
          await expect
            .poll(async () => await page.locator("#shot-rows .code-confirmed").count(), { timeout: 10_000 })
            .toBe(before + 1);
        } else {
          break;
        }
      }
      expect(await page.locator("#shot-rows .code-confirmed").count()).toBe(4);
      for (let i = 0; i < 8; i += 1) {
        const btn = page.locator("#shot-rows .shot-confirm-row:not([disabled])").first();
        if ((await btn.count()) === 0) break;
        const before = await page.locator("#shot-rows .status-pill.status-confirmed").count();
        await btn.click();
        await expect
          .poll(async () => await page.locator("#shot-rows .status-pill.status-confirmed").count(), { timeout: 10_000 })
          .toBe(before + 1);
      }
      for (let i = 0; i < 6; i += 1) {
        const accept = page.locator("#shot-draft-findings button", { hasText: "我已核对" }).first();
        if ((await accept.count()) === 0) break;
        await accept.click();
        await page.waitForTimeout(300);
      }
      await expect.poll(async () => await page.locator("#shot-commit-btn").isEnabled(), { timeout: 10_000 }).toBe(true);
      await page.locator("#shot-commit-btn").click();
      await expect
        .poll(async () => (await page.locator("#shot-result").textContent()) ?? "", { timeout: 15_000 })
        .toContain("已写入账本");
      await visibleTextIsPlain();

      // ---- 持仓逻辑：无表单、持仓变化提示、对话新建、对话修改、历史与对比 ----
      await page.locator('.nav-tab[data-tab="notes"]').click();
      expect(await page.locator("#note-form").count()).toBe(0);
      await expect
        .poll(async () => (await page.locator("#notes-list").textContent()) ?? "", { timeout: 10_000 })
        .toContain("AAPL");
      await expect
        .poll(async () => (await page.locator("#notes-health").textContent()) ?? "", { timeout: 10_000 })
        .toContain("持仓逻辑");
      await expect
        .poll(async () => (await page.locator("#notes-changes-list").textContent()) ?? "", { timeout: 10_000 })
        .toContain("MSFT");
      await page.locator('#notes-changes-list [data-instrument="MSFT"] button.primary-btn').click();
      await expect.poll(async () => await page.locator("#note-chat").isVisible(), { timeout: 10_000 }).toBe(true);
      await page.locator("#note-chat-input").fill("我看好它的云业务增长快和客户黏性，半年后复看，如果增速掉到 10% 以下就卖");
      await page.locator("#note-chat-send").click();
      await expect.poll(async () => await page.locator("#note-draft-confirm-btn").isVisible(), { timeout: 10_000 }).toBe(true);
      // Confirm-before-write (V6): note card is not saved until user clicks 「记下来」.
      expect(await page.locator("#note-reader").isVisible()).toBe(false);
      await page.locator("#note-draft-confirm-btn").click();
      await expect
        .poll(async () => (await page.locator("#note-reader-meta").textContent()) ?? "", { timeout: 10_000 })
        .toContain("第 1 版");
      await page.locator("#note-chat-input").fill("把证伪条件改为毛利率低于 40%，状态改为观察中");
      await page.locator("#note-chat-send").click();
      await expect.poll(async () => await page.locator("#note-draft-confirm-btn").isVisible(), { timeout: 10_000 }).toBe(true);
      await page.locator("#note-draft-confirm-btn").click();
      await expect
        .poll(async () => (await page.locator("#note-reader-meta").textContent()) ?? "", { timeout: 10_000 })
        .toContain("第 2 版");
      await expect.poll(async () => await page.locator("#note-history-list li").count(), { timeout: 10_000 }).toBe(2);
      await page.locator('#note-history-list button[data-revision="1"]').click();
      await expect.poll(async () => await page.locator("#note-version-view").isVisible(), { timeout: 10_000 }).toBe(true);
      await page.locator("#note-version-diff-btn").click();
      await expect.poll(async () => await page.locator("#note-diff .diff-add").count(), { timeout: 10_000 }).toBeGreaterThan(0);
      await visibleTextIsPlain();

      // ---- 本机 AI 状态（对话面板右上角）----
      await page.locator("#chat-ai-status").click();
      await expect.poll(async () => await page.locator("#advisor-providers li").count(), { timeout: 20_000 }).toBe(3);
      expect(await page.locator("#ai-status-popover").isVisible()).toBe(true);
      await page.keyboard.press("Escape");
      expect(await page.locator("#ai-status-popover").isVisible()).toBe(false);

      // ---- 投资顾问：林奇评估、出处、笔记跳转 ----
      await page.locator('.nav-tab[data-tab="advisor"]').click();
      await expect
        .poll(async () => (await page.locator("#lynch-instrument").textContent()) ?? "", { timeout: 10_000 })
        .toContain("AAPL");
      const aaplValue = await page.locator("#lynch-instrument option", { hasText: "AAPL" }).first().getAttribute("value");
      await page.locator("#lynch-instrument").selectOption(aaplValue ?? "");
      await page.locator("#lynch-run-btn").click();
      await expect.poll(async () => await page.locator("#lynch-sections .report-section").count(), { timeout: 20_000 }).toBe(6);
      expect(await page.locator("#lynch-verified").textContent()).toBe("出处核对通过");
      expect(Number(await page.locator("#lynch-score").textContent())).toBeGreaterThan(0);
      expect(await page.locator("#lynch-falsifiers").textContent()).toContain("已触发");
      await visibleTextIsPlain();
      await page.locator("#lynch-sections .source-chip").first().click();
      await expect.poll(async () => await page.locator("#lineage-drawer").isVisible(), { timeout: 5_000 }).toBe(true);
      expect(((await page.locator("#lineage-title").textContent()) ?? "").length).toBeGreaterThan(0);
      await page.locator("#lineage-close").click();
      await page.locator("#lynch-save-btn").click();
      await expect.poll(async () => await page.locator("#report-list li").count(), { timeout: 10_000 }).toBeGreaterThan(1);
      await page.locator("#lynch-sections .note-chip").first().click();
      await expect.poll(async () => await page.locator("#page-notes").isVisible(), { timeout: 10_000 }).toBe(true);
      await expect
        .poll(async () => await page.locator("#note-version-lines .note-line.is-highlight").count(), { timeout: 10_000 })
        .toBe(1);

      // ---- 持仓问答：点快捷提问直接发送，答案带出处 ----
      const chat = page.locator("#chat-messages");
      expect(await chat.locator(".suggestion-btn").count()).toBe(3);
      await chat.getByRole("button", { name: "我一共有多少钱？" }).click();
      await expect.poll(async () => (await chat.textContent()) ?? "", { timeout: 15_000 }).toContain("数据截止至");
      expect(await chat.locator(".source-chip").count()).toBeGreaterThan(0);
      expect(await chat.textContent()).toContain("本地问答（只读）");
      await visibleTextIsPlain();

      // ---- 数据来源 ----
      await page.locator('.nav-tab[data-tab="sync"]').click();
      await expect
        .poll(async () => await page.locator("#sources-list .source-card").count(), { timeout: 10_000 })
        .toBeGreaterThanOrEqual(2);
      // Non-holding tab clears stale holding from AI context bar & disables 选中项 shortcut.
      expect(await page.locator("#chat-context").textContent()).toBe("当前：同步");
      expect(await page.locator("#chat-current").isDisabled()).toBe(true);
      expect(await page.locator("#sources-list").textContent()).toContain("演示富途牛牛");
      expect(await page.locator("#sources-readonly-note").textContent()).toContain("不支持下单或转账");
      await page.locator("#sources-add-toggle").click();
      expect(await page.locator("#sources-add-toggle").textContent()).toBe("收起");
      await page.locator("#sources-kind").selectOption("okx");
      for (const input of await page.locator("#sources-fields input[data-credential]").all())
        await input.fill("demo-trade-withdraw");
      await page.locator("#sources-save-btn").click();
      await expect
        .poll(async () => (await page.locator("#sources-warning").textContent()) ?? "", { timeout: 15_000 })
        .toContain("危险");
      expect(await page.locator("#sources-feedback").textContent()).toBe("未保存，请看下方详情");
      expect(await page.locator("#sources-list .source-card").count()).toBe(2);
      await visibleTextIsPlain();

      // Sync-complete notification click → main window on the 同步 tab.
      await page.locator('.nav-tab[data-tab="portfolio"]').click();
      await isolatedApp.evaluate(async () => {
        const navigate = (globalThis as Record<symbol, unknown>)[Symbol.for("chaosland.desktop.navigate")] as (
          tab: string,
        ) => Promise<void>;
        await navigate("sync");
      });
      await expect.poll(async () => await page.locator("#page-sync").isVisible(), { timeout: 10_000 }).toBe(true);

      // Holdings row shortcut → 持仓逻辑.
      await page.locator('.nav-tab[data-tab="portfolio"]').click();
      await page.locator("#holdings-groups .holding-note-btn").first().click();
      await expect.poll(async () => await page.locator("#page-notes").isVisible(), { timeout: 10_000 }).toBe(true);

      // Live ledger files were never touched by any demo step.
      // The live notes folder may exist (start-up creates its search index) but holds no note written by the demo.
      const noteFiles = (dir: string) =>
        existsSync(dir)
          ? readdirSync(dir, { recursive: true })
              .map(String)
              .filter((f) => f.endsWith(".md"))
          : [];
      expect(noteFiles(join(isolatedDir, "notes"))).toEqual([]);
      expect(noteFiles(join(isolatedDir, "demo-notes")).some((f) => f.includes("MSFT"))).toBe(true);
      expect(existsSync(join(isolatedDir, "reports"))).toBe(false);
      expect(existsSync(join(isolatedDir, "connectors.json"))).toBe(false);
      expect(existsSync(join(isolatedDir, "demo-notes"))).toBe(true);
    } finally {
      await isolatedApp?.close();
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  }, 240_000);
});
