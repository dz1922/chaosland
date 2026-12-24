import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AdapterLaunchConfig, copilotLockArgs, DEFAULT_CHILD_ENV_ALLOWLIST, LOCKED_ADAPTER_VERSIONS } from "@chaosland/ai";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectProviders, type ProviderDetection, type QaAnswer, type toProviderViews } from "../src/advisor-engine.js";
import { ASSISTANT_ALLOWED_TOOLS, AssistantBridge, type AssistantBridgeOptions } from "../src/ai-bridge.js";
import {
  type AiProviderSettings,
  AiProvidersConfigDamagedError,
  type AiProvidersConfigState,
  API_PROVIDER_IDS,
  createAiProvidersConfigReader,
  DEFAULT_AI_PROVIDERS_CONFIG,
  modelOptions,
  parseProbeArgs,
  readAiProvidersConfig,
  resolveProviderOrder,
  resolveSafeProgramPath,
  restoreDefaultAiProvidersConfig,
  saveAiProvidersFromArgs,
  validateAiProvidersConfig,
  validateApiBaseUrl,
  validateAssistantChoice,
  writeAiProvidersConfig,
} from "../src/ai-providers-config.js";
import { type AiProvidersState, buildAiProvidersState } from "../src/ai-providers-state.js";
import { aiProvidersPath } from "../src/data-layout.js";
import { seedDemoLedgerFeatures } from "../src/demo-features.js";
import { createHostFeatureHandlers, type HostFeatureOptions, type HostModeServices } from "../src/feature-handlers.js";
import { FEATURE_CHANNELS } from "../src/feature-protocol.js";
import { ensureDemoLedgerSeeded, findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

// Offline tests of the device settings for the user's own assistants. The assistants are small stand-in programs, the
// ledger is the fictional demo ledger, and every file lives in a temporary folder.

vi.setConfig({ testTimeout: 60_000 });

const TZ = "Asia/Shanghai";
const PINNED = LOCKED_ADAPTER_VERSIONS.copilot.exactVersion;
const FAKE_COPILOT = readFileSync(join(import.meta.dirname, "../../../packages/ai/test/fake-copilot.cjs"), "utf8");
const CLAUDE_STUB = join(import.meta.dirname, "stub-acp-adapter.mjs");
const D = DEFAULT_AI_PROVIDERS_CONFIG;

type Config = typeof D;
type Id = keyof Config["providers"];

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chaosland-ai-services-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The default settings with some changes, per service or at the top. */
function config(top: Partial<Config> = {}, services: Partial<Record<Id, Partial<AiProviderSettings>>> = {}): Config {
  const of = (id: Id) => ({ ...D.providers[id], ...services[id] });
  return { ...D, providers: { claude: of("claude"), copilot: of("copilot"), codex: of("codex") }, ...top };
}

function program(dir: string, name: string, body = "#!/bin/sh\nexit 0\n"): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

const src = (...parts: string[]) => readFileSync(join(import.meta.dirname, "..", ...parts), "utf8");

describe("settings file", () => {
  it("has safe defaults that validate, and survives a save", () => {
    const dir = tempDir();
    expect(readAiProvidersConfig(dir)).toEqual(D);
    expect(existsSync(aiProvidersPath(dir))).toBe(false);
    expect(D).toMatchObject({
      defaultProvider: "auto",
      autoFallback: true,
      priority: ["copilot", "claude", "codex", ...API_PROVIDER_IDS],
    });
    expect([D.providers.claude.enabled, D.providers.copilot.enabled, D.providers.codex.enabled]).toEqual([true, true, false]);
    for (const id of API_PROVIDER_IDS) {
      expect(D.apiProviders[id].enabled).toBe(false);
    }
    const next = config({ defaultProvider: "claude" }, { claude: { model: "opus", effort: "high" } });
    expect(writeAiProvidersConfig(dir, next)).toEqual(next);
    expect(readAiProvidersConfig(dir)).toEqual(next);
  });

  it("smoothly upgrades legacy v1 ai-providers.json without apiProviders or expanded priority", () => {
    const dir = tempDir();
    const legacy = {
      version: 1,
      defaultProvider: "claude",
      autoFallback: true,
      priority: ["claude", "copilot", "codex"],
      providers: {
        claude: { enabled: true, model: "opus", effort: "high", binaryPath: "" },
        copilot: { enabled: true, model: "", effort: "default", binaryPath: "" },
        codex: { enabled: false, model: "", effort: "default", binaryPath: "" },
      },
    };
    writeFileSync(aiProvidersPath(dir), JSON.stringify(legacy));
    const upgraded = readAiProvidersConfig(dir);
    expect(upgraded.defaultProvider).toBe("claude");
    expect(upgraded.providers.claude.model).toBe("opus");
    expect(upgraded.priority).toEqual(["claude", "copilot", "codex", ...API_PROVIDER_IDS]);
    expect(Object.keys(upgraded.apiProviders)).toEqual([...API_PROVIDER_IDS]);
    expect(upgraded.apiProviders.deepseek.enabled).toBe(false);
    expect(upgraded.apiProviders.deepseek.baseUrl).toBe("");
  });

  it("enforces HTTPS or loopback-only URL validation for online model services", () => {
    for (const good of [
      "https://api.deepseek.com/v1",
      "https://api.openai.com/v1/",
      "https://openrouter.ai/api/v1",
      "http://127.0.0.1:11434/v1",
      "http://localhost:11434/v1",
      "http://[::1]:11434/v1",
    ]) {
      expect(validateApiBaseUrl(good, { required: true })).toBeTruthy();
    }
    for (const bad of [
      "http://api.deepseek.com/v1",
      "http://192.168.1.20:11434/v1",
      "http://example.com/v1",
      "ftp://api.openai.com/v1",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@api.openai.com/v1",
      "not-a-url",
    ]) {
      expect(() => validateApiBaseUrl(bad, { required: true }), bad).toThrow(/[一-鿿]/);
    }
    // Rejects non-local http:// inside full config save as well.
    const badConfig = {
      ...D,
      apiProviders: {
        ...D.apiProviders,
        deepseek: { ...D.apiProviders.deepseek, enabled: true, baseUrl: "http://api.deepseek.com/v1" },
      },
    };
    expect(() => validateAiProvidersConfig(badConfig)).toThrow(/https/i);
  });

  it("refuses unknown fields, missing fields, wrong types and unusual objects", () => {
    const bad: unknown[] = [
      null,
      [],
      "x",
      { ...D, apiKey: "x" },
      { ...D, version: 2 },
      { ...D, defaultProvider: "gemini" },
      { ...D, autoFallback: "yes" },
      { ...D, priority: ["claude", "copilot"] },
      { ...D, priority: ["claude", "claude", "codex"] },
      { ...D, providers: { ...D.providers, other: D.providers.claude } },
      { ...D, providers: { claude: D.providers.claude, copilot: D.providers.copilot } },
      { version: 1 },
      Object.assign(Object.create({ inherited: true }), D),
      config({}, { claude: { token: "x" } as never }),
      config({}, { claude: { enabled: 1 as never } }),
      config({}, { claude: { effort: "max" as never } }),
    ];
    for (const value of bad) expect(() => validateAiProvidersConfig(value), JSON.stringify(value)).toThrow(/[一-鿿]/);
  });

  it("accepts only plain model names", () => {
    for (const model of ["", "opus", "claude-sonnet-5.5", "vendor/model:1_a", "a".repeat(80)]) {
      expect(validateAiProvidersConfig(config({}, { claude: { model } })).providers.claude.model).toBe(model);
    }
    for (const model of [" ", "a b", "a;rm", "$(x)", "模型", "a\nb", "sonnet[1m]", "a".repeat(81)]) {
      expect(() => validateAiProvidersConfig(config({}, { claude: { model } })), model).toThrow(/模型名称/);
    }
  });

  it("accepts only the clean, full place of the service's own program", () => {
    const check = (binaryPath: string, id: Id = "copilot") => validateAiProvidersConfig(config({}, { [id]: { binaryPath } }));
    expect(check("/opt/tools/copilot").providers.copilot.binaryPath).toBe("/opt/tools/copilot");
    for (const path of [
      "copilot",
      "~/bin/copilot",
      "/opt/../bin/copilot",
      "/opt//copilot",
      "/opt/copilot/",
      "/opt/a:b/copilot",
      "/opt/a\nb/copilot",
      "/bin/sh",
      "/opt/claude",
      "/Applications/Chaosland.app/Contents/MacOS/copilot",
      "/Users/someone/.claude/copilot",
      "/Users/someone/.copilot/copilot",
      `/${"a".repeat(512)}/copilot`,
    ]) {
      expect(() => check(path), path).toThrow(/[一-鿿]/);
    }
    expect(() => check("/opt/copilot", "claude")).toThrow(/claude/);
  });

  it("saves a new program place only when a usable program is there; a program removed later does no damage", () => {
    const dir = tempDir();
    const place = join(dir, "tools", "copilot");
    const wanted = config({}, { copilot: { binaryPath: place } });
    expect(() => writeAiProvidersConfig(dir, wanted)).toThrow(/找不到可用的 Copilot 程序/);
    program(join(dir, "tools"), "copilot");
    chmodSync(place, 0o644);
    expect(() => writeAiProvidersConfig(dir, wanted)).toThrow(/找不到可用的 Copilot 程序/);
    chmodSync(place, 0o755);
    writeAiProvidersConfig(dir, wanted);
    rmSync(place);
    expect(readAiProvidersConfig(dir).providers.copilot.binaryPath).toBe(place);
    // Other settings can still be changed while the program is gone.
    writeAiProvidersConfig(dir, { ...wanted, autoFallback: false });
    expect(readAiProvidersConfig(dir).autoFallback).toBe(false);
  });

  it("refuses symlinks pointing to unrelated binaries or credential dirs, and rejects enabling codex", () => {
    const dir = tempDir();
    const otherBin = program(join(dir, "other"), "python3");
    const badLink = join(dir, "bin", "claude");
    mkdirSync(join(dir, "bin"), { recursive: true });
    symlinkSync(otherBin, badLink);
    expect(() => writeAiProvidersConfig(dir, config({}, { claude: { binaryPath: badLink } }))).toThrow(
      /找不到可用的 Claude 程序/,
    );

    const credBin = program(join(dir, ".claude", "local"), "claude");
    const credLink = join(dir, "bin2", "claude");
    mkdirSync(join(dir, "bin2"), { recursive: true });
    symlinkSync(credBin, credLink);
    expect(() => writeAiProvidersConfig(dir, config({}, { claude: { binaryPath: credLink } }))).toThrow(
      /找不到可用的 Claude 程序/,
    );

    expect(() => validateAiProvidersConfig(config({ defaultProvider: "codex" }))).toThrow(/暂未开放/);
    expect(() => validateAiProvidersConfig(config({}, { codex: { enabled: true } }))).toThrow(/暂未开放/);
  });

  it("never uses or overwrites a damaged file, a link, a second name, a pipe or an oversized file", () => {
    const good = `${JSON.stringify(D)}\n`;
    const plant: Record<string, (dir: string, file: string) => void> = {
      broken: (_dir, file) => writeFileSync(file, "{broken"),
      unknown: (_dir, file) => writeFileSync(file, JSON.stringify({ ...D, extra: 1 })),
      link: (dir, file) => {
        writeFileSync(join(dir, "elsewhere"), good);
        symlinkSync(join(dir, "elsewhere"), file);
      },
      alias: (dir, file) => {
        writeFileSync(join(dir, "elsewhere"), good);
        linkSync(join(dir, "elsewhere"), file);
      },
      pipe: (_dir, file) => {
        execFileSync("/usr/bin/mkfifo", [file]);
      },
      huge: (_dir, file) => writeFileSync(file, good + " ".repeat(70 * 1024)),
    };
    for (const [name, make] of Object.entries(plant)) {
      const dir = tempDir();
      const file = aiProvidersPath(dir);
      make(dir, file);
      const before = name === "pipe" ? null : readFileSync(file, "utf8");
      expect(() => readAiProvidersConfig(dir), name).toThrow(AiProvidersConfigDamagedError);
      expect(() => writeAiProvidersConfig(dir, D), name).toThrow(/未保存/);
      if (before !== null) expect(readFileSync(file, "utf8"), name).toBe(before);
      // Which services the user had switched off is unknown now: none of them may be started.
      const state = createAiProvidersConfigReader(dir)();
      expect(state.damaged, name).toBe(true);
      expect(resolveProviderOrder(state.config).order, name).toEqual([]);
    }
  });

  it("starts over only when asked to, and keeps the damaged file", () => {
    const dir = tempDir();
    writeFileSync(aiProvidersPath(dir), "{broken");
    expect(() => saveAiProvidersFromArgs(dir, [null])).toThrow();
    expect(saveAiProvidersFromArgs(dir, [null, { restoreDefaults: true }])).toEqual(D);
    expect(readAiProvidersConfig(dir)).toEqual(D);
    const kept = readdirSync(dir).find((f) => f.startsWith("ai-providers.damaged-"));
    expect(readFileSync(join(dir, kept ?? ""), "utf8")).toBe("{broken");
    // Settings that can be read are left alone.
    const mine = writeAiProvidersConfig(dir, config({ autoFallback: false }));
    expect(restoreDefaultAiProvidersConfig(dir)).toEqual(mine);
  });

  it("notices a change at once and returns the same object while nothing changed", () => {
    const dir = tempDir();
    const read = createAiProvidersConfigReader(dir);
    const first = read();
    expect(read()).toBe(first);
    writeAiProvidersConfig(dir, config({}, { claude: { enabled: false } }));
    const second = read();
    expect(second.config.providers.claude.enabled).toBe(false);
    expect(read()).toBe(second);
  });
});

describe("who answers", () => {
  it("follows the order, the default, the switches and the automatic switching", () => {
    const order = (c: Config, one?: "auto" | Id) => resolveProviderOrder(c, one).order;
    expect(order(D)).toEqual(["copilot", "claude"]);
    expect(order(config({ priority: ["claude", "codex", "copilot"] }))).toEqual(["claude", "copilot"]);
    expect(order(config({ defaultProvider: "claude" }))).toEqual(["claude", "copilot"]);
    expect(order(config({ defaultProvider: "claude", autoFallback: false }))).toEqual(["claude"]);
    expect(order(config({}, { copilot: { enabled: false } }))).toEqual(["claude"]);
    expect(order(config({ defaultProvider: "copilot" }, { copilot: { enabled: false } }))).toEqual(["claude"]);
    expect(order(D, "claude")).toEqual(["claude", "copilot"]);
    expect(order(config({ autoFallback: false }), "claude")).toEqual(["claude"]);
    expect(order(config({ defaultProvider: "claude" }), "auto")).toEqual(["copilot", "claude"]);
  });

  it("says plainly why nobody may answer", () => {
    const off = { enabled: false };
    expect(resolveProviderOrder(D, "claude").error).toBeNull();
    const picked = resolveProviderOrder(config({}, { claude: off }), "claude");
    expect(picked.order).toEqual([]);
    expect(picked.error).toContain("Claude 已停用");
    const only = resolveProviderOrder(config({ defaultProvider: "claude", autoFallback: false }, { claude: off }));
    expect(only).toMatchObject({ order: [], error: expect.stringContaining("Claude 已停用") });
    const none = resolveProviderOrder(config({}, { claude: off, copilot: off }));
    expect(none).toMatchObject({ order: [], error: expect.stringContaining("都已停用") });
  });

  it("checks the choice of one question", () => {
    expect(validateAssistantChoice({})).toBeUndefined();
    expect(validateAssistantChoice({ provider: "claude", model: "opus", effort: "low" })).toEqual({
      provider: "claude",
      model: "opus",
      effort: "low",
    });
    for (const bad of [
      { provider: "gemini" },
      { provider: 1 },
      { provider: "claude", model: "a b" },
      { model: "opus" },
      { provider: "auto", model: "opus" },
      { effort: "max" },
      { effort: null },
    ]) {
      expect(() => validateAssistantChoice(bad), JSON.stringify(bad)).toThrow(/[一-鿿]/);
    }
  });

  it("offers each model once: the service default first, then what the service reported", () => {
    const options = modelOptions(
      "claude",
      [
        { value: "sonnet", label: "Sonnet 5.5" },
        { value: "default", label: "Default" },
        { value: "sonnet[1m]", label: "x" },
      ],
      "my-model",
    );
    expect(options[0]).toEqual({ value: "", label: "跟随服务默认" });
    expect(options.map((o) => o.value)).toEqual(["", "sonnet", "opus", "haiku", "my-model"]);
    expect(options[1]?.label).toBe("Sonnet 5.5");
  });
});

type Scenario = Record<string, unknown>;
type LogEvent = { readonly event: string; readonly method?: string; readonly args?: string[]; readonly params?: Scenario };

async function bridgeWith(setup: {
  readonly config: () => Config;
  readonly copilot?: Scenario;
  readonly claude?: { readonly reply: string; readonly options?: unknown };
  readonly options?: Partial<AssistantBridgeOptions>;
}) {
  const dir = tempDir();
  const ledgerPath = join(dir, "ledger.db");
  const writer = await openLedgerWriter(ledgerPath);
  cleanups.push(() => writer.close());
  ensureDemoLedgerSeeded(writer.db);
  seedDemoLedgerFeatures(writer.db, writer.repo);
  const work = join(dir, "work");
  mkdirSync(work);
  const copilot = program(dir, "copilot", `#!${process.execPath}\n${FAKE_COPILOT}`);
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(setup.copilot ?? {}));
  const claudeLog = join(dir, "claude.jsonl");
  const started: AdapterLaunchConfig[] = [];
  const bridge = new AssistantBridge({
    mode: "live",
    ledgerPath,
    workDir: work,
    timeZone: TZ,
    displayCurrency: () => "USD" as never,
    sourceEnv: { PATH: "/usr/bin:/bin", HOME: dir, ANTHROPIC_API_KEY: "never-passed-on" },
    getConfig: setup.config,
    locateAdapter: (provider) => {
      if (provider === "copilot") return setup.copilot ? { adapterEntryPath: copilot, binaryPath: copilot } : null;
      return setup.claude ? { adapterEntryPath: CLAUDE_STUB, bundledNodePath: process.execPath } : null;
    },
    launchOverride: (launch) => {
      started.push(launch);
      if (launch.provider !== "claude") return launch;
      const offered = setup.claude?.options ? ["--config-options", JSON.stringify(setup.claude.options)] : [];
      return { ...launch, args: [...launch.args, "--reply", setup.claude?.reply ?? "", "--log", claudeLog, ...offered] };
    },
    ...setup.options,
  });
  cleanups.push(() => bridge.close());
  const read = (file: string): LogEvent[] =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as LogEvent)
      : [];
  const choices = (file: string) =>
    read(file)
      .filter((e) => e.event === "choice")
      .map(({ method, params }) => {
        const { sessionId: _session, ...rest } = params ?? {};
        return [method, rest];
      });
  return {
    bridge,
    names: () => started.map((s) => s.provider),
    started,
    copilotLog: () => read(join(dir, "log.jsonl")),
    copilotChoices: () => choices(join(dir, "log.jsonl")),
    claudeChoices: () => choices(claudeLog),
  };
}

