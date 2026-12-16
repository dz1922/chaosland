import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requestHost } from "@chaosland/host/protocol";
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
    env: { ...process.env, CHAOSLAND_DATA_DIR: dataDir },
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

const socketPath = () => join(dataDir, "host.sock");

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
    expect((await requestHost(socketPath(), "health")).db.journalMode).toBe("wal");
  });

  it("serves MCP only to a session token the host issued", async () => {
    const session = await requestHost(socketPath(), "session.open");
    expect(session.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    const post = (headers: Record<string, string>) =>
      fetch(session.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer not-a-session" })).status).toBe(401);

    const client = new Client({ name: "smoke", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(session.url), {
        requestInit: { headers: { authorization: `Bearer ${session.token}` } },
      }),
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["health"]);
    const result = await client.callTool({ name: "health", arguments: {} });
    const [content] = result.content as { type: string; text: string }[];
    const health = JSON.parse(content?.text ?? "{}");
    const mcp = (await utilityProcesses()).find((p) => p.name === "chaosland-mcp");
    expect(health).toMatchObject({ status: "ok", pid: mcp?.pid, sessionId: session.sessionId, ledger: { queryOnly: true } });
    await client.close();
  });
});
