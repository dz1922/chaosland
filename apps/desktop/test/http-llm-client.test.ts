import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startReadOnlyMcpRuntime } from "@chaosland/ai";
import { InMemorySecretStore } from "@chaosland/connectors";
import type { Currency } from "@chaosland/kernel";
import { openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import { AdvisorHostService } from "../src/advisor-service.js";
import { AssistantBridge } from "../src/ai-bridge.js";
import { type AiProvidersConfig, DEFAULT_AI_PROVIDERS_CONFIG, writeAiProvidersConfig } from "../src/ai-providers-config.js";
import { buildAiProvidersState } from "../src/ai-providers-state.js";
import type { ChatStage } from "../src/chat-progress.js";
import { CognitionHostService } from "../src/cognition-service.js";
import { ConnectorHostService, demoProbeFactory } from "../src/connector-service.js";
import { AI_PROVIDERS_FILE_NAME, ledgerLayout } from "../src/data-layout.js";
import { seedDemoLedgerFeatures } from "../src/demo-features.js";
import { createHostFeatureHandlers, type HostModeServices } from "../src/feature-handlers.js";
import {
  apiProviderSecretRef,
  clearApiKeySecret,
  createHttpLlmInvoker,
  HttpLlmError,
  maskApiKeyTail,
  readAllApiKeyMeta,
  runHttpLlmTurn,
  saveApiKeySecret,
  testApiProviderConnection,
} from "../src/http-llm-client.js";
import { ensureDemoLedgerSeeded, findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { ScreenshotHostService } from "../src/screenshot-service.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const TZ = "Asia/Shanghai";
const USD = "USD" as Currency;
const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) await fn();
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-http-llm-"));
  cleanupCallbacks.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type StubRequest = {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
};

async function startStubHttpServer(
  handler: (req: StubRequest, res: ServerResponse) => void | Promise<void>,
): Promise<{ readonly baseUrl: string; readonly requests: StubRequest[] }> {
  const requests: StubRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }
      const record: StubRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      };
      requests.push(record);
      void Promise.resolve(handler(record, res)).catch((err) => {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: String(err) } }));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanupCallbacks.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

async function openDemoLedger(dir: string): Promise<string> {
  const dbPath = join(dir, "demo.db");
  const handle = await openLedgerWriter(dbPath);
  ensureDemoLedgerSeeded(handle.db);
  seedDemoLedgerFeatures(handle.db, handle.repo);
  handle.close();
  return dbPath;
}

function withDeepSeek(baseUrl: string, overrides?: Partial<AiProvidersConfig>): AiProvidersConfig {
  return {
    ...DEFAULT_AI_PROVIDERS_CONFIG,
    ...overrides,
    apiProviders: {
      ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders,
      deepseek: {
        ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders.deepseek,
        enabled: true,
        baseUrl,
        model: "deepseek-chat",
      },
    },
  };
}

