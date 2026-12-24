// 持仓逻辑 page: read-only note card, automatic holding-change prompts, and AI-guided conversational drafting.
// Reads (list / changes / search / history / compare) run on the read-only worker; every write goes to the writer
// and only persists after explicit user confirmation (V6).

const NOTE_STATUS_LABELS = {
  holding: "持有中",
  watching: "观察中",
  exited: "已结束",
};

const NEW_NOTE_PROMPTS = [
  { label: "帮我一步步梳理买入逻辑", text: "帮我一步步梳理一下买入逻辑" },
  { label: "我先说说为什么买", fillOnly: true, text: "我看好它主要是因为" },
  { label: "定一个复看时间", fillOnly: true, text: "打算长期拿着，半年后复看，如果" },
];

const EDIT_NOTE_PROMPTS = [
  { label: "补充一条证伪条件", fillOnly: true, text: "补充一条证伪条件：" },
  { label: "调整卖出条件", fillOnly: true, text: "把卖出条件改为：" },
  { label: "改一下复看日期", fillOnly: true, text: "把复看日期改为半年后" },
];

const notes = {
  instrument: null,
  displayName: null,
  archived: false,
  hasActiveNote: false,
  latestRevision: 0,
  viewRevision: null,
  searchTimer: null,
  /** `{ expectedMode, modeEpoch }` of the ledger the open view / conversation was loaded from. */
  guard: null,
  /** Latest detected holding changes for the current ledger. */
  changes: [],
  /** Session-only dismissed change keys for the current ledger (wiped on ledger switch). */
  dismissedChanges: new Set(),
  /** Active conversation state (in memory only; never saved until confirmed). */
  chat: {
    mode: "create",
    changeHint: null,
    sourceContext: null,
    messages: [],
    pending: null,
    busy: false,
  },
};

function noteStatusLabel(status, archived) {
  if (archived) return "已归档";
  return NOTE_STATUS_LABELS[status] ?? "未分类";
}

function changeDismissKey(item) {
  return `${item.instrument}:${item.kind}:${item.latestDate ?? ""}:${item.changePercent ?? ""}`;
}

/** Every write on the open thesis is bound to the ledger it was loaded from (never the page's newer one). */
function noteGuardOrRefuse() {
  if (formGuardCurrent(notes.guard)) return notes.guard;
  wipeNoteDraft();
  showErrorBanner("账本模式刚刚切换，请刷新后再操作");
  return null;
}

function resetNoteChatState() {
  notes.chat.mode = "create";
  notes.chat.changeHint = null;
  notes.chat.sourceContext = null;
  notes.chat.messages = [];
  notes.chat.pending = null;
  notes.chat.busy = false;
  const input = el("note-chat-input");
  if (input) input.value = "";
  const msgs = el("note-chat-messages");
  if (msgs) clear(msgs);
  const draft = el("note-draft-card");
  if (draft) {
    clear(draft);
    draft.hidden = true;
  }
}

/** Empties and closes every open note card, picker, draft, and conversation on ledger switch. */
function wipeNoteDraft() {
  notes.guard = null;
  notes.instrument = null;
  notes.displayName = null;
  notes.archived = false;
  notes.hasActiveNote = false;
  notes.latestRevision = 0;
  notes.viewRevision = null;
  notes.changes = [];
  notes.dismissedChanges.clear();
  resetNoteChatState();
  const pickerInput = el("note-picker-input");
  if (pickerInput) pickerInput.value = "";
  for (const id of [
    "notes-changes-list",
    "note-picker-holdings",
    "note-reader-body",
    "note-history-list",
    "note-version-lines",
    "note-proposals-list",
    "note-diff",
  ]) {
    const node = el(id);
    if (node) clear(node);
  }
  const feedback = el("note-feedback");
  if (feedback) feedback.textContent = "";
  setHidden("notes-changes", true);
  setHidden("note-new-picker", true);
  setHidden("note-reader", true);
  setHidden("note-chat", true);
  setHidden("note-version-view", true);
  setHidden("note-history", true);
  setHidden("note-proposals", true);
  setHidden("note-empty", false);
  updateNotesNavBadge(0);
  publishWorkbenchContext();
}

registerDraftWiper(wipeNoteDraft);

function updateNotesNavBadge(count) {
  const badge = el("tab-notes-badge");
  if (!badge) return;
  if (count > 0) {
    badge.textContent = count > 9 ? "9+" : String(count);
    badge.title = `${count} 条待聊聊的持仓变化`;
    badge.hidden = false;
  } else {
    badge.textContent = "";
    badge.title = "";
    badge.hidden = true;
  }
}

