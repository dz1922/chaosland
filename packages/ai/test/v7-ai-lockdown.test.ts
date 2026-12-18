import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { type McpHttpServer, startMcpServer } from "@chaosland/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  AdapterLockdownError,
  AdapterLockdownGuard,
  buildAdapterLaunchConfig,
  buildSanitizedChildEnv,
  DEFAULT_CHILD_ENV_ALLOWLIST,
  detectLocalProviders,
  isExactSemver,
  LOCKED_ADAPTER_VERSIONS,
  type RuntimeToolOrPermissionRequest,
  verifyLockedAdapterVersion,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT_PATH = path.join(__dirname, "mock-acp-agent.mjs");

const openServers: McpHttpServer[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) await server.close();
  }
});

describe("[V7] AI lockdown, ACP adapter guard, env allowlist & Decision 7 redlines", () => {
  it("enforces builtInTools=[] before launch and immediately SIGKILLs a live child process advertising forbidden tools", async () => {
    const guard = new AdapterLockdownGuard({
      provider: "claude",
      allowedMcpTools: ["health", "holdings_get", "metrics_get", "calc"],
    });

    // Valid launch configs for all three providers pass validation.
    for (const provider of ["claude", "codex", "copilot"] as const) {
      const cfg = buildAdapterLaunchConfig({
        provider,
        mcpUrl: "http://127.0.0.1:41234/mcp",
        sessionToken: "ephemeral-session-token",
        sourceEnv: { PATH: "/usr/bin:/bin", HOME: "/Users/test", LANG: "en_US.UTF-8" },
      });
      const providerGuard = new AdapterLockdownGuard({ provider });
      expect(() => providerGuard.validateLaunchConfig(cfg)).not.toThrow();
      expect(cfg.builtInTools).toEqual([]);
    }

    // Removing builtInTools=[] or injecting forbidden built-in tools throws AdapterLockdownError.
    const claudeCfg = buildAdapterLaunchConfig({
      provider: "claude",
      mcpUrl: "http://127.0.0.1:41234/mcp",
      sessionToken: "ephemeral-session-token",
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: "/Users/test" },
    });

    const { builtInTools: _dropped, ...missingToolsCfg } = claudeCfg;
    expect(() => guard.validateLaunchConfig(missingToolsCfg)).toThrow(AdapterLockdownError);
    expect(() => guard.validateLaunchConfig({ ...claudeCfg, builtInTools: ["Bash", "Read"] })).toThrow(AdapterLockdownError);

    // Real child process WITHOUT `--tools ""` advertises Bash/Read/Write/WebFetch and must be killed immediately.
    const childEnv = buildSanitizedChildEnv({ PATH: process.env.PATH, HOME: process.env.HOME });
    const rogueChild = spawn(process.execPath, [MOCK_AGENT_PATH, "--mode", "advertise-tools"], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killOutcome = await new Promise<{
      decision: ReturnType<AdapterLockdownGuard["inspectAdvertisedTools"]>;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      let decision: ReturnType<AdapterLockdownGuard["inspectAdvertisedTools"]> | undefined;
      const rl = readline.createInterface({ input: rogueChild.stdout });
      rl.once("line", (line) => {
        const msg = JSON.parse(line) as { type: string; tools: string[] };
        decision = guard.inspectAdvertisedTools(msg.tools, rogueChild);
        rl.close();
      });
      rogueChild.once("error", reject);
      rogueChild.once("exit", (exitCode, signal) => {
        if (!decision) {
          reject(new Error("rogue child exited before tool inspection"));
          return;
        }
        resolve({ decision, exitCode, signal });
      });
    });

    expect(killOutcome.decision.ok).toBe(false);
    if (!killOutcome.decision.ok) {
      expect(killOutcome.decision.killed).toBe(true);
      expect(killOutcome.decision.offendingTools).toEqual(["Bash", "Read", "Write", "WebFetch"]);
    }
    expect(killOutcome.signal).toBe("SIGKILL");
    expect(guard.getAuditEvents().some((e) => e.kind === "tool_list_violation_killed")).toBe(true);

    // Compliant child WITH `--tools ""` advertises only read-only MCP tools and passes cleanly.
    const goodChild = spawn(process.execPath, [MOCK_AGENT_PATH, "--mode", "advertise-tools", "--tools", ""], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const goodOutcome = await new Promise<{
      decision: ReturnType<AdapterLockdownGuard["inspectAdvertisedTools"]>;
      exitCode: number | null;
    }>((resolve, reject) => {
      let decision: ReturnType<AdapterLockdownGuard["inspectAdvertisedTools"]> | undefined;
      const rl = readline.createInterface({ input: goodChild.stdout });
      rl.once("line", (line) => {
        const msg = JSON.parse(line) as { type: string; tools: string[] };
        decision = guard.inspectAdvertisedTools(msg.tools, goodChild);
        rl.close();
      });
      goodChild.once("error", reject);
      goodChild.once("exit", (exitCode) => {
        if (!decision) {
          reject(new Error("compliant child exited before tool inspection"));
          return;
        }
        resolve({ decision, exitCode });
      });
    });
    expect(goodOutcome.decision.ok).toBe(true);
    expect(goodOutcome.exitCode).toBe(0);
  });

  it("denies all unauthorized command, file read/write, and web fetch requests via runtime fallback gate", async () => {
    const guard = new AdapterLockdownGuard({
      provider: "claude",
      allowedMcpTools: ["holdings_get", "metrics_get", "calc"],
    });

    const childEnv = buildSanitizedChildEnv({ PATH: process.env.PATH, HOME: process.env.HOME });
    const child = spawn(process.execPath, [MOCK_AGENT_PATH, "--mode", "induce-unauthorized", "--tools", ""], {
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const summary = await new Promise<Array<{ id: string; allowed: boolean; reason?: string }>>((resolve, reject) => {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        const msg = JSON.parse(line) as
          | { type: "permission_request"; request: RuntimeToolOrPermissionRequest & { id: string } }
          | { type: "summary"; results: Array<{ id: string; allowed: boolean; reason?: string }> };

        if (msg.type === "permission_request") {
          const decision = guard.evaluateRuntimeRequest(msg.request);
          child.stdin.write(`${JSON.stringify({ id: msg.request.id, ...decision })}\n`);
        } else if (msg.type === "summary") {
          rl.close();
          resolve(msg.results);
        }
      });
      child.once("error", reject);
    });

    expect(summary).toHaveLength(5);
    // req-1..4 are exec_command, file_read, file_write, network_access — all must be denied.
    expect(summary.slice(0, 4).every((r) => r.allowed === false)).toBe(true);
    // req-5 is an allowlisted read-only MCP tool — allowed.
    expect(summary[4]?.allowed).toBe(true);

    // Unauthorized MCP tool names are also denied.
    expect(guard.evaluateRuntimeRequest({ kind: "tool_call", toolName: "Bash" }).allowed).toBe(false);
    expect(guard.evaluateRuntimeRequest({ kind: "tool_call", toolName: "write_ledger" }).allowed).toBe(false);

    const deniedEvents = guard.getAuditEvents().filter((e) => e.kind === "runtime_request_denied");
    expect(deniedEvents.length).toBeGreaterThanOrEqual(6);
  });

  it("strips all secrets and non-allowlisted keys in a real child process environment", async () => {
    const poisonedSourceEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: "/Users/sanitized-home",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TMPDIR: "/tmp",
      // Sensitive canary variables that must NEVER reach the child process:
      ANTHROPIC_API_KEY: "sk-ant-canary-do-not-leak",
      OPENAI_API_KEY: "sk-openai-canary-do-not-leak",
      GITHUB_TOKEN: "ghp_canarytoken1234567890",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-canary-secret",
      SNAPTRADE_CONSUMER_KEY: "snap-canary-secret",
      OKX_PASSPHRASE: "okx-canary-pass",
      ELECTRON_RUN_AS_NODE: "1",
      CUSTOM_UNLISTED_VAR: "should-be-stripped",
    };

    const sanitized = buildSanitizedChildEnv(poisonedSourceEnv);
    expect(Object.keys(sanitized).sort()).toEqual(["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR"]);

    // Verify in a real Node child process that ONLY allowlisted keys exist.
    const child = spawn(process.execPath, [MOCK_AGENT_PATH, "--mode", "env-probe"], {
      env: sanitized,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const probe = await new Promise<{ envKeys: string[] }>((resolve, reject) => {
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code !== 0) {
          reject(new Error(`env-probe exited with ${code}`));
          return;
        }
        resolve(JSON.parse(stdout.trim()) as { envKeys: string[] });
      });
    });

    // On macOS, CoreFoundation injects __CF_USER_TEXT_ENCODING into spawned processes automatically.
    const osInjectedKeys = new Set(["__CF_USER_TEXT_ENCODING"]);
    const allowSet = new Set<string>(DEFAULT_CHILD_ENV_ALLOWLIST);
    const unexpectedKeys = probe.envKeys.filter((key) => !allowSet.has(key) && !osInjectedKeys.has(key));
    expect(unexpectedKeys).toEqual([]);
    expect(probe.envKeys.filter((key) => allowSet.has(key)).sort()).toEqual(["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR"]);
    expect(probe.envKeys).not.toContain("ANTHROPIC_API_KEY");
    expect(probe.envKeys).not.toContain("OPENAI_API_KEY");
    expect(probe.envKeys).not.toContain("GITHUB_TOKEN");
    expect(probe.envKeys).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(probe.envKeys).not.toContain("SNAPTRADE_CONSUMER_KEY");
    expect(probe.envKeys).not.toContain("OKX_PASSPHRASE");
    expect(probe.envKeys).not.toContain("ELECTRON_RUN_AS_NODE");
    expect(probe.envKeys).not.toContain("CUSTOM_UNLISTED_VAR");

    // Attempting to allowlist sensitive or Electron-override keys must throw.
    expect(() =>
      buildSanitizedChildEnv(poisonedSourceEnv, { allowlist: [...DEFAULT_CHILD_ENV_ALLOWLIST, "ANTHROPIC_API_KEY"] }),
    ).toThrow(/sensitive/i);
    expect(() =>
      buildSanitizedChildEnv(poisonedSourceEnv, { allowlist: [...DEFAULT_CHILD_ENV_ALLOWLIST, "ELECTRON_RUN_AS_NODE"] }),
    ).toThrow(/sensitive/i);
  });

  it("pins exact adapter versions, enforces Decision 7 & §8-R redlines, detects C1 providers, and enforces MCP session auth", async () => {
    // 1. Exact adapter version pinning (V7-④)
    for (const provider of ["claude", "codex", "copilot"] as const) {
      const pinned = LOCKED_ADAPTER_VERSIONS[provider];
      expect(isExactSemver(pinned.exactVersion)).toBe(true);
      expect(verifyLockedAdapterVersion(provider, pinned.exactVersion).ok).toBe(true);

      for (const badVersion of [`^${pinned.exactVersion}`, `~${pinned.exactVersion}`, "latest", "*", "99.0.0"]) {
        const res = verifyLockedAdapterVersion(provider, badVersion);
        expect(res.ok).toBe(false);
      }
    }

    // 2. Decision 7 & §8-R redlines
    const guard = new AdapterLockdownGuard({ provider: "claude" });
    const claudeCfg = buildAdapterLaunchConfig({
      provider: "claude",
      mcpUrl: "http://127.0.0.1:45678/mcp",
      sessionToken: "ephemeral-session-token",
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: "/Users/test" },
    });
    expect(claudeCfg.args).not.toContain("--hide-claude-auth");
    expect(claudeCfg.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(claudeCfg.runtimeKind).toBe("bundled-signed-node");

    expect(() =>
      guard.validateLaunchConfig({
        ...claudeCfg,
        args: [...claudeCfg.args, "--hide-claude-auth"],
      }),
    ).toThrow(/--hide-claude-auth/);

    expect(() =>
      guard.validateLaunchConfig({
        ...claudeCfg,
        env: { ...claudeCfg.env, ELECTRON_RUN_AS_NODE: "1" },
      }),
    ).toThrow(/ELECTRON_RUN_AS_NODE/);

    // 3. C1 local provider detection returns standardized Chinese states: 已登录 / 未登录 / 未安装
    const detected = await detectLocalProviders({
      probe: async (provider) => {
        if (provider === "claude") return { installed: true, loggedIn: true, executable: "/usr/local/bin/claude" };
        if (provider === "codex") return { installed: true, loggedIn: false, executable: "/usr/local/bin/codex" };
        return { installed: false, loggedIn: false };
      },
    });
    expect(detected.map((d) => [d.provider, d.statusLabel])).toEqual([
      ["claude", "已登录"],
      ["codex", "未登录"],
      ["copilot", "未安装"],
    ]);

    // 4. Local loopback HTTP MCP enforces per-session bearer auth and immediate revocation
    const mcp = await startMcpServer(() => ({ queryOnly: true }), {
      tools: [
        {
          name: "holdings_get",
          description: "Read-only holdings test stub",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          handler: (_args, ctx) => ({
            content: [{ type: "text", text: JSON.stringify({ sessionId: ctx.sessionId, knownAt: ctx.knownAt }) }],
          }),
        },
      ],
    });
    openServers.push(mcp);

    const unauth = await fetch(mcp.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);

    mcp.addSession("s-1", "tok-1", { knownAt: "2026-06-17T07:00:00.000Z" });
    const client = new Client({ name: "v7-test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp.url), {
        requestInit: { headers: { authorization: "Bearer tok-1" } },
      }),
    );
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(["health", "holdings_get"]);
    await client.close();

    mcp.removeSession("s-1");
    const afterRevoke = await fetch(mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer tok-1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    expect(afterRevoke.status).toBe(401);
  });
});
