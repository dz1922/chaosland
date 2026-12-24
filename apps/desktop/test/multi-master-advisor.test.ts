import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCKED_ADAPTER_VERSIONS } from "@chaosland/ai";
import { instantFromDate } from "@chaosland/kernel";
import { openLedgerReader, openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateLynchView } from "../src/advisor-engine.js";
import { AdvisorHostService, getReport, listReports } from "../src/advisor-service.js";
import { AssistantBridge } from "../src/ai-bridge.js";
import { seedDemoLedgerFeatures } from "../src/demo-features.js";
import { createHostFeatureHandlers, createReaderFeatureHandlers, type HostModeServices } from "../src/feature-handlers.js";
import {
  buildMasterAiPrompt,
  collectMasterStockContext,
  evaluateMasterOffline,
  MASTER_MISSING_TEXT,
  MASTER_OFFLINE_FALLBACK_NOTICE,
  parseAndVerifyMasterAiReply,
} from "../src/master-evaluator.js";
import {
  getMasterPersona,
  listMasterSummaries,
  MASTER_IDS,
  MASTER_PERSONAS,
  NON_LYNCH_MASTER_IDS,
  type NonLynchMasterId,
} from "../src/master-personas.js";
import { ensureDemoLedgerSeeded } from "../src/portfolio-view.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

vi.setConfig({ testTimeout: 60_000 });

const TZ = "Asia/Shanghai";
const FAKE_COPILOT = readFileSync(join(import.meta.dirname, "../../../packages/ai/test/fake-copilot.cjs"), "utf8");
const EXTRA_V17_JARGON = /\b(?:persona|prompt|LLM|JSON|token|markdown|SQLite|MCP|ACP)\b/i;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "chaosland-masters-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function openDemoDb() {
  const dir = tempDir();
  const ledgerPath = join(dir, "ledger.db");
  const writer = await openLedgerWriter(ledgerPath);
  cleanups.push(() => writer.close());
  ensureDemoLedgerSeeded(writer.db);
  seedDemoLedgerFeatures(writer.db, writer.repo);
  const reader = openLedgerReader(ledgerPath);
  cleanups.push(() => reader.close());
  return { dir, ledgerPath, writer, reader };
}

function firstEquityId(db: ReturnType<typeof openLedgerReader>): number {
  const row = db.prepare("SELECT id FROM instrument WHERE class = 'equity' ORDER BY id LIMIT 1").get() as
    | { id: number }
    | undefined;
  if (!row) throw new Error("no equity in demo ledger");
  return row.id;
}

function makeAdvisorHost(dir: string, ledgerPath: string, writerDb: ReturnType<typeof openLedgerReader>, now = new Date()) {
  const reportsDir = join(dir, "reports");
  const tasksFile = join(dir, "tasks.json");
  const taskRunsFile = join(dir, "task-runs.json");
  mkdirSync(reportsDir, { recursive: true });
  const readers: ReturnType<typeof openLedgerReader>[] = [];
  cleanups.push(() => {
    for (const r of readers) r.close();
  });
  const service = new AdvisorHostService({
    mode: "live",
    db: writerDb,
    openReadOnly: () => {
      const r = openLedgerReader(ledgerPath);
      readers.push(r);
      return r;
    },
    reportsDir,
    tasksFile,
    taskRunsFile,
    timeZone: TZ,
    displayCurrency: () => "USD" as never,
    now: () => now,
  });
  return { service, reportsDir, tasksFile, taskRunsFile };
}

function collectViewText(view: ReturnType<typeof evaluateMasterOffline>): string {
  const segText = (segs: readonly { type: string; text?: string }[]) =>
    segs.map((s) => (s.type === "text" ? (s.text ?? "") : "")).join("");
  return [
    view.masterName,
    view.masterSubtitle,
    view.verdictLabel,
    view.engineLabel,
    view.fallbackNotice ?? "",
    segText(view.stanceSummary),
    ...view.snapshotFacts.flatMap((f) => [f.label, f.valueText]),
    ...view.dimensions.flatMap((d) => [
      d.title,
      d.statusLabel,
      segText(d.conclusion),
      segText(d.evidence),
      segText(d.unknownsAndRisks),
    ]),
    view.checklistTitle,
    ...view.redFlagsAndCounterpoints.flatMap((c) => [c.title, c.kindLabel, segText(c.detail)]),
    segText(view.thesisCheck.summary),
    ...view.missingData,
    view.footer,
  ].join("\n");
}