function visibleHoldingChanges() {
  return notes.changes.filter((item) => !notes.dismissedChanges.has(changeDismissKey(item)));
}

function renderHoldingChanges() {
  const visible = visibleHoldingChanges();
  updateNotesNavBadge(visible.length);
  const container = el("notes-changes-list");
  if (!container) return;
  clear(container);
  if (visible.length === 0) {
    setHidden("notes-changes", true);
    return;
  }
  for (const item of visible) {
    const card = create("div", "change-prompt-card");
    card.dataset.instrument = item.instrument;
    card.dataset.changeKind = item.kind;
    const head = create("div", "change-prompt-head");
    head.appendChild(create("strong", "change-prompt-name", item.displayName));
    if (item.displayName !== item.instrument) {
      head.appendChild(create("span", "change-prompt-code", item.instrument));
    }
    const summary = create("p", "change-prompt-summary", item.summary);
    const actions = create("div", "change-prompt-actions");
    const chatBtn = create("button", "primary-btn small-btn", item.hasNote ? "聊聊并更新" : "聊聊并记录");
    chatBtn.type = "button";
    chatBtn.addEventListener("click", () => {
      void startChangeConversation(item).catch((err) => showErrorBanner(extractFriendlyError(err)));
    });
    const ignoreBtn = create("button", "ghost-btn small-btn", "暂不记录");
    ignoreBtn.type = "button";
    ignoreBtn.addEventListener("click", () => {
      notes.dismissedChanges.add(changeDismissKey(item));
      renderHoldingChanges();
    });
    actions.append(chatBtn, ignoreBtn);
    card.append(head, summary, actions);
    container.appendChild(card);
  }
  setHidden("notes-changes", false);
}

function renderNoteReader(detail) {
  const form = detail.form;
  el("note-reader-title").textContent = detail.displayName || detail.instrument;
  const statusPill = el("note-reader-status");
  statusPill.textContent = noteStatusLabel(form?.status ?? null, detail.archived);
  statusPill.dataset.status = detail.archived ? "archived" : (form?.status ?? "unknown");

  const metaParts = [`当前第 ${detail.latestRevision} 版`, detail.recordedTime, detail.sourceLabel];
  if (form?.reviewBy) metaParts.unshift(`复看日期 ${form.reviewBy}`);
  el("note-reader-meta").textContent = metaParts.join(" · ");
  el("note-feedback").textContent = detail.formatProblem ? `提示：${detail.formatProblem}` : "";

  setHidden("note-archive-btn", detail.archived);
  setHidden("note-unarchive-btn", !detail.archived);

  const body = el("note-reader-body");
  clear(body);
  const blocks = [
    { title: "为什么买", text: form?.buyThesis ?? "" },
    { title: "关键假设", text: form?.assumptions ?? "" },
    { title: "什么时候卖", text: form?.sellCriteria ?? "" },
  ];
  let shownCount = 0;
  for (const block of blocks) {
    const trimmed = block.text.trim();
    if (!trimmed) continue;
    shownCount += 1;
    const section = create("section", "note-section");
    section.appendChild(create("h3", "note-section-title", block.title));
    const lines = trimmed
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const list = create("div", "note-section-content");
    for (const line of lines) {
      const clean = line.replace(/^[-*•]\s+/, "");
      list.appendChild(create("p", "note-paragraph", clean));
    }
    section.appendChild(list);
    body.appendChild(section);
  }
  const falsifiers = form?.falsifiers ?? [];
  if (falsifiers.length > 0) {
    shownCount += 1;
    const section = create("section", "note-section");
    section.appendChild(create("h3", "note-section-title", "证伪条件"));
    const ul = create("ul", "note-falsifier-list");
    for (const f of falsifiers) {
      ul.appendChild(create("li", "note-falsifier-item", f));
    }
    section.appendChild(ul);
    body.appendChild(section);
  }
  if (shownCount === 0) {
    body.appendChild(create("p", "hint-text", "这份持仓逻辑目前还没有具体内容，可以在下方和助手聊聊补充。"));
  }

  setHidden("note-new-picker", true);
  setHidden("note-reader", false);
  setHidden("note-empty", true);
}

