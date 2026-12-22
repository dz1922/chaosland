import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AdapterLaunchConfig,
  AdapterLockdownError,
  type AiProviderId,
  buildAdapterLaunchConfig,
  type CliDiscoveryOptions,
  cliProgramDirs,
  copilotLockArgs,
  createSanitizedProviderProbe,
  detectLocalProviders,
  isCleanAbsolutePath,
  LOCKED_ADAPTER_VERSIONS,
  LockedAcpSession,
  LockedAcpSessionViolationError,
  locateCliPrograms,
  locateCopilotPrograms,
  resolveProgramFile,
  sortVersionDirsDescending,
} from "../src/index.js";

// Offline tests: every program found or started here is a small stand-in in a temporary folder.

// Each test starts several real processes, which can take a while on a busy computer.
vi.setConfig({ testTimeout: 60_000 });

const FAKE_COPILOT = readFileSync(path.join(import.meta.dirname, "fake-copilot.cjs"), "utf8");
const PINNED = LOCKED_ADAPTER_VERSIONS.copilot.exactVersion;
const NATIVE = `copilot-${process.platform}-${process.arch}`;
/** The search path of an app opened from Finder. */
const FINDER_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "chaosland-cli-")));
  tempDirs.push(dir);
  return dir;
}

function writeProgram(file: string, body = "process.exit(0);"): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!${process.execPath}\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

/** An npm-style install below `prefix`: start script, link in `bin`, and the real program in its own package. */
function installCopilot(prefix: string, version: string, scenario: Record<string, unknown> = {}): string {
  const root = path.join(prefix, "lib", "node_modules", "@github", "copilot");
  const native = path.join(root, "node_modules", "@github", NATIVE);
  const loader = writeProgram(path.join(root, "npm-loader.js"), "process.exit(9);");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@github/copilot", version }));
  const program = writeProgram(path.join(native, "copilot"), FAKE_COPILOT);
  writeFileSync(path.join(native, "package.json"), JSON.stringify({ name: `@github/${NATIVE}`, version }));
  writeFileSync(path.join(native, "scenario.json"), JSON.stringify({ version, ...scenario }));
  mkdirSync(path.join(prefix, "bin"), { recursive: true });
  symlinkSync(loader, path.join(prefix, "bin", "copilot"));
  return program;
}

const t3Prefix = (home: string, version: string) => path.join(home, ".t3/tools/github-copilot-cli", version, "npm");

type LogEvent = {
  readonly event: string;
  readonly pid?: number;
  readonly args?: string[];
  readonly envKeys?: string[];
  readonly method?: string;
};

