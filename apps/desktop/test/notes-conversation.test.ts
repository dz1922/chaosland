import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  asUntrusted,
  type Currency,
  type Decimal,
  type Instant,
  instantFromDate,
  parseCurrency,
  parseDecimal,
  parseInstant,
} from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it } from "vitest";
import { parseThesisConversationReply } from "../src/ai-bridge.js";
import { CognitionHostService, getNote, listHoldingChanges, listNotes, noteHistory } from "../src/cognition-service.js";
import { checkWriteModeGuard, ModeSwitchedError } from "../src/mode-guard.js";
import { findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function mustCcy(code: string): Currency {
  const c = parseCurrency(code);
  if (!c.ok) throw new Error(`bad currency ${code}`);
  return c.value;
}

function mustDec(value: string): Decimal {
  const d = parseDecimal(value);
  if (!d.ok) throw new Error(`bad decimal ${value}`);
  return d.value;
}

function mustInstant(iso: string): Instant {
  const i = parseInstant(iso);
  if (!i.ok) throw new Error(`bad instant ${iso}`);
  return i.value;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type FixtureInstrument = { readonly id: number; readonly aliasId: number; readonly symbol: string };

async function createLedgerFixture(options?: { readonly mode?: "live" | "demo"; readonly now?: string }) {
  const dir = makeTempDir("chaosland-notes-conv-");
  const ledger = await openLedgerWriter(join(dir, "ledger.sqlite"));
  const notesDir = join(dir, "notes");
  const d0 = mustInstant("2026-06-01T08:00:00.000Z");
  const account = ledger.repo.insertAccount({
    source: { kind: "connector", connectorId: 1, externalKey: "acct-1" },
    label: "主账户",
    institution: "演示券商",
    maskedNumber: "****0001",
    createdAt: d0,
  });
  let clock = options?.now ? new Date(options.now) : new Date("2026-06-20T08:00:00.000Z");
  const service = new CognitionHostService({
    mode: options?.mode ?? "live",
    ledger,
    notesDir,
    timeZone: "Asia/Shanghai",
    now: () => clock,
  });

  const addInstrument = (spec: {
    readonly symbol: string;
    readonly name: string;
    readonly instrumentClass: "equity" | "etf" | "cash" | "crypto" | "fund";
    readonly currency: string;
    readonly market?: "US" | "HK" | "CN" | "CRYPTO";
  }): FixtureInstrument => {
    const inst = ledger.repo.insertInstrument(
      {
        class: spec.instrumentClass,
        symbol: spec.symbol,
        market: spec.market ?? "US",
        currency: mustCcy(spec.currency),
        name: spec.name,
      },
      d0,
    );
    const alias = ledger.repo.insertAlias({
      scope: { kind: "connector", ref: "1" },
      rawKey: spec.symbol,
      rawName: asUntrusted(spec.name),
    });
    ledger.repo.insertAliasBinding({
      aliasId: alias.id,
      recordedAt: d0,
      instrumentId: inst.id,
      by: { kind: "connector", connectorId: 1 },
    });
    return { id: inst.id, aliasId: alias.id, symbol: spec.symbol };
  };

  const addSnapshot = (
    slot: string,
    capturedAt: string,
    items: readonly {
      readonly inst: FixtureInstrument;
      readonly qty: string;
      readonly price: string;
      readonly currency?: string;
    }[],
  ) => {
    const at = mustInstant(capturedAt);
    const run = ledger.repo.insertRun({
      scheduleId: "test-daily",
      slot,
      triggerKind: "scheduled",
      state: "running",
      startedAt: at,
    });
    for (const item of items) {
      ledger.repo.insertPricePoint({
        instrumentId: item.inst.id,
        asOf: at,
        recordedAt: at,
        connectorId: 2,
        price: { amount: mustDec(item.price), currency: mustCcy(item.currency ?? "USD") },
      });
    }
    ledger.repo.insertCapture({
      accountId: account.id,
      asOf: at,
      sourceAsOf: at,
      recordedAt: at,
      slot,
      origin: { kind: "run", runId: run.id },
      outcome: {
        status: "ok",
        lines: items.map((item) => ({
          aliasId: item.inst.aliasId,
          bucket: item.inst.symbol === "USD" ? "cash" : "main",
          qty: mustDec(item.qty),
        })),
      },
    });
    ledger.repo.finishRun({ id: run.id, state: "succeeded", endedAt: at });
  };

  const readerCtx = () => ({
    mode: options?.mode ?? ("live" as const),
    db: ledger.db,
    notesDir,
    timeZone: "Asia/Shanghai",
    now: () => clock,
  });

  return {
    ledger,
    notesDir,
    account,
    service,
    readerCtx,
    addInstrument,
    addSnapshot,
    setNow: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

describe("持仓变化检测（notes.changes / notes.list）", () => {
  it("检测新买入无逻辑、大幅加仓/减仓与清仓，排除纯现金和货币基金，已更新逻辑不误报", async () => {
    const fx = await createLedgerFixture({ now: "2026-06-20T08:00:00.000Z" });
    try {
      const aapl = fx.addInstrument({ symbol: "AAPL", name: "苹果", instrumentClass: "equity", currency: "USD" });
      const nvda = fx.addInstrument({ symbol: "NVDA", name: "英伟达", instrumentClass: "equity", currency: "USD" });
      const msft = fx.addInstrument({ symbol: "MSFT", name: "微软", instrumentClass: "equity", currency: "USD" });
      const meta = fx.addInstrument({ symbol: "META", name: "Meta", instrumentClass: "equity", currency: "USD" });
      const tsla = fx.addInstrument({ symbol: "TSLA", name: "特斯拉", instrumentClass: "equity", currency: "USD" });
      const cash = fx.addInstrument({ symbol: "USD", name: "美元现金", instrumentClass: "cash", currency: "USD" });
      const mmf = fx.addInstrument({ symbol: "SGOV", name: "美元货币基金", instrumentClass: "etf", currency: "USD" });

      // Existing thesis for AAPL & META recorded BEFORE the 2026-06-19 change.
      fx.setNow("2026-06-15T10:00:00.000Z");
      fx.service.applyDraft(
        {
          instrument: "AAPL",
          status: "holding",
          reviewBy: "2026-12-01",
          falsifiers: ["毛利率低于 40%"],
          buyThesis: "生态壁垒强",
          assumptions: "服务收入增长",
          sellCriteria: "估值过高",
        },
        { expectedBaseRevision: 0, summary: "新建" },
      );
      fx.service.applyDraft(
        {
          instrument: "META",
          status: "holding",
          reviewBy: "2026-12-01",
          falsifiers: [],
          buyThesis: "广告效率回升",
          assumptions: "",
          sellCriteria: "",
        },
        { expectedBaseRevision: 0, summary: "新建" },
      );

      // Snapshot 1: 2026-06-16
      fx.addSnapshot("2026-06-16", "2026-06-16T08:00:00.000Z", [
        { inst: aapl, qty: "100", price: "200" },
        { inst: msft, qty: "50", price: "400" },
        { inst: meta, qty: "30", price: "500" },
        { inst: tsla, qty: "100", price: "200" },
        { inst: cash, qty: "50000", price: "1" },
        { inst: mmf, qty: "400", price: "100" },
      ]);

      // Snapshot 2: 2026-06-19
      // - AAPL: +40% (100 -> 140), thesis older than change => should prompt "increased"
      // - MSFT: +50% (50 -> 75), thesis updated AFTER snapshot => should NOT prompt
      // - NVDA: brand new holding without thesis => should prompt "new_holding"
      // - META: closed (30 -> 0), thesis still "holding" and older => should prompt "closed"
      // - TSLA: +5% (100 -> 105), no thesis => should prompt "unrecorded"
      // - USD cash & SGOV money market fund => excluded
      fx.addSnapshot("2026-06-19", "2026-06-19T08:00:00.000Z", [
        { inst: aapl, qty: "140", price: "200" },
        { inst: msft, qty: "75", price: "400" },
        { inst: nvda, qty: "200", price: "120" },
        { inst: tsla, qty: "105", price: "200" },
        { inst: cash, qty: "60000", price: "1" },
        { inst: mmf, qty: "500", price: "100" },
      ]);

      // Update MSFT thesis AFTER the 2026-06-19 change so it must not be flagged.
      fx.setNow("2026-06-19T12:00:00.000Z");
      fx.service.applyDraft(
        {
          instrument: "MSFT",
          status: "holding",
          reviewBy: "2026-12-19",
          falsifiers: ["云增速低于 15%"],
          buyThesis: "企业软件与云业务持续扩张",
          assumptions: "",
          sellCriteria: "",
        },
        { expectedBaseRevision: 0, summary: "加仓后更新" },
      );

      const res = listHoldingChanges(fx.readerCtx());
      const bySymbol = new Map(res.changes.map((c) => [c.instrument, c]));

      expect(bySymbol.has("USD")).toBe(false);
      expect(bySymbol.has("SGOV")).toBe(false);
      expect(bySymbol.has("MSFT")).toBe(false);

      expect(bySymbol.get("AAPL")?.kind).toBe("increased");
      expect(bySymbol.get("AAPL")?.summary).toContain("40%");
      expect(bySymbol.get("NVDA")?.kind).toBe("new_holding");
      expect(bySymbol.get("META")?.kind).toBe("closed");
      expect(bySymbol.get("TSLA")?.kind).toBe("unrecorded");

      // Also included in notes.list result and sorted by value descending.
      const list = listNotes(fx.readerCtx(), { query: "", status: null, includeArchived: false });
      expect(list.changes.map((c) => c.instrument)).toEqual(["AAPL", "NVDA", "TSLA", "META"]);
    } finally {
      fx.ledger.close();
    }
  });

  it("已记录拆股或小幅变动(<20%)且已有笔记时不误报", async () => {
    const fx = await createLedgerFixture({ now: "2026-06-20T08:00:00.000Z" });
    try {
      const aapl = fx.addInstrument({ symbol: "AAPL", name: "苹果", instrumentClass: "equity", currency: "USD" });
      const goog = fx.addInstrument({ symbol: "GOOG", name: "谷歌", instrumentClass: "equity", currency: "USD" });
      fx.setNow("2026-06-15T08:00:00.000Z");
      for (const sym of ["AAPL", "GOOG"]) {
        fx.service.applyDraft(
          {
            instrument: sym,
            status: "holding",
            reviewBy: "2026-12-01",
            falsifiers: [],
            buyThesis: "核心资产",
            assumptions: "",
            sellCriteria: "",
          },
          { expectedBaseRevision: 0, summary: "新建" },
        );
      }
      fx.addSnapshot("2026-06-16", "2026-06-16T08:00:00.000Z", [
        { inst: aapl, qty: "100", price: "200" },
        { inst: goog, qty: "100", price: "180" },
      ]);
      fx.ledger.repo.insertCorporateAction({
        instrumentId: aapl.id,
        effectiveDate: "2026-06-17",
        kind: "split",
        ratioNum: mustDec("2"),
        ratioDen: mustDec("1"),
        connectorId: 2,
        recordedAt: instantFromDate(new Date("2026-06-17T08:00:00.000Z")),
      });
      // AAPL 2:1 split -> 200 shares (not a real trade); GOOG +10% (<20% threshold)
      fx.addSnapshot("2026-06-18", "2026-06-18T08:00:00.000Z", [
        { inst: aapl, qty: "200", price: "100" },
        { inst: goog, qty: "110", price: "180" },
      ]);

      const res = listHoldingChanges(fx.readerCtx());
      expect(res.changes).toHaveLength(0);
    } finally {
      fx.ledger.close();
    }
  });
});

describe("对话提炼新建与修改持仓逻辑（V6 确认才落盘）", () => {
  it("新建与修改均在确认前不落盘，确认后写入新版本并保留历史，支持归档与恢复", async () => {
    const fx = await createLedgerFixture({ mode: "demo", now: "2026-06-20T08:00:00.000Z" });
    try {
      fx.addInstrument({ symbol: "NVDA", name: "英伟达", instrumentClass: "equity", currency: "USD" });

      // 1. Guidance-only message produces no draft and writes nothing.
      const guide = await fx.service.converse({
        instrument: "NVDA",
        message: "帮我一步步梳理一下买入逻辑",
        history: [],
        changeHint: null,
        sourceContext: null,
      });
      expect(guide.isDemo).toBe(true);
      expect(guide.sourceLabel).toContain("演示模式");
      expect(guide.draft).toBeNull();
      expect(guide.hasChanges).toBe(false);
      expect(getNote(fx.readerCtx(), { instrument: "NVDA", archived: false, revision: null }).found).toBe(false);

      // 2. Natural-language thesis creation produces a preview draft, STILL not persisted before applyDraft.
      const createdPreview = await fx.service.converse({
        instrument: "NVDA",
        message: "我看好它的算力护城河和现金流，打算长期拿着，但如果营收增速掉到 10% 以下就考虑减仓，半年后复看",
        history: [{ role: "assistant", text: guide.reply }],
        changeHint: "新持仓，还没有记录买入逻辑",
        sourceContext: null,
      });
      expect(createdPreview.mode).toBe("create");
      expect(createdPreview.hasChanges).toBe(true);
      const createdDraft = createdPreview.draft;
      expect(createdDraft).not.toBeNull();
      if (!createdDraft) throw new Error("expected draft");
      expect(createdDraft.reviewBy).toBe("2026-12-20");
      expect(createdDraft.buyThesis).toContain("算力护城河");
      expect(createdDraft.sellCriteria).toContain("营收增速");
      // V6: strictly not persisted before confirmation!
      expect(getNote(fx.readerCtx(), { instrument: "NVDA", archived: false, revision: null }).found).toBe(false);

      // 3. User confirms -> saved as rev 1.
      const saved1 = fx.service.applyDraft(createdDraft, {
        expectedBaseRevision: createdPreview.baseRevision,
        summary: createdPreview.draftSummary,
      });
      expect(saved1.revision).toBe(1);
      expect(getNote(fx.readerCtx(), { instrument: "NVDA", archived: false, revision: null }).found).toBe(true);

      // 4. Conversational edit on existing note -> returns preview diff without persisting.
      const editPreview = await fx.service.converse({
        instrument: "NVDA",
        message: "把证伪条件改成毛利率低于 40%，状态改为观察中",
        history: [],
        changeHint: null,
        sourceContext: null,
      });
      expect(editPreview.mode).toBe("update");
      expect(editPreview.hasChanges).toBe(true);
      const editDraft = editPreview.draft;
      if (!editDraft) throw new Error("expected edit draft");
      expect(editDraft.status).toBe("watching");
      expect(editDraft.falsifiers).toEqual(["毛利率低于 40%"]);
      expect(editPreview.added).toBeGreaterThan(0);
      expect(editPreview.previewLines.some((l) => l.op === "add")).toBe(true);
      // Still revision 1 on disk before confirmation!
      expect(getNote(fx.readerCtx(), { instrument: "NVDA", archived: false, revision: null }).latestRevision).toBe(1);

      // Stale revision is rejected.
      expect(() =>
        fx.service.applyDraft(editDraft, {
          expectedBaseRevision: 0,
          summary: editPreview.draftSummary,
        }),
      ).toThrow();

      // Confirm update -> saved as rev 2 with rev 1 preserved in history.
      const saved2 = fx.service.applyDraft(editDraft, {
        expectedBaseRevision: editPreview.baseRevision,
        summary: editPreview.draftSummary,
      });
      expect(saved2.revision).toBe(2);
      const hist = noteHistory(fx.readerCtx(), { instrument: "NVDA", archived: false });
      expect(hist.revisions.map((r) => r.revision)).toEqual([2, 1]);

      // Archive and unarchive round-trip.
      fx.service.archive("NVDA");
      expect(getNote(fx.readerCtx(), { instrument: "NVDA", archived: false, revision: null }).found).toBe(false);
      const restored = fx.service.unarchive("NVDA");
      expect(restored.revision).toBeGreaterThan(2);
      expect(getNote(fx.readerCtx(), { instrument: "NVDA", archived: false, revision: null }).found).toBe(true);
    } finally {
      fx.ledger.close();
    }
  });

  it("支持从投资顾问对话上下文（sourceContext）提炼持仓逻辑草案", async () => {
    const fx = await createLedgerFixture({ mode: "live", now: "2026-06-20T08:00:00.000Z" });
    try {
      fx.addInstrument({ symbol: "0700.HK", name: "腾讯控股", instrumentClass: "equity", currency: "HKD", market: "HK" });
      const res = await fx.service.converse({
        instrument: "0700.HK",
        message: "请根据刚才的对话提炼持仓逻辑",
        history: [],
        changeHint: null,
        sourceContext:
          "用户：腾讯现在还能拿吗？我觉得它社交壁垒很稳、回购力度大。\n助手：微信生态现金流稳健，但要注意如果游戏流水增速低于 5% 或监管风险升温，就需要重新评估。",
      });
      expect(res.mode).toBe("create");
      expect(res.hasChanges).toBe(true);
      expect(res.draft?.buyThesis).toContain("社交壁垒");
    } finally {
      fx.ledger.close();
    }
  });

  it("parseThesisConversationReply 正确解析 AI 结构化提炼与追问回复", () => {
    const parsed = parseThesisConversationReply(
      '{"reply":"我帮你把重点整理好了。","ready":true,"summary":"更新证伪条件","draft":{"status":"watching","falsifiers":["毛利率低于 40%"]}}',
    );
    expect(parsed).not.toBeNull();
    if (!parsed) throw new Error("expected parsed reply");
    expect(parsed.ready).toBe(true);
    expect(parsed.reply).toBe("我帮你把重点整理好了。");
    expect(parsed.draft?.status).toBe("watching");
    expect(parsed.draft?.falsifiers).toEqual(["毛利率低于 40%"]);

    const plain = parseThesisConversationReply("你更看重它的哪一块业务增长呢？");
    expect(plain).not.toBeNull();
    if (!plain) throw new Error("expected plain reply");
    expect(plain.ready).toBe(false);
    expect(plain.draft).toBeNull();
    expect(plain.reply).toContain("业务增长");
  });
});

describe("账本切换隔离与 expectedMode/modeEpoch 防串库", () => {
  it("expectedMode 或 modeEpoch 不匹配时拒绝写入命令", () => {
    const active = { mode: "live" as const, epoch: 3 };
    expect(checkWriteModeGuard({ expectedMode: "live", modeEpoch: 3, mode: "demo", instrument: "NVDA" }, active)).toEqual({
      instrument: "NVDA",
    });

    expect(() => checkWriteModeGuard({ expectedMode: "demo", modeEpoch: 3, instrument: "NVDA" }, active)).toThrow(
      ModeSwitchedError,
    );
    expect(() => checkWriteModeGuard({ expectedMode: "live", modeEpoch: 2, instrument: "NVDA" }, active)).toThrow(
      ModeSwitchedError,
    );
    expect(() => checkWriteModeGuard({ instrument: "NVDA" }, active)).toThrow(ModeSwitchedError);
  });

  it("notes.js 注册了账本切换草稿清理器且所有写操作走 modeEpoch 校验", () => {
    const notesJs = readFileSync(join(APP_DIR, "static", "notes.js"), "utf8");
    expect(notesJs).toContain("registerDraftWiper(wipeNoteDraft)");
    expect(notesJs).toContain("noteGuardOrRefuse()");
    expect(notesJs).toContain("notes.dismissedChanges.clear()");
    expect(notesJs).toContain("api.notes.converse(");
    expect(notesJs).toContain("api.notes.applyDraft(");
  });
});

describe("无表单回归检查与 V17 纯中文无技术术语", () => {
  it("持仓逻辑页面彻底移除手动表单，且前端脚本不使用 innerHTML", () => {
    const html = readFileSync(join(APP_DIR, "static", "index.html"), "utf8");
    for (const removedId of [
      'id="note-form"',
      'id="note-instrument"',
      'id="note-status"',
      'id="note-review-by"',
      'id="note-buy"',
      'id="note-assumptions"',
      'id="note-sell"',
      'id="note-falsifiers"',
      'id="note-save-btn"',
    ]) {
      expect(html).not.toContain(removedId);
    }
    expect(html).toContain('id="note-reader"');
    expect(html).toContain('id="note-chat"');
    expect(html).toContain('id="notes-changes"');

    const notesJs = readFileSync(join(APP_DIR, "static", "notes.js"), "utf8");
    const workbenchJs = readFileSync(join(APP_DIR, "static", "workbench.js"), "utf8");
    expect(notesJs).not.toContain("innerHTML");
    expect(workbenchJs).not.toContain("innerHTML");
  });

  it("新增与重构的持仓逻辑文案满足 V17 且不含 diff/patch/API/SQL/JSON/Markdown/frontmatter", () => {
    const extraForbidden = /\b(diff|patch|api|sql|sqlite|json|markdown|frontmatter)\b/i;
    const files = [
      join(APP_DIR, "static", "notes.js"),
      join(APP_DIR, "static", "workbench.js"),
      join(APP_DIR, "src", "notes-conversation.ts"),
    ];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const literals = Array.from(source.matchAll(/"([^"\n]*)"|`([^`]*)`/g), (m) => m[1] ?? m[2] ?? "").filter((s) =>
        /[一-鿿]/.test(s),
      );
      const cleaned = literals.join("\n").replace(/\$\{[^}]*\}/g, "");
      expect({ file, hits: findP7ForbiddenTerms(cleaned) }).toEqual({ file, hits: [] });
      expect({ file, hits: findForbiddenTechnicalTerms(cleaned) }).toEqual({ file, hits: [] });
      expect({ file, match: cleaned.match(extraForbidden)?.[0] ?? null }).toEqual({ file, match: null });
    }
  });
});