function renderDiffLines(container, lines) {
  clear(container);
  for (const line of lines) {
    const mark = line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  ";
    container.appendChild(create("div", `diff-line diff-${line.op}`, `${mark}${line.text}`));
  }
}

/** Shared preview + confirmation card builder (used both in 持仓逻辑 page and 投资顾问 chat). */
function buildThesisDraftCard(result, callbacks) {
  const card = create("div", "thesis-draft-preview");
  const head = create("div", "thesis-draft-head");
  const titleText = result.mode === "update" ? `修改预览 · ${result.displayName}` : `提炼结果预览 · ${result.displayName}`;
  head.appendChild(create("strong", "thesis-draft-title", titleText));
  const badges = create("div", "thesis-draft-badges");
  if (result.isDemo) {
    badges.appendChild(create("span", "status-pill demo-tag", "演示模式"));
  }
  if (result.sourceLabel) {
    badges.appendChild(create("span", "hint-text", result.sourceLabel));
  }
  head.appendChild(badges);
  card.appendChild(head);

  if (result.draftSummary) {
    card.appendChild(create("p", "thesis-draft-summary", result.draftSummary));
  }

  const draft = result.draft;
  if (result.mode === "update" && Array.isArray(result.previewLines) && result.previewLines.length > 0) {
    card.appendChild(create("p", "hint-text", `新增 ${result.added} 处，删除 ${result.removed} 处（确认后保存为新版本）`));
    const diffBox = create("div", "diff-view");
    renderDiffLines(diffBox, result.previewLines);
    card.appendChild(diffBox);
  } else if (draft) {
    const meta = [`状态：${noteStatusLabel(draft.status, false)}`, draft.reviewBy ? `复看日期：${draft.reviewBy}` : null]
      .filter(Boolean)
      .join(" · ");
    card.appendChild(create("p", "thesis-draft-meta", meta));

    const previewFields = [
      { label: "为什么买", value: draft.buyThesis },
      { label: "关键假设", value: draft.assumptions },
      { label: "什么时候卖", value: draft.sellCriteria },
    ];
    const grid = create("div", "thesis-draft-sections");
    for (const f of previewFields) {
      if (!f.value?.trim()) continue;
      const sec = create("div", "thesis-draft-field");
      sec.appendChild(create("span", "thesis-draft-label", f.label));
      sec.appendChild(create("p", "thesis-draft-value", f.value.trim()));
      grid.appendChild(sec);
    }
    if (Array.isArray(draft.falsifiers) && draft.falsifiers.length > 0) {
      const sec = create("div", "thesis-draft-field");
      sec.appendChild(create("span", "thesis-draft-label", "证伪条件"));
      const ul = create("ul", "note-falsifier-list");
      for (const item of draft.falsifiers) ul.appendChild(create("li", "note-falsifier-item", item));
      sec.appendChild(ul);
      grid.appendChild(sec);
    }
    card.appendChild(grid);
  }

  const actions = create("div", "form-actions thesis-draft-actions");
  const confirmBtn = create("button", "primary-btn small-btn", result.mode === "update" ? "采纳更新" : "记下来");
  confirmBtn.type = "button";
  confirmBtn.id = callbacks.confirmId ?? "";
  confirmBtn.addEventListener("click", () => callbacks.onConfirm(confirmBtn));
  const cancelBtn = create("button", "secondary-btn small-btn", callbacks.cancelLabel ?? "先不存，继续聊");
  cancelBtn.type = "button";
  cancelBtn.id = callbacks.cancelId ?? "";
  cancelBtn.addEventListener("click", () => callbacks.onCancel());
  actions.append(confirmBtn, cancelBtn);
  if (callbacks.extraAction) {
    const extraBtn = create("button", "link-btn small-btn", callbacks.extraAction.label);
    extraBtn.type = "button";
    extraBtn.addEventListener("click", () => callbacks.extraAction.onClick());
    actions.append(extraBtn);
  }
  card.appendChild(actions);
  return card;
}

features.buildThesisDraftCard = buildThesisDraftCard;