const said = (a: QaAnswer) => a.paragraphs.flatMap((p) => p.map((s) => ("text" in s ? s.text : ""))).join("");
const both = { copilot: { turns: [{ text: "我是一号。" }] }, claude: { reply: "我是二号。" } };

describe("conversations follow the settings", () => {
  it("uses the default service, and a change counts for the very next question", async () => {
    let now = config({ defaultProvider: "claude" });
    const { bridge, names } = await bridgeWith({ ...both, config: () => now });
    expect(bridge.available(["claude", "copilot"])).toBe(true);
    expect(said(await bridge.ask("你好"))).toBe("我是二号。");
    now = config({}, { claude: { enabled: false } });
    expect(said(await bridge.ask("你好"))).toBe("我是一号。");
    expect(names()).toEqual(["claude", "copilot"]);
  });

  it("never starts a service that is switched off, not even for one question", async () => {
    const off = config({}, { copilot: { enabled: false } });
    const { bridge, names } = await bridgeWith({ ...both, config: () => off });
    expect(bridge.available(["claude", "copilot"], "copilot")).toBe(false);
    await expect(bridge.ask("你好", undefined, undefined, [], undefined, { provider: "copilot" })).rejects.toThrow();
    expect(names()).toEqual([]);
    expect(said(await bridge.ask("你好"))).toBe("我是二号。");
    const none = await bridgeWith({
      ...both,
      config: () => config({}, { copilot: { enabled: false }, claude: { enabled: false } }),
    });
    expect(none.bridge.available(["claude", "copilot"])).toBe(false);
    await expect(none.bridge.ask("你好")).rejects.toThrow();
    expect(none.names()).toEqual([]);
  });

  it("moves on after a failure only while automatic switching is on", async () => {
    const failing = { copilot: { login: "signed-out" }, claude: { reply: "我是二号。" } };
    const on = await bridgeWith({ ...failing, config: () => D });
    expect(said(await on.bridge.ask("你好"))).toBe("我是二号。");
    expect(on.names()).toEqual(["copilot", "claude"]);
    const off = await bridgeWith({ ...failing, config: () => config({ autoFallback: false }) });
    await expect(off.bridge.ask("你好")).rejects.toThrow();
    expect(off.names()).toEqual(["copilot"]);
  });

  it("does not start the next service when it was switched off while the first one was failing", async () => {
    let now = D;
    const launched: string[] = [];
    const { bridge } = await bridgeWith({
      copilot: { login: "signed-out" },
      claude: { reply: "我是二号。" },
      config: () => now,
      options: {
        launchOverride: (launch) => {
          launched.push(launch.provider);
          now = config({}, { claude: { enabled: false } });
          return launch;
        },
      },
    });
    await expect(bridge.ask("你好")).rejects.toThrow();
    expect(launched).toEqual(["copilot"]);
  });

  it("asks Claude for the chosen model and effort through its own session options, and keeps the lock as it is", async () => {
    const options = [
      { id: "mode", category: "mode", currentValue: "default", options: [{ value: "bypassPermissions", name: "x" }] },
      {
        id: "model",
        category: "model",
        currentValue: "default",
        options: [{ name: "常用", options: [{ value: "opus", name: "Opus 5.5" }] }],
      },
      { id: "effort", category: "thought_level", currentValue: "default", options: [{ value: "high", name: "High" }] },
    ];
    const chosen = config({ defaultProvider: "claude" }, { claude: { model: "opus", effort: "high" } });
    const { bridge, claudeChoices, started } = await bridgeWith({ claude: { reply: "好的。", options }, config: () => chosen });
    const answer = await bridge.ask("你好");
    expect(answer.usage).toBe("Claude（只读）");
    expect(claudeChoices()).toEqual([
      ["session/set_config_option", { configId: "model", value: "opus" }],
      ["session/set_config_option", { configId: "effort", value: "high" }],
    ]);
    expect(bridge.reportedModels("claude")).toEqual([{ value: "opus", label: "Opus 5.5" }]);
    const launch = started[0];
    expect(launch?.builtInTools).toEqual([]);
    expect(launch?.args.join(" ")).not.toMatch(/opus|high|hide-claude-auth/);
    for (const key of Object.keys(launch?.env ?? {})) expect(DEFAULT_CHILD_ENV_ALLOWLIST).toContain(key);
  });

  it("asks Copilot for a model, one question overrides the settings, and the exact locked command never changes", async () => {
    const { bridge, copilotChoices, copilotLog } = await bridgeWith({
      copilot: { choices: "accept", models: [{ modelId: "model-a", name: "Model A" }], turns: [{ text: "好的。" }] },
      config: () => config({}, { copilot: { model: "model-a" } }),
    });
    await bridge.ask("你好");
    await bridge.ask("你好", undefined, undefined, [], undefined, { provider: "copilot", model: "model-b", effort: "low" });
    await bridge.ask("你好", undefined, undefined, [], undefined, { provider: "copilot", model: "" });
    expect(copilotChoices()).toEqual([
      ["session/set_model", { modelId: "model-a" }],
      ["session/set_model", { modelId: "model-b" }],
      ["session/set_config_option", { configId: "effort", value: "low" }],
    ]);
    expect(bridge.reportedModels("copilot")).toEqual([{ value: "model-a", label: "Model A" }]);
    const runs = copilotLog().filter((e) => e.event === "start");
    expect(runs).toHaveLength(3);
    for (const run of runs) expect(run.args).toEqual(copilotLockArgs([...ASSISTANT_ALLOWED_TOOLS]));
  });

  it("sends nothing extra when nothing was chosen", async () => {
    const { bridge, copilotLog } = await bridgeWith({ copilot: { turns: [{ text: "好的。" }] }, config: () => D });
    await bridge.ask("你好");
    const methods = copilotLog().flatMap((e) => (e.event === "request" ? [e.method] : []));
    expect(methods).toEqual(["initialize", "session/new", "session/prompt"]);
  });

  it("answers anyway, and says so, when the service refuses or ignores the choice", async () => {
    for (const choices of ["refuse", undefined]) {
      const { bridge } = await bridgeWith({
        copilot: { ...(choices ? { choices } : {}), turns: [{ text: "好的。" }] },
        config: () => config({}, { copilot: { model: "model-a", effort: "high" } }),
      });
      const answer = await bridge.ask("你好");
      expect(said(answer)).toBe("好的。");
      expect(answer.usage).toBe("Copilot（只读），所选模型和思考深度未生效");
    }
  });

  it("does not carry a model picked for one service over to the next one", async () => {
    const { bridge, claudeChoices } = await bridgeWith({
      copilot: { login: "signed-out" },
      claude: { reply: "我是二号。", options: [] },
      config: () => D,
    });
    await bridge.ask("你好", undefined, undefined, [], undefined, { provider: "copilot", model: "model-a" });
    expect(claudeChoices()).toEqual([]);
  });

  it("stops at once when changing the model makes Copilot leave the locked mode", async () => {
    const { bridge, copilotLog } = await bridgeWith({
      copilot: {
        choices: "accept",
        configOptionsAfter: [{ id: "allow_all", currentValue: "on" }],
        turns: [{ text: "不应出现" }],
      },
      config: () => config({}, { copilot: { model: "model-a" } }),
    });
    await expect(bridge.ask("你好")).rejects.toThrow(/locked mode/);
    expect(copilotLog().some((e) => e.event === "prompt")).toBe(false);
  });

  it("uses a program at a chosen place only at the exact supported version, and never another copy instead", async () => {
    const install = (dir: string, version: string) => {
      const file = program(dir, "copilot", `#!${process.execPath}\n${FAKE_COPILOT}`);
      writeFileSync(join(dir, "scenario.json"), JSON.stringify({ version, turns: [{ text: "好的。" }] }));
      return file;
    };
    const home = tempDir();
    install(join(home, ".local", "bin"), PINNED);
    const chosen = install(join(home, "mine"), PINNED);
    const other = install(join(home, "newer"), "1.0.999");
    let path = chosen;
    const { bridge } = await bridgeWith({
      config: () => configs[path] as Config,
      options: { locateAdapter: undefined as never, sourceEnv: { PATH: "/usr/bin:/bin", HOME: home } },
    });
    const gone = join(home, "gone", "copilot");
    const configs = Object.fromEntries([chosen, other, gone].map((p) => [p, config({}, { copilot: { binaryPath: p } })]));
    expect(bridge.installed("copilot")).toBe(true);
    path = other;
    expect(bridge.installed("copilot")).toBe(false);
    path = gone;
    expect(bridge.installed("copilot")).toBe(false);
  });
});

