// Pure helpers of the AI panel: no page access, so every rule here can be checked on its own.

/** How long a question may take before the panel says so, and before it is called quiet. */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
const CHAT_TIMINGS = { slowMs: 4000, quietMs: 120000 };

const CHAT_PANEL_WIDTH = Object.freeze({ initial: 359, min: 300, workspaceMin: 480, step: 24, bigStep: 96 });

/** Enter sends; Shift + Enter breaks the line; Enter that only confirms an input-method candidate does neither. */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function isChatSendKey(event) {
  return event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229;
}

/** Only a reader who is already at the end is moved along when something new arrives. */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function isChatAtEnd(box) {
  return box.scrollHeight - box.scrollTop - box.clientHeight < 40;
}

// ---------------------------------------------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------------------------------------------

const twoDigits = (n) => String(n).padStart(2, "0");

/** Local 24-hour time, or an empty text for a message saved before times were kept. */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function chatClock(value) {
  const date = new Date(value ?? Number.NaN);
  return Number.isNaN(date.getTime()) ? "" : `${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`;
}

/** The local day a message belongs to (empty when it has no time). */
function chatDay(value) {
  const date = new Date(value ?? Number.NaN);
  return Number.isNaN(date.getTime())
    ? ""
    : `${date.getFullYear()}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`;
}

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function chatDayLabel(day, now) {
  if (day === chatDay(now)) return "今天";
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === chatDay(yesterday)) return "昨天";
  const [year, month, date] = day.split("-").map(Number);
  const short = `${month}月${date}日`;
  return year === new Date(now).getFullYear() ? short : `${year}年${short}`;
}

// ---------------------------------------------------------------------------------------------------------------
// What a question is about
// ---------------------------------------------------------------------------------------------------------------

/** Follows the holding picked on the page, unless the user switched to everything. */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function chatScope(followed, everything) {
  if (!followed) return { holding: null, followed: null };
  return { holding: everything ? null : followed, followed };
}

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function chatSuggestions(holding) {
  if (!holding) return ["我一共有多少钱？", "最大的持仓是什么？", "按市场分组"];
  const second = holding.isCash ? "最大的持仓是什么？" : `评估${holding.name}的林奇分数`;
  return [`${holding.name}占我总资产多少？`, second, "我一共有多少钱？"];
}

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function chatPlaceholder(holding) {
  return holding ? `问问${holding.name}，或下指令...` : "提问或下指令...";
}

// ---------------------------------------------------------------------------------------------------------------
// Progress and the list of what was looked up
// ---------------------------------------------------------------------------------------------------------------

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function chatStageText(stage, label) {
  if (stage === "tool" && label) return `正在使用「${label}」`;
  const texts = { queued: "排队中", thinking: "正在思考", writing: "正在整理回答", verifying: "正在核对数字出处" };
  return texts[stage] ?? "处理中";
}

/** ✓ for a finished step; a refused or unfinished one says so in words, never by its mark alone. */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function toolTraceText(trace) {
  if (trace.ok) return `✓ ${trace.label}`;
  return trace.tool === "verify" ? `× ${trace.label}` : `× 未执行：${trace.label}`;
}

/** Same wording as for the assistant's answers, for an evaluation whose numbers the ledger side already checked. */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function checkedNumbersTrace(paragraphs) {
  const count = new Set(paragraphs.flat().flatMap((s) => (s.type === "fact" ? [s.factId] : []))).size;
  if (count === 0) return [];
  return [{ tool: "verify", label: `已核对 ${count} 处数字出处`, ok: true, summary: "每个账本数字都能点「出处」查看来源" }];
}