function renderNoteChat() {
  const showChat = Boolean(notes.instrument) && !notes.archived;
  setHidden("note-chat", !showChat);
  if (!showChat) return;

  const isUpdate = notes.hasActiveNote;
  el("note-chat-title").textContent = isUpdate
    ? "通过对话调整这份持仓逻辑"
    : `聊聊 ${notes.displayName || notes.instrument} 的持仓逻辑`;
  el("note-chat-subtitle").textContent = isUpdate
    ? "直接说想怎么改，助手会先整理出修改预览，你确认后才会保存为新版本。"
    : "用自己的话聊聊为什么买、什么情况会卖，助手会帮你整理成清晰笔记，确认后才记下来。";

  const modeTag = el("note-chat-mode-tag");
  if (features.mode === "demo") {
    modeTag.textContent = "演示模式";
    modeTag.hidden = false;
  } else {
    modeTag.textContent = "";
    modeTag.hidden = true;
  }

  const msgs = el("note-chat-messages");
  clear(msgs);
  for (const m of notes.chat.messages) {
    const bubble = create("div", `note-chat-msg note-chat-msg-${m.role}`);
    bubble.appendChild(create("span", "note-chat-role", m.role === "user" ? "我" : "助手"));
    bubble.appendChild(create("p", "note-chat-text", m.text));
    msgs.appendChild(bubble);
  }
  msgs.scrollTop = msgs.scrollHeight;

  const draftBox = el("note-draft-card");
  clear(draftBox);
  if (notes.chat.pending?.draft && notes.chat.pending.hasChanges) {
    const pending = notes.chat.pending;
    draftBox.appendChild(
      buildThesisDraftCard(pending, {
        confirmId: "note-draft-confirm-btn",
        cancelId: "note-draft-dismiss-btn",
        onConfirm: (btn) => void confirmPendingNoteDraft(btn),
        onCancel: () => {
          notes.chat.pending = null;
          renderNoteChat();
          el("note-chat-input")?.focus();
        },
      }),
    );
    draftBox.hidden = false;
  } else {
    draftBox.hidden = true;
  }

  const promptBox = el("note-chat-prompts");
  clear(promptBox);
  const prompts = isUpdate ? EDIT_NOTE_PROMPTS : NEW_NOTE_PROMPTS;
  for (const p of prompts) {
    const btn = create("button", "suggestion-btn small-btn", p.label);
    btn.type = "button";
    btn.disabled = notes.chat.busy;
    btn.addEventListener("click", () => {
      if (p.fillOnly) {
        const input = el("note-chat-input");
        input.value = p.text;
        input.focus();
      } else {
        void sendNoteChatMessage(p.text);
      }
    });
    promptBox.appendChild(btn);
  }

  const sendBtn = el("note-chat-send");
  const input = el("note-chat-input");
  sendBtn.disabled = notes.chat.busy;
  sendBtn.textContent = notes.chat.busy ? "整理中…" : "发送";
  input.disabled = notes.chat.busy;
}

function openConversationForInstrument(options) {
  notes.guard = captureFormGuard();
  notes.instrument = options.instrument;
  notes.displayName = options.displayName || options.instrument;
  notes.archived = false;
  notes.hasActiveNote = Boolean(options.hasActiveNote);
  notes.latestRevision = options.latestRevision ?? 0;
  notes.viewRevision = null;
  resetNoteChatState();
  notes.chat.mode = options.hasActiveNote ? "update" : "create";
  notes.chat.changeHint = options.changeHint ?? null;
  notes.chat.sourceContext = options.sourceContext ?? null;
  const opening =
    options.openingQuestion ||
    (options.hasActiveNote
      ? `这份 ${notes.displayName} 的持仓逻辑哪里需要补充或修改？直接跟我说就行。`
      : `来聊聊 ${notes.displayName} 吧：当初是怎么看中它的？准备什么情况下卖出？`);
  notes.chat.messages.push({ role: "assistant", text: opening });
  setHidden("note-new-picker", true);
  setHidden("note-empty", true);
  if (!options.hasActiveNote) {
    setHidden("note-reader", true);
    setHidden("note-history", true);
    setHidden("note-proposals", true);
    setHidden("note-version-view", true);
  }
  publishWorkbenchContext();
  renderNoteChat();
  el("note-chat-input")?.focus();
}

async function sendNoteChatMessage(rawText) {
  const text = (rawText ?? el("note-chat-input").value).trim();
  if (!text || notes.chat.busy || !notes.instrument) return;
  const guard = noteGuardOrRefuse();
  if (!guard) return;
  const history = notes.chat.messages.map((m) => ({ role: m.role, text: m.text }));
  notes.chat.messages.push({ role: "user", text });
  notes.chat.busy = true;
  el("note-chat-input").value = "";
  renderNoteChat();

  try {
    hideErrorBanner();
    const result = await api.notes.converse({
      ...guard,
      instrument: notes.instrument,
      message: text,
      history,
      changeHint: notes.chat.changeHint,
      sourceContext: notes.chat.sourceContext,
    });
    if (!formGuardCurrent(guard)) return;
    notes.chat.messages.push({ role: "assistant", text: result.reply });
    if (result.draft && result.hasChanges) {
      notes.chat.pending = result;
    }
  } catch (err) {
    if (!formGuardCurrent(guard)) return;
    showErrorBanner(extractFriendlyError(err));
  } finally {
    if (formGuardCurrent(guard)) {
      notes.chat.busy = false;
      renderNoteChat();
    }
  }
}