const seen = (provider: Id, statusCode: ProviderDetection["statusCode"], extra: Partial<ProviderDetection> = {}) => ({
  provider,
  statusCode,
  statusLabel: "",
  executable: `/opt/tools/${provider}`,
  ...extra,
});

function handlersWith(
  settings: () => AiProvidersConfigState,
  extra: Partial<HostFeatureOptions> = {},
  assistant: unknown = null,
) {
  const asked: { providers: readonly string[]; disabled: readonly string[] }[] = [];
  let state: ((params: unknown) => Promise<AiProvidersState>) | null = null;
  const services = {
    mode: "live",
    assistant,
    advisor: { answerOffline: async () => ({ answered: false, engine: "offline" }) },
  } as unknown as HostModeServices;
  const handlers = createHostFeatureHandlers({
    getServices: async () => services,
    onSourcesChanged: () => {},
    stubProviders: false,
    timeZone: TZ,
    getAiConfig: settings,
    detect: async ({ providers = [], disabled = [] }) => {
      asked.push({ providers, disabled });
      return providers.map((p) => seen(p as Id, disabled.includes(p) ? "not_checked" : "logged_in"));
    },
    onRegisterAiState: (fn) => {
      state = fn;
    },
    ...extra,
  });
  return {
    handlers,
    asked,
    state: (params: unknown = {}) => (state as unknown as (p: unknown) => Promise<AiProvidersState>)(params),
  };
}

