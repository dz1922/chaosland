import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKED_ADAPTER_VERSIONS } from "@chaosland/ai";
import { instantFromDate } from "@chaosland/kernel";
import { openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSmallTalk, type QaAnswer, QaEngine } from "../src/advisor-engine.js";
import {
  AssistantBridge,
  type AssistantBridgeOptions,
  type AssistantHistoryTurn,
  isPinnedAdapterInstalled,
  locatePinnedAdapter,
} from "../src/ai-bridge.js";
import { type ChatProgress, type ChatProgressMessage, createProgressReporter, toolTracesArePlain } from "../src/chat-progress.js";
import { seedDemoLedgerFeatures } from "../src/demo-features.js";
import { createHostFeatureHandlers, type HostModeServices } from "../src/feature-handlers.js";
import { ensureDemoLedgerSeeded, findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

// Offline tests of a conversation with the user's own assistant: Copilot and Claude are small stand-in programs, and the
// ledger is the fictional demo ledger. Nothing here uses the network or a real assistant.

// Each test starts several real processes, which can take a while on a busy computer.
vi.setConfig({ testTimeout: 60_000 });

const TZ = "Asia/Shanghai";
const FAKE_COPILOT = readFileSync(join(import.meta.dirname, "../../../packages/ai/test/fake-copilot.cjs"), "utf8");
const CLAUDE_STUB = join(import.meta.dirname, "stub-acp-adapter.mjs");
const PINNED = LOCKED_ADAPTER_VERSIONS.copilot.exactVersion;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chaosland-chat-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function ledger(content: "demo" | "empty"): Promise<string> {
  const file = join(tempDir(), "ledger.db");
  const writer = await openLedgerWriter(file);
  cleanups.push(() => writer.close());
  if (content === "demo") {
    ensureDemoLedgerSeeded(writer.db);
    seedDemoLedgerFeatures(writer.db, writer.repo);
  }
  return file;
}

type Turn = {
  readonly text?: string;
  readonly stay?: boolean;
  readonly updates?: readonly Record<string, unknown>[];
  readonly stopReason?: string;
};
type Scenario = { readonly turns?: readonly Turn[]; readonly login?: string; readonly policyBlockedRuns?: number };
type LogEvent = { readonly event: string; readonly pid?: number; readonly text?: string };

type Setup = {
  readonly ledger?: "demo" | "empty";
  readonly copilot?: Scenario;
  readonly claudeReply?: string;
  readonly options?: Partial<AssistantBridgeOptions>;
};

async function chat(setup: Setup) {
  const dir = tempDir();
  const work = join(dir, "work");
  mkdirSync(work);
  const program = join(dir, "copilot");
  if (setup.copilot) {
    writeFileSync(program, `#!${process.execPath}\n${FAKE_COPILOT}`);
    chmodSync(program, 0o755);
    writeFileSync(join(dir, "scenario.json"), JSON.stringify(setup.copilot));
  }
  const started: string[] = [];
  const bridge = new AssistantBridge({
    mode: "live",
    ledgerPath: await ledger(setup.ledger ?? "demo"),
    workDir: work,
    timeZone: TZ,
    displayCurrency: () => "USD" as never,
    sourceEnv: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: dir },
    locateAdapter: (provider) => {
      if (provider === "copilot") return setup.copilot ? { adapterEntryPath: program, binaryPath: program } : null;
      return setup.claudeReply === undefined ? null : { adapterEntryPath: CLAUDE_STUB, bundledNodePath: process.execPath };
    },
    // Only notes who is started (and hands the Claude stand-in its reply); Copilot starts with its exact locked command.
    launchOverride: (config) => {
      started.push(config.provider);
      return config.provider === "claude" ? { ...config, args: [...config.args, "--reply", setup.claudeReply ?? ""] } : config;
    },
    ...setup.options,
  });
  cleanups.push(() => bridge.close());
  const log = (): LogEvent[] => {
    const file = join(dir, "log.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogEvent);
  };
  const prompts = () => log().flatMap((e) => (e.event === "prompt" ? [e.text ?? ""] : []));
  return { bridge, started, log, prompts };
}

const textOf = (a: QaAnswer) =>
  a.paragraphs.map((p) => p.map((s) => ("text" in s ? s.text : s.type === "fact" ? "⟦出处⟧" : "")).join("")).join("\n");

describe("conversation with the user's own assistant", () => {
  it("prefers Copilot and answers a greeting naturally, without its notices and without touching the ledger", async () => {
    const notice = { type: "text", text: "Info: 3 new features. " };
    const { bridge, started, prompts } = await chat({
      copilot: {
        turns: [
          {
            updates: [{ sessionUpdate: "agent_message_chunk", content: notice }],
            text: "你好！我可以帮你看持仓，也可以聊聊**投资概念**。",
          },
        ],
      },
      claudeReply: "我是另一个助手。",
    });
    expect(bridge.available(["claude", "copilot"])).toBe(true);
    const answer = await bridge.ask("hi");
    // Complete emphasis pairs reach the window, which shows them as bold (the number check reads the text without them).
    expect(textOf(answer)).toBe("你好！我可以帮你看持仓，也可以聊聊**投资概念**。");
    expect(answer).toMatchObject({
      answered: true,
      verified: true,
      engine: "assistant",
      usage: "Copilot（只读）",
      factDetails: {},
    });
    expect(started).toEqual(["copilot"]);
    expect(prompts()).toHaveLength(1);
    expect(prompts()[0]).toContain("用户的问题：hi");
    expect(findP7ForbiddenTerms(answer.usage)).toEqual([]);
    expect(findForbiddenTechnicalTerms(answer.usage)).toEqual([]);
  });

  it("shows a ledger number only together with its verified source", async () => {
    const { bridge, prompts } = await chat({ copilot: { turns: [{ text: "你现在一共有 {{TOTAL}}。" }] } });
    const answer = await bridge.ask("我现在一共有多少钱？");
    expect(answer).toMatchObject({ answered: true, verified: true, usage: "Copilot（只读），查询账本 1 次" });
    expect(textOf(answer)).toMatch(/一共有 [\d.]+ 美元⟦出处⟧/);
    // What was looked up and how many numbers were matched, in plain words.
    expect(answer.toolTraces?.at(-1)).toMatchObject({ tool: "verify", label: "已核对 1 处数字出处", ok: true });
    expect(answer.toolTraces?.length).toBeGreaterThan(1);
    expect(toolTracesArePlain(answer.toolTraces ?? [])).toBe(true);
    // The cited number can be opened (its details also list the figures it was computed from).
    const cited = answer.paragraphs.flat().flatMap((s) => (s.type === "fact" ? [s.factId] : []));
    expect(cited).toHaveLength(1);
    expect(answer.factDetails[cited[0] as string]).toBeDefined();
    expect(prompts()).toHaveLength(1);
  });

  it("asks once for a correction when a number has no source, and shows the corrected answer", async () => {
    const { bridge, prompts } = await chat({
      copilot: { turns: [{ text: "你大概有 99999 美元。" }, { text: "你一共有 {{TOTAL}}。" }] },
    });
    const answer = await bridge.ask("我现在一共有多少钱？");
    expect(answer.verified).toBe(true);
    expect(textOf(answer)).not.toContain("99999");
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain("数字没有出处");
  });

  it("withholds an answer whose numbers still have no source, also when spelled out in Chinese numerals", async () => {
    for (const text of [
      "你大概有 99999 美元。",
      "你大概有 99999 美元[fact:f_made_up]。",
      "你大概有三万四千美元。",
      "占比是百分之三十六。",
    ]) {
      const { bridge, prompts } = await chat({ copilot: { turns: [{ text }, { text }] } });
      const answer = await bridge.ask("我现在一共有多少钱？");
      expect(answer, text).toMatchObject({ answered: false, verified: false, factDetails: {} });
      expect(textOf(answer), text).toContain("数字出处核对未通过");
      expect(answer.toolTraces?.at(-1), text).toMatchObject({ tool: "verify", ok: false });
      expect(prompts(), text).toHaveLength(2);
    }
  });

  it("reports live progress without a single unchecked number, in plain words", async () => {
    const { bridge } = await chat({
      copilot: { turns: [{ text: "你现在一共有 {{TOTAL}}，大约三万四千美元。" }, { text: "你好。" }] },
    });
    const seen: ChatProgress[] = [];
    const reporter = createProgressReporter((p) => seen.push(p), { draftIntervalMs: 0, heartbeatMs: 0 });
    await bridge.ask("我现在一共有多少钱？", undefined, undefined, undefined, reporter);
    const stages = new Set(seen.map((p) => p.stage));
    for (const stage of ["thinking", "tool", "verifying"]) expect(stages).toContain(stage);
    const words = seen.map((p) => `${p.label ?? ""}\n${p.draft ?? ""}`).join("\n");
    expect(words).not.toMatch(/\p{N}|万|千|fact:/u);
    expect(findP7ForbiddenTerms(words)).toEqual([]);
  });

  it("lets index names and ordinary words through when explaining a concept", async () => {
    const text = "标普500是美国大公司的指数，沪深300是内地大公司的指数。市盈率是股价和每股盈利的比值，一般越高代表期待越高。";
    const { bridge, prompts } = await chat({ copilot: { turns: [{ text }] } });
    const answer = await bridge.ask("标普500和沪深300有什么区别？市盈率是什么？");
    expect(answer.verified).toBe(true);
    expect(textOf(answer)).toBe(text);
    expect(prompts()).toHaveLength(1);
  });

  it("passes the last exchanges on as background, without their old source marks", async () => {
    const { bridge, prompts } = await chat({ copilot: { turns: [{ text: "它是一家科技公司。" }] } });
    const history: AssistantHistoryTurn[] = Array.from({ length: 8 }, (_, i) => ({
      question: `第${"一二三四五六七八"[i]}个问题`,
      answer: `回答${"甲乙丙丁戊己庚辛"[i]} 100[fact:f_old_${i}]`,
    }));
    await bridge.ask("它是做什么的？", undefined, undefined, history);
    const prompt = prompts()[0] ?? "";
    expect(prompt).not.toContain("第二个问题");
    expect(prompt).toContain("第三个问题");
    expect(prompt).toContain("回答辛");
    expect(prompt).not.toContain("f_old_");
    expect(prompt.indexOf("回答辛")).toBeLessThan(prompt.indexOf("用户的问题：它是做什么的？"));

    const first = await chat({ copilot: {} });
    await first.bridge.ask("你好");
    expect(first.prompts()[0]).not.toContain("前几轮");
  });

  it("tells the assistant to guide the user when the ledger is empty", async () => {
    const empty = await chat({ ledger: "empty", copilot: {} });
    await empty.bridge.ask("我持有哪些股票？");
    expect(empty.prompts()[0]).toMatch(/账本现在是空的.*「同步」.*「截图导入」/);
    const filled = await chat({ copilot: {} });
    await filled.bridge.ask("我持有哪些股票？");
    expect(filled.prompts()[0]).not.toContain("账本现在是空的");
  });
});

describe("choosing the assistant", () => {
  it("falls back to Claude when Copilot is not signed in any more, or not there at all", async () => {
    const signedOut = await chat({ copilot: { login: "signed-out" }, claudeReply: "你好！" });
    expect(await signedOut.bridge.ask("你好")).toMatchObject({ verified: true, usage: "Claude（只读）" });
    expect(signedOut.started).toEqual(["copilot", "claude"]);

    const missing = await chat({ claudeReply: "你好！" });
    expect(await missing.bridge.ask("你好")).toMatchObject({ verified: true, usage: "Claude（只读）" });
    expect(missing.started).toEqual(["claude"]);
  });

  it("uses only assistants found signed in", async () => {
    const { bridge, started } = await chat({ copilot: {}, claudeReply: "你好！" });
    expect(bridge.available([])).toBe(false);
    expect(bridge.available(["codex"])).toBe(false);
    expect(bridge.available(["claude"])).toBe(true);
    expect((await bridge.ask("你好")).usage).toBe("Claude（只读）");
    expect(started).toEqual(["claude"]);
  });

  it("stops at once when Copilot blocks the ledger service, tries once more, then moves on", async () => {
    const once = await chat({ copilot: { policyBlockedRuns: 1, turns: [{ text: "你好！" }] }, claudeReply: "你好！" });
    expect((await once.bridge.ask("你好")).usage).toBe("Copilot（只读）");
    expect(once.started).toEqual(["copilot", "copilot"]);

    const always = await chat({ copilot: { policyBlockedRuns: 9 }, claudeReply: "你好！" });
    expect((await always.bridge.ask("你好")).usage).toBe("Claude（只读）");
    expect(always.started).toEqual(["copilot", "copilot", "claude"]);
  });

  it("does not start another assistant after the user cancelled, and leaves nothing running", async () => {
    const { bridge, started, log, prompts } = await chat({ copilot: { turns: [{ stay: true }] }, claudeReply: "你好！" });
    const controller = new AbortController();
    const pending = bridge.ask("你好", controller.signal).catch((e: unknown) => e);
    for (let i = 0; i < 400 && prompts().length === 0; i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(prompts()).toHaveLength(1);
    controller.abort();
    expect(await pending).toBeInstanceOf(Error);
    await bridge.close();
    expect(started).toEqual(["copilot"]);
    expect(() => process.kill(log()[0]?.pid as number, 0)).toThrow();
  }, 30_000);

  it("uses only a Copilot of exactly the pinned version, and the status check starts no program", () => {
    const home = tempDir();
    const native = `copilot-${process.platform}-${process.arch}`;
    const install = (version: string) => {
      const root = join(home, ".t3/tools/github-copilot-cli", version, "npm");
      const packageDir = join(root, "bin");
      const nativeDir = join(packageDir, "node_modules", "@github", native);
      mkdirSync(nativeDir, { recursive: true });
      writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@github/copilot", version }));
      writeFileSync(join(nativeDir, "package.json"), JSON.stringify({ name: `@github/${native}`, version }));
      for (const file of [join(packageDir, "copilot"), join(nativeDir, "copilot")]) {
        // Leaves a trace when started.
        writeFileSync(file, `#!/bin/sh\ntouch "${home}/started"\n`);
        chmodSync(file, 0o755);
      }
      return join(nativeDir, "copilot");
    };
    const discovery = { home, systemDirs: [] };
    install("1.0.111");
    expect(isPinnedAdapterInstalled("copilot", { discovery })).toBe(false);
    expect(locatePinnedAdapter("copilot", { discovery })).toBeNull();
    const pinned = install(PINNED);
    expect(isPinnedAdapterInstalled("copilot", { discovery })).toBe(true);
    expect(locatePinnedAdapter("copilot", { discovery })).toEqual({
      adapterEntryPath: pinned,
      binaryPath: pinned,
      adapterVersion: PINNED,
    });
    expect(existsSync(join(home, "started"))).toBe(false);

    // A single program without version data is asked for its version right before use, never for the status check.
    const single = tempDir();
    writeFileSync(join(single, "copilot"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(single, "copilot"), 0o755);
    const alone = { discovery: { systemDirs: [single] } };
    expect(isPinnedAdapterInstalled("copilot", alone)).toBe(false);
    expect(locatePinnedAdapter("copilot", { ...alone, readVersion: () => PINNED })?.binaryPath).toBe(join(single, "copilot"));
    expect(locatePinnedAdapter("copilot", { ...alone, readVersion: () => "1.0.130" })).toBeNull();
    expect(locatePinnedAdapter("codex")).toBeNull();
  });
});

describe("asking through the app", () => {
  function handlers(assistant: Partial<AssistantBridge>, onChatProgress?: (message: ChatProgressMessage) => void) {
    const services = {
      mode: "live",
      assistant: { available: () => true, ...assistant },
      advisor: { answerOffline: async () => ({ engine: "offline", usage: "本地" }) },
    } as unknown as HostModeServices;
    return createHostFeatureHandlers({
      getServices: async () => services,
      onSourcesChanged: () => {},
      stubProviders: false,
      timeZone: TZ,
      ...(onChatProgress ? { onChatProgress } : {}),
      detect: async () => [
        { provider: "copilot", statusCode: "logged_in", statusLabel: "已登录" as never, executable: "copilot" },
      ],
    });
  }

  it("hands earlier exchanges to the assistant, keeps working without them, and refuses malformed ones", async () => {
    const seen: (readonly AssistantHistoryTurn[] | undefined)[] = [];
    const ask = handlers({
      ask: async (_question, _signal, _hint, history) => {
        seen.push(history);
        return { engine: "assistant" } as QaAnswer;
      },
    })["advisor.ask"];
    if (!ask) throw new Error("no handler");
    await ask({ mode: "live", question: "你好" });
    await ask({
      mode: "live",
      question: "它呢？",
      history: [{ question: "最大的持仓？", answer: "测试科技" }, { question: "谢谢" }],
    });
    await ask({
      mode: "live",
      question: "问".repeat(400),
      history: [{ question: "长".repeat(400), answer: "测试科技" }, { question: "谢谢" }],
    });
    expect(seen).toEqual([
      [],
      [
        { question: "最大的持仓？", answer: "测试科技" },
        { question: "谢谢", answer: "" },
      ],
      [
        { question: "长".repeat(400), answer: "测试科技" },
        { question: "谢谢", answer: "" },
      ],
    ]);
    for (const history of [
      "text",
      [null],
      ["x"],
      [{ answer: "缺少问题" }],
      [{ question: "问", answer: 1 }],
      [{ question: "问", role: "system" }],
      [{ question: "长".repeat(4001) }],
      Array.from({ length: 51 }, () => ({ question: "问" })),
    ]) {
      await expect(ask({ mode: "live", question: "你好", history }), JSON.stringify(history).slice(0, 60)).rejects.toThrow();
    }
    await expect(ask({ mode: "live", question: "长".repeat(4001) })).rejects.toThrow();
    expect(seen).toHaveLength(3);
  });

  it("tells the window what is happening under the question's own number, and stops an attempt that is asked again", async () => {
    const messages: ChatProgressMessage[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const ask = handlers(
      {
        ask: (_question, signal, _hint, _history, progress) => {
          signals.push(signal);
          progress?.stage("tool", "查看持仓");
          if (signals.length > 1) return Promise.resolve({ engine: "assistant" } as QaAnswer);
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")));
          });
        },
      },
      (message) => messages.push(message),
    )["advisor.ask"] as (params: unknown) => Promise<unknown>;
    const first = ask({ mode: "live", question: "你好", clientId: "q-1", attemptId: "a-1" }).catch((err: unknown) => err);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await expect(ask({ mode: "live", question: "你好", clientId: "q-1", attemptId: "a-2" })).resolves.toMatchObject({
      engine: "assistant",
    });
    expect(signals[0]?.aborted).toBe(true);
    expect(await first).toBeInstanceOf(Error);
    expect(messages.every((m) => (m.attemptId === "a-1" || m.attemptId === "a-2") && m.ledgerMode === "live")).toBe(true);
    expect(messages.some((m) => m.attemptId === "a-2")).toBe(true);
    expect(messages.map((m) => m.progress)).toContainEqual({ stage: "tool", label: "查看持仓" });
    expect(messages.at(-1)?.progress.stage).toBe("idle");
    // Without a number nobody is listening, and nothing is sent.
    messages.length = 0;
    await ask({ mode: "live", question: "你好" });
    expect(messages).toEqual([]);
  });
});

describe("offline answers to a greeting", () => {
  it("recognizes greetings and questions about the assistant, but not questions about holdings", () => {
    for (const q of [
      "hi",
      "Hello!",
      "你好",
      "你好呀～",
      "您好，在吗？",
      "你能做什么？",
      "你好，你能帮我做什么？",
      "帮助",
      "怎么用？",
      "谢谢",
    ]) {
      expect(isSmallTalk(q), q).toBe(true);
    }
    for (const q of [
      "",
      "？",
      "你好，我现在一共有多少钱？",
      "明天会下雨吗",
      "苹果的市盈率是多少？",
      "history",
      "我有什么股票",
      "早盘怎么样",
    ]) {
      expect(isSmallTalk(q), q).toBe(false);
    }
  });

  it("answers with a friendly guide, and points to 「同步」 and 「截图导入」 when there is no holding yet", async () => {
    const knownAt = instantFromDate(new Date());
    for (const content of ["demo", "empty"] as const) {
      const db = openLedgerReader(await ledger(content));
      cleanups.push(() => db.close());
      const qa = new QaEngine({ db, mode: "live", timeZone: TZ, displayCurrency: "USD" as never });
      for (const q of ["你好", "hi", "你能做什么？"]) {
        const answer = await qa.answer(q, knownAt);
        const text = textOf(answer);
        expect(answer).toMatchObject({ answered: true, verified: true, engine: "offline" });
        expect(text).toContain("你好！");
        expect(text).not.toContain("暂不支持");
        expect(text.includes("我现在一共有多少钱？")).toBe(content === "demo");
        expect(text.includes("「同步」") && text.includes("「截图导入」")).toBe(content === "empty");
        expect(findP7ForbiddenTerms(text)).toEqual([]);
        expect(findForbiddenTechnicalTerms(text)).toEqual([]);
      }
    }
  });
});