async function confirmPendingNoteDraft(button) {
  const pending = notes.chat.pending;
  if (!pending?.draft) return;
  const guard = noteGuardOrRefuse();
  if (!guard) return;
  const saved = await runAction(
    button,
    () =>
      api.notes.applyDraft({
        ...guard,
        ...pending.draft,
        expectedBaseRevision: pending.baseRevision,
        summary: pending.draftSummary,
      }),
    "保存中…",
  );
  if (!saved || !formGuardCurrent(guard)) return;
  notes.chat.pending = null;
  showToast(saved.message);
  await openNote(saved.instrument, false);
  await loadNotesList();
}

async function startChangeConversation(change) {
  if (!isTabActive("notes")) switchTab("notes");
  if (change.hasNote) {
    await openNote(change.instrument, false, {
      changeHint: change.summary,
      openingQuestion: change.openingQuestion,
    });
  } else {
    openConversationForInstrument({
      instrument: change.instrument,
      displayName: change.displayName,
      hasActiveNote: false,
      latestRevision: 0,
      changeHint: change.summary,
      openingQuestion: change.openingQuestion,
    });
  }
}

function showNewNotePicker() {
  notes.guard = captureFormGuard();
  notes.instrument = null;
  notes.displayName = null;
  notes.archived = false;
  notes.hasActiveNote = false;
  notes.latestRevision = 0;
  resetNoteChatState();
  setHidden("note-reader", true);
  setHidden("note-chat", true);
  setHidden("note-history", true);
  setHidden("note-proposals", true);
  setHidden("note-version-view", true);
  setHidden("note-empty", true);

  const chips = el("note-picker-holdings");
  clear(chips);
  const candidates = notes.changes.filter((c) => !c.hasNote);
  if (candidates.length > 0) {
    for (const c of candidates) {
      const btn = create("button", "suggestion-btn small-btn", `${c.displayName}（${c.instrument}）`);
      btn.type = "button";
      btn.addEventListener("click", () => {
        void startChangeConversation(c).catch((err) => showErrorBanner(extractFriendlyError(err)));
      });
      chips.appendChild(btn);
    }
  } else {
    chips.appendChild(create("span", "hint-text", "直接输入标的代码开始和助手聊聊"));
  }
  setHidden("note-new-picker", false);
  el("note-picker-input").value = "";
  el("note-picker-input").focus();
  publishWorkbenchContext();
}

async function loadNotesHealth() {
  try {
    const epoch = currentEpoch();
    const health = await api.notes.health();
    if (!stillCurrent(epoch)) return;
    el("notes-health").textContent = health.messages.join(" ");
  } catch {
    el("notes-health").textContent = "";
  }
}

async function refreshHoldingChangesBadge() {
  try {
    const epoch = currentEpoch();
    const result = await api.notes.changes();
    if (!stillCurrent(epoch)) return;
    notes.changes = result.changes ?? [];
    renderHoldingChanges();
  } catch {
    // Non-critical background badge refresh.
  }
}