function validMasterAiJson(masterId: NonLynchMasterId, extraFactRef = ""): string {
  const persona = getMasterPersona(masterId);
  return JSON.stringify({
    verdictCode: "watch",
    stanceSummary: `按${persona.name}框架审视，当前具备持续跟踪价值，但治理与护城河定性项待补齐。${extraFactRef}`,
    dimensions: persona.dimensions.map((d, idx) => ({
      id: d.id,
      status: idx === 0 ? "supported" : "caution",
      conclusion: `${d.title}方面具备初步观察基础，需结合长期竞争格局进一步确认。`,
      evidence: idx === 0 && extraFactRef ? `账本记录显示关键数据：${extraFactRef}` : `部分核心定性指标${MASTER_MISSING_TEXT}。`,
      unknownsAndRisks: "行业竞争格局与长期资本配置纪律仍需跟踪年报核实。",
    })),
    redFlagsAndCounterpoints: [
      {
        title: "反论与下行压力测试",
        kind: "counterpoint",
        detail: "若行业景气下滑或竞争加剧，当前看多前提中哪一条会最先被证伪？",
      },
      {
        title: masterId === "duan" ? "不为清单提醒" : "关键否决红线",
        kind: masterId === "duan" ? "stop_doing" : "veto",
        detail: "绝不借钱加杠杆，且不得把未经核实的乐观预期当成确定事实。",
      },
    ],
    thesisSummary: "请逐条复核个人持仓逻辑里的证伪条件，避免确认偏误。",
  });
}