/**
 * Watches one question: `onSlow` once when it takes a moment, `onQuiet` when nothing at all has happened for a long
 * time. `touch` notes a sign of life and starts the quiet time over.
 */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function createActivityWatch({ timings, onSlow, onQuiet, later, cancel }) {
  let stopped = false;
  const guarded = (fn) => () => {
    if (!stopped) fn();
  };
  const slow = later(guarded(onSlow), timings.slowMs);
  let quiet = later(guarded(onQuiet), timings.quietMs);
  return {
    touch() {
      if (stopped) return;
      cancel(quiet);
      quiet = later(guarded(onQuiet), timings.quietMs);
    },
    stop() {
      stopped = true;
      cancel(slow);
      cancel(quiet);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Simple formatting: lists, emphasis, short code and web links
// ---------------------------------------------------------------------------------------------------------------
//
// Nothing here produces markup. A line becomes a small tree of plain values and the page builds real elements from it,
// so text can never turn into markup. Source chips, links and code are first replaced by private place marks; emphasis
// is looked for only afterwards, so two asterisks inside an address can never tear a link (or a chip) apart.

const MARK_OPEN = "";
const MARK_CLOSE = "";
const SAFE_LINK = /^https:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:[/?#][^\s]*)?$/;

/** A mark right next to a digit is left alone: hiding it would join two digits into another number. */
function touchesDigit(text, start, end) {
  return /\p{N}/u.test(text.charAt(start - 1)) || /\p{N}/u.test(text.charAt(end));
}

function readInline(text, held) {
  const nodes = [];
  const addText = (value) => {
    if (value) nodes.push({ type: "text", text: value });
  };
  const pattern = /(\d+)|\*\*((?:(?!\*\*).)+)\*\*/g;
  let from = 0;
  for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) {
    const end = hit.index + hit[0].length;
    if (hit[1] !== undefined) {
      addText(text.slice(from, hit.index));
      nodes.push(held[Number(hit[1])]);
    } else {
      const inner = hit[2];
      if (inner.trim() !== inner || touchesDigit(text, hit.index, end)) continue;
      addText(text.slice(from, hit.index));
      nodes.push({ type: "strong", children: readInline(inner, held) });
    }
    from = end;
  }
  addText(text.slice(from));
  return nodes;
}

function readLine(segments) {
  const held = [];
  const hold = (node) => `${MARK_OPEN}${held.push(node) - 1}${MARK_CLOSE}`;
  let text = "";
  for (const segment of segments) {
    text += segment.type === "text" ? segment.text.replace(/[]/g, "") : hold({ type: "segment", segment });
  }
  text = text
    .replace(/\x60([^\x60]+)\x60/g, (all, inner, at) =>
      touchesDigit(text, at, at + all.length) ? all : hold({ type: "code", children: readInline(inner, held) }),
    )
    .replace(/\[([^\][]+)\]\((https:\/\/[^\s()]+)\)/g, (all, label, href) =>
      SAFE_LINK.test(href) ? hold({ type: "link", href, text: label }) : all,
    )
    .replace(/https:\/\/[^\s<>()　-〿＀-￯一-鿿]+/g, (all) => {
      const href = all.replace(/[*.,;:!?]+$/, "");
      return SAFE_LINK.test(href) ? hold({ type: "link", href, text: href }) + all.slice(href.length) : all;
    });
  return { text, held };
}

/** A dash before a figure may be a minus sign, so it only starts a list in front of words. */
const BULLET = /^\s*(?:[-*]\s+(?![\d.+]|\p{Sc})|[•·]\s*)(?=\S)/u;
const NUMBERED = /^\s*(\d{1,2})(?:[.)]\s+|、\s*)(?=\S)/;

/** Lines of an answer as blocks: `text`, `bullets` or `numbered` (with the numbers exactly as written). */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function readRichText(lines) {
  const blocks = [];
  for (const segments of lines) {
    const { text, held } = readLine(segments);
    if (text.trim() === "") {
      blocks.push(null);
      continue;
    }
    const numbered = NUMBERED.exec(text);
    const mark = numbered ?? BULLET.exec(text);
    const kind = numbered ? "numbered" : mark ? "bullets" : "text";
    const children = readInline(mark ? text.slice(mark[0].length) : text, held);
    if (kind === "text") {
      blocks.push({ kind, children });
      continue;
    }
    const item = numbered ? { number: Number(numbered[1]), children } : { children };
    const last = blocks.at(-1);
    if (last?.kind === kind) last.items.push(item);
    else blocks.push({ kind, items: [item] });
  }
  return blocks.filter(Boolean);
}

// ---------------------------------------------------------------------------------------------------------------
// Panel width
// ---------------------------------------------------------------------------------------------------------------

/** Widest the panel may be while the page in the middle keeps its room (`free` = window minus the left column). */
function maxPanelWidth(free) {
  return Math.max(CHAT_PANEL_WIDTH.min, Math.floor(free) - CHAT_PANEL_WIDTH.workspaceMin - 1);
}

function clampPanelWidth(width, free) {
  return Math.min(maxPanelWidth(free), Math.max(CHAT_PANEL_WIDTH.min, Math.round(width)));
}

/** The remembered width; anything that is not a sensible number counts as never set. */
// biome-ignore lint/correctness/noUnusedVariables: used by chat-panel.js
function rememberedPanelWidth(stored) {
  const width = typeof stored === "string" && /^\d{3,4}$/.test(stored) ? Number(stored) : 0;
  return width >= CHAT_PANEL_WIDTH.min ? width : CHAT_PANEL_WIDTH.initial;
}

/** The divider moves with the arrow keys (left = wider panel); null for any other key. */
// biome-ignore lint/correctness/noUnusedVariables: used by chat-panel.js
function panelWidthAfterKey(event, width, free) {
  const step = event.shiftKey ? CHAT_PANEL_WIDTH.bigStep : CHAT_PANEL_WIDTH.step;
  const next = { ArrowLeft: width + step, ArrowRight: width - step, Home: maxPanelWidth(free), End: CHAT_PANEL_WIDTH.min }[
    event.key
  ];
  return next === undefined ? null : clampPanelWidth(next, free);
}

// ---------------------------------------------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------------------------------------------

const MAX_PICTURE_BYTES = 20 * 1024 * 1024;

/** Why a picture cannot be taken, or null. `head` = its first bytes (its name and claimed type prove nothing). */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function pictureProblem(file, head) {
  if (!/\.(png|jpe?g)$/i.test(file.name) && !/^image\/(png|jpeg)$/.test(file.type)) return "只能导入 PNG 或 JPG 格式的截图";
  if (file.size === 0) return "这张图片是空的";
  if (file.size > MAX_PICTURE_BYTES) return "单张截图不能超过 20MB";
  const starts = (magic) => magic.every((byte, i) => head[i] === byte);
  const real = starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || starts([0xff, 0xd8, 0xff]);
  return real ? null : "这个文件不是真正的 PNG 或 JPG 图片";
}

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function pictureSize(bytes) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