async function loadNotesList() {
  const epoch = currentEpoch();
  const result = await api.notes.list({
    query: el("notes-search").value.trim(),
    status: el("notes-status-filter").value || null,
    includeArchived: el("notes-include-archived").checked,
  });
  if (!stillCurrent(epoch)) return;
  notes.changes = result.changes ?? [];
  renderHoldingChanges();
  el("notes-search-note").textContent = result.searchNote ?? "";
  const due = el("notes-due");
  clear(due);
  if (result.dueReviews.length > 0) {
    due.appendChild(create("strong", "", "待复看："));
    for (const r of result.dueReviews) {
      const btn = create("button", "link-btn", r.message);
      btn.type = "button";
      btn.addEventListener("click", () => void openNote(r.instrument, false));
      due.appendChild(btn);
    }
    due.hidden = false;
  } else {
    due.hidden = true;
  }
  const list = el("notes-list");
  clear(list);
  if (result.notes.length === 0) {
    list.appendChild(create("li", "hint-text", result.query ? "没有匹配" : "还没有持仓逻辑"));
  }
  for (const n of result.notes) {
    const li = create("li", "notes-list-item");
    const btn = create("button", `note-item-btn${notes.instrument === n.instrument ? " is-active" : ""}`);
    btn.type = "button";
    btn.dataset.instrument = n.instrument;
    btn.appendChild(create("div", "note-item-title", n.displayName));
    btn.appendChild(
      create(
        "div",
        "note-item-meta",
        `${n.statusLabel} · 第 ${n.revision} 版 · ${n.updatedTime}${n.reviewBy ? ` · 复看 ${n.reviewBy}` : ""}`,
      ),
    );
    if (n.snippet) btn.appendChild(create("div", "note-item-snippet", n.snippet));
    btn.addEventListener("click", () => void openNote(n.instrument, n.archived));
    li.appendChild(btn);
    list.appendChild(li);
  }
}

function renderVersionLines(detail, highlightLine) {
  const ol = el("note-version-lines");
  clear(ol);
  for (const line of detail.lines) {
    const li = create("li", `note-line${line.line === highlightLine ? " is-highlight" : ""}`);
    li.dataset.line = String(line.line);
    li.appendChild(create("span", "line-no tabular", String(line.line)));
    li.appendChild(create("span", "line-text", line.text || " "));
    ol.appendChild(li);
  }
  const target = ol.querySelector(".is-highlight");
  if (target) target.scrollIntoView({ block: "center" });
}

async function showNoteVersion(revision, highlightLine) {
  const detail = await api.notes.get({ instrument: notes.instrument, archived: notes.archived, revision });
  notes.viewRevision = revision;
  el("note-version-title").textContent =
    `第 ${detail.revision} 版 · ${detail.recordedTime} · ${detail.sourceLabel}${detail.isHistorical ? "（历史版本）" : "（当前版本）"}`;
  renderVersionLines(detail, highlightLine ?? null);
  el("note-version-restore-btn").disabled = !detail.isHistorical || notes.archived;
  el("note-version-diff-btn").disabled = !detail.isHistorical;
  setHidden("note-diff", true);
  setHidden("note-version-view", false);
}

async function loadNoteHistory() {
  const history = await api.notes.history({ instrument: notes.instrument, archived: notes.archived });
  const list = el("note-history-list");
  clear(list);
  for (const r of history.revisions) {
    const li = create("li");
    const btn = create("button", "history-item-btn");
    btn.type = "button";
    btn.dataset.revision = String(r.revision);
    btn.textContent = `第 ${r.revision} 版 · ${r.recordedTime} · ${r.sourceLabel}${r.summary ? ` · ${r.summary}` : ""}`;
    btn.addEventListener("click", () => void runAction(btn, () => showNoteVersion(r.revision)));
    li.appendChild(btn);
    list.appendChild(li);
  }
  setHidden("note-history", history.revisions.length === 0);
}

async function loadNoteProposals() {
  const guard = notes.guard;
  if (!formGuardCurrent(guard)) return;
  const result = await api.notes.proposals({ ...guard, instrument: notes.instrument });
  if (formGuardCurrent(guard)) renderNoteProposals(result);
}

function renderNoteProposals(result) {
  const box = el("note-proposals-list");
  clear(box);
  if (result.message) box.appendChild(create("p", "hint-text", result.message));
  for (const p of result.proposals) {
    const card = create("div", "proposal-card");
    card.appendChild(create("p", "proposal-desc", `${p.description}（第 ${p.baseRevision} 版 · +${p.added} −${p.removed}）`));
    const diff = create("div", "diff-view");
    renderDiffLines(diff, p.lines);
    card.appendChild(diff);
    const actions = create("div", "form-actions");
    const accept = create("button", "primary-btn small-btn", "接受");
    accept.type = "button";
    accept.addEventListener("click", async () => {
      const guard = noteGuardOrRefuse();
      if (!guard) return;
      const saved = await runAction(accept, () => api.notes.acceptProposal({ ...guard, proposalId: p.proposalId }));
      if (saved) {
        showToast(saved.message);
        await openNote(notes.instrument, false);
      }
    });
    const reject = create("button", "secondary-btn small-btn", "忽略");
    reject.type = "button";
    reject.addEventListener("click", async () => {
      const guard = noteGuardOrRefuse();
      if (!guard) return;
      const r = await runAction(reject, () => api.notes.rejectProposal({ ...guard, proposalId: p.proposalId }));
      if (r) {
        showToast(r.message);
        await loadNoteProposals();
      }
    });
    actions.append(accept, reject);
    card.appendChild(actions);
    box.appendChild(card);
  }
  setHidden("note-proposals", result.proposals.length === 0 && !result.message);
}

