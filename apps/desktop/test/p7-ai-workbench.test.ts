import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatHostHandlers, createChatReaderHandlers } from "../src/chat-service.js";
import { assertSafeDataLayout, ledgerLayout, readStructuredFileInside, writeStructuredFileInside } from "../src/data-layout.js";
import type { LedgerMode } from "../src/desktop-protocol.js";
import { checkWriteModeGuard, ModeSwitchedError } from "../src/mode-guard.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const staticSource = (name: string) => readFileSync(join(import.meta.dirname, "..", "static", name), "utf8");

type ViewKey = "tab" | "date" | "groupBy" | "displayCurrency";
type ViewRoute = { type: "view"; key: ViewKey; value: string; label: string };
type Route =
  | ViewRoute
  | { type: "refuse"; message: string }
  | { type: "action"; command: string; target?: string; time?: string }
  | { type: "lynch"; target: string }
  | { type: "undo" | "ask" };
const { routeWorkbenchPrompt: route, applyWorkbenchView: apply } = runInNewContext(
  `${staticSource("workbench-routing.js")}\n({ routeWorkbenchPrompt, applyWorkbenchView });`,
) as {
  routeWorkbenchPrompt(prompt: string): Route;
  applyWorkbenchView(
    view: ViewRoute,
    adapter: { read(key: ViewKey): string; write(key: ViewKey, value: string): Promise<boolean> },
  ): Promise<{ status: "applied"; undo(): Promise<boolean> } | { status: "failed" | "unchanged" }>;
};

describe("AI workbench conversation storage", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "chaosland-ai-test-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps independent durable histories; the reader never creates or modifies a file", () => {
    const reader = createChatReaderHandlers(root);
    const host = createChatHostHandlers(root, vi.fn());
    expect(reader["chat.list"]({ mode: "live" }).threads).toEqual([]);
    expect(reader["chat.list"]({ mode: "demo" }).threads).toEqual([]);
    expect(readdirSync(root)).toEqual([]);

    const formal = host["chat.create"]({ mode: "live" }).thread;
    host["chat.append"]({
      mode: "live",
      threadId: formal.id,
      question: "正式账本里的问题",
      reply: { kind: "text", text: "正式回答" },
    });
    const demo = host["chat.append"]({
      mode: "demo",
      threadId: null,
      question: "演示账本里的问题",
      reply: { kind: "text", text: "演示回答" },
    }).thread;
    const files = readdirSync(root).sort();
    expect(files).toEqual(["chat-threads.json", "demo-chat-threads.json"]);
    const before = files.map((name) => readFileSync(join(root, name), "utf8"));
    const restarted = createChatReaderHandlers(root);
    expect(restarted["chat.list"]({ mode: "live" }).threads.map((t) => t.id)).toEqual([formal.id]);
    expect(restarted["chat.get"]({ mode: "demo", threadId: demo.id }).thread.turns).toMatchObject([
      { question: "演示账本里的问题" },
    ]);
    expect(() => restarted["chat.get"]({ mode: "live", threadId: demo.id })).toThrow("找不到这段对话");
    expect(() => host["chat.delete"]({ mode: "demo", threadId: formal.id })).toThrow("找不到这段对话");
    expect(files.map((name) => readFileSync(join(root, name), "utf8"))).toEqual(before);
    host["chat.delete"]({ mode: "demo", threadId: demo.id });
    expect(restarted["chat.list"]({ mode: "demo" }).threads).toEqual([]);
    expect(readFileSync(ledgerLayout(root, "live").chatFile, "utf8")).toBe(before[0]);
  });

  it.each(["symlink", "hard link", "FIFO"] as const)("refuses a %s even if planted after launch", (kind) => {
    const formal = ledgerLayout(root, "live").chatFile;
    const demo = ledgerLayout(root, "demo").chatFile;
    const host = createChatHostHandlers(root, vi.fn());
    const reader = createChatReaderHandlers(root);
    host["chat.create"]({ mode: "live" });
    const original = readFileSync(formal, "utf8");
    assertSafeDataLayout(root);
    if (kind === "symlink") symlinkSync(formal, demo);
    else if (kind === "hard link") linkSync(formal, demo);
    else execFileSync("mkfifo", [demo]);
    expect(() => assertSafeDataLayout(root)).toThrow();
    expect(() => reader["chat.list"]({ mode: "demo" })).toThrow("无法安全读写");
    expect(() => host["chat.create"]({ mode: "demo" })).toThrow("无法安全读写");
    expect(readFileSync(formal, "utf8")).toBe(original);
  });

  it("rejects literal parent traversal and refuses to overwrite corrupt history", () => {
    const path = `${root}/../${root.split("/").at(-1)}/chat-threads.json`;
    expect(() => writeStructuredFileInside(root, path, {})).toThrow("位置不正确");
    expect(() =>
      readStructuredFileInside(root, path, false, (v): v is boolean => typeof v === "boolean", {
        strict: true,
        maxBytes: 1024,
      }),
    ).toThrow("位置不正确");
    const file = ledgerLayout(root, "live").chatFile;
    writeFileSync(file, "{破损", { mode: 0o600 });
    const host = createChatHostHandlers(root, vi.fn());
    expect(() => host["chat.create"]({ mode: "live" })).toThrow("无法安全读写");
    expect(readFileSync(file, "utf8")).toBe("{破损");
  });

  it("writes no card or effect before the decision and rejects stale, replayed and unsupported approvals", async () => {
    const execute = vi.fn().mockResolvedValue({ status: "ok", summary: "已同步本机账本" });
    const host = createChatHostHandlers(root, execute);
    const reader = createChatReaderHandlers(root);
    let active: { mode: LedgerMode; epoch: number } = { mode: "live", epoch: 2 };
    const send = async (payload: Record<string, unknown>) => {
      const params = checkWriteModeGuard(payload, active);
      return host["chat.updateAction"]({ ...params, mode: active.mode });
    };
    const question = "立即同步一次";
    expect(route(question)).toEqual({ type: "action", command: "sync.trigger" });
    const card = {
      threadId: null,
      actionId: "action-1",
      command: "sync.trigger",
      question,
      args: {},
      detail: "只读取已连接的来源并更新本机账本。",
      expectedMode: "live",
      modeEpoch: 2,
    };
    expect(reader["chat.list"]({ mode: "live" }).threads).toEqual([]);
    expect(existsSync(ledgerLayout(root, "live").chatFile)).toBe(false);
    expect(execute).not.toHaveBeenCalled();

    active = { mode: "demo", epoch: 4 };
    await expect(send({ ...card, decision: "confirm" })).rejects.toBeInstanceOf(ModeSwitchedError);
    active = { mode: "live", epoch: 5 };
    await expect(send({ ...card, decision: "confirm" })).rejects.toBeInstanceOf(ModeSwitchedError);
    await expect(send({ ...card, modeEpoch: 5, decision: "confirm", command: "trade.buy" })).rejects.toThrow("操作不正确");
    expect(readdirSync(root)).toEqual([]);
    expect(execute).not.toHaveBeenCalled();

    const cancelled = await send({ ...card, modeEpoch: 5, actionId: "action-2", decision: "cancel" });
    expect(cancelled.thread.turns).toMatchObject([{ reply: { action: { status: "cancelled" } } }]);
    expect(execute).not.toHaveBeenCalled();
    const confirmed = await send({ ...card, modeEpoch: 5, threadId: cancelled.thread.id, decision: "confirm", mode: "demo" });
    expect(confirmed.thread.turns.at(-1)).toMatchObject({ reply: { action: { status: "confirmed" } } });
    expect(execute).toHaveBeenCalledExactlyOnceWith("sync.trigger", { mode: "live" }, undefined);
    await expect(send({ ...card, modeEpoch: 5, decision: "confirm" })).rejects.toThrow("已处理");
    host["chat.delete"]({ mode: "live", threadId: cancelled.thread.id });
    await expect(send({ ...card, modeEpoch: 5, threadId: null, decision: "confirm" })).rejects.toThrow("已处理");
    expect(reader["chat.list"]({ mode: "demo" }).threads).toEqual([]);
    execute.mockRejectedValueOnce(new Error("not shown"));
    const failed = await send({ ...card, modeEpoch: 5, actionId: "action-3", decision: "confirm" });
    expect(reader["chat.get"]({ mode: "live", threadId: failed.thread.id }).thread.turns.at(-1)).toMatchObject({
      reply: { action: { status: "failed" } },
    });
  });
});