describe("http-llm-client protocols, V6 tool loop, vision, and error handling", () => {
  it("runs OpenAI-compatible (DeepSeek) read-only tool loop, blocks disallowed tools (V6), and runs V5 revision", async () => {
    const dir = tempDir();
    const dbPath = await openDemoLedger(dir);
    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      timeZone: TZ,
      defaultDisplayCurrency: USD,
    });
    cleanupCallbacks.push(() => runtime.close());

    let callNum = 0;
    const stub = await startStubHttpServer((req, res) => {
      callNum += 1;
      expect(req.url).toBe("/v1/chat/completions");
      expect(req.headers.authorization).toBe("Bearer sk-deepseek-test-9999");

      res.setHeader("Content-Type", "application/json");
      if (callNum === 1) {
        // Verify only read-only tools are declared (never any write/exec tool).
        const toolNames = ((req.body.tools as Array<{ function: { name: string } }>) ?? []).map((t) => t.function.name);
        expect(toolNames).toContain("holdings_get");
        expect(toolNames).toContain("calc");
        expect(toolNames).not.toContain("write_file");
        expect(toolNames).not.toContain("exec");

        // Model attempts both a valid read-only tool AND a disallowed write tool.
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    { id: "call_1", type: "function", function: { name: "holdings_get", arguments: "{}" } },
                    { id: "call_bad", type: "function", function: { name: "delete_ledger", arguments: "{}" } },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (callNum === 2) {
        // Verify disallowed tool got refused with tool_not_allowed while holdings_get succeeded with ledger facts.
        const msgs = req.body.messages as Array<{ role: string; tool_call_id?: string; content?: string }>;
        const goodResult = msgs.find((m) => m.tool_call_id === "call_1")?.content ?? "";
        const badResult = msgs.find((m) => m.tool_call_id === "call_bad")?.content ?? "";
        expect(goodResult).toContain("knownAt");
        expect(goodResult).toContain("factId");
        expect(badResult).toContain("tool_not_allowed");

        // Draft without citation to trigger V5 revision hook.
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "你的持仓总计 12345 美元。" } }] }));
        return;
      }

      // Revision turn receives the fact citation prompt and produces cited text.
      const msgs = req.body.messages as Array<{ role: string; content?: string }>;
      expect(msgs[msgs.length - 1]?.content).toContain("请补充出处标记");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "已核对账本并补充出处。" } }] }));
    });

    const stages: ChatStage[] = [];
    let reviseCalls = 0;
    const result = await runHttpLlmTurn({
      provider: "deepseek",
      providerName: "DeepSeek",
      protocol: "openai",
      baseUrl: stub.baseUrl,
      model: "deepseek-chat",
      apiKey: "sk-deepseek-test-9999",
      blocks: [{ type: "text", text: "我现在一共有多少持仓？" }],
      allowedTools: ["holdings_get", "calc"],
      runtime,
      timeZone: TZ,
      displayCurrency: USD,
      timeoutMs: 30_000,
      progress: {
        stage: (s) => stages.push(s),
        draft: () => {},
      },
      reviseIf: () => {
        reviseCalls += 1;
        return reviseCalls === 1 ? "请补充出处标记" : null;
      },
    });

    expect(result.text).toBe("已核对账本并补充出处。");
    expect(result.toolCalls).toBe(1);
    expect(result.toolTraces.map((t) => [t.tool, t.ok])).toEqual([
      ["holdings_get", true],
      ["delete_ledger", false],
    ]);
    expect(stages).toContain("thinking");
    expect(stages).toContain("tool");
    expect(stages).toContain("verifying");
    expect(stages).toContain("writing");
    expect(callNum).toBe(3);
  });

  it("runs Anthropic Messages protocol with tool_use/tool_result loop and vision image block", async () => {
    const dir = tempDir();
    const dbPath = await openDemoLedger(dir);
    const runtime = await startReadOnlyMcpRuntime({
      ledgerPath: dbPath,
      timeZone: TZ,
      defaultDisplayCurrency: USD,
    });
    cleanupCallbacks.push(() => runtime.close());

    let turn = 0;
    const stub = await startStubHttpServer((req, res) => {
      turn += 1;
      expect(req.url).toBe("/v1/messages");
      expect(req.headers["x-api-key"]).toBe("sk-ant-test-7777");
      expect(req.headers["anthropic-version"]).toBe("2023-06-01");

      res.setHeader("Content-Type", "application/json");
      if (turn === 1) {
        const firstUser = (req.body.messages as Array<{ content: Array<Record<string, unknown>> }>)[0];
        const imageBlock = firstUser?.content.find((b) => b.type === "image");
        expect(imageBlock).toEqual({
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
        });
        res.end(
          JSON.stringify({
            stop_reason: "tool_use",
            content: [{ type: "tool_use", id: "toolu_1", name: "accounts_list", input: {} }],
          }),
        );
        return;
      }

      const msgs = req.body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      const toolResult = msgs[msgs.length - 1]?.content[0];
      expect(toolResult?.type).toBe("tool_result");
      expect(toolResult?.tool_use_id).toBe("toolu_1");
      res.end(
        JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: "截图和账户列表已核对完毕。" }],
        }),
      );
    });

    const result = await runHttpLlmTurn({
      provider: "anthropic",
      providerName: "Anthropic（密钥直连）",
      protocol: "anthropic",
      baseUrl: stub.baseUrl,
      model: "claude-sonnet-4-6",
      apiKey: "sk-ant-test-7777",
      blocks: [
        { type: "text", text: "帮我看看这张图" },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
      allowedTools: ["accounts_list"],
      runtime,
      timeZone: TZ,
      displayCurrency: USD,
      timeoutMs: 10_000,
    });

    expect(result.text).toBe("截图和账户列表已核对完毕。");
    expect(result.toolCalls).toBe(1);
    expect(result.toolTraces).toEqual([{ tool: "accounts_list", label: "查看账户列表", ok: true }]);
  });

  it("sends OpenAI image_url blocks and maps vision-unsupported errors to plain Chinese guidance", async () => {
    const stub = await startStubHttpServer((req, res) => {
      const messages = req.body.messages as Array<{ content: Array<Record<string, unknown>> }>;
      const imgPart = messages[0]?.content.find((p) => p.type === "image_url");
      expect(imgPart).toEqual({
        type: "image_url",
        image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
      });
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "deepseek-chat does not support image_url / multimodal input" } }));
    });

    await expect(
      runHttpLlmTurn({
        provider: "deepseek",
        providerName: "DeepSeek",
        protocol: "openai",
        baseUrl: stub.baseUrl,
        model: "deepseek-chat",
        apiKey: "sk-secret-vision-1234",
        blocks: [
          { type: "text", text: "识别持仓截图" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        allowedTools: [],
        timeZone: TZ,
        displayCurrency: USD,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      name: "HttpLlmError",
      userMessage: expect.stringContaining("不支持看图"),
    });

    // DeepSeek serde rejection when image_url content array is sent to a text-only model
    const deepseekSerdeStub = await startStubHttpServer((_req, res) => {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "Failed to deserialize: invalid type: sequence, expected a string" } }));
    });
    await expect(
      runHttpLlmTurn({
        provider: "deepseek",
        providerName: "DeepSeek",
        protocol: "openai",
        baseUrl: deepseekSerdeStub.baseUrl,
        model: "deepseek-chat",
        apiKey: "sk-ds-test",
        blocks: [
          { type: "text", text: "识别持仓截图" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        allowedTools: [],
        timeZone: TZ,
        displayCurrency: USD,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      name: "HttpLlmError",
      userMessage: expect.stringContaining("不支持看图"),
    });

    // Oversized image (HTTP 413) returns actionable plain-Chinese guidance
    const tooLargeStub = await startStubHttpServer((_req, res) => {
      res.statusCode = 413;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { message: "Request entity too large: image exceeds 5 MB" } }));
    });
    await expect(
      runHttpLlmTurn({
        provider: "openai",
        providerName: "OpenAI",
        protocol: "openai",
        baseUrl: tooLargeStub.baseUrl,
        model: "gpt-4o",
        apiKey: "sk-oai-test",
        blocks: [
          { type: "text", text: "识别持仓截图" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        allowedTools: [],
        timeZone: TZ,
        displayCurrency: USD,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      name: "HttpLlmError",
      userMessage: expect.stringContaining("体积或分辨率超出限制"),
    });
  });

  it("maps HTTP errors without leaking keys, supports AbortSignal cancellation, and satisfies V17", async () => {
    const secret = "sk-ultra-sensitive-secret-987654";
    for (const status of [401, 403, 404, 413, 429, 502]) {
      const stub = await startStubHttpServer((_req, res) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        // Intentionally echo the secret back from upstream to prove SecretRedactor scrubs it.
        res.end(JSON.stringify({ error: { message: `upstream failure for key ${secret}` } }));
      });
      let caught: unknown = null;
      try {
        await runHttpLlmTurn({
          provider: "openai",
          providerName: "OpenAI",
          protocol: "openai",
          baseUrl: stub.baseUrl,
          model: "gpt-4o",
          apiKey: secret,
          blocks: [{ type: "text", text: "hi" }],
          allowedTools: [],
          timeZone: TZ,
          displayCurrency: USD,
          timeoutMs: 5_000,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HttpLlmError);
      const llmErr = caught as HttpLlmError;
      expect(llmErr.userMessage).not.toContain(secret);
      expect(llmErr.message).not.toContain(secret);
      expect(findP7ForbiddenTerms(llmErr.userMessage)).toEqual([]);
      expect(findForbiddenTechnicalTerms(llmErr.userMessage)).toEqual([]);
    }

    // AbortSignal cancellation
    const slowStub = await startStubHttpServer((_req, res) => {
      const timer = setTimeout(() => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ choices: [{ message: { content: "late" } }] }));
      }, 5_000);
      res.on("close", () => clearTimeout(timer));
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await expect(
      runHttpLlmTurn({
        provider: "openai",
        providerName: "OpenAI",
        protocol: "openai",
        baseUrl: slowStub.baseUrl,
        model: "gpt-4o",
        apiKey: secret,
        blocks: [{ type: "text", text: "slow" }],
        allowedTools: [],
        timeZone: TZ,
        displayCurrency: USD,
        timeoutMs: 10_000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({
      name: "HttpLlmError",
      userMessage: "已取消本次请求。",
    });
  });

  it("tests connection cleanly for OpenAI-compatible and Anthropic protocols", async () => {
    const store = new InMemorySecretStore();
    await saveApiKeySecret(store, "deepseek", "sk-ds-probe-4321");
    await saveApiKeySecret(store, "anthropic", "sk-ant-probe-8765");

    const openaiStub = await startStubHttpServer((req, res) => {
      expect(req.url).toBe("/v1/chat/completions");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
    });
    const anthropicStub = await startStubHttpServer((req, res) => {
      expect(req.url).toBe("/v1/messages");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ content: [{ type: "text", text: "OK" }] }));
    });

    const cfg: AiProvidersConfig = {
      ...DEFAULT_AI_PROVIDERS_CONFIG,
      apiProviders: {
        ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders,
        deepseek: { ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders.deepseek, enabled: true, baseUrl: openaiStub.baseUrl },
        anthropic: { ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders.anthropic, enabled: true, baseUrl: anthropicStub.baseUrl },
      },
    };

    const r1 = await testApiProviderConnection({ provider: "deepseek", config: cfg, secretStore: store });
    expect(r1.ok).toBe(true);
    expect(r1.message).toContain("连接正常");
    expect(findP7ForbiddenTerms(r1.message)).toEqual([]);

    const r2 = await testApiProviderConnection({ provider: "anthropic", config: cfg, secretStore: store });
    expect(r2.ok).toBe(true);
    expect(r2.message).toContain("连接正常");
  });
});