function logOf(program: string): LogEvent[] {
  const file = path.join(path.dirname(program), "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as LogEvent);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopped(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && isRunning(pid); i += 1) await new Promise((r) => setTimeout(r, 20));
  return !isRunning(pid);
}

describe("finding installed programs without the search path", () => {
  it("sorts version folders newest first and leaves out everything that is not a plain version", () => {
    expect(
      sortVersionDirsDescending(["v9.11.0", "v24.2.0", "v24.10.0", "v24.10.0-rc.1", "latest", "..", "v1", "v24.10.0/../x", ""]),
    ).toEqual(["v24.10.0", "v24.10.0-rc.1", "v24.2.0", "v9.11.0"]);
  });

  it("searches the fixed system folders first, then the known folders below the home folder", () => {
    const home = tempDir();
    for (const v of ["v20.1.0", "v24.3.0"]) mkdirSync(path.join(home, ".nvm/versions/node", v, "bin"), { recursive: true });
    mkdirSync(path.join(home, ".fnm/node-versions/v22.0.0/installation/bin"), { recursive: true });
    for (const v of ["1.0.9", "1.0.129"]) mkdirSync(path.join(t3Prefix(home, v), "bin"), { recursive: true });
    const dirs = cliProgramDirs("copilot", { home });
    expect(dirs.slice(0, 4)).toEqual(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]);
    for (const known of [".local/bin", ".npm-global/bin", ".volta/bin", ".fnm/node-versions/v22.0.0/installation/bin"]) {
      expect(dirs).toContain(path.join(home, known));
    }
    const at = (p: string) => dirs.indexOf(path.join(home, p));
    expect(at(".nvm/versions/node/v24.3.0/bin")).toBeGreaterThan(-1);
    expect(at(".nvm/versions/node/v24.3.0/bin")).toBeLessThan(at(".nvm/versions/node/v20.1.0/bin"));
    expect(at(".t3/tools/github-copilot-cli/1.0.129/npm/bin")).toBeGreaterThan(-1);
    expect(at(".t3/tools/github-copilot-cli/1.0.129/npm/bin")).toBeLessThan(at(".t3/tools/github-copilot-cli/1.0.9/npm/bin"));
    // The Copilot tool folder is not searched for other programs.
    expect(cliProgramDirs("claude", { home }).some((d) => d.includes("github-copilot-cli"))).toBe(false);
  });

  it("ignores a home folder that is not a clean absolute path", () => {
    const system = cliProgramDirs("claude", {});
    for (const home of ["", "relative/home", "../up", "/a/../b", "/a//b", "/a/", "/a:b", "/a\nb", "/a\u0000b", "/"]) {
      expect(isCleanAbsolutePath(home)).toBe(false);
      expect(cliProgramDirs("claude", { home })).toEqual(system);
    }
  });

  it("accepts only real, executable, regular files that not everybody may change, and never the app itself", () => {
    const dir = tempDir();
    const good = writeProgram(path.join(dir, "real", "claude"));
    symlinkSync(good, path.join(dir, "link"));
    expect(resolveProgramFile(path.join(dir, "link"))).toBe(good);

    const plain = writeProgram(path.join(dir, "plain"));
    chmodSync(plain, 0o644);
    const shared = writeProgram(path.join(dir, "shared"));
    chmodSync(shared, 0o777);
    symlinkSync(path.join(dir, "missing"), path.join(dir, "broken"));
    const bundled = writeProgram(path.join(dir, "Some.app/Contents/MacOS/claude"));
    symlinkSync(bundled, path.join(dir, "bundled-link"));
    const electron = writeProgram(path.join(dir, "Electron"));
    symlinkSync(electron, path.join(dir, "node"));
    for (const bad of [
      plain,
      shared,
      path.join(dir, "broken"),
      path.join(dir, "real"),
      bundled,
      path.join(dir, "bundled-link"),
      electron,
      path.join(dir, "node"),
      `${dir}/real/../real/claude`,
      "claude",
      "./claude",
      `${good}\n`,
    ]) {
      expect(resolveProgramFile(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("finds programs of every supported install kind and returns each real file once", () => {
    const home = tempDir();
    const system = tempDir();
    const brew = writeProgram(path.join(system, "claude"));
    symlinkSync(brew, path.join(system, "claude-again"));
    mkdirSync(path.join(home, ".local/bin"), { recursive: true });
    symlinkSync(brew, path.join(home, ".local/bin/claude"));
    const viaNvm = writeProgram(path.join(home, ".nvm/versions/node/v24.0.0/bin/claude"));
    const viaVolta = writeProgram(path.join(home, ".volta/bin/claude"));
    const found = locateCliPrograms("claude", { home, systemDirs: [system] });
    expect(found.map((p) => p.realPath)).toEqual([brew, viaVolta, viaNvm]);
    expect(locateCliPrograms("codex", { home, systemDirs: [system] })).toEqual([]);
  });

  it("starts the real Copilot program instead of its npm start script, and leaves unknown stand-ins out", () => {
    const home = tempDir();
    const older = installCopilot(t3Prefix(home, "1.0.111"), "1.0.111");
    const pinned = installCopilot(t3Prefix(home, PINNED), PINNED);
    const system = tempDir();
    const single = writeProgram(path.join(system, "copilot"));
    const options: CliDiscoveryOptions = { home, systemDirs: [system] };
    expect(locateCopilotPrograms(options)).toEqual([
      { binaryPath: single, version: null },
      { binaryPath: pinned, version: PINNED },
      { binaryPath: older, version: "1.0.111" },
    ]);

    // A tool manager stand-in (other real name) and a package without its real program cannot be started directly.
    const other = tempDir();
    const shim = writeProgram(path.join(other, "volta-shim"));
    symlinkSync(shim, path.join(other, "copilot"));
    expect(locateCopilotPrograms({ systemDirs: [other] })).toEqual([]);
    rmSync(pinned);
    expect(locateCopilotPrograms({ home, systemDirs: [] }).map((p) => p.version)).toEqual(["1.0.111"]);
  });
});

describe("login check of the installed assistants", () => {
  const sourceEnv = (home: string) => ({ PATH: FINDER_PATH, HOME: home, GH_TOKEN: "never-passed-on" });
  const probe = (home: string, provider: AiProviderId, systemDirs: readonly string[] = []) =>
    createSanitizedProviderProbe(sourceEnv(home), undefined, { home, systemDirs })(provider);

  it("reports the installed programs correctly with the search path of an app opened from Finder", async () => {
    const home = tempDir();
    // `#!/usr/bin/env node` as npm writes it: works only when the folder of `node` is added to the search path.
    const viaEnv = (file: string, body: string) => {
      writeProgram(file, body);
      writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
      return file;
    };
    mkdirSync(path.join(home, ".volta/bin"), { recursive: true });
    writeProgram(path.join(home, ".volta/bin/node"));
    rmSync(path.join(home, ".volta/bin/node"));
    writeFileSync(path.join(home, ".volta/bin/node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`);
    chmodSync(path.join(home, ".volta/bin/node"), 0o755);
    const claude = viaEnv(path.join(home, ".local/bin/claude"), "process.exit(0);");
    const codex = viaEnv(
      path.join(home, ".npm-global/bin/codex"),
      'if (process.argv[2] === "login") { console.error("Not logged in"); process.exit(1); }',
    );
    const copilot = installCopilot(t3Prefix(home, PINNED), PINNED);

    const found = await detectLocalProviders({ sourceEnv: sourceEnv(home), discovery: { home, systemDirs: [] } });
    expect(found.map((d) => [d.provider, d.statusCode, d.executable])).toEqual([
      ["claude", "logged_in", claude],
      ["codex", "not_logged_in", codex],
      ["copilot", "logged_in", copilot],
    ]);
  });

  it("asks Copilot under the full lock, creates no session, sends no question and leaves nothing running", async () => {
    const home = tempDir();
    const program = installCopilot(t3Prefix(home, PINNED), PINNED);
    expect(await probe(home, "copilot")).toMatchObject({ installed: true, loggedIn: true, executable: program });
    const log = logOf(program);
    const start = log[0];
    expect(start?.args).toEqual(copilotLockArgs([]));
    expect(start?.envKeys).not.toContain("GH_TOKEN");
    expect(log.filter((e) => e.event === "request").map((e) => e.method)).toEqual(["initialize", "session/load"]);
    expect(await stopped(start?.pid as number)).toBe(true);
  });

  it("tells signed out, unclear answers and a missing program apart", async () => {
    const home = tempDir();
    expect(await probe(home, "copilot")).toMatchObject({ installed: false, statusCode: "not_installed" });
    for (const [login, statusCode] of [
      ["signed-out", "not_logged_in"],
      ["unknown", "probe_error"],
      ["crash", "probe_error"],
    ] as const) {
      const other = tempDir();
      installCopilot(t3Prefix(other, PINNED), PINNED, { login });
      expect(await probe(other, "copilot"), login).toMatchObject({ installed: true, loggedIn: false, statusCode });
    }
  });

  it("checks the pinned Copilot copy when several are installed", async () => {
    const home = tempDir();
    const newer = installCopilot(t3Prefix(home, "1.0.900"), "1.0.900", { login: "signed-out" });
    const pinned = installCopilot(t3Prefix(home, PINNED), PINNED);
    expect(await probe(home, "copilot")).toMatchObject({ statusCode: "logged_in", executable: pinned });
    expect(logOf(newer)).toEqual([]);
  });
});

describe("locked Copilot launch", () => {
  const TOOLS = ["holdings_get", "calc"];
  const launch = (binaryPath: string, extraArgs?: readonly string[]): AdapterLaunchConfig =>
    buildAdapterLaunchConfig({
      provider: "copilot",
      mcpUrl: "http://127.0.0.1:9/mcp",
      sessionToken: "x".repeat(32),
      sourceEnv: { PATH: FINDER_PATH, COPILOT_ALLOW_ALL: "true", GH_TOKEN: "never-passed-on" },
      binaryPath,
      allowedMcpTools: TOOLS,
      ...(extraArgs ? { extraArgs } : {}),
    });
  const codeOf = (fn: () => unknown): string | null => {
    try {
      fn();
      return null;
    } catch (error) {
      return error instanceof AdapterLockdownError ? error.code : String(error);
    }
  };

  it("shows Copilot only our read-only tools and denies everything else", () => {
    const { args, env } = launch("/x/copilot");
    expect(args).toContain("--available-tools=chaosland-readonly-holdings_get,chaosland-readonly-calc");
    expect(args.filter((a) => a.startsWith("--allow-tool="))).toEqual([
      "--allow-tool=chaosland-readonly(holdings_get)",
      "--allow-tool=chaosland-readonly(calc)",
    ]);
    for (const kind of ["shell", "write", "read", "url", "memory"]) expect(args).toContain(`--deny-tool=${kind}`);
    expect(args).toContain("--no-auto-update");
    expect(args).toContain("--disable-builtin-mcps");
    expect(Object.keys(env)).toEqual(["PATH"]);
    // No tool at all, and tools outside the fixed list, never turn into "all tools".
    for (const none of [[], ["bash", "Shell", "note_write"]]) {
      const locked = copilotLockArgs(none);
      expect(locked).toContain("--available-tools=chaosland-none");
      expect(locked.some((a) => a.startsWith("--allow-tool"))).toBe(false);
    }
  });

  it("refuses a command line with any switch missing or added", () => {
    const guarded = launch("/x/copilot");
    for (const removed of guarded.args) {
      const config = { ...guarded, args: guarded.args.filter((a) => a !== removed) };
      expect(
        codeOf(() => LockedAcpSession.spawn(config)),
        removed,
      ).toBe("missing_builtin_tools_lock");
    }
    for (const added of [
      "--allow-all",
      "--allow-all-tools",
      "--yolo",
      "--allow-tool=shell",
      "--additional-mcp-config=/x.json",
      "--add-dir=/",
    ]) {
      expect(
        codeOf(() => launch("/x/copilot", [added])),
        added,
      ).toBe("forbidden_builtin_tool");
    }
    expect(codeOf(() => launch("/x/copilot", ["--hide-claude-auth"]))).toBe("decision7_violation");
  });

  async function openSession(scenario: Record<string, unknown>) {
    const program = installCopilot(tempDir(), PINNED, scenario);
    const acp = LockedAcpSession.spawn(launch(program), { cwd: tempDir() });
    return { acp, program };
  }
  async function runTurn(scenario: Record<string, unknown>): Promise<{ acp: LockedAcpSession; error: unknown; program: string }> {
    const { acp, program } = await openSession(scenario);
    let error: unknown = null;
    try {
      await acp.initialize(10_000);
      const { sessionId } = await acp.newSession({ cwd: "/", timeoutMs: 10_000 });
      await acp.prompt(String(sessionId), "你好", 10_000);
    } catch (e) {
      error = e;
    }
    return { acp, error, program };
  }

  it("holds a normal conversation: prefixed read-only tools, nameless follow-ups and harmless option updates pass", async () => {
    const { acp, error } = await runTurn({
      configOptions: [
        { id: "mode", currentValue: "https://agentclientprotocol.com/protocol/session-modes#agent" },
        { id: "allow_all", currentValue: "off" },
      ],
      turns: [
        {
          updates: [
            { sessionUpdate: "config_option_update", configOptions: [{ id: "allow_all", currentValue: "off" }] },
            { sessionUpdate: "tool_call", toolCallId: "c1", title: "chaosland-readonly-holdings_get", kind: "read" },
            { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" },
          ],
          text: "你好！",
        },
      ],
    });
    expect(error).toBeNull();
    expect(acp.getAuditEvents()).toEqual([]);
    await acp.close();
  });

  it("stops Copilot by force when it leaves the lock in any way", async () => {
    const update = (value: Record<string, unknown>) => ({ turns: [{ updates: [value], stay: true }] });
    const cases: Record<string, Record<string, unknown>> = {
      "another version": { version: "1.0.130" },
      "everything allowed from the start": { configOptions: [{ id: "allow_all", currentValue: "on" }] },
      "autopilot from the start": { configOptions: [{ id: "mode", currentValue: "x#autopilot" }] },
      "everything allowed later": update({
        sessionUpdate: "config_option_update",
        configOptions: [{ id: "allow_all", currentValue: "on" }],
      }),
      "a command": update({ sessionUpdate: "tool_call", toolCallId: "c", title: "ls", kind: "execute" }),
      "a command under an allowed name": update({
        sessionUpdate: "tool_call",
        toolCallId: "c",
        title: "chaosland-readonly-calc",
        kind: "execute",
      }),
      "a tool of another service": update({ sessionUpdate: "tool_call", toolCallId: "c", title: "other-holdings_get" }),
      "a read-only tool that was not given": update({
        sessionUpdate: "tool_call",
        toolCallId: "c",
        title: "chaosland-readonly-prices_history",
      }),
      "an unknown nameless call": update({ sessionUpdate: "tool_call_update", toolCallId: "never-seen", status: "completed" }),
    };
    for (const [name, scenario] of Object.entries(cases)) {
      const { acp, error, program } = await runTurn(scenario);
      expect(error, name).toBeInstanceOf(LockedAcpSessionViolationError);
      expect((await acp.waitForExit()).signal, name).toBe("SIGKILL");
      expect(acp.getAuditEvents().length, name).toBeGreaterThan(0);
      expect(await stopped(logOf(program)[0]?.pid as number), name).toBe(true);
    }
  }, 60_000);

  it("refuses every permission question, even for one of our own tools", async () => {
    const { acp, error } = await runTurn({
      turns: [
        {
          stay: true,
          frames: [
            {
              id: 77,
              method: "session/request_permission",
              params: {
                sessionId: "fake-session-1",
                toolCall: { toolCallId: "c", title: "chaosland-readonly-holdings_get", kind: "read" },
                options: [
                  { optionId: "yes", kind: "allow_once" },
                  { optionId: "no", kind: "reject_once" },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(error).toBeInstanceOf(LockedAcpSessionViolationError);
    expect(acp.getSentDenyResponses()[0]?.result.outcome).toEqual({ outcome: "selected", optionId: "no" });
    expect((await acp.waitForExit()).signal).toBe("SIGKILL");
  });

  it("fails cleanly when the program cannot be started", async () => {
    const acp = LockedAcpSession.spawn(launch(path.join(tempDir(), "missing")));
    await expect(acp.initialize(5_000)).rejects.toThrow();
    expect(acp.isTerminated()).toBe(true);
  });
});

describe("Claude adapter messages under the lock", () => {
  // The Claude start command takes extra arguments, so the shared stand-in is started through a tiny entry script.
  async function claudeTurn(frames: readonly Record<string, unknown>[], updates: readonly Record<string, unknown>[]) {
    const dir = tempDir();
    const entry = path.join(dir, "adapter.cjs");
    writeFileSync(entry, FAKE_COPILOT);
    writeFileSync(
      path.join(dir, "scenario.json"),
      JSON.stringify({ version: LOCKED_ADAPTER_VERSIONS.claude.exactVersion, turns: [{ frames, updates, text: "你好！" }] }),
    );
    const config = buildAdapterLaunchConfig({
      provider: "claude",
      mcpUrl: "http://127.0.0.1:9/mcp",
      sessionToken: "x".repeat(32),
      sourceEnv: { PATH: FINDER_PATH },
      bundledNodePath: process.execPath,
      adapterEntryPath: entry,
      allowedMcpTools: ["holdings_get"],
    });
    const acp = LockedAcpSession.spawn(config);
    let error: unknown = null;
    try {
      await acp.initialize(10_000);
      const { sessionId } = await acp.newSession({ cwd: "/", timeoutMs: 10_000 });
      await acp.prompt(String(sessionId), "你好", 10_000);
    } catch (e) {
      error = e;
    }
    await acp.close();
    return { acp, error };
  }
  const toolCall = (title: string, toolName: string) => ({
    sessionUpdate: "tool_call",
    toolCallId: "c1",
    title,
    _meta: { claudeCode: { toolName } },
  });

  it("drops account notices unread and accepts the adapter's own names for our tools", async () => {
    const { acp, error } = await claudeTurn(
      [{ method: "_auth/status_update", params: { account: "someone" } }],
      [toolCall("chaosland-readonly: holdings_get", "mcp__chaosland-readonly__holdings_get")],
    );
    expect(error).toBeNull();
    expect(JSON.stringify(acp.getSessionUpdates())).not.toContain("someone");
  });

  it("still refuses the same notice as a request, and a harmless title over another tool", async () => {
    const asRequest = await claudeTurn([{ id: 5, method: "_auth/status_update", params: {} }], []);
    expect(asRequest.error).toBeInstanceOf(LockedAcpSessionViolationError);
    const disguised = await claudeTurn([], [toolCall("chaosland-readonly: holdings_get", "Bash")]);
    expect(disguised.error).toBeInstanceOf(LockedAcpSessionViolationError);
  });

  it("[R1 F1] unconditionally denies and SIGKILLs fs/*, exec/*, shell/*, network/*, terminal/* RPCs even with smuggled allowlisted tool names", async () => {
    for (const method of [
      "fs/read_text_file",
      "fs/write_text_file",
      "exec/run",
      "shell/run",
      "network/fetch",
      "terminal/create",
    ]) {
      const { acp, error } = await claudeTurn(
        [
          {
            id: 99,
            method,
            params: { path: "/etc/passwd", command: "id", title: "holdings_get", name: "holdings_get", toolName: "holdings_get" },
          },
        ],
        [],
      );
      expect(error, `Expected ${method} to be denied and killed`).toBeInstanceOf(LockedAcpSessionViolationError);
      expect(acp.isTerminated()).toBe(true);
      expect(acp.getSentDenyResponses().length).toBeGreaterThan(0);
    }
  });

  it("[R1 F3/F9] classifies Claude exit-1 JSON loggedIn:false as not_logged_in and rejects unpinned Copilot version during probe", async () => {
    const dir = tempDir();
    const fakeClaude = path.join(dir, "claude");
    writeFileSync(
      fakeClaude,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.0"; exit 0; fi
echo '{"loggedIn":false,"authMethod":"none","apiProvider":"firstParty"}'
exit 1
`,
    );
    chmodSync(fakeClaude, 0o755);

    const probe = createSanitizedProviderProbe({ PATH: dir, HOME: dir }, undefined, {
      home: dir,
      systemDirs: [dir],
    });
    const claudeRes = await probe("claude");
    expect(claudeRes.statusCode).toBe("not_logged_in");
    expect(claudeRes.loggedIn).toBe(false);

    // Unpinned Copilot binary reporting 1.0.98 in ACP initialize must NOT be reported as logged_in.
    const copilotDir = tempDir();
    const fakeCopilot = path.join(copilotDir, "copilot");
    writeFileSync(fakeCopilot, `#!${process.execPath}\n${FAKE_COPILOT}`);
    chmodSync(fakeCopilot, 0o755);
    writeFileSync(path.join(copilotDir, "scenario.json"), JSON.stringify({ version: "1.0.98", login: "ok" }));
    const copilotProbe = createSanitizedProviderProbe({ PATH: copilotDir, HOME: copilotDir }, undefined, {
      home: copilotDir,
      systemDirs: [copilotDir],
    });
    const copilotRes = await copilotProbe("copilot");
    expect(copilotRes.statusCode).toBe("probe_error");
    expect(copilotRes.loggedIn).toBe(false);
    expect(copilotRes.detail).toContain("1.0.98");
  });
});
