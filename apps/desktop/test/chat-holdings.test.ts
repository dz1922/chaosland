import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { type Instant, instantFromDate } from "@chaosland/kernel";
import { type OpenedLedgerWriter, openLedgerWriter } from "@chaosland/ledger";
import type { B2PageTranscription } from "@chaosland/screenshot";
import { afterEach, describe, expect, it } from "vitest";
import { AssistantBridge, transcriptionFromReply, transcriptionMatchesText } from "../src/ai-bridge.js";
import { ledgerLayout } from "../src/data-layout.js";
import type { LedgerMode } from "../src/desktop-protocol.js";
import { createHostFeatureHandlers, type HostModeServices } from "../src/feature-handlers.js";
import {
  ASSISTANT_OUTER_MARGIN_MS,
  ASSISTANT_TURN_BUDGET_MS,
  FEATURE_CHANNELS,
  hostTimeout,
  MAX_CHAT_QUESTION_LENGTH,
} from "../src/feature-protocol.js";
import { parseFreeformHoldingsText } from "../src/holdings-text-parser.js";
import { checkWriteModeGuard } from "../src/mode-guard.js";
import { type DraftViewResult, ScreenshotHostService, type TextReader } from "../src/screenshot-service.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const APP_DIR = join(import.meta.dirname, "..");
const staticSource = (name: string) => readFileSync(join(APP_DIR, "static", name), "utf8");
const AT = "2026-12-17T08:30:00.000Z" as Instant;
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-chat-holdings-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------------------------------------------
// Built-in rules
// ---------------------------------------------------------------------------------------------------------------

/** One line per row: market, name, currency, then every figure as written（`?` marks one the user has to settle）. */
function read(text: string) {
  const parsed = parseFreeformHoldingsText(text, AT);
  return {
    account: parsed.accountHint,
    rows: parsed.transcription.positions.map((p) => {
      const figure = (f: "qty" | "price" | "marketValue") => {
        const c = p.fields[f];
        return c ? [`${f}=${c.raw ?? ""}${c.legible ? "" : "?"}`] : [];
      };
      return [
        p.market,
        p.nameShown ?? "?",
        p.currency ?? "?",
        ...figure("qty"),
        ...figure("price"),
        ...figure("marketValue"),
      ].join(" ");
    }),
  };
}