describe("state for the window", () => {
  it("checks again only what changed, one service on request, and never starts one that is off", async () => {
    let settings: AiProvidersConfigState = { config: D, damaged: false };
    const { asked, state } = handlersWith(() => settings, {}, { installed: () => true, reportedModels: () => [] });
    const first = await state();
    expect(asked).toHaveLength(1);
    expect(asked[0]?.disabled).toEqual(["codex"]);
    expect(first.providers.map((p) => [p.provider, p.status])).toEqual([
      ["claude", "ready"],
      ["copilot", "ready"],
      ["codex", "not_supported"],
    ]);
    await state();
    expect(asked).toHaveLength(1);
    await state({ provider: "copilot", refresh: true });
    expect(asked[1]).toEqual({ providers: ["copilot"], disabled: [] });
    settings = { config: config({}, { claude: { enabled: false } }), damaged: false };
    const off = await state();
    expect(asked[2]).toEqual({ providers: ["claude"], disabled: ["claude"] });
    expect(off.providers[0]).toMatchObject({ status: "disabled", statusLabel: "已停用", enabled: false });
    await expect(state({ provider: "gemini" })).rejects.toThrow();
    await expect(state({ path: "/x" })).rejects.toThrow();
  });

  it("starts no program at all for a service that is off", async () => {
    const home = tempDir();
    const marker = join(home, "started");
    for (const name of ["claude", "codex", "copilot"]) {
      program(join(home, ".local", "bin"), name, `#!/bin/sh\ntouch "${marker}"\n`);
    }
    const all = ["claude", "codex", "copilot"] as const;
    const found = await detectProviders({ stub: false, disabled: all, sourceEnv: { HOME: home, PATH: "/usr/bin:/bin" } });
    expect(found.map((d) => d.provider).sort()).toEqual([...all]);
    for (const d of found) expect(d.statusCode).toBe("not_checked");
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps the older status list working and shows a switched off service as such", async () => {
    const settings = { config: config({}, { copilot: { enabled: false } }), damaged: false };
    const { handlers } = handlersWith(() => settings, {}, { available: (ready: string[]) => ready.join() === "claude" });
    const result = (await handlers["advisor.providers"]?.({ mode: "live" })) as ReturnType<typeof toProviderViews> & {
      assistantReady: boolean;
      preferred: string;
    };
    expect(result.providers.map((p) => [p.provider, p.status, p.statusLabel])).toEqual([
      ["claude", "logged_in", ""],
      ["codex", "not_supported", "已安装 · 暂未开放"],
      ["copilot", "disabled", "已停用"],
    ]);
    expect(result).toMatchObject({ anyReady: true, assistantReady: true, preferred: "claude" });
  });

  it("passes the choice of one question on, and refuses a bad or unusable one plainly", async () => {
    const calls: unknown[][] = [];
    const assistant = {
      available: (_ready: string[], provider?: string) => provider !== "copilot",
      ask: async (...args: unknown[]) => {
        calls.push(args);
        return { answered: true };
      },
    };
    const settings = { config: config({}, { codex: { enabled: true } }), damaged: false };
    const { handlers } = handlersWith(() => settings, {}, assistant);
    const ask = (choice: Record<string, unknown>) => handlers["advisor.ask"]?.({ mode: "live", question: "你好", ...choice });
    await ask({ provider: "claude", model: "opus", effort: "high" });
    expect(calls[0]?.[5]).toEqual({ provider: "claude", model: "opus", effort: "high" });
    await ask({});
    expect(calls[1]?.[5]).toBeUndefined();
    await expect(ask({ provider: "copilot" })).rejects.toThrow(/Copilot 现在不可用/);
    await expect(ask({ provider: "codex" })).rejects.toThrow(/暂未开放/);
    await expect(ask({ provider: "gemini" })).rejects.toThrow(/AI 服务不正确/);
    await expect(ask({ provider: "claude", model: "a b" })).rejects.toThrow(/模型名称不正确/);
    await expect(ask({ effort: 3 })).rejects.toThrow(/思考深度不正确/);
    await expect(ask({ binaryPath: "/bin/sh" })).rejects.toThrow();
    expect(calls).toHaveLength(2);
    const off = handlersWith(() => ({ config: config({}, { claude: { enabled: false } }), damaged: false }), {}, assistant);
    await expect(off.handlers["advisor.ask"]?.({ mode: "live", question: "你好", provider: "claude" })).rejects.toThrow(/已停用/);
  });

  it("explains every status in plain words", () => {
    const build = (detections: ProviderDetection[], settings: Partial<AiProvidersConfigState> = {}, installed = true) =>
      buildAiProvidersState({
        settings: { config: D, damaged: false, ...settings },
        detections,
        installed: () => installed,
        reportedModels: () => [],
        checkedAt: new Date("2026-06-18T12:00:00Z"),
        timeZone: TZ,
      });
    const raw = "spawn EACCES token stdout";
    const missing = config({}, { claude: { binaryPath: "/nowhere/claude" }, copilot: { binaryPath: "/nowhere/copilot" } });
    const states = [
      build([seen("claude", "logged_in"), seen("copilot", "logged_in"), seen("codex", "not_checked")]),
      build([seen("claude", "logged_in"), seen("copilot", "logged_in")], {}, false),
      build([seen("claude", "not_logged_in"), seen("copilot", "not_installed"), seen("codex", "not_installed")]),
      build([seen("claude", "probe_error", { detail: raw }), seen("copilot", "probe_error", { version: "1.0.999" })]),
      build([], { config: missing }),
      build([], { config: config({}, { claude: { enabled: false }, copilot: { enabled: false } }), damaged: true }),
    ];
    expect(states.map((s) => s.providers.slice(0, 2).map((p) => p.status))).toEqual([
      ["ready", "ready"],
      ["not_ready", "version_mismatch"],
      ["not_logged_in", "not_installed"],
      ["probe_error", "version_mismatch"],
      ["path_invalid", "path_invalid"],
      ["disabled", "disabled"],
    ]);
    expect(JSON.stringify(states)).not.toContain(raw);
    for (const s of states) {
      const shown = [s.damagedMessage ?? "", ...s.providers.flatMap((p) => [p.statusLabel, p.guidance, ...p.capabilities])];
      for (const text of [...shown, ...Object.values(s.catalog).flatMap((list) => list.map((m) => m.label))]) {
        expect([text, findP7ForbiddenTerms(text), findForbiddenTechnicalTerms(text)]).toEqual([text, [], []]);
      }
    }
  });
});

