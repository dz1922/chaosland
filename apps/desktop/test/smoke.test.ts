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
});
