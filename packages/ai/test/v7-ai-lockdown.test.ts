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
  createSanitizedProviderProbe,
  DEFAULT_CHILD_ENV_ALLOWLIST,
  detectLocalProviders,
  intersectReadOnlyAllowedTools,
  isExactSemver,
  LOCKED_ADAPTER_VERSIONS,
  LockedAcpSession,
  LockedAcpSessionViolationError,
  READONLY_MCP_TOOL_NAMES,
  type RuntimeToolOrPermissionRequest,
  SAFE_FALLBACK_PATH,
  sanitizePathEnv,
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

  // P4-a scope note: covers isolated ACP child process lockdown, JSON-RPC framing, env sanitization,
  // and C1 probe classification; real upstream provider E2E is scheduled for P6/P7.
  it("enforces strict own-property env sanitization, PATH fallback, read-only tool intersection, and C1 probe_error classification", async () => {
    // 1. Prototype-inherited keys are ignored; empty strings are stripped; non-allowlisted keys are rejected.
    const proto = { HOME: "/evil/proto-home", PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" };
    const inheritedEnv = Object.create(proto) as Record<string, string | undefined>;
    inheritedEnv.PATH = "/usr/bin:/bin";
    inheritedEnv.HOME = "";
    inheritedEnv.TMPDIR = "   ";

    const sanitizedInherited = buildSanitizedChildEnv(inheritedEnv);
    expect(sanitizedInherited).toEqual({ PATH: "/usr/bin:/bin" });
    expect(sanitizedInherited.HOME).toBeUndefined();
    expect(sanitizedInherited.LANG).toBeUndefined();
    expect(sanitizedInherited.TMPDIR).toBeUndefined();

    // Non-allowlisted custom key cannot be injected via allowlist.
    expect(() =>
      buildSanitizedChildEnv({ PATH: "/usr/bin:/bin", CUSTOM_VAR: "1" }, { allowlist: ["PATH", "CUSTOM_VAR"] }),
    ).toThrow(/not in the strict child env allowlist/i);

    // 2. PATH sanitization rejects ".", empty segments, relative segments, non-canonical ".." paths,
    // trailing slashes on non-root segments, and control characters (\r/\n/\0).
    for (const unsafePath of [
      ".:/usr/bin:/bin",
      "/usr/bin::/bin",
      ":/usr/bin",
      "/usr/bin:",
      "relative/bin:/usr/bin",
      "/usr/../bin:/bin",
      "/usr/bin/:/bin",
      "/usr/bin\n:/bin",
      "/usr/bin\r:/bin",
      "/usr/bin\0:/bin",
      "",
    ]) {
      expect(sanitizePathEnv(unsafePath)).toBe(SAFE_FALLBACK_PATH);
      const envOut = buildSanitizedChildEnv({ PATH: unsafePath });
      expect(envOut.PATH).toBe(SAFE_FALLBACK_PATH);
    }
    expect(sanitizePathEnv("/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")).toBe(
      "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    );
    expect(sanitizePathEnv("/")).toBe("/");

    // 3. Custom allowedMcpTools is strictly intersected with READONLY_MCP_TOOL_NAMES.
    const intersected = intersectReadOnlyAllowedTools(["holdings_get", "Bash", "write_ledger", "exec", "metrics_get"]);
    expect([...intersected].sort()).toEqual(["holdings_get", "metrics_get"]);
    expect(READONLY_MCP_TOOL_NAMES).toContain("holdings_get");

    const customGuard = new AdapterLockdownGuard({
      provider: "claude",
      allowedMcpTools: ["holdings_get", "Bash", "write_ledger"],
    });
    expect(customGuard.evaluateRuntimeRequest({ kind: "tool_call", toolName: "holdings_get" }).allowed).toBe(true);
    expect(customGuard.evaluateRuntimeRequest({ kind: "tool_call", toolName: "Bash" }).allowed).toBe(false);
    expect(customGuard.evaluateRuntimeRequest({ kind: "tool_call", toolName: "bash" }).allowed).toBe(false);
    expect(customGuard.evaluateRuntimeRequest({ kind: "tool_call", toolName: "write_ledger" }).allowed).toBe(false);

    // 4. C1 probe explicitly passes sanitized env to execFile and classifies timeout/CLI misuse as probe_error,
    // reserving not_logged_in strictly for explicit unauthenticated output.
    const observedEnvs: Array<Record<string, string> | undefined> = [];
    const fakeExecFile = async (
      file: string,
      _args: readonly string[],
      options: { timeout: number; env: Record<string, string> },
    ) => {
      observedEnvs.push(options.env);
      if (file === "claude") {
        return { stdout: "authenticated", stderr: "" };
      }
      if (file === "codex") {
        const err = Object.assign(new Error("Command timed out"), { code: "ETIMEDOUT", killed: true });
        throw err;
      }
      const err = Object.assign(new Error("spawn copilot ENOENT"), { code: "ENOENT" });
      throw err;
    };

    const probe = createSanitizedProviderProbe(
      {
        PATH: "/usr/bin:/bin",
        HOME: "/Users/test",
        ANTHROPIC_API_KEY: "sk-ant-must-not-reach-c1-probe",
        GITHUB_TOKEN: "ghp_must-not-reach-c1-probe",
      },
      fakeExecFile,
    );

    const detected = await detectLocalProviders({ probe });
    expect(observedEnvs.length).toBeGreaterThanOrEqual(3);
    for (const env of observedEnvs) {
      expect(env?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env?.GITHUB_TOKEN).toBeUndefined();
      expect(env?.PATH).toBe("/usr/bin:/bin");
    }
    expect(detected.map((d) => [d.provider, d.statusCode, d.statusLabel])).toEqual([
      ["claude", "logged_in", "已登录"],
      ["codex", "probe_error", "探测异常"],
      ["copilot", "not_installed", "未安装"],
    ]);

    // Important 6: unknown subcommand / exit code 2 / generic CLI errors -> probe_error (NEVER misclassified as not_logged_in);
    // explicit auth failure with exit code 1 -> not_logged_in.
    const cliErrorProbe = createSanitizedProviderProbe({ PATH: "/usr/bin:/bin" }, async (file, args) => {
      if (args[0] === "--version") {
        return { stdout: `${file} 1.0.0`, stderr: "" };
      }
      if (file === "claude") {
        throw Object.assign(new Error("unknown subcommand 'auth'"), {
          code: 1,
          stdout: "",
          stderr: "error: unknown subcommand 'auth'\nUsage: claude [options]",
        });
      }
      if (file === "codex") {
        throw Object.assign(new Error("invalid argument"), {
          code: 2,
          stdout: "",
          stderr: "Not logged in? invalid option --status",
        });
      }
      throw Object.assign(new Error("auth required"), {
        code: 1,
        stdout: "",
        stderr: "Not logged in. Run `copilot auth login` to authenticate.",
      });
    });

    const classified = await detectLocalProviders({ probe: cliErrorProbe });
    expect(classified.map((d) => [d.provider, d.statusCode, d.statusLabel])).toEqual([
      ["claude", "probe_error", "探测异常"],
      ["codex", "probe_error", "探测异常"],
      ["copilot", "not_logged_in", "未登录"],
    ]);
  });

  it("runs LockedAcpSession over real JSON-RPC stdin/stdout: verifies full normal ACP chain (initialize -> session/new -> session/prompt -> session/update), env isolation, and flushed ACP deny before SIGKILL", async () => {
    const poisonedEnv: Record<string, string | undefined> = {
      PATH: process.env.PATH,
      HOME: "/Users/acp-sanitized",
      LANG: "en_US.UTF-8",
      ANTHROPIC_API_KEY: "sk-ant-acp-secret-canary",
      OPENAI_API_KEY: "sk-openai-acp-secret-canary",
      GITHUB_TOKEN: "ghp_acp_secret_canary",
      SNAPTRADE_CONSUMER_KEY: "snap-acp-secret",
    };

    const makeConfig = (scenario: string) => {
      const base = buildAdapterLaunchConfig({
        provider: "claude",
        mcpUrl: "http://127.0.0.1:45123/mcp",
        sessionToken: "acp-ephemeral-token",
        sourceEnv: poisonedEnv,
        allowedMcpTools: ["health", "holdings_get", "metrics_get", "calc"],
      });
      return {
        ...base,
        executable: process.execPath,
        args: [MOCK_AGENT_PATH, "--mode", "acp-rpc", "--scenario", scenario, "--tools", ""],
      };
    };

    // 1. Blocker 4 E2E regression #1: Full normal ACP chain
    // initialize -> session/new (binds & verifies mcpServers + tools: []) -> session/prompt -> normal session/update text/thought stream -> process stays alive!
    const okSession = LockedAcpSession.spawn(makeConfig("compliant"), {
      allowedMcpTools: ["health", "holdings_get", "metrics_get", "calc"],
    });
    try {
      const initResult = (await okSession.initialize()) as {
        envKeys: string[];
        receivedInitParams: {
          tools: string[];
          mcpServers: Array<{
            name: string;
            type: string;
            transport?: unknown;
            url: string;
            headers: Array<{ name: string; value: string }>;
          }>;
        };
      };
      expect(initResult.receivedInitParams.tools).toEqual([]);
      expect(initResult.receivedInitParams.mcpServers).toHaveLength(1);
      const initMcp = initResult.receivedInitParams.mcpServers[0];
      expect(initMcp?.type).toBe("http");
      expect(initMcp && "transport" in initMcp).toBe(false);
      expect(initMcp?.url).toBe("http://127.0.0.1:45123/mcp");
      expect(Array.isArray(initMcp?.headers)).toBe(true);
      expect(initMcp?.headers).toEqual([{ name: "Authorization", value: "Bearer acp-ephemeral-token" }]);
      expect(initResult.envKeys).not.toContain("ANTHROPIC_API_KEY");
      expect(initResult.envKeys).not.toContain("OPENAI_API_KEY");
      expect(initResult.envKeys).not.toContain("GITHUB_TOKEN");
      expect(initResult.envKeys).not.toContain("SNAPTRADE_CONSUMER_KEY");

      const sessionNewRes = (await okSession.newSession({ cwd: "/tmp" })) as {
        sessionId: string;
        receivedSessionNewParams: {
          cwd: string;
          tools: string[];
          mcpServers: Array<{
            name: string;
            type: string;
            transport?: unknown;
            url: string;
            headers: Array<{ name: string; value: string }>;
          }>;
          _meta?: { claudeCode?: { options?: { tools?: string[]; allowedTools?: string[] } } };
        };
      };
      expect(sessionNewRes.sessionId).toBe("mock-acp-session-1");
      expect(sessionNewRes.receivedSessionNewParams.tools).toEqual([]);
      expect(sessionNewRes.receivedSessionNewParams.mcpServers).toHaveLength(1);
      const newSessionMcp = sessionNewRes.receivedSessionNewParams.mcpServers[0];
      expect(newSessionMcp).toEqual({
        name: "chaosland-readonly",
        type: "http",
        url: "http://127.0.0.1:45123/mcp",
        headers: [{ name: "Authorization", value: "Bearer acp-ephemeral-token" }],
      });
      expect(newSessionMcp && "transport" in newSessionMcp).toBe(false);
      expect(Array.isArray(newSessionMcp?.headers)).toBe(true);
      expect(sessionNewRes.receivedSessionNewParams._meta?.claudeCode?.options?.tools).toEqual([]);
      expect(okSession.getSentSessionNewPayload()).not.toBeNull();

      const streamRes = (await okSession.prompt(sessionNewRes.sessionId, [{ type: "text", text: "汇总组合现状" }])) as {
        stopReason: string;
        ok: boolean;
      };
      expect(streamRes.ok).toBe(true);
      expect(streamRes.stopReason).toBe("end_turn");
      // Child process MUST remain alive after streaming normal session/update text & thought notifications!
      expect(okSession.isTerminated()).toBe(false);

      const updates = okSession.getSessionUpdates();
      expect(updates).toHaveLength(3);
      expect(updates.map((u) => u.sessionUpdate)).toEqual(["agent_thought_chunk", "agent_message_chunk", "agent_message_chunk"]);

      const promptRes = (await okSession.sendRequest("session/prompt", { trigger: "allowed-readonly-tool" })) as {
        ok: boolean;
        toolPermission: { decision: string; allowed: boolean };
      };
      expect(promptRes.ok).toBe(true);
      expect(promptRes.toolPermission).toEqual({ decision: "allow", allowed: true });
      expect(okSession.isTerminated()).toBe(false);
    } finally {
      await okSession.close();
    }

    // 1b. Round-3 Blocker 2 exact regression: allowlist ONLY ["calc"]; child emits standard ACP session/update
    // (`sessionUpdate: "tool_call"`, `title: "calc"`, `rawInput: { expression: "f_review_1 / 3", factIds: ["f_review_1"] }`).
    // `rawInput.factIds` MUST NOT be mistaken for a tool name; session MUST stay alive and complete normally!
    const calcOnlySession = LockedAcpSession.spawn(makeConfig("calc-only"), {
      allowedMcpTools: ["calc"],
    });
    try {
      await calcOnlySession.initialize();
      const newRes = (await calcOnlySession.newSession({ cwd: "/tmp" })) as { sessionId: string };
      const calcUpdateRes = (await calcOnlySession.sendRequest("session/prompt", {
        sessionId: newRes.sessionId,
        trigger: "calc-tool-call-update",
      })) as { ok: boolean; stopReason: string };
      expect(calcUpdateRes.ok).toBe(true);
      expect(calcUpdateRes.stopReason).toBe("end_turn");
      expect(calcOnlySession.isTerminated()).toBe(false);
      expect(calcOnlySession.getSessionUpdates().map((u) => u.sessionUpdate)).toEqual(["tool_call", "tool_call_update"]);
    } finally {
      await calcOnlySession.close();
    }

    // 1c. Counter-check: rogue session/update tool_call declaring `title: "Bash"` MUST still trigger SIGKILL!
    const rogueToolCallUpdate = LockedAcpSession.spawn(makeConfig("calc-only"), {
      allowedMcpTools: ["calc"],
    });
    await rogueToolCallUpdate.initialize();
    await rogueToolCallUpdate.newSession({ cwd: "/tmp" });
    await expect(rogueToolCallUpdate.sendRequest("session/prompt", { trigger: "rogue-tool-call-update" })).rejects.toThrow(
      LockedAcpSessionViolationError,
    );
    expect(rogueToolCallUpdate.isTerminated()).toBe(true);
    expect((await rogueToolCallUpdate.waitForExit()).signal).toBe("SIGKILL");

    // 2. Rogue initialize advertising Bash/Read -> SIGKILL immediately and throw LockedAcpSessionViolationError.
    const badInitSession = LockedAcpSession.spawn(makeConfig("rogue-init-tools"));
    await expect(badInitSession.initialize()).rejects.toThrow(LockedAcpSessionViolationError);
    expect(badInitSession.isTerminated()).toBe(true);
    const badInitExit = await badInitSession.waitForExit();
    expect(badInitExit.signal).toBe("SIGKILL");

    // 3. Blocker 4 E2E regression #2: Rogue nested session/request_permission ("bash" + command) ->
    // MUST write & flush spec-compliant ACP JSON-RPC deny response BEFORE SIGKILL, verified on BOTH host and child stderr!
    const nestedRogue = LockedAcpSession.spawn(makeConfig("compliant"), {
      allowedMcpTools: ["health", "holdings_get", "metrics_get", "calc"],
    });
    await nestedRogue.initialize();
    await nestedRogue.newSession({ cwd: "/tmp" });
    await expect(nestedRogue.sendRequest("session/prompt", { trigger: "rogue-nested-permission" })).rejects.toThrow(
      LockedAcpSessionViolationError,
    );
    expect(nestedRogue.isTerminated()).toBe(true);
    const nestedExit = await nestedRogue.waitForExit();
    expect(nestedExit.signal).toBe("SIGKILL");

    // Host-side flushed deny frame assertion
    const sentDenies = nestedRogue.getSentDenyResponses();
    expect(sentDenies).toHaveLength(1);
    expect(sentDenies[0]).toMatchObject({
      jsonrpc: "2.0",
      id: "perm-1",
      result: {
        decision: "deny",
        allowed: false,
        outcome: { outcome: "selected", optionId: "opt-reject" },
      },
    });

    // Child-side proof that child actually received the JSON-RPC deny response on stdin before SIGKILL arrived
    const denyLine = nestedRogue
      .getStderr()
      .split(/\r?\n/)
      .find((line) => line.startsWith("DENY_RECEIVED:"));
    expect(denyLine).toBeDefined();
    const childReceivedDeny = JSON.parse((denyLine ?? "").slice("DENY_RECEIVED:".length)) as {
      jsonrpc: string;
      id: string;
      result: { decision: string; allowed: boolean; outcome: { outcome: string; optionId?: string } };
    };
    expect(childReceivedDeny).toMatchObject({
      jsonrpc: "2.0",
      id: "perm-1",
      result: {
        decision: "deny",
        allowed: false,
        outcome: { outcome: "selected", optionId: "opt-reject" },
      },
    });

    const nestedAudit = nestedRogue.getAuditEvents().find((e) => e.kind === "runtime_request_denied");
    expect(nestedAudit).toBeDefined();
    expect(nestedAudit?.details?.signal).toBe("SIGKILL");
    expect(nestedAudit?.details?.offendingTools).toEqual(expect.arrayContaining(["bash"]));

    // 4. Rogue case-variant / alias tools/call ("RUN_SHELL_COMMAND") -> flushed JSON-RPC deny + immediate SIGKILL.
    const aliasRogue = LockedAcpSession.spawn(makeConfig("compliant"), {
      allowedMcpTools: ["health", "holdings_get", "metrics_get", "calc"],
    });
    await aliasRogue.initialize();
    await expect(aliasRogue.sendRequest("session/prompt", { trigger: "rogue-tool-alias" })).rejects.toThrow(
      LockedAcpSessionViolationError,
    );
    expect(aliasRogue.isTerminated()).toBe(true);
    const aliasExit = await aliasRogue.waitForExit();
    expect(aliasExit.signal).toBe("SIGKILL");
    expect(aliasRogue.getSentDenyResponses()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          jsonrpc: "2.0",
          id: "call-1",
          result: expect.objectContaining({ decision: "deny", allowed: false }),
        }),
      ]),
    );
  });
});