describe("Keychain isolation, online-only readiness, and end-to-end AssistantBridge routing", () => {
  it("stores keys only in SecretStore, never in ai-providers.json or returned state, and marks anyReady when only online service is ready", async () => {
    const dir = tempDir();
    const secret = "sk-never-in-json-or-state-9988";
    const store = new InMemorySecretStore();
    const stub = await startStubHttpServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
    });

    const cfg = withDeepSeek(stub.baseUrl);
    writeAiProvidersConfig(dir, cfg);
    await saveApiKeySecret(store, "deepseek", secret);

    // 1. ai-providers.json never contains the key.
    const rawConfig = readFileSync(join(dir, AI_PROVIDERS_FILE_NAME), "utf8");
    expect(rawConfig).not.toContain(secret);
    expect(rawConfig).not.toContain("9988");

    // 2. Keychain holds the secret under the expected account ref; meta returns only masked tail.
    expect(await store.get(apiProviderSecretRef("deepseek"))).toBe(secret);
    expect(maskApiKeyTail(secret)).toBe("9988");
    const meta = await readAllApiKeyMeta(store);
    expect(meta.deepseek).toEqual({ hasKey: true, keyTail: "9988" });

    // 3. With zero local providers installed, anyReady === true because DeepSeek is enabled + key saved!
    const state = buildAiProvidersState({
      settings: { config: cfg, damaged: false },
      detections: [
        { provider: "claude", statusCode: "not_installed", statusLabel: "未安装", executable: "" },
        { provider: "copilot", statusCode: "not_installed", statusLabel: "未安装", executable: "" },
        { provider: "codex", statusCode: "not_installed", statusLabel: "未安装", executable: "" },
      ],
      installed: () => false,
      reportedModels: () => [],
      checkedAt: new Date("2026-06-18T10:00:00.000Z"),
      timeZone: TZ,
      apiKeys: meta,
    });
    expect(state.anyReady).toBe(true);
    const dsCard = state.apiProviders.find((p) => p.provider === "deepseek");
    expect(dsCard?.status).toBe("ready");
    expect(dsCard?.hasKey).toBe(true);
    expect(dsCard?.keyTail).toBe("9988");
    expect(JSON.stringify(state)).not.toContain(secret);

    // All online card labels/guidance/capabilities pass V17 plain-Chinese check.
    for (const card of state.apiProviders) {
      for (const text of [card.name, card.statusLabel, card.guidance, ...card.capabilities]) {
        expect([text, findP7ForbiddenTerms(text), findForbiddenTechnicalTerms(text)]).toEqual([text, [], []]);
      }
    }

    // Clearing removes the key from SecretStore and flips status to missing_key.
    await clearApiKeySecret(store, "deepseek");
    expect(await store.get(apiProviderSecretRef("deepseek"))).toBeNull();
  });

  it("routes AssistantBridge.ask, advisor.providers, and host saveKey/testApi end-to-end with only DeepSeek configured", async () => {
    const dir = tempDir();
    const dbPath = await openDemoLedger(dir);
    const handle = await openLedgerWriter(dbPath);
    cleanupCallbacks.push(() => handle.close());

    const secretStore = new InMemorySecretStore();
    let httpStep = 0;
    const stub = await startStubHttpServer((req, res) => {
      httpStep += 1;
      res.setHeader("Content-Type", "application/json");
      const msgs = req.body.messages as Array<{ role: string; content?: string }>;
      // Connection probe request ("只回复 OK")
      if (msgs.length === 1 && msgs[0]?.content === "只回复 OK") {
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }));
        return;
      }
      // Ask flow: first call triggers holdings_get, second call cites real fact_id from tool result!
      const toolMsg = msgs.find((m) => m.role === "tool");
      if (!toolMsg) {
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "tc_holdings", type: "function", function: { name: "holdings_get", arguments: "{}" } }],
                },
              },
            ],
          }),
        );
        return;
      }
      const parsed = JSON.parse(toolMsg.content ?? "{}") as {
        positions?: Array<{ symbol: string; market_value_display?: string; fact_id?: string }>;
      };
      const firstPos = parsed.positions?.[0];
      const reply = firstPos?.fact_id
        ? `你当前持有 ${firstPos.symbol}，市值已按账本核对 [fact:${firstPos.fact_id}]。`
        : "已为你查看当前持仓情况。";
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: reply } }] }));
    });

    const cfg = withDeepSeek(stub.baseUrl, { defaultProvider: "auto", autoFallback: true });
    const bridge = new AssistantBridge({
      mode: "live",
      ledgerPath: dbPath,
      workDir: dir,
      timeZone: TZ,
      displayCurrency: () => USD,
      sourceEnv: {},
      locateAdapter: () => null, // Zero local assistants installed!
      getConfig: () => cfg,
      httpInvoker: createHttpLlmInvoker({ secretStore }),
    });
    cleanupCallbacks.push(() => bridge.close());

    const layout = ledgerLayout(dir, "live");
    const cognition = new CognitionHostService({
      mode: "live",
      ledger: { db: handle.db, repo: handle.repo },
      notesDir: layout.notesDir,
      timeZone: TZ,
    });
    cognition.startupCheck();
    const services: HostModeServices = {
      mode: "live",
      connectors: new ConnectorHostService({
        mode: "live",
        connectorsFile: layout.connectorsFile,
        ledgerDb: handle.db,
        secretStore,
        probeFactory: demoProbeFactory,
        timeZone: TZ,
      }),
      screenshot: new ScreenshotHostService({
        mode: "live",
        db: handle.db,
        repo: handle.repo,
        screenshotsDir: layout.screenshotsDir,
      }),
      cognition,
      advisor: new AdvisorHostService({
        mode: "live",
        db: handle.db,
        openReadOnly: () => {
          const reader = openLedgerReader(dbPath);
          cleanupCallbacks.push(() => reader.close());
          return reader;
        },
        reportsDir: layout.reportsDir,
        tasksFile: layout.tasksFile,
        taskRunsFile: layout.taskRunsFile,
        timeZone: TZ,
        displayCurrency: () => "USD" as never,
      }),
      assistant: bridge,
    };

    const registered: {
      saveKey?: (params: unknown) => Promise<unknown>;
      testApi?: (params: unknown) => Promise<unknown>;
    } = {};
    const handlers = createHostFeatureHandlers({
      getServices: async () => services,
      onSourcesChanged: () => undefined,
      stubProviders: false,
      detect: async () => [
        { provider: "claude", statusCode: "not_installed", statusLabel: "未安装", executable: "" },
        { provider: "copilot", statusCode: "not_installed", statusLabel: "未安装", executable: "" },
        { provider: "codex", statusCode: "not_installed", statusLabel: "未安装", executable: "" },
      ],
      getAiConfig: () => ({ config: cfg, damaged: false }),
      aiSecretStore: secretStore,
      timeZone: TZ,
      onRegisterAiSaveKey: (fn) => {
        registered.saveKey = fn;
      },
      onRegisterAiTestApi: (fn) => {
        registered.testApi = fn;
      },
    });

    // Save key via host internal handler (never returns plaintext key).
    expect(registered.saveKey).toBeDefined();
    expect(registered.testApi).toBeDefined();
    const savedState = (await registered.saveKey?.({ provider: "deepseek", clear: false, value: "sk-e2e-deepseek-5678" })) as {
      anyReady: boolean;
      apiProviders: Array<{ provider: string; status: string; keyTail: string }>;
    };
    expect(savedState.anyReady).toBe(true);
    expect(savedState.apiProviders.find((p) => p.provider === "deepseek")).toMatchObject({
      status: "ready",
      keyTail: "5678",
    });
    expect(JSON.stringify(savedState)).not.toContain("sk-e2e-deepseek-5678");

    // Test connection via host internal handler.
    const testResult = (await registered.testApi?.({ provider: "deepseek" })) as { ok: boolean; message: string };
    expect(testResult.ok).toBe(true);

    // advisor.providers reports assistantReady === true with preferredName === "DeepSeek"!
    const providersView = (await handlers["advisor.providers"]?.({ mode: "live" })) as {
      assistantReady: boolean;
      preferred: string | null;
      preferredName: string | null;
    };
    expect(providersView.assistantReady).toBe(true);
    expect(providersView.preferred).toBe("deepseek");
    expect(providersView.preferredName).toBe("DeepSeek");

    // advisor.ask routes transparently to DeepSeek via HTTP LLM client + V5 provenance check!
    const askResult = (await handlers["advisor.ask"]?.({ mode: "live", question: "帮我看看持仓情况" })) as {
      usage: string;
      engine: string;
      toolTraces?: Array<{ tool: string; ok: boolean }>;
    };
    expect(askResult.engine).toBe("assistant");
    expect(askResult.usage).toContain("DeepSeek");
    expect(askResult.toolTraces?.some((t) => t.tool === "holdings_get" && t.ok)).toBe(true);
    expect(httpStep).toBeGreaterThanOrEqual(3);
  });

  it("ensures all Chinese user-facing messages in http-llm-client.ts comply with V17", () => {
    const code = readFileSync(join(import.meta.dirname, "..", "src", "http-llm-client.ts"), "utf8");
    const literals = Array.from(code.matchAll(/["'`]([^"'`\n]*[一-鿿][^"'`\n]*)["'`]/g), (m) => m[1] ?? "");
    expect(literals.length).toBeGreaterThan(10);
    for (const raw of literals) {
      const cleaned = raw.replace(/\$\{[^}]*\}/g, "");
      expect([raw, findP7ForbiddenTerms(cleaned), findForbiddenTechnicalTerms(cleaned)]).toEqual([raw, [], []]);
    }
  });
});
