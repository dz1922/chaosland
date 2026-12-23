// Builds the message cards of the AI panel. Everything is made of real elements and plain text, never of markup.

function chatButton(className, label, onClick, disabled = false) {
  const node = create("button", className, label);
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", onClick);
  return node;
}

/** One message: who, when, and an empty body to fill. */
function chatCard(role, time) {
  const card = create("article", `ai-card ai-card-${role}`);
  const head = create("header", "ai-card-head");
  head.append(create("span", "ai-card-role", role === "user" ? "你" : "AI 助手"));
  const clock = chatClock(time);
  if (clock) head.append(create("time", "ai-card-time tabular", clock));
  const body = create("div", "ai-card-body");
  card.append(head, body);
  return { card, body };
}

// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function questionCard(question, time) {
  const { card, body } = chatCard("user", time);
  body.classList.add("ai-question");
  body.textContent = question;
  return card;
}

/** Splits saved text at its line breaks, so every line can become its own paragraph or list item. */
function linesOf(paragraphs) {
  return paragraphs.flatMap((segments) => {
    const lines = [[]];
    for (const segment of segments) {
      if (segment.type !== "text") {
        lines.at(-1).push(segment);
        continue;
      }
      for (const [i, text] of segment.text.split("\n").entries()) {
        if (i > 0) lines.push([]);
        if (text) lines.at(-1).push({ type: "text", text });
      }
    }
    return lines;
  });
}

function appendInline(parent, nodes, factDetails) {
  for (const node of nodes) {
    if (node.type === "text") parent.append(document.createTextNode(node.text));
    else if (node.type === "segment") renderSegments(parent, [node.segment], factDetails);
    else if (node.type === "link") {
      const link = create("a", "ai-link", node.text);
      link.href = node.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      parent.append(link);
    } else {
      const wrap = create(node.type === "code" ? "code" : "strong");
      appendInline(wrap, node.children, factDetails);
      parent.append(wrap);
    }
  }
}

function appendRichText(body, paragraphs, factDetails) {
  for (const block of readRichText(linesOf(paragraphs))) {
    if (block.kind === "text") {
      const p = create("p");
      appendInline(p, block.children, factDetails);
      body.append(p);
      continue;
    }
    const list = create(block.kind === "numbered" ? "ol" : "ul");
    for (const item of block.items) {
      const li = create("li");
      if (item.number !== undefined) li.value = item.number;
      appendInline(li, item.children, factDetails);
      list.append(li);
    }
    body.append(list);
  }
}

function traceList(traces) {
  const list = create("ul", "ai-traces");
  list.setAttribute("aria-label", "这次用到的步骤");
  for (const trace of traces) {
    const item = create("li", trace.ok ? "ai-trace" : "ai-trace is-failed", toolTraceText(trace));
    if (trace.summary) item.title = trace.summary;
    list.append(item);
  }
  return list;
}

/** Fills a card with a finished reply (text, changed view or answer; confirmation cards are built by workbench.js). */
function fillReply(card, body, reply) {
  body.classList.add("ai-reply");
  if (reply.kind === "view") {
    body.append(create("p", "ai-execution", `✓ ${reply.text}`));
    return;
  }
  if (reply.kind === "answer") appendRichText(body, reply.paragraphs, reply.factDetails);
  else appendRichText(body, [[{ type: "text", text: reply.text }]], {});
  if (reply.failed) card.classList.add("is-failed");
  if (reply.toolTraces?.length) body.append(traceList(reply.toolTraces));
  if (reply.footer) body.append(create("p", "hint-text", reply.footer));
}

/**
 * The card of a question that is still being worked on. It is built once and then only updated in place, so it never
 * replays its entrance and never flickers. Draft text shown here is unchecked: it is never saved, and the checked
 * answer replaces it.
 */
// biome-ignore lint/correctness/noUnusedVariables: used by workbench.js
function createProgressCard({ onRetry }) {
  const { card, body } = chatCard("assistant");
  card.classList.add("is-live");
  const status = create("p", "ai-waiting");
  const statusText = create("span");
  const dots = create("span", "ai-dots");
  dots.setAttribute("aria-hidden", "true");
  dots.append(create("i"), create("i"), create("i"));
  status.append(statusText, dots);
  const hint = create("p", "hint-text ai-slow-hint", "正在整理回复，请稍候…");
  const draft = create("div", "ai-draft");
  const draftText = create("p", "ai-draft-text");
  draft.append(create("p", "ai-draft-label", "整理中，即将核对数字出处"), draftText);
  const saved = create("div", "ai-unsaved");
  const problem = create("p", "ai-problem");
  const actions = create("div", "form-actions");
  const retry = chatButton("secondary-btn small-btn", "再试一次", onRetry);
  actions.append(retry);
  body.append(status, hint, draft, saved, problem, actions);
  const write = (node, text) => {
    if (node.textContent !== text) node.textContent = text;
  };
  let shownReply = null;
  return {
    card,
    update(attempt) {
      const working = attempt.phase === "working";
      card.dataset.phase = attempt.phase;
      card.classList.toggle("is-failed", attempt.phase === "failed");
      status.hidden = !working;
      write(statusText, chatStageText(attempt.stage, attempt.label));
      hint.hidden = !(working && attempt.slow);
      draft.hidden = !(working && attempt.draft) || Boolean(attempt.reply);
      write(draftText, attempt.draft ?? "");
      if (attempt.reply && attempt.phase === "failed" && shownReply !== attempt.reply) {
        shownReply = attempt.reply;
        clear(saved);
        fillReply(card, saved, attempt.reply);
      }
      saved.hidden = shownReply === null;
      problem.hidden = working;
      write(problem, attempt.problem ?? "");
      actions.hidden = working || attempt.noRetry === true;
    },
  };
}