describe("多投资大师单股评估体系", () => {
  it("4 位大师元数据与原创结构化框架完整，且对外摘要严格满足 V17 纯中文无技术术语", () => {
    expect(MASTER_IDS).toEqual(["lynch", "buffett", "duan", "munger"]);
    for (const id of MASTER_IDS) {
      const persona = MASTER_PERSONAS[id];
      expect(persona.id).toBe(id);
      expect(persona.name.length).toBeGreaterThan(1);
      expect(persona.subtitle.length).toBeGreaterThan(2);
      expect(persona.tagline.length).toBeGreaterThan(10);
      expect(persona.coreQuestions.length).toBeGreaterThanOrEqual(3);
      expect(persona.dimensions.length).toBe(id === "lynch" ? 4 : 5);
      for (const dim of persona.dimensions) {
        expect(dim.checkpoints.length).toBeGreaterThanOrEqual(2);
        expect(dim.redLines.length).toBeGreaterThanOrEqual(2);
      }
      expect(persona.vetoItems.length).toBeGreaterThanOrEqual(3);
      expect(persona.styleGuide.length).toBeGreaterThanOrEqual(4);
      expect(persona.promptTemplate.length).toBeGreaterThan(80);
    }

    const summaries = listMasterSummaries();
    expect(summaries.map((s) => s.id)).toEqual(["lynch", "buffett", "duan", "munger"]);
    for (const s of summaries) {
      expect("promptTemplate" in s).toBe(false);
      expect("styleGuide" in s).toBe(false);
      const joined = [s.name, s.shortName, s.subtitle, s.tagline, s.checklistTitle, s.actionLabel, ...s.focusTags].join("\n");
      expect(findP7ForbiddenTerms(joined)).toEqual([]);
      expect(EXTRA_V17_JARGON.test(joined)).toBe(false);
    }
    expect(summaries.find((s) => s.id === "lynch")?.usesLynchCategory).toBe(true);
    for (const id of NON_LYNCH_MASTER_IDS) {
      expect(summaries.find((s) => s.id === id)?.usesLynchCategory).toBe(false);
    }
  });

  it("巴菲特 / 段永平 / 芒格本地确定性评估绑定真实账本数据、带出处与降级提示且符合 V17 纯中文", async () => {
    const { reader } = await openDemoDb();
    const instrumentId = firstEquityId(reader);
    const knownAt = instantFromDate(new Date());

    for (const masterId of NON_LYNCH_MASTER_IDS) {
      const view = evaluateMasterOffline(reader, {
        mode: "demo",
        masterId,
        instrumentId,
        knownAt,
        timeZone: TZ,
        displayCurrency: "USD" as never,
      });
      expect(view.verifyIssues).toEqual([]);
      expect(view.verified).toBe(true);
      expect(view.blocked).toBe(false);
      expect(view.engine).toBe("offline");
      expect(view.masterId).toBe(masterId);
      expect(view.dimensions).toHaveLength(5);
      expect(view.redFlagsAndCounterpoints.length).toBeGreaterThanOrEqual(3);
      expect(view.fallbackNotice).toBe(MASTER_OFFLINE_FALLBACK_NOTICE);
      expect(view.snapshotFacts.length).toBeGreaterThanOrEqual(3);
      expect(Object.keys(view.factDetails).length).toBeGreaterThan(0);

      // Every fact chip referenced in segments must exist in factDetails.
      const allSegs = [
        ...view.stanceSummary,
        ...view.dimensions.flatMap((d) => [...d.conclusion, ...d.evidence, ...d.unknownsAndRisks]),
        ...view.redFlagsAndCounterpoints.flatMap((c) => c.detail),
        ...view.thesisCheck.summary,
      ];
      for (const seg of allSegs) {
        if (seg.type === "fact") {
          expect(view.factDetails[seg.factId]).toBeDefined();
        }
      }

      const plain = collectViewText(view);
      expect(findP7ForbiddenTerms(plain)).toEqual([]);
      expect(EXTRA_V17_JARGON.test(plain)).toBe(false);
    }

    // Distinct checklists for each master
    const buffett = evaluateMasterOffline(reader, {
      mode: "demo",
      masterId: "buffett",
      instrumentId,
      knownAt,
      timeZone: TZ,
      displayCurrency: "USD" as never,
    });
    const duan = evaluateMasterOffline(reader, {
      mode: "demo",
      masterId: "duan",
      instrumentId,
      knownAt,
      timeZone: TZ,
      displayCurrency: "USD" as never,
    });
    const munger = evaluateMasterOffline(reader, {
      mode: "demo",
      masterId: "munger",
      instrumentId,
      knownAt,
      timeZone: TZ,
      displayCurrency: "USD" as never,
    });
    expect(buffett.checklistTitle).toContain("否决");
    expect(duan.checklistTitle).toContain("不为清单");
    expect(munger.checklistTitle).toContain("逆向");
  });

  it("缺少基本面数据和持仓逻辑时绝不编造数字，明确标注待核实并给出保守结论", async () => {
    const dir = tempDir();
    const ledgerPath = join(dir, "minimal.db");
    const writer = await openLedgerWriter(ledgerPath);
    cleanups.push(() => writer.close());

    // Insert a single equity with zero fundamental_point and zero price_point and zero thesis.
    writer.db
      .prepare(
        "INSERT INTO instrument (symbol, name, class, market, currency) VALUES ('NOFUN', '缺财报测试股', 'equity', 'US', 'USD')",
      )
      .run();
    const inst = writer.db.prepare("SELECT id FROM instrument WHERE symbol = 'NOFUN'").get() as { id: number };
    const reader = openLedgerReader(ledgerPath);
    cleanups.push(() => reader.close());

    const knownAt = instantFromDate(new Date());
    for (const masterId of NON_LYNCH_MASTER_IDS) {
      const view = evaluateMasterOffline(reader, {
        mode: "live",
        masterId,
        instrumentId: inst.id,
        knownAt,
        timeZone: TZ,
        displayCurrency: "USD" as never,
      });
      expect(view.verified).toBe(true);
      expect(view.blocked).toBe(false);
      expect(view.verdictCode).toBe("outside_circle");
      expect(view.verdictLabel).toBe("暂不在能力圈");
      expect(view.missingData.length).toBeGreaterThanOrEqual(5);
      expect(view.missingData.some((m) => m.includes(MASTER_MISSING_TEXT))).toBe(true);
      expect(view.dimensions.some((d) => d.status === "insufficient")).toBe(true);

      const plain = collectViewText(view);
      expect(plain).toContain(MASTER_MISSING_TEXT);
      expect(findP7ForbiddenTerms(plain)).toEqual([]);
      expect(EXTRA_V17_JARGON.test(plain)).toBe(false);
    }
  });

  it("非股票标的（如加密货币）会被清晰拒绝", async () => {
    const { reader } = await openDemoDb();
    const cryptoRow = reader.prepare("SELECT id FROM instrument WHERE class != 'equity' LIMIT 1").get() as
      | { id: number }
      | undefined;
    expect(cryptoRow).toBeDefined();
    expect(() =>
      evaluateMasterOffline(reader, {
        mode: "demo",
        masterId: "buffett",
        instrumentId: (cryptoRow as { id: number }).id,
        knownAt: instantFromDate(new Date()),
        timeZone: TZ,
        displayCurrency: "USD" as never,
      }),
    ).toThrow(/只支持股票/);
  });

  it("AI 回复解析器会放行带出处回复，并拦截无出处数字、编造财报数字、中文数字金额与技术术语", async () => {
    const { reader } = await openDemoDb();
    const instrumentId = firstEquityId(reader);
    const knownAt = instantFromDate(new Date());
    const persona = getMasterPersona("buffett");
    const ctx = collectMasterStockContext(reader, {
      instrumentId,
      knownAt,
      timeZone: TZ,
      displayCurrency: "USD" as never,
    });

    const prompt = buildMasterAiPrompt(persona, ctx);
    expect(prompt).toContain(ctx.symbol);
    expect(prompt).toContain(MASTER_MISSING_TEXT);

    const factSnippet = ctx.priceFact
      ? `最新价格 ${ctx.priceFact.value} ${ctx.priceFact.unit} [fact:${ctx.priceFact.factId}]`
      : "";
    const okReply = parseAndVerifyMasterAiReply(validMasterAiJson("buffett", factSnippet), {
      mode: "live",
      persona,
      ctx,
      db: reader,
      timeZone: TZ,
      usage: "Copilot（只读）",
    });
    expect(okReply.ok).toBe(true);
    if (okReply.ok) {
      expect(okReply.view.engine).toBe("assistant");
      expect(okReply.view.verified).toBe(true);
      expect(okReply.view.fallbackNotice).toBeNull();
    }

    // Fabricated uncited financial figure -> rejected
    const fabricated = parseAndVerifyMasterAiReply(
      validMasterAiJson("buffett", "公司近三年净资产收益率高达 28.5%，市盈率 19.2 倍。"),
      {
        mode: "live",
        persona,
        ctx,
        db: reader,
        timeZone: TZ,
        usage: "Copilot（只读）",
      },
    );
    expect(fabricated.ok).toBe(false);

    // Chinese spelled-out percentage -> rejected
    const spelled = parseAndVerifyMasterAiReply(validMasterAiJson("buffett", "毛利率高达百分之六十五。"), {
      mode: "live",
      persona,
      ctx,
      db: reader,
      timeZone: TZ,
      usage: "Copilot（只读）",
    });
    expect(spelled.ok).toBe(false);

    // Technical jargon leaked -> rejected
    const jargon = parseAndVerifyMasterAiReply(validMasterAiJson("buffett", "这里由 SQLite 返回结果。"), {
      mode: "live",
      persona,
      ctx,
      db: reader,
      timeZone: TZ,
      usage: "Copilot（只读）",
    });
    expect(jargon.ok).toBe(false);
  });

  it("本机 AI 锁定只读会话：首次无出处会触发自动修订，修订后放行；屡次编造则拦截不展示", async () => {
    const { dir, ledgerPath, reader } = await openDemoDb();
    const instrumentId = firstEquityId(reader);

    const runBridgeScenario = async (turns: readonly { readonly text: string }[]) => {
      const runDir = tempDir();
      const work = join(runDir, "work");
      mkdirSync(work);
      const program = join(runDir, "copilot");
      writeFileSync(program, `#!${process.execPath}\n${FAKE_COPILOT}`);
      chmodSync(program, 0o755);
      writeFileSync(join(runDir, "scenario.json"), JSON.stringify({ turns }));
      const bridge = new AssistantBridge({
        mode: "live",
        ledgerPath,
        workDir: work,
        timeZone: TZ,
        displayCurrency: () => "USD" as never,
        sourceEnv: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: runDir },
        locateAdapter: (provider) =>
          provider === "copilot"
            ? {
                adapterEntryPath: program,
                binaryPath: program,
                adapterVersion: LOCKED_ADAPTER_VERSIONS.copilot.exactVersion,
              }
            : null,
        promptTimeoutMs: 25_000,
      });
      cleanups.push(() => bridge.close());
      return bridge.evaluateMaster({ masterId: "duan", instrumentId });
    };

    // Pass 1 fabricates a bare number -> automatic revision pass 2 returns clean verified answer.
    const revised = await runBridgeScenario([
      { text: validMasterAiJson("duan", "预计未来现金流折现值 999 美元。") },
      { text: validMasterAiJson("duan") },
    ]);
    expect(revised.engine).toBe("assistant");
    expect(revised.verified).toBe(true);
    expect(revised.blocked).toBe(false);
    expect(revised.masterId).toBe("duan");

    // Both passes fabricate numbers -> blocked, never shown.
    const blocked = await runBridgeScenario([
      { text: validMasterAiJson("duan", "虚构市盈率 12.3 倍。") },
      { text: validMasterAiJson("duan", "还是虚构 45.6 倍。") },
    ]);
    expect(blocked.engine).toBe("assistant");
    expect(blocked.verified).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.dimensions).toHaveLength(0);
    expect(blocked.blockedReason).toContain("出处核对未通过");
    void dir;
  });

  it("保存、列表与重新读取大师报告，并与林奇/问答老报告完全兼容；林奇原有评估 100% 回归通过", async () => {
    const { dir, ledgerPath, writer, reader } = await openDemoDb();
    const instrumentId = firstEquityId(reader);
    const now = new Date();
    const { service, reportsDir, tasksFile, taskRunsFile } = makeAdvisorHost(dir, ledgerPath, writer.db, now);

    // 1. Peter Lynch baseline + unified entry regression
    const lynchDirect = evaluateLynchView(reader, {
      mode: "live",
      instrumentId,
      knownAt: instantFromDate(now),
      category: null,
      timeZone: TZ,
    });
    expect(lynchDirect.verified).toBe(true);
    expect(lynchDirect.blocked).toBe(false);

    const readerHandlers = createReaderFeatureHandlers({
      getContext: () => ({
        mode: "live",
        db: reader,
        layout: {
          ledgerPath,
          notesDir: join(dir, "notes"),
          reportsDir,
          tasksFile,
          taskRunsFile,
          connectorsFile: join(dir, "sources.json"),
          draftsDir: join(dir, "drafts"),
          chatsDir: join(dir, "chats"),
        } as never,
        timeZone: TZ,
        displayCurrency: () => "USD" as never,
      }),
      now: () => now,
    });
    const hostHandlers = createHostFeatureHandlers({
      getServices: async () =>
        ({
          mode: "live",
          advisor: service,
          assistant: null,
          cognition: {} as never,
          screenshot: {} as never,
          connectors: {} as never,
        }) as HostModeServices,
      onSourcesChanged: () => {},
      stubProviders: true,
      timeZone: TZ,
      now: () => now,
    });

    // advisor.masters reader command
    const mastersRes = (await readerHandlers["advisor.masters"]?.({})) as {
      masters: { id: string; name: string }[];
    };
    expect(mastersRes.masters.map((m) => m.id)).toEqual(["lynch", "buffett", "duan", "munger"]);

    // advisor.evaluateMaster with masterId="lynch" matches evaluateLynchView
    const lynchUnified = (await hostHandlers["advisor.evaluateMaster"]?.({
      masterId: "lynch",
      instrumentId,
    })) as { kind: string; view: typeof lynchDirect };
    expect(lynchUnified.kind).toBe("lynch");
    expect(lynchUnified.view.scoreText).toBe(lynchDirect.scoreText);
    expect(lynchUnified.view.verified).toBe(true);

    // Save old-kind Lynch report + question report
    const savedLynch = service.saveLynchReport({ instrumentId, category: null, knownAt: null });
    expect(savedLynch.kind).toBe("lynch");
    const savedQa = await service.saveQuestionReport("总市值是多少");
    expect(savedQa.kind).toBe("question");

    // Evaluate & save Buffett and Munger via host handlers (no local AI -> offline fallback)
    const buffettRes = (await hostHandlers["advisor.evaluateMaster"]?.({
      masterId: "buffett",
      instrumentId,
    })) as { kind: string; view: ReturnType<typeof evaluateMasterOffline> };
    expect(buffettRes.kind).toBe("master");
    expect(buffettRes.view.verified).toBe(true);
    expect(buffettRes.view.masterId).toBe("buffett");

    const savedBuffett = (await hostHandlers["advisor.saveMaster"]?.({
      evaluationId: buffettRes.view.evaluationId,
      masterId: "buffett",
      instrumentId,
      knownAt: buffettRes.view.knownAt,
    })) as { report: { id: string; kind: string; title: string; masterId?: string; masterName?: string } };
    expect(savedBuffett.report.kind).toBe("master");
    expect(savedBuffett.report.masterId).toBe("buffett");
    expect(savedBuffett.report.masterName).toBe("沃伦·巴菲特");
    expect(savedBuffett.report.title).toContain("沃伦·巴菲特评估");

    const mungerRes = (await hostHandlers["advisor.evaluateMaster"]?.({
      masterId: "munger",
      instrumentId,
    })) as { kind: string; view: ReturnType<typeof evaluateMasterOffline> };
    const savedMunger = (await hostHandlers["advisor.saveMaster"]?.({
      evaluationId: mungerRes.view.evaluationId,
      masterId: "munger",
      instrumentId,
      knownAt: mungerRes.view.knownAt,
    })) as { report: { id: string; kind: string; masterId?: string } };
    expect(savedMunger.report.masterId).toBe("munger");

    // List & reopen all report kinds together
    const listed = listReports("live", reportsDir, TZ);
    expect(listed.reports.map((r) => r.kind).sort()).toEqual(["lynch", "master", "master", "question"]);

    const reopenedBuffett = getReport(reportsDir, savedBuffett.report.id);
    expect(reopenedBuffett.kind).toBe("master");
    if (reopenedBuffett.kind === "master") {
      expect(reopenedBuffett.view.masterId).toBe("buffett");
      expect(reopenedBuffett.view.dimensions).toHaveLength(5);
      expect(reopenedBuffett.view.verified).toBe(true);
    }

    const reopenedLynch = getReport(reportsDir, savedLynch.id);
    expect(reopenedLynch.kind).toBe("lynch");
    if (reopenedLynch.kind === "lynch") {
      expect(reopenedLynch.view.scoreText).toBe(lynchDirect.scoreText);
    }
  });

  it("本机 AI 评估异常时优雅降级为本地框架评估，不报错不白屏，且支持保存", async () => {
    const { dir, ledgerPath, writer, reader } = await openDemoDb();
    const instrumentId = firstEquityId(reader);
    const now = new Date();
    const { service, reportsDir } = makeAdvisorHost(dir, ledgerPath, writer.db, now);

    const hostHandlers = createHostFeatureHandlers({
      getServices: async () =>
        ({
          mode: "live",
          advisor: service,
          assistant: {
            evaluateMaster: async () => {
              throw new Error("本机助手暂时未连接");
            },
          } as never,
          cognition: {} as never,
          screenshot: {} as never,
          connectors: {} as never,
        }) as HostModeServices,
      onSourcesChanged: () => {},
      stubProviders: true,
      timeZone: TZ,
      now: () => now,
    });

    const res = (await hostHandlers["advisor.evaluateMaster"]?.({
      masterId: "duan",
      instrumentId,
    })) as { kind: string; view: ReturnType<typeof evaluateMasterOffline> };
    expect(res.kind).toBe("master");
    expect(res.view.engine).toBe("offline");
    expect(res.view.verified).toBe(true);
    expect(res.view.blocked).toBe(false);
    expect(res.view.fallbackNotice).toContain("本地框架评估");

    // Saving with an unknown/spoofed evaluationId still recomputes deterministically from ledger and succeeds with verified output.
    const saved = (await hostHandlers["advisor.saveMaster"]?.({
      evaluationId: "spoofed_id",
      masterId: "duan",
      instrumentId,
      knownAt: res.view.knownAt,
    })) as { report: { id: string; kind: string; masterId?: string } };
    expect(saved.report.kind).toBe("master");
    expect(saved.report.masterId).toBe("duan");
    const persisted = getReport(reportsDir, saved.report.id);
    expect(persisted.kind).toBe("master");
    if (persisted.kind === "master") {
      expect(persisted.view.verified).toBe(true);
      expect(persisted.view.blocked).toBe(false);
    }
  });

  it("前端静态文件遵守 V17 纯中文无技术术语且 advisor.js 零 innerHTML", () => {
    const html = readFileSync(join(import.meta.dirname, "../static/index.html"), "utf8");
    const advisorJs = readFileSync(join(import.meta.dirname, "../static/advisor.js"), "utf8");

    expect(advisorJs).not.toMatch(/\.innerHTML\b/);
    expect(html).toContain('id="master-selector"');
    expect(html).toContain('id="master-result"');
    expect(html).toContain('id="lynch-category-field"');
    expect(html).toContain('id="lynch-instrument"');
    expect(html).toContain('id="lynch-run-btn"');
    expect(html).toContain('id="lynch-save-btn"');

    // Extract visible text inside #page-advisor
    const start = html.indexOf('id="page-advisor"');
    const end = html.indexOf("<!-- 页面 2：同步 -->");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const advisorHtmlText = html
      .slice(start, end)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");
    expect(findP7ForbiddenTerms(advisorHtmlText)).toEqual([]);
    expect(EXTRA_V17_JARGON.test(advisorHtmlText)).toBe(false);
  });
});