describe("window channels", () => {
  it("accepts exactly the documented arguments", () => {
    expect(parseProbeArgs([])).toEqual({ refresh: true });
    expect(parseProbeArgs([{ provider: "claude", refresh: false }])).toEqual({ provider: "claude", refresh: false });
    for (const bad of [[null], ["claude"], [[]], [{ provider: "x" }], [{ refresh: 1 }], [{ path: "/x" }], [{}, {}]]) {
      expect(() => parseProbeArgs(bad), JSON.stringify(bad)).toThrow(/参数格式不正确/);
    }
    const dir = tempDir();
    for (const bad of [[], [D, {}], [D, { restoreDefaults: true }], [null, { restoreDefaults: false }], [null, null]]) {
      expect(() => saveAiProvidersFromArgs(dir, bad), JSON.stringify(bad)).toThrow();
    }
    expect(readdirSync(dir)).toEqual([]);
    expect(saveAiProvidersFromArgs(dir, [D])).toEqual(D);
  });

  it("checks the sender on every channel and keeps the internal question out of the window's reach", () => {
    const main = src("src", "main.ts");
    const preload = src("src", "preload.cts");
    for (const channel of ["get", "save", "probe", "save-key", "test-api"]) {
      const at = main.indexOf(`ipcMain.handle("ai-providers:${channel}"`);
      expect(at).toBeGreaterThan(0);
      expect(main.slice(at, at + 200)).toContain("assertTrustedSender(event);");
      expect(preload).toContain(`"ai-providers:${channel}"`);
    }
    const cmds = Object.values(FEATURE_CHANNELS).map((r) => r.cmd);
    for (const internal of ["aiProviders.state", "aiProviders.saveKey", "aiProviders.testApi"]) {
      expect(cmds).not.toContain(internal);
      expect(preload).not.toContain(internal);
    }
  });
});