describe("AI workbench routing and appearance", () => {
  it.each([
    ["按市场分组", "groupBy", "market"],
    ["请按账户分组", "groupBy", "account"],
    ["按资产类别分组", "groupBy", "assetClass"],
    ["按标的合并", "groupBy", "instrument"],
    ["换成人民币", "displayCurrency", "CNY"],
    ["换成港元", "displayCurrency", "HKD"],
    ["切到 2026-06-17", "date", "2026-06-17"],
    ["打开截图导入", "tab", "screenshot"],
    ["打开持仓逻辑", "tab", "notes"],
    ["打开投资顾问", "tab", "advisor"],
    ["打开同步与来源", "tab", "sync"],
    ["打开设置", "tab", "settings"],
  ])("routes %s to the right view field", (prompt, key, value) => {
    expect(route(prompt)).toMatchObject({ type: "view", key, value });
  });

  it("undoes only its own change, leaving unrelated view state alone", async () => {
    const input = route("按市场分组");
    if (input.type !== "view") throw new Error("expected view route");
    const state = { tab: "portfolio", date: "2026-06-18", groupBy: "instrument", displayCurrency: "USD" };
    const adapter = {
      read: (key: ViewKey) => state[key],
      write: async (key: ViewKey, value: string) => {
        state[key] = value;
        return true;
      },
    };
    const changed = await apply(input, adapter);
    if (changed.status !== "applied") throw new Error("expected applied view");
    expect(state.groupBy).toBe("market");
    state.displayCurrency = "HKD";
    expect(route("把刚才那个换回来").type).toBe("undo");
    expect(await changed.undo()).toBe(true);
    expect(state).toMatchObject({ groupBy: "instrument", displayCurrency: "HKD" });
    const changedAgain = await apply(input, adapter);
    if (changedAgain.status !== "applied") throw new Error("expected applied view");
    state.groupBy = "account";
    expect(await changedAgain.undo()).toBe(false);
    expect(state.groupBy).toBe("account");
  });

  it("previews allow-listed writes, but never offers a trading action", () => {
    expect(route("帮我立刻同步一次")).toEqual({ type: "action", command: "sync.trigger" });
    expect(route("马上同步一下")).toEqual({ type: "action", command: "sync.trigger" });
    expect(route("评估苹果的林奇分数")).toEqual({ type: "lynch", target: "苹果" });
    expect(route("帮我给苹果建一个每天 09:00 的林奇定时评估")).toMatchObject({
      type: "action",
      command: "advisor.tasks.add",
      target: "苹果",
      time: "09:00",
    });
    expect(route("帮我保存刚才的林奇报告")).toEqual({ type: "action", command: "advisor.saveLynch" });
    expect(route("帮我给苹果起草一条持仓逻辑建议")).toMatchObject({ type: "action", command: "notes.suggest", target: "苹果" });
    for (const prompt of [
      "帮我买入苹果",
      "卖出腾讯",
      "帮我把苹果卖掉",
      "给我下单",
      "立即同步一次，然后买入苹果",
      "替我调仓",
      "我想买点苹果",
      "把苹果卖了",
      "帮我把AAPL全部卖了",
      "苹果全部卖出",
      "建仓英伟达",
      "开仓英伟达",
      "做空苹果",
      "short AAPL",
      "下个单买苹果",
      "帮我挂一个苹果的止损",
      "把苹果的仓位降到5%",
    ]) {
      expect(route(prompt)).toMatchObject({ type: "refuse", message: expect.stringContaining("仅用于研究和记账") });
    }
    expect(route("买入苹果的理由是什么")).toEqual({ type: "ask" });
    expect(route("苹果的持仓市值是多少？")).toEqual({ type: "ask" });
  });

  it("syncs the settings theme control, handles missing DOM safely before load, and restores an explicit preference after reload", () => {
    const store = new Map<string, string>();
    function start(withControl = true) {
      const match = {
        matches: true,
        change: () => {},
        addEventListener: (_event: string, fn: () => void) => {
          match.change = fn;
        },
      };
      const control = {
        value: "system",
        change: () => {},
        addEventListener: (_event: string, fn: () => void) => {
          control.change = fn;
        },
      };
      let loaded = false;
      const dataset: Record<string, string> = {};
      runInNewContext(staticSource("theme.js"), {
        matchMedia: () => match,
        localStorage: {
          getItem: (key: string) => store.get(key),
          setItem: (key: string, value: string) => store.set(key, value),
        },
        window: { chaosland: { macTitleBar: true } },
        document: {
          documentElement: { dataset },
          getElementById: (id: string) => (loaded && withControl && id === "settings-theme" ? control : null),
          addEventListener: (_event: string, fn: () => void) => {
            loaded = true;
            fn();
          },
        },
      });
      return { match, control, dataset };
    }
    const first = start();
    expect(first.dataset.theme).toBe("dark");
    expect(first.control.value).toBe("system");
    first.control.value = "light";
    first.control.change();
    expect(first.dataset.theme).toBe("light");
    const reloaded = start();
    expect(reloaded.dataset.theme).toBe("light");
    expect(reloaded.control.value).toBe("light");
    expect(start(false).dataset.theme).toBe("light");
    first.control.value = "system";
    first.control.change();
    expect(first.dataset.theme).toBe("dark");
    first.match.matches = false;
    first.match.change();
    expect(first.control.value).toBe("system");
    expect(first.dataset.theme).toBe("light");
    const refused = route("下单买入苹果");
    if (refused.type !== "refuse") throw new Error("expected trade refusal");
    expect(findP7ForbiddenTerms(refused.message)).toEqual([]);
  });

  it("keeps sidebar footer minimal and hosts appearance and ledger mode controls in settings", () => {
    const html = staticSource("index.html");
    const footerStart = html.indexOf('<footer class="sidebar-footer">');
    const footerEnd = html.indexOf("</footer>", footerStart);
    const footer = html.slice(footerStart, footerEnd);
    expect(footer).toContain('id="tab-settings"');
    expect(footer).toContain('id="sidebar-sync"');
    expect(footer).not.toContain("sidebar-theme");
    expect(footer).not.toContain("ledger-current");
    expect(footer).not.toContain("ledger-mode-toggle-btn");
    expect(footer).not.toContain("sidebar-footer-row");

    const settingsStart = html.indexOf('id="page-settings"');
    const settingsEnd = html.indexOf("</main>", settingsStart);
    const settings = html.slice(settingsStart, settingsEnd);
    expect(settings).toContain('id="settings-theme"');
    expect(settings).toContain('id="ledger-current"');
    expect(settings).toContain('id="ledger-mode-toggle-btn"');
    expect(staticSource("index.css")).not.toContain(".sidebar-footer-row");
  });
});
