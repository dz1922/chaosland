import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatProgressRelay,
  createProgressReporter,
  isToolTraceList,
  LEDGER_TOOL_LABELS,
  maskDraft,
  ToolTraceLog,
  toolTracesArePlain,
  verificationTrace,
} from "../src/chat-progress.js";
import { createChatHostHandlers, createChatReaderHandlers, MAX_RECENT_REQUESTS } from "../src/chat-service.js";
import { ledgerLayout } from "../src/data-layout.js";
import { safeExternalUrl } from "../src/external-link.js";
import { MAX_CHAT_QUESTION_LENGTH } from "../src/feature-protocol.js";
import { findForbiddenTechnicalTerms } from "../src/portfolio-view.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";

const source = (name: string) => readFileSync(join(import.meta.dirname, "..", "static", name), "utf8");

// The page scripts run in a tiny stand-in page: just enough elements to build, read and press what they create.
class FakeNode {
  parent: FakeElement | null = null;
  constructor(public data = "") {}
  get textContent(): string {
    return this.data;
  }
}
class FakeElement extends FakeNode {
  children: FakeNode[] = [];
  className = "";
  hidden = false;
  disabled = false;
  title = "";
  value: number | undefined;
  href = "";
  target = "";
  rel = "";
  readonly dataset: Record<string, string> = {};
  readonly attributes: Record<string, string> = {};
  readonly listeners: Record<string, ((event: object) => void)[]> = {};
  readonly styles: Record<string, string> = {};
  readonly style = {
    setProperty: (name: string, value: string) => {
      this.styles[name] = value;
    },
  };
  clientWidth = 0;
  offsetWidth = 0;
  constructor(readonly tag: string) {
    super();
  }
  readonly classList = {
    add: (name: string) => this.classList.toggle(name, true),
    remove: (name: string) => this.classList.toggle(name, false),
    toggle: (name: string, on: boolean) => {
      const names = new Set(this.className.split(" ").filter(Boolean));
      if (on) names.add(name);
      else names.delete(name);
      this.className = [...names].join(" ");
    },
  };
  override get textContent(): string {
    return this.children.map((c) => c.textContent).join("");
  }
  override set textContent(text: string) {
    this.children = [];
    if (text) this.append(new FakeNode(text));
  }
  get firstChild(): FakeNode | undefined {
    return this.children[0];
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  appendChild(node: FakeNode) {
    this.append(node);
  }
  removeChild(node: FakeNode) {
    this.children = this.children.filter((c) => c !== node);
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  addEventListener(name: string, fn: (event: object) => void) {
    const list = this.listeners[name] ?? [];
    list.push(fn);
    this.listeners[name] = list;
  }
  fire(name: string, event: object = {}) {
    for (const fn of this.listeners[name] ?? []) fn({ preventDefault() {}, ...event });
  }
  focus() {}
  all(tag: string): FakeElement[] {
    return this.children.flatMap((c) => (c instanceof FakeElement ? [...(c.tag === tag ? [c] : []), ...c.all(tag)] : []));
  }
}

type Holding = { symbol: string; name: string; isCash?: boolean };
type Trace = { tool: string; label: string; ok: boolean; summary?: string };
type Attempt = Record<string, unknown> & { phase: string };
type Page = {
  isChatSendKey(e: object): boolean;
  isChatAtEnd(box: object): boolean;
  chatScope(followed: Holding | null, everything: boolean): { holding: Holding | null; followed: Holding | null };
  chatSuggestions(holding: Holding | null): string[];
  chatPlaceholder(holding: Holding | null): string;
  chatStageText(stage: string, label?: string): string;
  chatDayLabel(day: string, now: number): string;
  toolTraceText(trace: Trace): string;
  createActivityWatch(options: object): { touch(): void; stop(): void };
  clampPanelWidth(width: number, free: number): number;
  rememberedPanelWidth(stored: string | null): number;
  panelWidthAfterKey(e: object, width: number, free: number): number | null;
  pictureProblem(file: object, head: Uint8Array): string | null;
  fillReply(card: FakeElement, body: FakeElement, reply: object): void;
  createProgressCard(o: { onRetry(): void }): { card: FakeElement; update(attempt: Attempt): void };
};

const opened: string[] = [];
const elementGlobals = {
  document: {
    createElement: (tag: string) => new FakeElement(tag),
    createTextNode: (text: string) => new FakeNode(text),
  },
  create: (tag: string, className?: string, text?: string) => {
    const node = new FakeElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  },
  clear: (node: FakeElement) => {
    node.textContent = "";
  },
  renderSegments: (parent: FakeElement, segments: { type: string; factId: string }[]) => {
    for (const s of segments) {
      const chip = new FakeElement("button");
      chip.textContent = "出处";
      chip.addEventListener("click", () => opened.push(s.factId));
      parent.append(chip);
    }
  },
};
const page = runInNewContext(
  `${source("chat-core.js")}\n${source("chat-view.js")}\n({ isChatSendKey, isChatAtEnd, chatScope, chatSuggestions,
    chatPlaceholder, chatStageText, chatDayLabel, toolTraceText, createActivityWatch, clampPanelWidth, rememberedPanelWidth,
    panelWidthAfterKey, pictureProblem, fillReply, createProgressCard });`,
  elementGlobals,
) as Page;

const text = (value: string) => ({ type: "text", text: value });
function show(paragraphs: object[][]): FakeElement {
  const body = new FakeElement("div");
  page.fillReply(new FakeElement("article"), body, { kind: "answer", paragraphs, factDetails: {} });
  return body;
}

describe("AI panel: typing and following", () => {
  it("sends on Enter only when no input-method candidate is being confirmed", () => {
    const key = { key: "Enter", shiftKey: false, isComposing: false, keyCode: 13 };
    expect(page.isChatSendKey(key)).toBe(true);
    expect(page.isChatSendKey({ ...key, isComposing: true })).toBe(false);
    expect(page.isChatSendKey({ ...key, keyCode: 229 })).toBe(false);
    expect(page.isChatSendKey({ ...key, shiftKey: true })).toBe(false);
    expect(page.isChatSendKey({ ...key, key: "a" })).toBe(false);
    // The box and the ledger side accept the same length.
    expect(source("index.html")).toContain(`id="chat-input" rows="2" maxlength="${MAX_CHAT_QUESTION_LENGTH}"`);
  });

  it("moves along only for a reader who is within 40 pixels of the end", () => {
    const box = { scrollHeight: 1000, clientHeight: 400 };
    expect(page.isChatAtEnd({ ...box, scrollTop: 561 })).toBe(true);
    expect(page.isChatAtEnd({ ...box, scrollTop: 560 })).toBe(false);
  });

  it("says so after a moment, calls a long silence quiet, and starts over at every sign of life", () => {
    vi.useFakeTimers();
    try {
      const seen: string[] = [];
      const watch = page.createActivityWatch({
        timings: { slowMs: 4_000, quietMs: 120_000 },
        later: setTimeout,
        cancel: clearTimeout,
        onSlow: () => seen.push("slow"),
        onQuiet: () => seen.push("quiet"),
      });
      vi.advanceTimersByTime(3_999);
      expect(seen).toEqual([]);
      vi.advanceTimersByTime(100_000);
      expect(seen).toEqual(["slow"]);
      watch.touch();
      vi.advanceTimersByTime(119_999);
      expect(seen).toEqual(["slow"]);
      vi.advanceTimersByTime(1);
      expect(seen).toEqual(["slow", "quiet"]);
      watch.touch();
      watch.stop();
      vi.advanceTimersByTime(500_000);
      expect(seen).toEqual(["slow", "quiet"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AI panel: what a question is about", () => {
  const apple = { symbol: "AAPL", name: "苹果" };

  it("follows the picked holding, and everything only when asked to", () => {
    expect(page.chatScope(apple, false)).toEqual({ holding: apple, followed: apple });
    expect(page.chatScope(apple, true)).toEqual({ holding: null, followed: apple });
    expect(page.chatScope(null, true)).toEqual({ holding: null, followed: null });
    expect(page.chatPlaceholder(apple)).toContain("苹果");
    expect(page.chatPlaceholder(null)).toBe("提问或下指令...");
  });

  it("suggests three questions that fit, never a valuation of cash", () => {
    for (const holding of [null, apple, { symbol: "HKD", name: "港元现金", isCash: true }]) {
      const list = page.chatSuggestions(holding);
      expect(list).toHaveLength(3);
      expect(list).toContain("我一共有多少钱？");
      expect(list.some((s) => s.includes("林奇"))).toBe(holding === apple);
    }
  });
});

describe("AI panel: showing a reply", () => {
  it("shows markup as the text it is, and builds only a few known elements", () => {
    const body = show([[text('<img src=x onerror=alert(1)> <b>粗</b> & "引号"')]]);
    expect(body.textContent).toBe('<img src=x onerror=alert(1)> <b>粗</b> & "引号"');
    expect(body.all("img")).toHaveLength(0);
    for (const name of ["chat-core.js", "chat-view.js", "chat-files.js", "chat-holdings.js", "workbench.js"]) {
      expect(source(name)).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    }
  });

  it("keeps lists with their own numbers, and never takes a minus sign for a list mark", () => {
    const body = show([
      [text("3. 第三")],
      [text("4、第四")],
      [text("· 点")],
      [text("- 另一点")],
      [text("- 5% 是跌幅")],
      [text("-3")],
    ]);
    expect(body.all("ol")).toHaveLength(1);
    expect(
      body
        .all("ol")[0]
        ?.all("li")
        .map((li) => li.value),
    ).toEqual([3, 4]);
    expect(
      body
        .all("ul")[0]
        ?.all("li")
        .map((li) => li.textContent),
    ).toEqual(["点", "另一点"]);
    expect(body.all("p").map((p) => p.textContent)).toEqual(["- 5% 是跌幅", "-3"]);
  });

  it("puts emphasis around a source chip without breaking it", () => {
    opened.length = 0;
    const body = show([[text("**合计 100"), { type: "fact", factId: "f_1" }, text(" 美元**，另有**一半")]]);
    const strong = body.all("strong");
    expect(strong).toHaveLength(1);
    expect(strong[0]?.textContent).toBe("合计 100出处 美元");
    strong[0]?.all("button")[0]?.fire("click");
    expect(opened).toEqual(["f_1"]);
    expect(body.textContent).toContain("另有**一半");
  });

  it("never lets a hidden mark join two digits into another number", () => {
    expect(show([[text("1**2**3 和 4`5`6")]]).textContent).toBe("1**2**3 和 4`5`6");
    expect(show([[text("**12** 和 `34`")]]).textContent).toBe("12 和 34");
  });

  it("never turns web addresses in model replies into clickable links (prevents URL exfiltration)", () => {
    const body = show([
      [text("见 https://example.com/a，或 [说明](https://evil.example/?q=secret) **后面**")],
      [text("http://example.com javascript:alert(1) [坏](javascript:alert(1)) https://user:pw@example.com/")],
    ]);
    expect(body.all("a")).toHaveLength(0);
    expect(body.all("strong").map((s) => s.textContent)).toEqual(["后面"]);
    expect(body.textContent).toContain("https://example.com/a");
  });

  it("ignores place marks hidden in the text itself", () => {
    expect(show([[text("甲0乙"), { type: "fact", factId: "f_1" }]]).textContent).toBe("甲0乙出处");
  });

  it("lists what was looked up, in words as well as marks", () => {
    const traces: Trace[] = [
      { tool: "holdings_get", label: "查看持仓", ok: true, summary: "只读查询本机账本" },
      { tool: "calc", label: "精确计算", ok: false },
      { tool: "verify", label: "已核对 3 处数字出处", ok: true },
      { tool: "verify", label: "数字出处核对未通过", ok: false },
    ];
    expect(traces.map((t) => page.toolTraceText(t))).toEqual([
      "✓ 查看持仓",
      "× 未执行：精确计算",
      "✓ 已核对 3 处数字出处",
      "× 数字出处核对未通过",
    ]);
    const body = new FakeElement("div");
    page.fillReply(new FakeElement("article"), body, { kind: "text", text: "好的", toolTraces: traces });
    expect(body.all("li").map((li) => li.title)).toEqual(["只读查询本机账本", "", "", ""]);
  });

  it("updates the card of a running question in place, and offers a retry only when that is safe", () => {
    const onRetry = vi.fn();
    const { card, update } = page.createProgressCard({ onRetry });
    const attempt: Attempt = { phase: "working", stage: "tool", label: "查看持仓", draft: "", slow: false };
    update(attempt);
    const parts = card.all("p");
    const visible = () => {
      const read = (node: FakeNode): string =>
        node instanceof FakeElement ? (node.hidden ? "" : node.children.map(read).join("")) : node.textContent;
      return read(card);
    };
    expect(visible()).toContain("正在使用「查看持仓」");
    update({ ...attempt, stage: "writing", label: "", draft: "约 ···", slow: true });
    expect(visible()).toContain("整理中，即将核对数字出处约 ···");
    expect(visible()).toContain("正在整理回复，请稍候…");
    expect(card.all("p")).toEqual(parts);
    expect(visible()).not.toContain("再试一次");
    update({ ...attempt, phase: "quiet", draft: "约 ···", problem: "暂时还没有回复" });
    expect(visible()).toContain("暂时还没有回复再试一次");
    expect(visible()).not.toContain("约 ···");
    card.all("button")[0]?.fire("click");
    expect(onRetry).toHaveBeenCalledTimes(1);
    update({ ...attempt, phase: "failed", problem: "结果未确认", noRetry: true });
    expect(visible()).not.toContain("再试一次");
    expect(card.className).toContain("is-failed");
  });

  it("names every step and day in plain words", () => {
    const words = ["queued", "thinking", "writing", "verifying", ""].map((s) => page.chatStageText(s));
    words.push(...Object.values(LEDGER_TOOL_LABELS).map((l) => page.chatStageText("tool", l)));
    expect(findP7ForbiddenTerms(words.join("\n"))).toEqual([]);
    expect(findForbiddenTechnicalTerms(words.join("\n"))).toEqual([]);
    const now = new Date(2026, 5, 18, 12).getTime();
    expect(["2026-06-18", "2026-06-17", "2026-06-01", "2025-12-31"].map((d) => page.chatDayLabel(d, now))).toEqual([
      "今天",
      "昨天",
      "6月1日",
      "2025年12月31日",
    ]);
  });
});

describe("AI panel: width", () => {
  function panel(stored: string | null, { windowWidth = 1280, broken = false } = {}) {
    const parts: Record<string, FakeElement> = {};
    const el = (id: string) => {
      parts[id] ??= new FakeElement("div");
      return parts[id];
    };
    const sidebar = new FakeElement("aside");
    sidebar.offsetWidth = 244;
    el("workbench").clientWidth = windowWidth;
    const doc = new FakeElement("document");
    const win = new FakeElement("window");
    const store = new Map(stored === null ? [] : [["chaosland.ai-panel-width", stored]]);
    const touch = () => {
      if (broken) throw new Error("not available");
    };
    runInNewContext(`${source("chat-core.js")}\n${source("chat-panel.js")}`, {
      el,
      window: win,
      document: Object.assign(doc, { querySelector: () => sidebar }),
      localStorage: {
        getItem: (k: string) => {
          touch();
          return store.get(k) ?? null;
        },
        setItem: (k: string, v: string) => {
          touch();
          store.set(k, v);
        },
        removeItem: (k: string) => {
          touch();
          store.delete(k);
        },
      },
    });
    const resize = (width: number) => {
      el("workbench").clientWidth = width;
      win.fire("resize");
    };
    return {
      handle: el("ai-resizer"),
      width: () => el("workbench").styles["--ai-width"],
      saved: () => store.get("chaosland.ai-panel-width") ?? null,
      unread: el("chat-unread"),
      panel: el("ai-panel"),
      doc,
      resize,
    };
  }

  it("starts at 359, remembers a chosen width, and ignores a damaged one", () => {
    expect(panel(null).width()).toBe("359px");
    expect(panel("420").width()).toBe("420px");
    for (const bad of ["", "abc", "12", "-500", "420.5", "1e3"]) expect(page.rememberedPanelWidth(bad), bad).toBe(359);
    // Without a place to remember it, the divider still works.
    const p = panel(null, { broken: true });
    p.handle.fire("keydown", { key: "ArrowLeft" });
    expect(p.width()).toBe("383px");
  });

  it("moves with the keyboard inside its limits, and a double click resets it", () => {
    const p = panel(null);
    const press = (key: string, shiftKey = false) => p.handle.fire("keydown", { key, shiftKey });
    press("ArrowLeft");
    expect(p.width()).toBe("383px");
    press("ArrowLeft", true);
    expect(p.width()).toBe("479px");
    press("Home");
    // 1280 - 244 - 480 (page) - 1 (border)
    expect(p.width()).toBe("555px");
    expect(p.handle.attributes["aria-valuemax"]).toBe("555");
    press("End");
    expect(p.width()).toBe("300px");
    expect(p.saved()).toBe("300");
    press("x");
    expect(p.width()).toBe("300px");
    p.handle.fire("dblclick");
    expect(p.width()).toBe("359px");
    expect(p.saved()).toBeNull();
  });

  it("narrows with a smaller window for the moment, and comes back without having forgotten", () => {
    const p = panel("500");
    p.resize(1120);
    expect(p.width()).toBe("395px");
    expect(p.saved()).toBe("500");
    p.resize(1280);
    expect(p.width()).toBe("500px");
  });

  it("marks a reply that came while folded, until the panel is opened or the ledger changes", () => {
    const p = panel(null);
    p.unread.hidden = true;
    p.doc.fire("chaosland:chat-reply");
    expect(p.unread.hidden).toBe(true);
    p.panel.hidden = true;
    p.doc.fire("chaosland:chat-reply");
    expect(p.unread.hidden).toBe(false);
    p.doc.fire("chaosland:ai-collapsed", { detail: { collapsed: false } });
    expect(p.unread.hidden).toBe(true);
    p.doc.fire("chaosland:chat-reply");
    p.doc.fire("chaosland:mode-switching");
    expect(p.unread.hidden).toBe(true);
  });
});

describe("AI panel: pictures", () => {
  it("takes only real PNG and JPG pictures of a sensible size", () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);
    const file = { name: "a.png", type: "image/png", size: 100 };
    expect(page.pictureProblem(file, png)).toBeNull();
    expect(page.pictureProblem({ ...file, name: "a.JPEG", type: "" }, jpg)).toBeNull();
    expect(page.pictureProblem(file, new TextEncoder().encode("%PDF-1.7"))).toContain("不是真正的");
    expect(page.pictureProblem({ ...file, name: "a.gif", type: "image/gif" }, png)).toContain("PNG 或 JPG");
    expect(page.pictureProblem({ ...file, size: 0 }, new Uint8Array())).toContain("空的");
    expect(page.pictureProblem({ ...file, size: 20 * 1024 * 1024 + 1 }, png)).toContain("20MB");
  });
});

describe("AI panel: progress is shown, never trusted", () => {
  it("blanks every number, numeral word, list-head figure, source mark, and technical term of unchecked text in linear time", () => {
    expect(maskDraft("总市值 34,650.00 美元[fact:f_1]，占比36.9%，约**三万四千**，百分之三十六[fact:f_")).toBe(
      "总市值 ··· 美元，占比···，约···，···",
    );
    expect(maskDraft("1. 先看持仓\n20. 万美元")).toBe("··· 先看持仓\n··· ···美元");
    expect(maskDraft("总数是 １２３ 和 ٣，约三成，约十倍，壹佰贰拾叁，廿五，three hundred dollars")).toBe(
      "总数是 ··· 和 ···，约···成，约···倍，···，···，··· ··· dollars",
    );
    expect(maskDraft("正在检查 SQLite 和 MCP。")).toBe("正在检查 ··· 和 ···。");
    const started = Date.now();
    const adversarial = "[fact:".repeat(40_000);
    expect(maskDraft(adversarial).length).toBeLessThanOrEqual(2000);
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("sends few messages, and none after the end", () => {
    let now = 0;
    const seen: object[] = [];
    const reporter = createProgressReporter((p) => seen.push(p), { now: () => now });
    reporter.stage("thinking");
    reporter.stage("thinking");
    expect(seen).toEqual([{ stage: "thinking" }]);
    now = 5_000;
    reporter.stage("thinking");
    expect(seen).toHaveLength(2);
    now = 6_000;
    reporter.draft("共 100 元");
    expect(seen.at(-1)).toEqual({ stage: "writing", draft: "共 ··· 元" });
    reporter.close();
    reporter.stage("idle");
    reporter.draft("更多");
    expect(seen).toHaveLength(3);
  });

  it("passes progress on only for one attempt being waited for, in the ledger still shown, and re-masks drafts", () => {
    const relay = new ChatProgressRelay();
    const message = {
      type: "chat.progress",
      attemptId: "a-1",
      ledgerMode: "live",
      progress: { stage: "tool", label: "查看持仓" },
    };
    expect(relay.accept(message, 3)).toBeNull();
    const end = relay.begin("a-1", "live", 3);
    expect(relay.accept(message, 3)).toEqual({ attemptId: "a-1", modeEpoch: 3, stage: "tool", label: "查看持仓" });
    expect(relay.accept({ ...message, progress: { stage: "writing", draft: "raw 123 SQLite" } }, 3)).toEqual({
      attemptId: "a-1",
      modeEpoch: 3,
      stage: "writing",
      draft: "raw ··· ···",
    });
    expect(relay.accept({ ...message, ledgerMode: "demo" }, 3)).toBeNull();
    expect(relay.accept(message, 4)).toBeNull();
    expect(relay.accept({ ...message, progress: { stage: "tool", label: "holdings_get" } }, 3)).not.toHaveProperty("label");
    expect(relay.accept({ ...message, progress: { stage: "nope" } }, 3)).toBeNull();
    end();
    expect(relay.accept(message, 3)).toBeNull();
  });

  it("records ledger tools in plain words, merges repeats, and never claims an unfinished one", () => {
    const log = new ToolTraceLog();
    log.note("1", "holdings_get", null);
    log.note("1", null, true);
    log.note("2", "holdings_get", true);
    log.note("3", "calc", false);
    log.note("4", "lineage", null);
    log.note("5", "run_shell", true);
    expect(log.list()).toMatchObject([
      { label: "查看持仓", ok: true, summary: "只读查询本机账本，共 2 次" },
      { label: "精确计算", ok: false },
      { label: "核对数据来源", ok: false },
    ]);
    const all = [
      ...log.list(),
      ...verificationTrace({ passed: true, cited: 3 }),
      ...verificationTrace({ passed: false, cited: 0 }),
    ];
    expect(isToolTraceList(all)).toBe(true);
    expect(toolTracesArePlain(all)).toBe(true);
    expect(findForbiddenTechnicalTerms(all.map((t) => `${t.label} ${t.summary}`).join("\n"))).toEqual([]);
    expect(findForbiddenTechnicalTerms(Object.values(LEDGER_TOOL_LABELS).join("\n"))).toEqual([]);
    expect(verificationTrace({ passed: true, cited: 0 })).toEqual([]);
  });

  it("offers only plain public https addresses to the browser", () => {
    expect(safeExternalUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    for (const bad of [
      "http://example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://u:p@example.com",
      "https://127.0.0.1/",
      "https://localhost/admin",
      "https://192.168.1.1/",
      "https://[::1]/",
      "x",
      null,
    ]) {
      expect(safeExternalUrl(bad), String(bad)).toBeNull();
    }
    expect(safeExternalUrl(`https://example.com/${"a".repeat(3000)}`)).toBeNull();
  });
});

describe("AI panel: saving", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "chaosland-panel-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const reply = { kind: "text", text: "回答" };

  it("saves a question sent twice only once, also after a restart, and keeps the two ledgers apart", () => {
    const send = (mode: "live" | "demo", threadId: string | null, clientId: string) =>
      createChatHostHandlers(root, vi.fn())["chat.append"]({ mode, threadId, question: "问题", reply, clientId }).thread;
    const first = send("live", null, "q-1");
    expect(first.turns).toHaveLength(1);
    // The answer to the first request got lost: the window still believes there is no conversation.
    expect(send("live", null, "q-1")).toEqual(first);
    expect(send("live", first.id, "q-2").turns).toHaveLength(2);
    expect(send("demo", null, "q-1").id).not.toBe(first.id);
    const reader = createChatReaderHandlers(root);
    expect(reader["chat.list"]({ mode: "live" }).threads).toHaveLength(1);
    createChatHostHandlers(root, vi.fn())["chat.delete"]({ mode: "live", threadId: first.id });
    expect(() => send("live", null, "q-1")).toThrow("已经保存过");
  });

  it("remembers the last 500 questions and no more", () => {
    const host = createChatHostHandlers(root, vi.fn());
    let threadId: string | null = null;
    for (let i = 0; i <= MAX_RECENT_REQUESTS; i += 1) {
      threadId = host["chat.append"]({ mode: "live", threadId, question: "问", reply, clientId: `q-${i}` }).thread.id;
    }
    const saved = JSON.parse(readFileSync(ledgerLayout(root, "live").chatFile, "utf8")) as { recentRequests: { id: string }[] };
    expect(saved.recentRequests).toHaveLength(500);
    expect(saved.recentRequests[0]?.id).toBe("q-1");
  }, 60_000);

  it("keeps the list of steps with the answer, refuses technical words in it, and still reads older conversations", () => {
    const host = createChatHostHandlers(root, vi.fn());
    const append = (toolTraces: unknown) =>
      host["chat.append"]({
        mode: "live",
        threadId: null,
        question: "问",
        reply: { ...reply, toolTraces },
        askedAt: new Date().toISOString(),
      });
    const traces = [{ tool: "holdings_get", label: "查看持仓", ok: true, summary: "只读查询本机账本" }];
    const turn = append(traces).thread.turns[0];
    expect(turn?.reply).toMatchObject({ toolTraces: traces });
    expect(turn?.at).toBeTruthy();
    expect(turn?.askedAt).toBeTruthy();
    expect(() => append([{ tool: "x", label: "返回 JSON", ok: true }])).toThrow("格式不正确");
    expect(() => append([{ tool: "x", label: "查看持仓", ok: true, raw: {} }])).toThrow("格式不正确");
    expect(() => append("x")).toThrow("格式不正确");
    // A conversation saved before any of this existed.
    expect(host["chat.append"]({ mode: "live", threadId: null, question: "旧问题", reply }).thread.turns[0]?.reply).toEqual(
      reply,
    );
  });
});