async function openNote(instrument, archived, focus) {
  if (!isTabActive("notes")) switchTab("notes");
  const epoch = currentEpoch();
  notes.guard = captureFormGuard();
  notes.instrument = instrument;
  notes.archived = Boolean(archived);
  setHidden("note-version-view", true);
  const detail = await api.notes.get({ instrument, archived: notes.archived });
  if (!stillCurrent(epoch)) return;
  notes.latestRevision = detail.found ? detail.latestRevision : 0;
  notes.displayName = detail.displayName || instrument;
  notes.hasActiveNote = Boolean(detail.found && !detail.archived);

  if (detail.found) {
    renderNoteReader(detail);
    if (!notes.archived) {
      openConversationForInstrument({
        instrument: detail.instrument,
        displayName: detail.displayName,
        hasActiveNote: true,
        latestRevision: detail.latestRevision,
        changeHint: focus?.changeHint ?? null,
        openingQuestion: focus?.openingQuestion ?? null,
        sourceContext: focus?.sourceContext ?? null,
      });
    } else {
      resetNoteChatState();
      setHidden("note-chat", true);
    }
    await loadNoteHistory();
    if (!notes.archived) await loadNoteProposals();
    else setHidden("note-proposals", true);
    if (focus?.revision) await showNoteVersion(focus.revision, focus.line);
  } else {
    openConversationForInstrument({
      instrument,
      displayName: detail.displayName || instrument,
      hasActiveNote: false,
      latestRevision: 0,
      changeHint: focus?.changeHint ?? null,
      openingQuestion: focus?.openingQuestion ?? null,
      sourceContext: focus?.sourceContext ?? null,
    });
  }
  publishWorkbenchContext();
  void loadNotesList().catch(() => {});
}

/** Shows the exact saved version a report cited (by its version number), with the cited line highlighted. */
function showRefVersion(ref, line) {
  notes.viewRevision = ref.revision;
  el("note-version-title").textContent = `${ref.referenceLabel} · ${ref.recordedTime} · ${ref.sourceLabel}`;
  renderVersionLines(ref, line ?? null);
  // A version of an archived thesis can only be read here; restore and compare are for the current thesis.
  el("note-version-restore-btn").disabled = ref.archivedNow || !ref.isHistorical;
  el("note-version-diff-btn").disabled = ref.archivedNow || !ref.isHistorical;
  setHidden("note-diff", true);
  setHidden("note-history", false);
  setHidden("note-version-view", false);
}

/** Opens what a report cited: the thesis version recorded in the report, not whatever is current now. */
async function openNoteRef(instrument, revision, line) {
  if (!revision) {
    await openNote(instrument, false);
    return;
  }
  if (!isTabActive("notes")) switchTab("notes");
  const epoch = currentEpoch();
  const ref = await api.notes.ref({ instrument, revision });
  if (!stillCurrent(epoch)) return;
  if (ref.archivedNow) {
    notes.instrument = instrument;
    notes.archived = true;
    notes.hasActiveNote = false;
    notes.latestRevision = ref.latestRevision;
    setHidden("note-reader", true);
    setHidden("note-chat", true);
    setHidden("note-new-picker", true);
    setHidden("note-proposals", true);
    setHidden("note-empty", true);
    clear(el("note-history-list"));
  } else {
    await openNote(instrument, false);
    if (!stillCurrent(epoch)) return;
  }
  showRefVersion(ref, line);
}

