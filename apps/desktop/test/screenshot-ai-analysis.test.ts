import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HostCommandError } from "@chaosland/host/protocol";
import { instantFromDate } from "@chaosland/kernel";
import { type OpenedLedgerWriter, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import {
  AssistantBridge,
  AssistantTranscribeUnstructuredError,
  AssistantUserError,
  classifyTranscribeFailure,
  readImageDimensions,
  transcriptionFromReply,
} from "../src/ai-bridge.js";
import { DEFAULT_AI_PROVIDERS_CONFIG } from "../src/ai-providers-config.js";
import { findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { type PictureReader, ScreenshotHostService } from "../src/screenshot-service.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const STUB_ADAPTER = join(APP_DIR, "test", "stub-acp-adapter.mjs");
const AT = instantFromDate(new Date("2026-06-15T10:00:00.000Z"));
const PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000000201015b5835f80000000049454e44ae426082",
  "hex",
);
const PNG_SHA = createHash("sha256").update(PNG_BYTES).digest("hex");

const cleanupDirs: string[] = [];
const openWriters: OpenedLedgerWriter[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-shot-ai-"));
  cleanupDirs.push(dir);
  return dir;
}

async function createService() {
  const root = makeTempDir();
  const dbPath = join(root, "ledger.sqlite");
  const screenshotsDir = join(root, "screenshots");
  mkdirSync(screenshotsDir, { recursive: true });
  const writer = await openLedgerWriter(dbPath);
  openWriters.push(writer);
  const service = new ScreenshotHostService({
    mode: "live",
    db: writer.db,
    repo: writer.repo,
    screenshotsDir,
    dataDir: root,
    now: () => new Date("2026-06-15T10:00:00.000Z"),
  });
  return { root, dbPath, writer, service };
}

function readyReader(transcribe: Extract<PictureReader, { kind: "ready" }>["transcribe"]): PictureReader {
  return { kind: "ready", label: "本机 AI 助手", transcribe };
}

afterEach(() => {
  while (openWriters.length > 0) {
    openWriters.pop()?.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("screenshot AI analysis protocol & service", () => {
  it("parses full holdings + account overview + summaryText + notes and surfaces analysis card", async () => {
    const rawReply = JSON.stringify({
      summaryText: "这是一张富途牛牛港股持仓截图，总资产 500,000.00 港元，现金 80,000.00 港元，包含 2 条持仓记录。",
      broker: "富途牛牛",
      account: "港股现金账户",
      accountCurrency: "HKD",
      totalAssets: "500,000.00",
      marketValue: "420,000.00",
      cash: "80,000.00",
      availableCash: "75,000.00",
      unrealizedPnl: "+32,500.00",
      positions: [
        {
          code: "00700",
          name: "腾讯控股",
          market: "HK",
          currency: "HKD",
          qty: "1000",
          price: "380.00",
          marketValue: "380,000.00",
          note: "代码与数量均清晰可见",
          legible: true,
        },
        {
          code: "01810",
          name: "小米集团",
          market: "HK",
          currency: "HKD",
          qty: "2000",
          price: "20.00",
          marketValue: "40,000.00",
          legible: true,
        },
      ],
    });

    const parsed = transcriptionFromReply(rawReply, { sha256: PNG_SHA, at: AT });
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected parsed transcription");
    expect(parsed?.summaryText).toContain("富途牛牛港股持仓截图");
    expect(parsed?.account).toMatchObject({
      brokerShown: "富途牛牛",
      accountShown: "港股现金账户",
      currencyShown: "HKD",
    });
    expect(parsed?.summary.totalAssets?.raw).toBe("500,000.00");
    expect(parsed?.summary.totalMarketValue?.raw).toBe("420,000.00");
    expect(parsed?.summary.cash?.raw).toBe("80,000.00");
    expect(parsed?.summary.withdrawableCash?.raw).toBe("75,000.00");
    expect(parsed?.positions).toHaveLength(2);
    expect(parsed?.positions[0]?.note).toBe("代码与数量均清晰可见");

    const { service } = await createService();
    const draft = service.createDraft({ newAccountLabel: "港股主账户" });
    const view = await service.addImage(
      draft.draftId,
      PNG_BYTES,
      "futu-hk.png",
      readyReader(async () => parsed),
    );

    expect(view.pendingImages).toHaveLength(0);
    expect(view.pages).toHaveLength(1);
    const analysis = view.pages[0]?.analysis;
    expect(analysis).not.toBeNull();
    expect(analysis?.status).toBe("extracted");
    expect(analysis?.overviewOnly).toBe(false);
    expect(analysis?.broker).toBe("富途牛牛");
    expect(analysis?.account).toBe("港股现金账户");
    expect(analysis?.summaryText).toContain("富途牛牛港股持仓截图");
    expect(analysis?.summaryItems.map((i) => i.key)).toEqual([
      "totalAssets",
      "totalMarketValue",
      "cash",
      "withdrawableCash",
      "unrealizedPnl",
    ]);
    expect(analysis?.cashSuggestion).toMatchObject({
      amount: "80000",
      currency: "HKD",
      label: "港币现金",
    });
    expect(view.rows).toHaveLength(2);
    expect(view.rows[0]?.codeShown).toBe("00700");
    expect(view.rows[0]?.note).toBe("代码与数量均清晰可见");
    expect(view.rows[0]?.candidates.some((c) => c.symbol === "0700.HK")).toBe(true);
    // Still requires explicit symbol confirmation before quick-confirm or commit.
    expect(view.rows[0]?.readyForQuickConfirm).toBe(false);
    const firstCandidate = view.rows[0]?.candidates[0];
    expect(firstCandidate).toBeDefined();
    if (!firstCandidate) throw new Error("expected candidate");
    const picked = service.confirmInstrument(draft.draftId, 1, firstCandidate.key);
    expect(picked.rows[0]?.readyForQuickConfirm).toBe(true);
  });

  it("normalizes market aliases and unambiguous units while keeping vague/lot phrasing illegible", () => {
    const reply = JSON.stringify({
      summaryText: "混合市场截图",
      positions: [
        {
          name: "腾讯控股",
          market: "港股",
          currency: "港元",
          qty: "100 股",
          price: "HK$ 380.00",
          marketValue: "3.8 万",
          legible: true,
        },
        {
          name: "苹果",
          market: "NASDAQ",
          currency: "美元",
          qty: "50 shares",
          price: "$200.00",
          marketValue: "10,000 美元",
          legible: true,
        },
        {
          name: "贵州茅台",
          market: "A股",
          currency: "人民币",
          qty: "100股",
          price: "¥1,500.00",
          marketValue: "150,000 元",
          legible: true,
        },
        {
          name: "比特币",
          market: "加密货币",
          currency: "USD",
          qty: "0.5 枚",
          price: "60,000",
          marketValue: "30,000",
          legible: true,
        },
        {
          name: "模糊标的",
          market: "美股",
          currency: "USD",
          qty: "3手",
          price: "约 100",
          marketValue: "30,000",
          legible: true,
        },
      ],
    });

    const parsed = transcriptionFromReply(reply, { sha256: PNG_SHA, at: AT });
    expect(parsed).not.toBeNull();
    expect(parsed?.positions.map((p) => p.market)).toEqual(["HK", "US", "CN", "CRYPTO", "US"]);
    expect(parsed?.positions[0]?.currency).toBe("HKD");
    expect(parsed?.positions[0]?.fields.qty?.legible).toBe(true);
    expect(parsed?.positions[0]?.fields.price?.legible).toBe(true);
    expect(parsed?.positions[0]?.fields.marketValue?.legible).toBe(true);
    expect(parsed?.positions[1]?.currency).toBe("USD");
    expect(parsed?.positions[1]?.fields.qty?.legible).toBe(true);
    expect(parsed?.positions[2]?.currency).toBe("CNY");
    expect(parsed?.positions[2]?.fields.qty?.legible).toBe(true);
    expect(parsed?.positions[3]?.fields.qty?.legible).toBe(true);
    // Ambiguous units ("3手", "约 100") must be marked illegible for manual review.
    expect(parsed?.positions[4]?.fields.qty?.legible).toBe(false);
    expect(parsed?.positions[4]?.fields.price?.legible).toBe(false);
  });

  it("treats overview-only screenshots (positions: []) as valid analysis instead of recognition failure", async () => {
    const overviewReply = JSON.stringify({
      summaryText:
        "这张截图是账户资产总览页，显示总资产 120,000.00 美元、证券市值 95,000.00 美元、现金 25,000.00 美元，未展开个股持仓列表。建议继续上传持仓明细截图。",
      broker: "盈透证券",
      account: "美股账户",
      accountCurrency: "USD",
      totalAssets: "120,000.00",
      marketValue: "95,000.00",
      cash: "25,000.00",
      positions: [],
    });

    const parsed = transcriptionFromReply(overviewReply, { sha256: PNG_SHA, at: AT });
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected overview transcription");
    expect(parsed.pageUnreadable).not.toBe(true);
    expect(parsed.positions).toHaveLength(0);
    expect(parsed.summary.cash?.raw).toBe("25,000.00");

    const { service } = await createService();
    const draft = service.createDraft({ newAccountLabel: "IBKR" });
    const view = await service.addImage(
      draft.draftId,
      PNG_BYTES,
      "overview.png",
      readyReader(async () => parsed),
    );

    // Stored as an analyzed overview page, NOT dumped into failed pendingImages.
    expect(view.pendingImages).toHaveLength(0);
    expect(view.pages).toHaveLength(1);
    expect(view.pages[0]?.unreadable).toBe(false);
    expect(view.pages[0]?.analysis?.status).toBe("overview_only");
    expect(view.pages[0]?.analysis?.overviewOnly).toBe(true);
    expect(view.pages[0]?.analysis?.summaryText).toContain("账户资产总览页");
    expect(view.pages[0]?.analysis?.cashSuggestion).toMatchObject({
      amount: "25000",
      currency: "USD",
      label: "美元现金",
    });

    // User can add recognized cash to the draft; summary vs row-sum warning is waivable once reviewed.
    const withCash = service.addManualRow(draft.draftId, {
      name: "美元现金",
      code: "USD",
      market: "US",
      qty: "25000.00",
      price: "1",
      marketValue: "25000.00",
      currency: "USD",
    });
    expect(withCash.rows).toHaveLength(1);
    const coded = service.confirmInstrumentByCode(draft.draftId, 1, "USD");
    expect(coded.rows[0]?.confirmedSymbol).toBe("USD");
    let confirmed = service.confirmRow(draft.draftId, 1, []);
    const waivableDraftChecks = confirmed.draftFindings.filter((f) => f.waivable && !f.accepted).map((f) => f.checkId);
    if (waivableDraftChecks.length > 0) {
      confirmed = service.acceptDraftChecks(draft.draftId, waivableDraftChecks);
    }
    expect(confirmed.canCommit).toBe(true);
    const committed = service.commit(draft.draftId);
    expect(committed.lineCount).toBe(1);
  });

  it("handles summaryText-only overview without numeric figures without creating non-waivable page_unreadable", async () => {
    const textOnlyOverview = JSON.stringify({
      summaryText: "图中仅显示券商首页导航栏，尚未进入持仓列表页面，建议切换到持仓页后重新截图。",
      positions: [],
    });
    const parsed = transcriptionFromReply(textOnlyOverview, { sha256: PNG_SHA, at: AT });
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected text-only overview transcription");
    expect(parsed.pageUnreadable).not.toBe(true);

    const { service } = await createService();
    const draft = service.createDraft({ newAccountLabel: "首页测试" });
    const view = await service.addImage(
      draft.draftId,
      PNG_BYTES,
      "home.png",
      readyReader(async () => parsed),
    );
    expect(view.draftFindings.some((f) => f.checkId.includes("page_unreadable"))).toBe(false);
    expect(view.pendingImages).toHaveLength(1);
    expect(view.pendingImages[0]?.analysis?.status).toBe("overview_only");
    expect(view.pendingImages[0]?.analysis?.summaryText).toContain("券商首页导航栏");
  });

  it("enforces V6: illegible or incomplete rows strictly block silent commit", async () => {
    const blurryReply = JSON.stringify({
      summaryText: "部分数字被遮挡，需用户人工核对",
      positions: [
        {
          code: "AAPL",
          name: "苹果",
          market: "US",
          currency: "USD",
          qty: "10",
          price: null,
          marketValue: null,
        },
        {
          code: "MSFT",
          name: "微软",
          market: "US",
          currency: "USD",
          qty: "5",
          price: "400.00",
          marketValue: "2,000.00",
          legible: false,
        },
      ],
    });
    const parsed = transcriptionFromReply(blurryReply, { sha256: PNG_SHA, at: AT });
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected blurry transcription");
    expect(parsed.positions[0]?.fields.qty?.legible).toBe(false);
    expect(parsed.positions[1]?.fields.qty?.legible).toBe(false);

    const { service } = await createService();
    const draft = service.createDraft({ newAccountLabel: "V6 测试" });
    const view = await service.addImage(
      draft.draftId,
      PNG_BYTES,
      "blurry.png",
      readyReader(async () => parsed),
    );
    expect(view.canCommit).toBe(false);
    expect(view.rows.every((r) => r.needsAttention)).toBe(true);
    expect(view.rows.every((r) => !r.readyForQuickConfirm)).toBe(true);
    expect(() => service.commit(draft.draftId)).toThrow(HostCommandError);
  });

  it("automatically retries format correction on non-JSON first reply and keeps read-only ACP lock", async () => {
    const workDir = makeTempDir();
    const { dbPath } = await createService();
    const logFile = join(workDir, "retry.log");
    const validReply = JSON.stringify({
      summaryText: "已识别 1 条美股持仓",
      broker: "测试券商",
      accountCurrency: "USD",
      positions: [
        {
          code: "AAPL",
          name: "苹果",
          market: "美股",
          currency: "美元",
          qty: "10 股",
          price: "200.00",
          marketValue: "2,000.00",
          legible: true,
        },
      ],
    });
    const toolSets: (readonly string[])[] = [];
    const bridge = new AssistantBridge({
      mode: "live",
      ledgerPath: dbPath,
      workDir,
      timeZone: "Asia/Shanghai",
      displayCurrency: () => "USD" as never,
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: workDir },
      locateAdapter: () => ({ adapterEntryPath: STUB_ADAPTER, bundledNodePath: process.execPath }),
      launchOverride: (config) => {
        toolSets.push(config.allowedMcpTools);
        return {
          ...config,
          args: [
            ...config.args,
            "--scenario",
            "ok",
            "--log",
            logFile,
            "--replies",
            JSON.stringify(["我看到了苹果 10 股，市值 2000 美元。", validReply]),
          ],
        };
      },
    });

    try {
      const page = await bridge.transcribe({
        bytes: PNG_BYTES,
        mediaType: "image/png",
        sha256: PNG_SHA,
        at: AT,
      });
      expect(page).not.toBeNull();
      expect(page?.summaryText).toBe("已识别 1 条美股持仓");
      expect(page?.positions[0]?.market).toBe("US");
      expect(toolSets).toEqual([[]]);
      const events = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { event: string; method?: string });
      expect(events.filter((e) => e.method === "session/prompt")).toHaveLength(2);
    } finally {
      await bridge.close();
    }
  });

  it("preserves unstructured Chinese prose fallback and supports reanalyzeImage on stored blob", async () => {
    const workDir = makeTempDir();
    mkdirSync(workDir, { recursive: true });
    const { service, dbPath } = await createService();
    const prose = "这张截图里只看到账户总览和近期收益曲线，没有具体的持仓表格。";
    const bridge = new AssistantBridge({
      mode: "live",
      ledgerPath: dbPath,
      workDir,
      timeZone: "Asia/Shanghai",
      displayCurrency: () => "USD" as never,
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: workDir },
      locateAdapter: () => ({ adapterEntryPath: STUB_ADAPTER, bundledNodePath: process.execPath }),
      launchOverride: (config) => ({
        ...config,
        args: [...config.args, "--scenario", "ok", "--replies", JSON.stringify([prose, prose])],
      }),
    });

    try {
      await expect(bridge.transcribe({ bytes: PNG_BYTES, mediaType: "image/png", sha256: PNG_SHA, at: AT })).rejects.toThrow(
        AssistantTranscribeUnstructuredError,
      );

      const draft = service.createDraft({ newAccountLabel: "重试测试" });
      const first = await service.addImage(
        draft.draftId,
        PNG_BYTES,
        "prose.png",
        readyReader((input) => bridge.transcribe(input)),
      );
      expect(first.pendingImages).toHaveLength(1);
      expect(first.pendingImages[0]?.analysis?.status).toBe("text_only");
      expect(first.pendingImages[0]?.analysis?.summaryText).toContain("账户总览和近期收益曲线");
      expect(first.pendingImages[0]?.analysis?.canRetry).toBe(true);

      // Re-analyzing the same stored blob upgrades the pending image into an extracted page.
      const imageId = first.pendingImages[0]?.imageId;
      expect(imageId).toBeDefined();
      if (!imageId) throw new Error("expected pending imageId");
      const retried = await service.reanalyzeImage(
        draft.draftId,
        imageId,
        readyReader(async (input) => {
          const next = transcriptionFromReply(
            JSON.stringify({
              summaryText: "重新分析成功：提取到 1 条美股持仓",
              positions: [
                {
                  code: "NVDA",
                  name: "英伟达",
                  market: "美股",
                  currency: "USD",
                  qty: "20",
                  price: "120.00",
                  marketValue: "2,400.00",
                  legible: true,
                },
              ],
            }),
            { sha256: input.sha256, at: input.at },
          );
          if (!next) throw new Error("expected valid retry transcription");
          return next;
        }),
      );
      expect(retried.pendingImages).toHaveLength(0);
      expect(retried.pages).toHaveLength(1);
      expect(retried.pages[0]?.analysis?.status).toBe("extracted");
      expect(retried.rows).toHaveLength(1);
      expect(retried.rows[0]?.name).toBe("英伟达");
    } finally {
      await bridge.close();
    }
  });

  it("handles fenced JSON with brace prose, nested summary, numeric code/account, and string boolean legible", () => {
    const reply = [
      "说明：{券商页面}已读取如下：",
      "```json",
      JSON.stringify({
        summaryText: "模拟港股持仓页",
        broker: "示例证券",
        account: 8821,
        accountCurrency: "HKD",
        summary: {
          totalAssets: "300,000.00",
          marketValue: "250,000.00",
          cash: "50,000.00",
        },
        positions: [
          {
            code: 700,
            name: "腾讯控股",
            market: "港股",
            currency: "HKD",
            qty: "500",
            price: "500.00",
            marketValue: "250,000.00",
            legible: "true",
          },
          {
            code: "01810",
            name: "小米集团",
            market: "港股",
            currency: "HKD",
            qty: "100",
            price: "20.00",
            marketValue: "2,000.00",
            legible: "false",
          },
        ],
      }),
      "```",
      "备注：以上数据均按原图抄写。",
    ].join("\n");

    const parsed = transcriptionFromReply(reply, { sha256: PNG_SHA, at: AT });
    expect(parsed).not.toBeNull();
    expect(parsed?.account?.accountShown).toBe("8821");
    expect(parsed?.summary.totalAssets?.raw).toBe("300,000.00");
    expect(parsed?.summary.cash?.raw).toBe("50,000.00");
    expect(parsed?.positions).toHaveLength(2);
    expect(parsed?.positions[0]?.fields.otherCols?.[0]?.cell.raw).toBe("700");
    expect(parsed?.positions[0]?.fields.qty?.legible).toBe(true);
    expect(parsed?.positions[1]?.fields.qty?.legible).toBe(false);

    // Non-boolean strings like "yes" remain rejected.
    const invalidLegible = JSON.stringify({
      positions: [{ name: "腾讯控股", qty: "100", price: "300", marketValue: "30000", legible: "yes" }],
    });
    expect(transcriptionFromReply(invalidLegible, { sha256: PNG_SHA, at: AT })).toBeNull();
  });

  it("reads PNG and JPEG dimensions and classifies transcribe errors into plain Chinese (V17)", () => {
    expect(readImageDimensions(PNG_BYTES, "image/png")).toEqual({ width: 1, height: 1 });
    // Minimal JPEG with SOI + SOF0 (675x2000) + EOI
    const jpegHeader = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x07, 0xd0, 0x02, 0xa3, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
    ]);
    expect(readImageDimensions(jpegHeader, "image/jpeg")).toEqual({ width: 675, height: 2000 });

    const cases = [
      new Error("ACP request id=1 timed out after 20000ms"),
      new Error("401 Unauthorized: invalid key"),
      new Error("429 too many requests rate limit"),
      new Error("image exceeds 5 MB maximum size"),
      new Error("ECONNREFUSED network connection failed"),
      new Error("assistant adapter unavailable"),
      new Error("assistant reply is not a transcription"),
    ];
    for (const err of cases) {
      const mapped = classifyTranscribeFailure("Claude", err);
      expect(mapped).toBeInstanceOf(AssistantUserError);
      expect(mapped.userMessage.length).toBeGreaterThan(6);
      expect(findP7ForbiddenTerms(mapped.userMessage)).toEqual([]);
      expect(findForbiddenTechnicalTerms(mapped.userMessage)).toEqual([]);
    }
  });

  it("falls back to the second provider when provider #1 returns invalid format and deprioritizes text-only DeepSeek", async () => {
    const workDir = makeTempDir();
    const { dbPath } = await createService();
    const calledProviders: string[] = [];
    const validReply = JSON.stringify({
      summaryText: "回退到第二助手成功识别",
      positions: [
        {
          code: "AAPL",
          name: "苹果",
          market: "US",
          currency: "USD",
          qty: "10",
          price: "200.00",
          marketValue: "2,000.00",
          legible: true,
        },
      ],
    });
    const config = {
      ...DEFAULT_AI_PROVIDERS_CONFIG,
      defaultProvider: "auto" as const,
      autoFallback: true,
      priority: ["deepseek", "claude", "openai", "copilot", "codex", "anthropic", "qwen", "kimi", "zhipu", "custom"] as const,
      apiProviders: {
        ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders,
        deepseek: { ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders.deepseek, enabled: true },
        openai: { ...DEFAULT_AI_PROVIDERS_CONFIG.apiProviders.openai, enabled: true },
      },
    };
    const bridge = new AssistantBridge({
      mode: "live",
      ledgerPath: dbPath,
      workDir,
      timeZone: "Asia/Shanghai",
      displayCurrency: () => "USD" as never,
      sourceEnv: { PATH: "/usr/bin:/bin", HOME: workDir },
      getConfig: () => config,
      httpInvoker: {
        runTurn: async (_cfg, req) => {
          calledProviders.push(req.provider);
          if (req.provider === "deepseek") {
            throw new Error("should not run text-only deepseek before vision providers");
          }
          return {
            text: validReply,
            toolCalls: 0,
            toolTraces: [],
            sessionId: "stub-http-session",
            turn: null,
            knownAt: null,
            model: "gpt-4o",
          };
        },
      },
      locateAdapter: (p) => (p === "claude" ? { adapterEntryPath: STUB_ADAPTER, bundledNodePath: process.execPath } : null),
      launchOverride: (launchCfg) => {
        calledProviders.push(launchCfg.provider);
        return {
          ...launchCfg,
          args: [...launchCfg.args, "--scenario", "ok", "--replies", JSON.stringify(["not json", "still not json"])],
        };
      },
    });
    bridge.available(["deepseek", "claude", "openai"]);

    try {
      const page = await bridge.transcribe({
        bytes: PNG_BYTES,
        mediaType: "image/png",
        sha256: PNG_SHA,
        at: AT,
      });
      expect(page.positions).toHaveLength(1);
      expect(page.positions[0]?.nameShown).toBe("苹果");
      // DeepSeek (text-only) was moved behind vision-capable Claude & OpenAI;
      // Claude failed format parsing inside #withAssistant and fell back cleanly to OpenAI.
      expect(calledProviders).toEqual(["claude", "openai"]);
    } finally {
      await bridge.close();
    }
  });
});