describe("holdings text rules", () => {
  it("reads plain sentences, with the account they name", () => {
    expect(read("平安证券：贵州茅台 200 股 现价 1500，腾讯控股 300 股 市值 120000 港元")).toEqual({
      account: "平安证券",
      rows: ["CN 贵州茅台 CNY qty=200 price=1500", "HK 腾讯控股 HKD qty=300 marketValue=120000 港元"],
    });
    expect(read("帮我录富途持仓：AAPL 50股 现价220美元，NVDA 20股 市值2800美元")).toEqual({
      account: "富途",
      rows: ["US AAPL USD qty=50 price=220美元", "US NVDA USD qty=20 marketValue=2800美元"],
    });
    expect(read("我有 100 股苹果，300 股腾讯")).toEqual({ account: null, rows: ["US 苹果 USD qty=100", "HK 腾讯 HKD qty=300"] });
    expect(read("再加一条：苹果 50 股 现价 220 美元")).toEqual({ account: null, rows: ["US 苹果 USD qty=50 price=220 美元"] });
    expect(read("0.5 BTC，沪深300ETF 1000份 现价 4.1").rows).toEqual([
      "CRYPTO BTC USD qty=0.5",
      "CN 沪深300ETF CNY qty=1000 price=4.1",
    ]);
  });

  it("reads pasted tables with and without a head line, whatever separates the columns", () => {
    const expected = [
      "CN 贵州茅台 CNY qty=200 price=1500 marketValue=300000",
      "HK 腾讯控股 HKD qty=300 price=400 marketValue=120,000",
    ];
    expect(
      read("名称\t数量\t现价\t市值\n贵州茅台\t200\t1500\t300000\n腾讯控股\t300\t400\t120,000\n合计\t\t\t420000").rows,
    ).toEqual(expected);
    expect(read('名称,数量,现价,市值\n贵州茅台,200,1500,300000\n腾讯控股,300,400,"120,000"').rows).toEqual(expected);
    expect(
      read(
        "| 名称 | 数量 | 现价 | 市值 |\n|---|---|---|---|\n| 贵州茅台 | 200 | 1500 | 300000 |\n| 腾讯控股 | 300 | 400 | 120,000 |",
      ).rows,
    ).toEqual(expected);
    expect(read("名称      数量   现价   市值\n贵州茅台  200    1500   300000\n腾讯控股  300    400    120,000").rows).toEqual(
      expected,
    );
    expect(read("贵州茅台\t200\t1500\t300000\n腾讯控股\t300\t400\t120,000").rows).toEqual(expected);
    // The currency in a column title counts for its rows; a code keeps its own column.
    const coded = parseFreeformHoldingsText(
      "证券代码\t证券名称\t持仓数量\t市值(港元)\n00700\t腾讯控股\t300\t120000",
      AT,
    ).transcription;
    expect(coded.positions[0]).toMatchObject({ market: "HK", nameShown: "腾讯控股", currency: "HKD" });
    expect(coded.positions[0]?.fields.otherCols?.[0]).toMatchObject({ label: "代码", cell: { raw: "00700" } });
  });

  it("reads lists line by line", () => {
    expect(read("- AAPL 100股 22000美元\n1. 贵州茅台 200股 300000元").rows).toEqual([
      "US AAPL USD qty=100 marketValue=22000美元",
      "CN 贵州茅台 CNY qty=200 marketValue=300000元",
    ]);
    // Amounts that do not say what they are get told to the user.
    expect(parseFreeformHoldingsText("- AAPL 100股 22000美元", AT).assumedMarketValues).toBe(1);
  });

  it("never guesses: missing stays missing, unclear stays to be settled", () => {
    expect(read("AAPL,100,220").rows).toEqual(["US AAPL USD qty=100 marketValue=220?"]);
    expect(read("贵州茅台 200 1500 200000").rows).toEqual(["CN 贵州茅台 CNY qty=200 marketValue=1500 / 200000?"]);
    expect(read("茅台两百多股").rows).toEqual(["CN 茅台 CNY qty=两百多股?"]);
    expect(read("招商银行 3手 现价40").rows).toEqual(["CN 招商银行 CNY qty=3手? price=40"]);
    // Listed in two places, or an amount in 「元」 for a Hong Kong holding: the user says which.
    expect(read("中国平安 500股 市值 25000").rows).toEqual(["OTHER 中国平安 ? qty=500 marketValue=25000"]);
    expect(read("腾讯 300股 市值12万元").rows).toEqual(["HK 腾讯 ? qty=300 marketValue=12万元"]);
    expect(read("苹果，腾讯 300股").rows).toEqual(["US 苹果 USD qty=?", "HK 腾讯 HKD qty=300"]);
    // Columns that do not line up are never shifted into each other.
    expect(read("名称,数量,市值\n贵州茅台,200,300,000").rows).toEqual(["OTHER 贵州茅台 ? qty=? marketValue=?"]);
  });

  it("finds nothing in questions, chatter, trades and unusable input", () => {
    for (const text of [
      "苹果怎么样？",
      "今天茅台涨了 3%，明天 10 点开会，我有 3 个问题",
      "第 3 季度报告 200 页，2025 年 10 月营收 300 亿",
      "卖出 100 股苹果",
      "/Users/someone/持仓.csv",
      "",
      "\n\t ,,, ||| \n",
      "你好",
    ]) {
      expect(read(text).rows, text).toEqual([]);
    }
    expect(parseFreeformHoldingsText("苹果 10 股，卖出 100 股微软", AT).unreadParts).toBe(1);
    // Long junk stays quick.
    const started = Date.now();
    for (const junk of ["1,".repeat(2000), "一".repeat(4000), "的有是".repeat(1300), "a ".repeat(2000), "1 ".repeat(2000)])
      parseFreeformHoldingsText(junk, AT);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("carries the fingerprint of the exact text and nothing it worked out itself", () => {
    const text = "苹果 50 股 市值 11000 美元";
    const { source, positions } = parseFreeformHoldingsText(text, AT).transcription;
    expect(source).toMatchObject({ kind: "text", fileSha256: sha(text), extractedAt: AT });
    expect(positions[0]?.fields.price).toBeUndefined();
    expect(positions[0]?.fields.qty?.parsed).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// What a message in the AI panel is
// ---------------------------------------------------------------------------------------------------------------

type Follow = { kind: "account"; label: string } | { kind: "rows" } | { kind: "correction" } | null;
const rules = runInNewContext(
  `${staticSource("workbench-routing.js")}\n${staticSource("chat-holdings.js")}
  ({ detectChatHoldingsUpload, detectChatDraftFollowUp, chatAccountHint, chatHoldingsIntent, readyDraftRows });`,
) as {
  detectChatHoldingsUpload(text: string): boolean;
  detectChatDraftFollowUp(text: string, names?: string[]): Follow;
  chatAccountHint(text: string, labels?: string[]): string | null;
  chatHoldingsIntent(
    text: string,
    draftOpen: boolean,
    names: string[],
    existingLabels?: string[],
  ): { kind: string; label?: string } | null;
  readyDraftRows(view: object): { lineNo: number }[];
};

describe("AI panel: telling holdings from questions", () => {
  it("takes holdings told or pasted", () => {
    for (const text of [
      "平安证券：贵州茅台 200 股 现价 1500，腾讯控股 300 股 市值 120000 港元",
      "帮我录富途持仓：AAPL 50股 现价220美元",
      "我有 100 股苹果，300 股腾讯",
      "- AAPL 100股 22000美元",
      "腾讯 300 股",
      "名称\t数量\t现价\t市值\n贵州茅台\t200\t1500\t300000",
      // Columns named after a purchase price or a share of the portfolio are neither a trade nor a question.
      "名称,数量,买入均价,占比\n贵州茅台,200,1200,30%",
      "贵州茅台\t200\t1500\t300000\n五粮液\t100\t150\t15000",
    ]) {
      expect(rules.detectChatHoldingsUpload(text), text).toBe(true);
      expect(rules.chatHoldingsIntent(text, false, []), text).toEqual({ kind: "start" });
    }
  });

  it("leaves questions, trades and commands alone", () => {
    for (const text of [
      "我有几股腾讯",
      "我的 100 股苹果现在值多少钱",
      "持有 300 股腾讯怎么样",
      "分析一下我持有的 200 股茅台",
      "评估 AAPL 50 股的风险",
      "茅台 200 股占比高吗？",
      "总结今天的涨跌",
      "如果我有 100 股苹果，跌 10% 会亏 2200 美元",
      "持有 100 股以上才有分红",
      "提醒我苹果到 200 美元",
      "买入 100 股苹果",
      "卖出 300 股腾讯",
      "加仓 200 股茅台",
      "把腾讯数量改为 300 股",
      "换成人民币",
      "打开持仓逻辑",
      "",
    ]) {
      expect(rules.detectChatHoldingsUpload(text), text).toBe(false);
      expect(rules.chatHoldingsIntent(text, false, []), text).toBeNull();
    }
    expect(rules.detectChatHoldingsUpload("名称\t数量\t市值\n贵州茅台\t200\t300000\n帮我分析一下")).toBe(false);
  });

  it("knows what a message means for the open draft", () => {
    const follow = (text: string) => rules.chatHoldingsIntent(text, true, ["腾讯控股", "贵州茅台"], ["招行"]);
    for (const text of ["腾讯其实是 300 股", "把茅台现价改为 1500", "腾讯控股是 300 股", "茅台的市值应该是 30万"]) {
      expect(follow(text), text).toEqual({ kind: "correction" });
    }
    expect(follow("改到平安证券账户")).toEqual({ kind: "account", label: "平安证券" });
    expect(follow("放到招行")).toEqual({ kind: "account", label: "招行" });
    expect(follow("把这些记到富途账户里")).toEqual({ kind: "account", label: "富途" });
    for (const text of ["再加一条：苹果 50 股 现价 220 美元", "还有 300 股美团", "名称\t数量\t市值\n五粮液\t100\t15000"]) {
      expect(follow(text), text).toEqual({ kind: "rows" });
    }
    for (const text of [
      "换成人民币",
      "切换到投资顾问",
      "按账户分组",
      "腾讯现价是多少？",
      "腾讯值得拿吗",
      "卖出 100 股腾讯",
      "谢谢",
    ]) {
      expect(follow(text), text).toBeNull();
    }
    expect(rules.detectChatDraftFollowUp("阿里是 100 股", ["腾讯控股"])).not.toEqual({ kind: "correction" });
  });

  it("finds the account a message names, and never takes a holding for one", () => {
    expect(rules.chatAccountHint("平安证券：贵州茅台 200 股")).toBe("平安证券");
    expect(rules.chatAccountHint("这是我富途的持仓截图")).toBe("富途");
    expect(rules.chatAccountHint("招行账户的截图")).toBe("招行");
    expect(rules.chatAccountHint("中信证券持仓：苹果 50 股")).toBe("中信证券");
    expect(rules.chatAccountHint("东方财富里有 100 股茅台")).toBe("东方财富");
    expect(rules.chatAccountHint("更新一下我的长期账本", ["长期账本"])).toBe("长期账本");
    for (const text of ["中信证券 200 股", "东方财富 100 股 现价 20", "我有 100 股苹果", "帮我录一下", ""]) {
      expect(rules.chatAccountHint(text), text).toBeNull();
    }
  });

  it("offers only clear rows with a confirmed code to 「确认所有已就绪行」", () => {
    const cell = { field: "qty", needsReview: false };
    const row = {
      status: "pending",
      confirmedSymbol: "AAPL",
      hardErrors: 0,
      nameReview: false,
      currency: "USD",
      findings: [],
      cells: [cell],
    };
    const rows = [
      row,
      { ...row, confirmedSymbol: null },
      { ...row, hardErrors: 1 },
      { ...row, findings: [{ waivable: true, accepted: false }] },
      { ...row, cells: [{ ...cell, needsReview: true }] },
      { ...row, nameReview: true },
      { ...row, currency: null },
      { ...row, status: "confirmed" },
    ].map((r, i) => ({ ...r, lineNo: i + 1 }));
    expect(rules.readyDraftRows({ rows }).map((r) => r.lineNo)).toEqual([1]);
  });

  it("speaks plainly: no technical words on the card", () => {
    const quoted = /"([^"\n]*[\u4e00-\u9fa5][^"\n]*)"|`([^`\n]*[\u4e00-\u9fa5][^`\n]*)`/g;
    const words = staticSource("chat-holdings.js")
      .split("\n")
      .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))
      .flatMap((line) => [...line.matchAll(quoted)].map((m) => (m[1] ?? m[2] ?? "").replace(/\$\{[^}]*\}/g, "")))
      .join("\n");
    expect(words).toContain("确认写入账本");
    expect(findP7ForbiddenTerms(words)).toEqual([]);
    expect(words).not.toMatch(/CSV|OCR|B2|draftId/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Service, commands and the local assistant
// ---------------------------------------------------------------------------------------------------------------

async function ledger(mode: LedgerMode, dataDir = tempDir()) {
  const layout = ledgerLayout(dataDir, mode);
  const writer: OpenedLedgerWriter = await openLedgerWriter(layout.dbPath);
  cleanups.push(() => writer.close());
  mkdirSync(layout.screenshotsDir, { recursive: true, mode: 0o700 });
  const shot = new ScreenshotHostService({ mode, db: writer.db, repo: writer.repo, screenshotsDir: layout.screenshotsDir });
  const count = (table: "capture" | "account") =>
    Number((writer.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c);
  return { layout, writer, shot, count };
}

const reply = (positions: object[], extra: object = {}) => JSON.stringify({ broker: null, account: null, positions, ...extra });
const aiRow = { market: "US", name: "苹果", currency: "USD", qty: "50", price: null, marketValue: "11000", legible: true };

describe("holdings text in a draft", () => {
  it("defers manual account creation until commit, reuses manual accounts by name, and never matches synced ones", async () => {
    const { shot, writer, count } = await ledger("live");
    const at = instantFromDate(new Date());
    const synced = writer.repo.insertAccount({
      source: { kind: "connector", connectorId: 1, externalKey: "k1" },
      label: "Futu",
      createdAt: at,
    });
    const first = shot.createDraft({ newAccountLabel: "Futu" });
    expect(first.accountId).toBeNull();
    expect(first.accountIsNew).toBe(true);
    expect(first.sameNameAsSyncedAccount).toBe(true);
    // Zero orphan account created on draft creation!
    expect(count("account")).toBe(1);
    const again = shot.createDraft({ newAccountLabel: "  fUTU " });
    expect(again.accountId).toBeNull();
    expect(again.draftId).not.toBe(first.draftId);
    expect(count("account")).toBe(1);
    expect(() => shot.createDraft({ accountId: synced.id })).toThrow(/自动同步/);

    // Moving an open draft to another new name still creates ZERO accounts until commit.
    const other = shot.setAccount(first.draftId, { newAccountLabel: "另一个账户" });
    expect(other.accountLabel).toBe("另一个账户");
    expect(other.accountIsNew).toBe(true);
    expect(other.sameNameAsSyncedAccount).toBe(false);
    expect(count("account")).toBe(1);
    expect(() => shot.setAccount(first.draftId, { accountId: synced.id })).toThrow(/自动同步/);
    expect(() => shot.setAccount(first.draftId, { accountId: 999 })).toThrow(/找不到这个账户/);
    expect(() => shot.setAccount(first.draftId, {})).toThrow(/请选择手动账户/);

    // Discarding leaves ZERO orphan accounts in SQLite (V1: no never-captured gap!).
    shot.discard(first.draftId);
    shot.discard(again.draftId);
    expect(() => shot.setAccount(first.draftId, { newAccountLabel: "不该出现" })).toThrow(/已入账或已放弃/);
    expect(count("account")).toBe(1);

    // Committing atomically creates the manual account once; later drafts reuse it and expose existingHoldingsCount.
    const liveDraft = shot.createDraft({ newAccountLabel: "手动账户A" });
    await shot.addText(liveDraft.draftId, "AAPL 50股 现价220美元");
    shot.confirmInstrumentByCode(liveDraft.draftId, 1, "AAPL");
    shot.confirmRow(liveDraft.draftId, 1, []);
    expect(count("account")).toBe(1);
    const committed = shot.commit(liveDraft.draftId);
    expect(committed.accountLabel).toBe("手动账户A");
    expect(count("account")).toBe(2);

    const secondDraft = shot.createDraft({ newAccountLabel: "  手动账户a " });
    expect(secondDraft.accountId).not.toBeNull();
    expect(secondDraft.accountIsNew).toBe(false);
    expect(secondDraft.existingHoldingsCount).toBe(1);
    expect(count("account")).toBe(2);
    shot.discard(secondDraft.draftId);
  });

  it("adds told holdings as rows to check, suggests the account, and writes only on commit", async () => {
    const { shot, count } = await ledger("live");
    const draft = shot.createDraft({ newAccountLabel: "手动持仓" });
    const text = "示例证券：AAPL 50股 现价220美元，中国平安 100股 市值 5000元";
    let view = await shot.addText(draft.draftId, text);
    expect(view.pages[0]).toMatchObject({ kind: "text", rowCount: 2, imageId: null });
    // Only suggested: the target account is the user's choice.
    expect(view.accountLabel).toBe("手动持仓");
    expect(view.suggestedAccountLabel).toBe("示例证券");
    expect(view.rows[0]?.candidates.map((c) => c.symbol)).toContain("AAPL");
    expect(view.rows.every((r) => r.confirmedSymbol === null && r.status !== "confirmed")).toBe(true);
    expect(view.canCommit).toBe(false);
    expect(() => shot.commit(draft.draftId)).toThrow();
    expect(() => shot.confirmRow(draft.draftId, 2, ["currency_unrecognized"])).toThrow(/待确认/);
    await expect(shot.addText(draft.draftId, text)).rejects.toThrow(/已经加过了/);
    await expect(shot.addText(draft.draftId, "你好，今天天气不错")).rejects.toThrow(/没有从这段文字里找到持仓/);
    await expect(shot.addText(draft.draftId, "富途：苹果 1股\n老虎：微软 1股")).rejects.toThrow(/好几个账户.*分开发送/);
    expect(shot.view(draft.draftId).rows).toHaveLength(2);

    expect(shot.setAccount(draft.draftId, { newAccountLabel: "示例证券" }).suggestedAccountLabel).toBeNull();
    shot.confirmInstrumentByCode(draft.draftId, 1, "AAPL");
    shot.confirmInstrumentByCode(draft.draftId, 2, "601318");
    view = shot.editCell(draft.draftId, 2, "currency", view.rows[1]?.currencyText ?? null, "CNY");
    for (const row of view.rows) {
      view = shot.confirmRow(
        draft.draftId,
        row.lineNo,
        row.findings.filter((f) => f.waivable).map((f) => f.checkId),
      );
    }
    expect(view.canCommit).toBe(true);
    expect(count("capture")).toBe(0);
    expect(shot.commit(draft.draftId)).toMatchObject({ lineCount: 2, accountLabel: "示例证券" });
    expect(count("capture")).toBe(1);
  });

  it("uses the assistant only in the formal ledger, and the built-in rules whenever its reply is unusable", async () => {
    const live = await ledger("live");
    const text = "苹果 50 股 市值 11000 美元";
    const reader = (answer: (input: { sha256: string; at: Instant }) => B2PageTranscription | null): TextReader => ({
      label: "本机 AI 助手",
      transcribe: async (input) => answer(input) as B2PageTranscription,
    });
    const good = reader((i) => transcriptionFromReply(reply([aiRow], { broker: "示例证券" }), { ...i, kind: "text" }));
    const draft = () => live.shot.createDraft({ newAccountLabel: "手动持仓" }).draftId;
    const read = await live.shot.addText(draft(), text, good);
    expect(read.notice).toContain("已由本机 AI 助手识别");
    expect(read.suggestedAccountLabel).toBe("示例证券");
    expect(read.accountLabel).toBe("手动持仓");

    for (const bad of [
      reader(() => null),
      reader((i) => transcriptionFromReply(reply([aiRow]), { ...i, sha256: "0".repeat(64), kind: "text" })),
      reader((i) => transcriptionFromReply(reply([aiRow]), i)),
      reader(() => {
        throw new Error("assistant crashed");
      }),
    ]) {
      const view = await live.shot.addText(draft(), text, bad);
      expect(view.notice).toContain("已改按文字直接整理");
      expect(view.rows).toHaveLength(1);
      expect(view.canCommit).toBe(false);
    }
    // Text and pictures of one draft never clash over the account they name.
    const mixed = draft();
    await live.shot.addText(mixed, text, good);
    await expect(live.shot.addText(mixed, "老虎：微软 3 股")).resolves.toMatchObject({ suggestedAccountLabel: "老虎" });

    const demo = await ledger("demo");
    let asked = false;
    const view = await demo.shot.addText(
      demo.shot.createDraft({ newAccountLabel: "演示" }).draftId,
      text,
      reader(() => {
        asked = true;
        return null;
      }),
    );
    expect(asked).toBe(false);
    expect(view.rows).toHaveLength(1);
  });

  it("checks both new commands strictly and keeps the two ledgers apart", async () => {
    const dataDir = tempDir();
    const live = await ledger("live", dataDir);
    const demo = await ledger("demo", dataDir);
    const services = (mode: LedgerMode, assistant: unknown = null) =>
      ({ mode, screenshot: (mode === "live" ? live : demo).shot, assistant }) as unknown as HostModeServices;
    const handlers = (assistant?: unknown) =>
      createHostFeatureHandlers({
        getServices: async (mode) => services(mode, mode === "live" ? assistant : null),
        onSourcesChanged: () => {},
        stubProviders: assistant === undefined,
        timeZone: "Asia/Shanghai",
        detect: async () => [
          { provider: "claude", statusCode: "logged_in", statusLabel: "已登录" as never, executable: "claude" },
        ],
      });
    const host = handlers();
    const call = async (cmd: string, params: Record<string, unknown>) => (await host[cmd]?.(params)) as DraftViewResult;
    const { draftId } = await call("screenshot.create", { mode: "live", newAccountLabel: "手动持仓" });
    const text = "苹果 50 股 市值 11000 美元";

    expect((await call("screenshot.text", { mode: "live", draftId, text })).rows).toHaveLength(1);
    expect((await call("screenshot.setAccount", { mode: "live", draftId, newAccountLabel: "招行" })).accountLabel).toBe("招行");
    await expect(call("screenshot.text", { mode: "demo", draftId, text })).rejects.toThrow(/找不到这份草稿/);
    await expect(call("screenshot.setAccount", { mode: "demo", draftId, newAccountLabel: "招行" })).rejects.toThrow(
      /找不到这份草稿/,
    );
    expect(demo.count("account")).toBe(0);

    await expect(call("screenshot.text", { mode: "live", draftId, text, path: "/tmp/x" })).rejects.toThrow(/不支持的参数/);
    await expect(call("screenshot.text", { mode: "live", draftId, text: "  " })).rejects.toThrow(/不能为空/);
    await expect(call("screenshot.text", { mode: "live", draftId, text: 5 })).rejects.toThrow(/格式不正确/);
    await expect(
      call("screenshot.text", { mode: "live", draftId, text: "股".repeat(MAX_CHAT_QUESTION_LENGTH + 1) }),
    ).rejects.toThrow(/太长/);
    await expect(call("screenshot.text", { mode: "live", draftId: "../x", text })).rejects.toThrow(/草稿编号/);
    await expect(call("screenshot.setAccount", { mode: "live", draftId, accountId: "1" })).rejects.toThrow();
    await expect(call("screenshot.setAccount", { mode: "live", draftId, accountId: 1, newAccountLabel: "x" })).rejects.toThrow(
      /只选一个/,
    );
    await expect(call("screenshot.setAccount", { mode: "live", draftId, filePath: "/x" })).rejects.toThrow(/不支持的参数/);

    // Window side: both are ledger writes that need the ledger pair, and the window outwaits the assistant.
    for (const cmd of ["screenshot.text", "screenshot.setAccount"]) {
      expect(FEATURE_CHANNELS[`feature:host:${cmd}`]).toMatchObject({ target: "host", cmd, timeoutMs: hostTimeout(cmd) });
      expect(FEATURE_CHANNELS[`feature:reader:${cmd}`]).toBeUndefined();
    }
    expect(hostTimeout("screenshot.text")).toBe(ASSISTANT_TURN_BUDGET_MS.transcribeText + ASSISTANT_OUTER_MARGIN_MS);
    expect(() => checkWriteModeGuard({ draftId, text }, { mode: "live", epoch: 1 })).toThrow();
    expect(() =>
      checkWriteModeGuard({ draftId, text, expectedMode: "demo", modeEpoch: 1 }, { mode: "live", epoch: 2 }),
    ).toThrow();
    const preload = readFileSync(join(APP_DIR, "src", "preload.cts"), "utf8");
    expect(preload).toContain('addText: host("screenshot.text")');
    expect(preload).toContain('setAccount: host("screenshot.setAccount")');

    // A ready assistant is asked for the formal ledger.
    const seen: string[] = [];
    const ready = handlers({
      available: () => true,
      transcribeText: async (input: { text: string; sha256: string; at: Instant }) => {
        seen.push(input.text);
        return transcriptionFromReply(reply([aiRow]), { ...input, kind: "text" });
      },
    });
    const next = live.shot.createDraft({ newAccountLabel: "招行" }).draftId;
    const read = (await ready["screenshot.text"]?.({ mode: "live", draftId: next, text })) as DraftViewResult;
    expect(seen).toEqual([text]);
    expect(read.notice).toContain("本机 AI 助手");
  });

  it("refuses an assistant reply that is not strictly a copy of the text", () => {
    const text = "苹果 50 股 市值 11,000 美元，成本 1.5 万";
    const input = { sha256: sha(text), at: AT, kind: "text" as const };
    const parsed = transcriptionFromReply(reply([{ ...aiRow, code: "AAPL" }]), input);
    expect(parsed?.source).toMatchObject({ kind: "text", fileSha256: sha(text), promptVersion: "assistant-text-1" });
    expect(parsed?.positions[0]?.fields.qty?.parsed).toBeNull();
    expect(transcriptionFromReply(reply([]), input)).toBeNull();
    expect(transcriptionFromReply(reply([{ ...aiRow, legible: undefined }]), input)).toBeNull();
    expect(transcriptionFromReply(reply([{ ...aiRow, market: "MARS" }]), input)).toBeNull();
    expect(transcriptionFromReply(reply([{ ...aiRow, qty: { v: 1 } }]), input)).toBeNull();
    // Unambiguous currency words are parsed cleanly; vague or lot-based phrasing stays illegible for manual review.
    const worded = [{ ...aiRow, marketValue: "11,000 美元" }];
    const vague = [{ ...aiRow, marketValue: "约 11,000 美元", qty: "3手" }];
    expect(transcriptionFromReply(reply(worded), input)?.positions[0]?.fields.marketValue?.legible).toBe(true);
    expect(transcriptionFromReply(reply(worded), { sha256: sha(text), at: AT })?.positions[0]?.fields.marketValue?.legible).toBe(
      true,
    );
    expect(transcriptionFromReply(reply(vague), { sha256: sha(text), at: AT })?.positions[0]?.fields.marketValue?.legible).toBe(
      false,
    );
    expect(transcriptionFromReply(reply(vague), { sha256: sha(text), at: AT })?.positions[0]?.fields.qty?.legible).toBe(false);

    const matches = (row: object) => {
      const t = transcriptionFromReply(reply([{ ...aiRow, ...row }]), input);
      return t !== null && transcriptionMatchesText(t, text);
    };
    expect(matches({})).toBe(true);
    expect(matches({ price: "1.5万" })).toBe(true);
    expect(matches({ price: "220" })).toBe(false); // worked out
    expect(matches({ qty: "5" })).toBe(false); // part of another figure
    expect(matches({ price: "1.5" })).toBe(false); // lost its unit
    expect(matches({ name: "微软" })).toBe(false);
    expect(matches({ code: "AAPL" })).toBe(false); // not in the text
    expect(matches({ qty: "-50" })).toBe(false); // negative figure rejected
    expect(matches({ name: "苹" })).toBe(false); // single-char CJK fragment rejected

    // Multi-line cross-row mixing, fabricated currency/market, and duplicate rows are all refused.
    const twoLines = "腾讯 100 股 现价 400 港元\n苹果 50 股 现价 200 美元";
    const twoInput = { sha256: sha(twoLines), at: AT, kind: "text" as const };
    const checkTwo = (rows: object[]) => {
      const t = transcriptionFromReply(reply(rows), twoInput);
      return t !== null && transcriptionMatchesText(t, twoLines);
    };
    expect(
      checkTwo([
        { market: "HK", name: "腾讯", currency: "HKD", qty: "100", price: "400", marketValue: null, legible: true },
        { market: "US", name: "苹果", currency: "USD", qty: "50", price: "200", marketValue: null, legible: true },
      ]),
    ).toBe(true);
    // Cross-row price swap (苹果's 200 美元 placed onto 腾讯)
    expect(
      checkTwo([
        { market: "HK", name: "腾讯", currency: "HKD", qty: "100", price: "200 美元", marketValue: null, legible: true },
      ]),
    ).toBe(false);
    // Fabricated CRYPTO market on a stock
    expect(
      checkTwo([{ market: "CRYPTO", name: "腾讯", currency: "HKD", qty: "100", price: "400", marketValue: null, legible: true }]),
    ).toBe(false);
    // Duplicate identical rows
    expect(
      checkTwo([
        { market: "HK", name: "腾讯", currency: "HKD", qty: "100", price: "400", marketValue: null, legible: true },
        { market: "HK", name: "腾讯", currency: "HKD", qty: "100", price: "400", marketValue: null, legible: true },
      ]),
    ).toBe(false);
  });

  it("resists ReDoS, handles full-width thousands separators & negative figures, and never hijacks casual phrases", () => {
    // M1: 2000 spaces after label must finish in milliseconds (not catastrophic backtracking).
    const t0 = performance.now();
    const redos = parseFreeformHoldingsText(`腾讯 100 股 现价${" ".repeat(2000)}x`, AT);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(redos.transcription.positions).toHaveLength(1);

    // Full-width thousands separator 「１，０００ 股」 stays 1,000 instead of splitting into 000.
    const fullwidth = parseFreeformHoldingsText("腾讯 １，０００ 股 现价 400 港元", AT);
    expect(fullwidth.transcription.positions[0]?.fields.qty?.raw).toBe("1,000");

    // Negative quantity is flagged as illegible instead of silently parsed as +100.
    const neg = parseFreeformHoldingsText("腾讯 -100 股 现价 400 港元", AT);
    expect(neg.transcription.positions[0]?.fields.qty?.legible).toBe(false);

    // M5: everyday phrases with 放到/记到/存到/算到 never hijack as account moves; opinions don't open drafts.
    for (const casual of ["放到明天再说", "记到我的小本本里", "把它存到备忘里", "算到长期投资"]) {
      expect(rules.chatHoldingsIntent(casual, true, ["腾讯"], ["手动持仓"])).toBeNull();
    }
    expect(rules.chatHoldingsIntent("改到平安证券账户", true, ["腾讯"], ["手动持仓"])).toEqual({
      kind: "account",
      label: "平安证券",
    });
    expect(rules.chatHoldingsIntent("改到招行", true, ["腾讯"], ["招行"])).toEqual({ kind: "account", label: "招行" });
    expect(rules.chatHoldingsIntent("我持有 100 股特斯拉，我觉得很好", false, [])).toBeNull();
    expect(rules.chatHoldingsIntent("我在富途持有 100 股特斯拉，今天涨了好多", false, [])).toBeNull();

    // Major 5: 「账户」 in an unrelated trailing clause must NOT hijack movedAccount.
    expect(rules.chatHoldingsIntent("它们改成美元，账户不变", true, ["腾讯"], ["手动持仓"])).toEqual({
      kind: "correction",
    });
    expect(rules.chatHoldingsIntent("把持仓放到明天再说，账户先不管", true, ["腾讯"], ["手动持仓"])).toBeNull();
    expect(rules.chatHoldingsIntent("把目标账户改成平安证券", true, ["腾讯"], ["手动持仓"])).toEqual({
      kind: "account",
      label: "平安证券",
    });

    // Major 1: Tab-delimited tables with spaces in English names must preserve tabs and parse cleanly.
    const tabTable = parseFreeformHoldingsText("名称\t代码\t数量\t现价\nApple Inc\tAAPL\t100\t200", AT);
    expect(tabTable.transcription.positions).toHaveLength(1);
    expect(tabTable.transcription.positions[0]?.nameShown).toBe("Apple Inc");
    expect(tabTable.transcription.positions[0]?.fields.qty?.raw).toBe("100");
    expect(tabTable.transcription.positions[0]?.fields.price?.raw).toBe("200");

    // Major 2: >240-char unbroken parts must increment unreadParts instead of dropping silently.
    const longLine = `腾讯 300 股\n${"说明文字".repeat(70)}苹果 100 股`;
    const withLong = parseFreeformHoldingsText(longLine, AT);
    expect(withLong.transcription.positions).toHaveLength(1);
    expect(withLong.unreadParts).toBeGreaterThanOrEqual(1);

    // Major 3 & 4: same-line multi-clause cross-swap, fabricated market/currency, currency bleed,
    // negative laundering, and qty/price swap must ALL be rejected; truthful English comma lists pass.
    const check = (source: string, rows: object[]) => {
      const t = transcriptionFromReply(reply(rows), { sha256: sha(source), at: AT, kind: "text" as const });
      return t !== null && transcriptionMatchesText(t, source);
    };

    // Cross-clause swap on the same line
    expect(
      check("苹果 100 股，腾讯 300 股", [
        { market: "US", name: "苹果", currency: "USD", qty: "300", price: null, marketValue: null, legible: true },
        { market: "HK", name: "腾讯", currency: "HKD", qty: "100", price: null, marketValue: null, legible: true },
      ]),
    ).toBe(false);
    // Truthful English comma-separated holdings on one line
    expect(
      check("AAPL 100 shares, TSLA 50 shares", [
        { market: "US", name: "AAPL", currency: "USD", qty: "100", price: null, marketValue: null, legible: true },
        { market: "US", name: "TSLA", currency: "USD", qty: "50", price: null, marketValue: null, legible: true },
      ]),
    ).toBe(true);
    // Fabricated market/currency on HK stock
    expect(
      check("腾讯控股 100 股", [
        { market: "US", name: "腾讯控股", currency: "USD", qty: "100", price: null, marketValue: null, legible: true },
      ]),
    ).toBe(false);
    // Currency bleed from another line
    expect(
      check("苹果 100 股 美元\n腾讯控股 100 股", [
        { market: "US", name: "苹果", currency: "USD", qty: "100", price: null, marketValue: null, legible: true },
        { market: "HK", name: "腾讯控股", currency: "USD", qty: "100", price: null, marketValue: null, legible: true },
      ]),
    ).toBe(false);
    // Laundering negative quantity `-100` into `100`
    expect(
      check("腾讯控股 -100 股", [
        { market: "HK", name: "腾讯控股", currency: "HKD", qty: "100", price: null, marketValue: null, legible: true },
      ]),
    ).toBe(false);
    // Qty/price swap on one holding
    expect(
      check("苹果 100 股，现价 200 美元", [
        { market: "US", name: "苹果", currency: "USD", qty: "200", price: "100", marketValue: null, legible: true },
      ]),
    ).toBe(false);
  });

  it("reads text in a locked turn without any tool, even when the assistant cannot read pictures", async () => {
    const live = await ledger("live");
    const work = tempDir();
    const toolSets: (readonly string[])[] = [];
    const bridgeFor = (scenario: string, answer: string, promptTimeoutMs?: number) => {
      const bridge = new AssistantBridge({
        mode: "live",
        ledgerPath: live.layout.dbPath,
        workDir: work,
        timeZone: "Asia/Shanghai",
        displayCurrency: () => "USD" as never,
        sourceEnv: { PATH: "/usr/bin:/bin", HOME: work },
        locateAdapter: () => ({
          adapterEntryPath: join(APP_DIR, "test", "stub-acp-adapter.mjs"),
          bundledNodePath: process.execPath,
        }),
        launchOverride: (config) => {
          toolSets.push(config.allowedMcpTools);
          expect(config.args).not.toContain("--hide-claude-auth");
          return { ...config, args: [...config.args, "--scenario", scenario, "--log", join(work, "log"), "--reply", answer] };
        },
        ...(promptTimeoutMs ? { promptTimeoutMs } : {}),
      });
      cleanups.push(() => bridge.close());
      return bridge;
    };
    const text = "苹果 50 股 市值 11000 美元";
    const input = { text, sha256: sha(text), at: AT };
    const read = await bridgeFor("no-image", reply([aiRow])).transcribeText(input);
    expect(read.source).toMatchObject({ kind: "text", fileSha256: input.sha256 });
    expect(read.positions).toHaveLength(1);
    expect(toolSets).toEqual([[]]);
    expect(existsSync(join(work, "log"))).toBe(true);
    await expect(bridgeFor("ok", "好的，已经记下了").transcribeText(input)).rejects.toThrow(/not a transcription/);
    await expect(bridgeFor("ok", reply([{ ...aiRow, price: "220" }])).transcribeText(input)).rejects.toThrow(/does not match/);
    await expect(bridgeFor("refusal", reply([aiRow])).transcribeText(input)).rejects.toThrow(/did not end normally/);
    await expect(bridgeFor("hang", "", 1_200).transcribeText(input)).rejects.toThrow();
  }, 20_000);
});