function bindNoteEvents() {
  el("notes-search").addEventListener("input", () => {
    clearTimeout(notes.searchTimer);
    notes.searchTimer = setTimeout(() => void loadNotesList().catch((err) => showErrorBanner(extractFriendlyError(err))), 250);
  });
  el("notes-status-filter").addEventListener("change", () => void loadNotesList().catch(() => {}));
  el("notes-include-archived").addEventListener("change", () => void loadNotesList().catch(() => {}));
  el("notes-new-btn").addEventListener("click", () => showNewNotePicker());

  const startPickedInstrument = () => {
    const code = el("note-picker-input").value.trim().toUpperCase();
    if (!code) {
      showErrorBanner("请输入标的代码");
      return;
    }
    void openNote(code, false).catch((err) => showErrorBanner(extractFriendlyError(err)));
  };
  el("note-picker-start-btn").addEventListener("click", startPickedInstrument);
  el("note-picker-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      startPickedInstrument();
    }
  });

  el("note-chat-send").addEventListener("click", () => void sendNoteChatMessage());
  el("note-chat-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void sendNoteChatMessage();
    }
  });

  el("note-archive-btn").addEventListener("click", async () => {
    if (!notes.instrument) return;
    const guard = noteGuardOrRefuse();
    if (!guard) return;
    const result = await runAction(el("note-archive-btn"), () => api.notes.archive({ ...guard, instrument: notes.instrument }));
    if (!result) return;
    showToast(result.message);
    notes.instrument = null;
    notes.hasActiveNote = false;
    resetNoteChatState();
    setHidden("note-reader", true);
    setHidden("note-chat", true);
    setHidden("note-history", true);
    setHidden("note-proposals", true);
    setHidden("note-empty", false);
    await loadNotesList();
  });

  el("note-unarchive-btn").addEventListener("click", async () => {
    if (!notes.instrument) return;
    const guard = noteGuardOrRefuse();
    if (!guard) return;
    const result = await runAction(el("note-unarchive-btn"), () =>
      api.notes.unarchive({ ...guard, instrument: notes.instrument }),
    );
    if (!result) return;
    showToast(result.message);
    await openNote(result.instrument, false);
  });

  el("note-version-diff-btn").addEventListener("click", async () => {
    if (!notes.viewRevision) return;
    const diff = await runAction(el("note-version-diff-btn"), () =>
      api.notes.diff({
        instrument: notes.instrument,
        archived: notes.archived,
        fromRevision: notes.viewRevision,
        toRevision: notes.latestRevision,
      }),
    );
    if (!diff) return;
    const box = el("note-diff");
    renderDiffLines(box, diff.lines);
    box.prepend(
      create(
        "p",
        "hint-text",
        `第 ${diff.fromRevision} 版 → 第 ${diff.toRevision} 版：新增 ${diff.added} 行，删除 ${diff.removed} 行`,
      ),
    );
    box.hidden = false;
  });

  el("note-version-restore-btn").addEventListener("click", async () => {
    if (!notes.viewRevision) return;
    const guard = noteGuardOrRefuse();
    if (!guard) return;
    const result = await runAction(el("note-version-restore-btn"), () =>
      api.notes.restore({
        ...guard,
        instrument: notes.instrument,
        revision: notes.viewRevision,
        expectedBaseRevision: notes.latestRevision,
      }),
    );
    if (!result) return;
    showToast(result.message);
    await openNote(notes.instrument, false);
  });

  el("holdings-groups").addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button[data-note-symbol]") : null;
    if (!(target instanceof HTMLElement) || !target.dataset.noteSymbol) return;
    void openNote(target.dataset.noteSymbol, false).catch((err) => showErrorBanner(extractFriendlyError(err)));
  });
}

bindNoteEvents();
features.noteOpeners.push((instrument, revision, line) => {
  void openNoteRef(instrument, revision, line).catch((err) => showErrorBanner(extractFriendlyError(err)));
});
features.openNoteChat = (options) => {
  void openNote(options.instrument, false, {
    changeHint: options.changeHint ?? null,
    openingQuestion: options.openingQuestion ?? null,
    sourceContext: options.sourceContext ?? null,
  }).catch((err) => showErrorBanner(extractFriendlyError(err)));
};
features.refreshNotesAfterWrite = () => {
  if (isTabActive("notes")) {
    void loadNotesList().catch(() => {});
  } else {
    void refreshHoldingChangesBadge();
  }
};

document.addEventListener("chaosland:tab", (event) => {
  if (event.detail?.tab !== "notes") return;
  void loadNotesHealth();
  void loadNotesList().catch((err) => showErrorBanner(extractFriendlyError(err)));
});
document.addEventListener("chaosland:mode-changed", () => {
  // Nothing from the previous ledger stays on screen.
  wipeNoteDraft();
  const list = el("notes-list");
  if (list) clear(list);
  if (isTabActive("notes")) {
    void loadNotesHealth();
    void loadNotesList().catch(() => {});
  } else {
    void refreshHoldingChangesBadge();
  }
});