describe("red lines", () => {
  it("keeps local assistants free of key fields, never uses innerHTML, and never stores secrets in ai-providers.json", () => {
    const html = src("static", "index.html");
    const card = html.slice(html.indexOf('id="ai-providers-card"'), html.indexOf('id="system-card"'));
    const localSection = card.slice(card.indexOf('data-section="local"'), card.indexOf('data-section="api"'));
    const ui = src("static", "ai-providers.js");
    // Local assistant section never asks for keys or passwords; no UI script ever injects raw HTML.
    expect(localSection).not.toMatch(/type="password"|type = "password"/);
    expect(card + ui).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
    for (const file of ["ai-providers-config.ts", "ai-providers-state.ts"]) {
      const code = src("src", file);
      expect(code, file).not.toMatch(/hide-claude-auth|credentials|child_process|\bspawn\(|execFile|process\.env/);
    }
    expect(JSON.stringify(D)).not.toMatch(/key|token|secret|password/i);
  });

  it("accepts official symlink layouts (Claude native versions & Copilot Homebrew/npm) while blocking unrelated targets", () => {
    const root = tempDir();
    // 1. Official Claude native installer: ~/.local/bin/claude -> ~/.local/share/claude/versions/2.1.347
    const claudeTarget = program(join(root, ".local", "share", "claude", "versions"), "2.1.347", "#!/bin/sh\necho 2.1.347\n");
    const claudeBinDir = join(root, ".local", "bin");
    mkdirSync(claudeBinDir, { recursive: true });
    const claudeLink = join(claudeBinDir, "claude");
    symlinkSync(claudeTarget, claudeLink);
    expect(resolveSafeProgramPath("claude", claudeLink)).toBe(realpathSync(claudeTarget));

    // 2. Official Copilot Homebrew/npm layout: /opt/homebrew/bin/copilot -> .../@github/copilot/npm-loader.js
    const copilotTarget = program(
      join(root, "opt", "lib", "node_modules", "@github", "copilot"),
      "npm-loader.js",
      "#!/usr/bin/env node\n",
    );
    const brewBin = join(root, "opt", "bin");
    mkdirSync(brewBin, { recursive: true });
    const copilotLink = join(brewBin, "copilot");
    symlinkSync(copilotTarget, copilotLink);
    expect(resolveSafeProgramPath("copilot", copilotLink)).toBe(realpathSync(copilotTarget));

    // 3. Symlink masquerading as claude -> unrelated program or arbitrary folder containing "claude"
    const fakePy = program(join(root, "usr", "bin"), "python3", "#!/bin/sh\n");
    const badLink1 = join(root, "bin1", "claude");
    mkdirSync(join(root, "bin1"), { recursive: true });
    symlinkSync(fakePy, badLink1);
    expect(resolveSafeProgramPath("claude", badLink1)).toBeNull();

    const fakePkg = program(join(root, "my-claude-evil"), "index.js", "#!/usr/bin/env node\n");
    const badLink2 = join(root, "bin2", "claude");
    mkdirSync(join(root, "bin2"), { recursive: true });
    symlinkSync(fakePkg, badLink2);
    expect(resolveSafeProgramPath("claude", badLink2)).toBeNull();
  });

  it("shows only plain words (V17)", () => {
    const html = src("static", "index.html");
    const card = html.slice(html.indexOf('id="ai-providers-card"'), html.indexOf('id="system-card"'));
    const words = [
      ...Array.from(card.replace(/<[^>]*>/g, "\n").split("\n"), (l) => l.trim()).filter(Boolean),
      ...Array.from(src("static", "ai-providers.js").matchAll(/["'`]([^"'`\n]*[一-鿿][^"'`\n]*)["'`]/g), (m) => m[1] ?? ""),
      ...Array.from(src("src", "ai-providers-config.ts").matchAll(/["`]([^"`\n]*[一-鿿][^"`\n]*)["`]/g), (m) => m[1] ?? ""),
    ];
    expect(words.length).toBeGreaterThan(40);
    for (const text of words) {
      const shown = text.replace(/\$\{[^}]*\}/g, "");
      expect([text, findP7ForbiddenTerms(shown), findForbiddenTechnicalTerms(shown)]).toEqual([text, [], []]);
    }
  });
});
