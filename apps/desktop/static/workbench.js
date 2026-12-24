(() => {
  const chat = {
    epoch: 0,
    guard: null,
    threads: [],
    thread: null,
    /** An operation waiting for 「执行」 or 「取消」; never saved before one of them is chosen. */
    pending: null,
    /** The question being answered (or the one that failed). It lives only here until its checked reply is saved. */
    attempt: null,
    undos: new Map(),
    busy: false,
    loading: false,
    deleteId: null,
    /** The user chose to talk about everything instead of the holding picked on the page. */
    everything: false,
    tab: state.activeTab,
  };
  const input = el("chat-input");
  const list = el("chat-list");
  const messages = el("chat-messages");
  const feedback = el("chat-feedback");
  const top = el("chat-top");
  const liveSlot = el("chat-live-slot");
  const toBottom = el("chat-bottom");
  const live = (guard) => formGuardCurrent(guard);
  const ledgerName = () => (chat.guard?.expectedMode === "demo" ? "演示账本" : "正式账本");
  const failure = (err) => {
    feedback.textContent = extractFriendlyError(err);
  };
  const announce = (words) => {
    el("chat-announce").textContent = words;
  };
  const pictures = createChatPictures({
    guard: () => chat.guard,
    say: (words) => {
      feedback.textContent = words;
    },
    changed: () => renderControls(),
    busy: () => holdings.busy(),
  });
  const holdings = createChatHoldings({
    slot: el("chat-holdings-slot"),
    guard: () => chat.guard,
    say: (words) => {
      feedback.textContent = words;
    },
    announce: (words) => announce(words),
    locked: () => chat.busy || Boolean(chat.pending),
    changed: () => {
      renderControls();
      updateContext();
    },
    reveal: (end) => revealHoldings(end === true),
    committed: (done, guard) => void keepHoldings(done, guard),
  });

  /** Shows which assistant answers first with the saved settings. */
  function renderReady(result) {
    const ready = el("chat-ready");
    if (chat.guard?.expectedMode === "demo") {
      ready.dataset.status = "offline";
      ready.textContent = "演示 · 本地问答";
      return;
    }
    const ok = result.assistantReady === true;
    const signedIn = result.providers.filter((p) => p.status === "logged_in");
    const active = signedIn.find((p) => p.provider === result.preferred) ?? signedIn[0];
    const activeName = result.preferredName || (active ? active.name : "本机 AI");
    ready.dataset.status = ok ? "ok" : "offline";
    ready.textContent = ok ? `${activeName} 已就绪` : "本地问答";
  }

  function renderProviders(result) {
    const box = el("advisor-providers");
    clear(box);
    for (const p of result.providers) {
      const item = create("li", `provider-item provider-${p.status}`);
      item.dataset.provider = p.provider;
      item.append(
        create("strong", "", p.name),
        create("span", "provider-guidance", p.guidance),
        create("span", `status-pill provider-status-${p.status}`, p.statusLabel),
      );
      box.append(item);
    }
  }

  async function checkProviders(refresh) {
    const guard = chat.guard;
    if (!live(guard)) return;
    const recheck = el("advisor-providers-refresh");
    const note = el("ai-status-feedback");
    recheck.disabled = true;
    recheck.textContent = "正在检查…";
    note.hidden = true;
    try {
      const result = await api.advisor.providers({ refresh, ...guard });
      if (!live(guard) || result.ledgerMode !== guard.expectedMode) return;
      state.advisorProviders = result.providers;
      renderProviders(result);
      renderReady(result);
      document.dispatchEvent(new Event("chaosland:providers"));
    } catch (err) {
      if (!live(guard)) return;
      note.textContent = extractFriendlyError(err);
      note.hidden = false;
    } finally {
      recheck.disabled = false;
      recheck.textContent = "重新检查";
    }
  }

  function showStatus(open) {
    el("ai-status-popover").hidden = !open;
    el("chat-ai-status").setAttribute("aria-expanded", String(open));
    if (open) void checkProviders(false);
  }

  function openChat(focus = false) {
    setAiCollapsed(false);
    setAiTab("chat");
    if (focus) input.focus();
  }

  function currentView() {
    return {
      tab: state.activeTab,
      groupBy: state.groupBy,
      date: state.selectedDate,
      displayCurrency: state.displayCurrency,
    };
  }

  function activeContextHolding() {
    if (state.activeTab === "portfolio") {
      return !state.modeSwitching && state.overview?.isEmpty === false ? state.selectedHolding : null;
    }
    if (state.activeTab === "notes") {
      if (typeof notes === "undefined" || !notes.instrument) return null;
      return { symbol: notes.instrument, name: notes.displayName || notes.instrument };
    }
    if (state.activeTab === "advisor") {
      const select = el("lynch-instrument");
      const opt = select && !select.disabled ? select.selectedOptions?.[0] : null;
      if (!opt?.value) return null;
      const rawName = (opt.textContent || "").replace(/（缺财报）$/, "").trim();
      const symbol = opt.dataset.symbol || rawName;
      return symbol ? { symbol, name: rawName || symbol } : null;
    }
    return null;
  }

  function isCash(symbol) {
    return (state.overview?.groups ?? []).some((group) =>
      group.rows.some((row) => row.symbol === symbol && row.assetClassLabel === "现金"),
    );
  }

  /** What the next question is about: the holding picked on the page, or everything. */
  function scope() {
    const followed = activeContextHolding();
    return chatScope(followed && { ...followed, isCash: isCash(followed.symbol) }, chat.everything);
  }

  function updateContext() {
    const { holding: contextHolding, followed } = scope();
    const page = WORKBENCH_PAGES[state.activeTab];
    const date =
      state.activeTab === "portfolio" && !state.modeSwitching && state.overview?.isEmpty === false ? state.selectedDate : null;
    el("chat-context").textContent =
      `当前：${page}${contextHolding ? ` · ${contextHolding.name}` : followed ? " · 全部持仓" : date ? ` · ${date}` : ""}`;
    const referenced = (chat.attempt?.reply ?? chat.thread?.turns.at(-1)?.reply)?.symbols ?? [];
    const rows = el("holdings-groups");
    for (const row of rows.querySelectorAll(".is-current-holding, .is-ai-referenced")) {
      row.classList.remove("is-current-holding", "is-ai-referenced");
      row.querySelector(".holding-select").setAttribute("aria-pressed", "false");
    }
    if (state.selectedHolding?.symbol) {
      for (const row of rows.querySelectorAll(`tr[data-holding-symbol="${CSS.escape(state.selectedHolding.symbol)}"]`)) {
        row.classList.add("is-current-holding");
        row.querySelector(".holding-select").setAttribute("aria-pressed", "true");
      }
    }
    for (const symbol of referenced) {
      for (const row of rows.querySelectorAll(`tr[data-holding-symbol="${CSS.escape(symbol)}"]`))
        row.classList.add("is-ai-referenced");
    }
    el("chat-current").disabled = !followed || !live(chat.guard) || chat.busy || Boolean(chat.pending);
    input.placeholder = chatPlaceholder(contextHolding);
    renderScope(contextHolding, followed);
    renderTop(contextHolding);
  }

  function setEverything(everything) {
    chat.everything = everything;
    updateContext();
    if (!input.disabled) input.focus();
  }

  let scopeKey = "";
  function renderScope(holding, followed) {
    const row = el("chat-scope");
    row.hidden = !followed;
    const key = followed ? `${Boolean(holding)}:${followed.name}` : "";
    if (key === scopeKey) return;
    scopeKey = key;
    clear(row);
    if (!followed) return;
    const chip = create("span", "ai-scope-chip");
    if (holding) {
      const name = create("span", "ai-scope-name", `关于 ${holding.name}`);
      name.title = holding.name;
      const all = chatButton("ai-scope-clear", "×", () => setEverything(true));
      all.setAttribute("aria-label", `不只谈${holding.name}，改谈全部持仓`);
      all.title = "改谈全部持仓";
      chip.append(name, all);
      row.append(chip);
    } else {
      chip.classList.add("is-everything");
      chip.append(create("span", "ai-scope-name", "全局（全部持仓）"));
      const back = chatButton("link-btn ai-scope-back", `改谈 ${followed.name}`, () => setEverything(false));
      back.title = followed.name;
      row.append(chip, back);
    }
  }

  function localDay(value) {
    return new Date(value).toDateString();
  }

  function renderList() {
    clear(list);
    if (chat.threads.length === 0) {
      list.append(create("p", "sidebar-empty", "还没有对话"));
      return;
    }
    const today = localDay(Date.now());
    for (const [label, recent] of [
      ["今天", true],
      ["更早", false],
    ]) {
      const entries = chat.threads.filter((t) => (localDay(t.updatedAt) === today) === recent);
      if (entries.length === 0) continue;
      list.append(create("h3", "sidebar-label thread-group", label));
      for (const t of entries) {
        const current = t.id === chat.thread?.id;
        const locked = chat.busy || Boolean(chat.pending);
        const row = create("div", current ? "thread-row is-active" : "thread-row");
        const open = chatButton("thread-open", t.title, () => void select(t.id), locked);
        open.dataset.threadId = t.id;
        open.setAttribute("aria-current", String(current));
        open.title = t.title;
        row.append(open);
        if (chat.deleteId === t.id) {
          row.append(chatButton("thread-delete", "删除", () => void remove(t.id), locked));
          const cancel = chatButton(
            "thread-delete",
            "取消",
            () => {
              chat.deleteId = null;
              renderList();
            },
            locked,
          );
          row.append(cancel);
        } else {
          const removeButton = chatButton(
            "thread-delete",
            "×",
            () => {
              chat.deleteId = t.id;
              renderList();
              list.querySelector(`[data-thread-id="${CSS.escape(t.id)}"] + button`)?.focus();
            },
            locked,
          );
          removeButton.setAttribute("aria-label", `删除对话：${t.title}`);
          row.append(removeButton);
        }
        list.append(row);
      }
    }
  }

  function renderAction(action, turn) {
    const card = create("div", "ai-action");
    card.dataset.status = action.status;
    card.append(create("strong", "", action.title), create("p", "", `${ledgerName()} · ${action.detail}`));
    if (action.status === "pending") {
      const actions = create("div", "form-actions");
      const confirm = chatButton(
        "primary-btn small-btn",
        chat.busy ? "处理中…" : "执行",
        () => void decide(turn, "confirm"),
        chat.busy,
      );
      // Enter still held down from sending the question must never confirm the operation it asked for.
      confirm.addEventListener("keydown", (event) => {
        if (event.repeat) event.preventDefault();
      });
      actions.append(
        confirm,
        chatButton("secondary-btn small-btn", "取消", () => void decide(turn, "cancel"), chat.busy),
      );
      card.append(actions);
    } else {
      const status = { confirmed: "已执行", cancelled: "已取消", failed: "未完成" }[action.status];
      card.append(create("p", "ai-action-result", `${status} · ${action.message}`));
    }
    return card;
  }

  // ---- The three parts of the message area -------------------------------------------------------------------------
  // top:  loading placeholder, or the welcome text with suggested questions
  // log:  saved messages; only ever added to (a new list replaces it when the conversation or the ledger changes)
  // live: the question being worked on, or the operation waiting for a decision (outside the log, updated in place)

  let topKey = "";
  function renderTop(holding) {
    const empty = !chat.thread?.turns.length && !chat.attempt && !chat.pending && !holdings.active();
    const kind = chat.loading ? "loading" : empty ? "welcome" : "";
    const locked = !live(chat.guard) || chat.busy || holdings.busy();
    const prompts = kind === "welcome" ? chatSuggestions(holding) : [];
    const key = [kind, locked, ...prompts].join("|");
    if (key === topKey) return;
    topKey = key;
    clear(top);
    if (kind === "loading") {
      const box = create("div", "ai-skeleton");
      box.setAttribute("aria-label", "正在载入对话");
      box.append(create("i"), create("i"), create("i"));
      top.append(box);
    } else if (kind === "welcome") {
      const box = create("div", "ai-welcome");
      box.append(
        create("p", "ai-welcome-title", "想了解什么？"),
        create("p", "ai-welcome-desc", "直接提问，或让我切换视图、同步数据"),
      );
      const chips = create("div", "ai-suggestions");
      for (const prompt of prompts) chips.append(chatButton("suggestion-btn", prompt, () => void send(prompt), locked));
      box.append(chips);
      top.append(box);
    }
  }

  const log = { node: el("chat-msgs"), epoch: 0, id: null, count: 0, day: "", days: [], undoRows: new Map() };

  function nonCashHoldings() {
    const out = [];
    const seen = new Set();
    for (const group of state.overview?.groups ?? []) {
      for (const row of group.rows ?? []) {
        if (!row.symbol || row.assetClassLabel === "现金") continue;
        const key = row.symbol.toUpperCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ symbol: row.symbol, name: row.name || row.symbol });
      }
    }
    return out;
  }

  function matchHoldingForTurn(turn, replyText) {
    const holdingsList = nonCashHoldings();
    const haystack = `${turn.question || ""}\n${replyText || ""}`;
    const upper = haystack.toUpperCase();
    for (const h of holdingsList) {
      const sym = h.symbol.toUpperCase();
      if (sym.length >= 2 && new RegExp(`(^|[^A-Z0-9])${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Z0-9]|$)`).test(upper)) {
        return h;
      }
      if (h.name && h.name.length >= 2 && haystack.includes(h.name)) {
        return h;
      }
    }
    const focused = scope().holding;
    if (focused?.symbol && !isCash(focused.symbol)) {
      return { symbol: focused.symbol, name: focused.name || focused.symbol };
    }
    return null;
  }

  function appendThesisDistillAction(body, turn) {
    if (turn.reply.kind !== "answer" && turn.reply.kind !== "text") return;
    if (turn.reply.failed) return;
    const replyText = replyPlainText(turn.reply);
    if (!replyText) return;
    const target = matchHoldingForTurn(turn, replyText);
    if (!target) return;

    const bar = create("div", "ai-thesis-bar");
    const slot = create("div", "ai-thesis-slot");
    slot.hidden = true;
    const btn = chatButton("ghost-btn small-btn ai-thesis-trigger", `提炼为持仓逻辑（${target.name}）`, async () => {
      const guard = chat.guard;
      if (!live(guard) || typeof features.buildThesisDraftCard !== "function") return;
      btn.disabled = true;
      const originalLabel = btn.textContent;
      btn.textContent = "正在提炼…";
      try {
        const result = await api.notes.converse({
          ...guard,
          instrument: target.symbol,
          message: "请根据刚才的对话提炼持仓逻辑",
          history: [],
          sourceContext: `用户：${turn.question}\n助手：${replyText}`.slice(0, 6000),
        });
        if (!live(guard)) return;
        clear(slot);
        if (!result.draft || !result.hasChanges) {
          slot.appendChild(
            create("p", "hint-text", result.reply || "这段对话里的投资逻辑信息较少，可以先去持仓逻辑页面继续聊聊。"),
          );
          const goBtn = chatButton("link-btn small-btn", "去持仓逻辑继续聊", () => {
            features.openNoteChat?.({
              instrument: target.symbol,
              displayName: target.name,
              sourceContext: `用户：${turn.question}\n助手：${replyText}`.slice(0, 6000),
            });
          });
          slot.appendChild(goBtn);
          slot.hidden = false;
          return;
        }
        slot.appendChild(
          features.buildThesisDraftCard(result, {
            cancelLabel: "取消",
            onConfirm: async (confirmBtn) => {
              if (!live(guard)) {
                showErrorBanner("账本模式刚刚切换，请刷新后再操作");
                return;
              }
              const saved = await runAction(
                confirmBtn,
                () =>
                  api.notes.applyDraft({
                    ...guard,
                    ...result.draft,
                    expectedBaseRevision: result.baseRevision,
                    summary: result.draftSummary,
                  }),
                "保存中…",
              );
              if (!saved || !live(guard)) return;
              showToast(saved.message);
              clear(slot);
              slot.appendChild(create("p", "ai-thesis-saved", `✓ ${saved.message}`));
              slot.hidden = false;
              features.refreshNotesAfterWrite?.();
            },
            onCancel: () => {
              clear(slot);
              slot.hidden = true;
            },
            extraAction: {
              label: "去持仓逻辑继续聊",
              onClick: () => {
                features.openNoteChat?.({
                  instrument: target.symbol,
                  displayName: target.name,
                  sourceContext: `用户：${turn.question}\n助手：${replyText}`.slice(0, 6000),
                });
              },
            },
          }),
        );
        slot.hidden = false;
        followEnd(false);
      } catch (err) {
        if (live(guard)) failure(err);
      } finally {
        if (live(guard)) {
          btn.disabled = false;
          btn.textContent = originalLabel;
        }
      }
    });
    btn.dataset.thesisInstrument = target.symbol;
    bar.append(btn);
    body.append(bar, slot);
  }

  function appendTurn(turn, index, fresh) {
    const asked = turn.askedAt ?? turn.at;
    const day = chatDay(asked);
    if (day && day !== log.day) {
      const line = create("div", "ai-day");
      const label = create("span");
      line.append(label);
      log.days.push({ day, label });
      log.node.append(line);
      log.day = day;
    }
    const { card, body } = chatCard("assistant", turn.at);
    if (fresh) card.classList.add("is-new");
    if (turn.reply.kind === "action") body.append(renderAction(turn.reply.action, turn));
    else fillReply(card, body, turn.reply);
    if (turn.reply.kind === "view") {
      const undo = chatButton("link-btn", "撤销", () => void undoFromButton(index));
      body.querySelector(".ai-execution").append(undo);
      log.undoRows.set(index, undo);
    }
    appendThesisDistillAction(body, turn);
    log.node.append(questionCard(turn.question, asked), card);
  }

  function renderLog() {
    const id = chat.thread?.id ?? null;
    const turns = chat.thread?.turns ?? [];
    const same = log.epoch === chat.epoch && log.id === id && turns.length >= log.count;
    if (!same) {
      const next = log.node.cloneNode(false);
      log.node.replaceWith(next);
      Object.assign(log, { node: next, epoch: chat.epoch, id, count: 0, day: "", days: [], undoRows: new Map() });
    }
    for (let i = log.count; i < turns.length; i += 1) appendTurn(turns[i], i, same);
    log.count = turns.length;
    for (const [index, undo] of log.undoRows) {
      undo.hidden = !chat.undos.has(index) || !live(chat.guard);
      undo.disabled = chat.busy || Boolean(chat.pending);
    }
    const now = Date.now();
    for (const { day, label } of log.days) {
      const words = chatDayLabel(day, now);
      if (label.textContent !== words) label.textContent = words;
    }
    return !same;
  }

  let liveCard = { of: null, update: () => {} };
  function renderLive() {
    const of = chat.pending ?? chat.attempt;
    if (liveCard.of !== of) {
      clear(liveSlot);
      liveCard = { of, update: () => {} };
      if (of) {
        const asked = questionCard(of.question, of.askedAt);
        if (of === chat.pending) {
          const { card, body } = chatCard("assistant", of.askedAt);
          liveCard.update = () => {
            const next = renderAction(of.reply.action, of);
            const focused = body.contains(document.activeElement);
            body.replaceChildren(next);
            if (focused && !chat.busy) next.querySelector(".primary-btn")?.focus();
          };
          liveSlot.append(asked, card);
        } else {
          const progress = createProgressCard({ onRetry: () => void retry(of) });
          liveCard.update = () => progress.update(of);
          liveSlot.append(asked, progress.card);
        }
      }
    }
    liveCard.update();
  }

  /** True while the reader is at the end of the conversation; only then does new text move the view along. */
  let following = true;
  function followEnd(force = false) {
    if (force) following = true;
    if (following) messages.scrollTop = messages.scrollHeight;
    toBottom.hidden = following;
  }

  function renderControls() {
    const usable = live(chat.guard);
    const locked = !usable || chat.busy || Boolean(chat.pending) || holdings.busy();
    const working = (chat.attempt !== null && chat.attempt.phase !== "failed") || holdings.busy();
    el("chat-form").setAttribute("aria-busy", String(chat.busy || holdings.busy()));
    el("chat-form").classList.toggle("has-files", pictures.count() > 0);
    el("chat-send").setAttribute("aria-busy", String(working));
    for (const id of ["chat-new", "chat-send", "chat-lynch", "chat-currency"]) el(id).disabled = locked;
    el("chat-screenshot").disabled = !usable || chat.busy || holdings.busy();
    // Read-only rather than disabled: the text stays readable, selectable and focused while a question is answered.
    input.disabled = !usable;
    input.readOnly = locked;
  }

  function render() {
    el("chat-title").textContent = chat.thread?.title ?? "新对话";
    renderList();
    const replaced = renderLog();
    renderLive();
    renderControls();
    updateContext();
    followEnd(replaced);
  }

  function setThread(thread) {
    chat.thread = thread;
    const { id, title, updatedAt } = thread;
    chat.threads = [{ id, title, updatedAt }, ...chat.threads.filter((t) => t.id !== id)];
  }

  function dropAttempt() {
    chat.attempt?.watch?.stop();
    chat.attempt = null;
  }

  function clearComposer() {
    input.value = "";
    feedback.textContent = "";
    announce("");
    dropAttempt();
    chat.pending = null;
    chat.undos.clear();
    chat.deleteId = null;
  }

  function reset() {
    chat.epoch = 0;
    chat.guard = null;
    chat.threads = [];
    chat.thread = null;
    chat.busy = false;
    chat.loading = false;
    chat.everything = false;
    clearComposer();
    holdings.wipe();
    pictures.wipe();
    const ready = el("chat-ready");
    ready.dataset.status = "pending";
    ready.textContent = "检查中…";
    showStatus(false);
    clear(el("advisor-providers"));
    render();
  }

  async function connected(guard) {
    const ready = el("chat-ready");
    if (guard.expectedMode === "demo") {
      renderReady(null);
      if (!Array.isArray(state.advisorProviders)) {
        try {
          const value = await api.advisor.providers({ ...guard });
          state.advisorProviders = value.providers;
          document.dispatchEvent(new Event("chaosland:providers"));
        } catch {
          // ignore; Settings card still renders fallback presence
        }
      }
      return;
    }
    try {
      const value = await api.advisor.providers({ ...guard });
      state.advisorProviders = value.providers;
      document.dispatchEvent(new Event("chaosland:providers"));
      if (!live(guard) || value.ledgerMode !== guard.expectedMode) return;
      renderReady(value);
    } catch {
      if (!live(guard)) return;
      ready.dataset.status = "offline";
      ready.textContent = "AI 状态未知";
    }
  }

  async function load(guard) {
    if (!live(guard) || chat.epoch === guard.modeEpoch) return;
    chat.guard = guard;
    chat.epoch = guard.modeEpoch;
    chat.busy = true;
    chat.loading = true;
    render();
    void connected(guard);
    try {
      const result = await api.chat.list();
      if (!live(guard) || result.ledgerMode !== guard.expectedMode) return;
      chat.threads = result.threads;
      const first = chat.threads[0];
      if (first) {
        const body = await api.chat.get({ threadId: first.id });
        if (!live(guard) || body.ledgerMode !== guard.expectedMode) return;
        chat.thread = body.thread;
      }
    } catch (err) {
      if (live(guard)) failure(err);
    } finally {
      if (live(guard)) {
        chat.busy = false;
        chat.loading = false;
        render();
      }
    }
  }

  async function change(fn, focus = false) {
    const guard = chat.guard;
    if (!live(guard) || chat.busy || chat.pending) return;
    chat.busy = true;
    render();
    try {
      await fn(guard);
    } catch (err) {
      if (live(guard)) failure(err);
    } finally {
      if (live(guard)) {
        chat.busy = false;
        render();
        if (focus) openChat(true);
      }
    }
  }

  function select(id) {
    return change(async (guard) => {
      const result = await api.chat.get({ threadId: id });
      if (!live(guard) || result.ledgerMode !== guard.expectedMode) return;
      clearComposer();
      chat.thread = result.thread;
    }, true);
  }

  function add() {
    return change(async (guard) => {
      const result = await api.chat.create({ ...guard });
      if (!live(guard) || result.ledgerMode !== guard.expectedMode) return;
      clearComposer();
      setThread(result.thread);
    }, true);
  }

  function remove(id) {
    return change(async (guard) => {
      const result = await api.chat.delete({ threadId: id, ...guard });
      if (!live(guard) || result.ledgerMode !== guard.expectedMode) return;
      chat.threads = chat.threads.filter((t) => t.id !== id);
      chat.deleteId = null;
      if (chat.thread?.id === id) {
        chat.thread = null;
        clearComposer();
      }
    });
  }

  function text(value) {
    return { kind: "text", text: value };
  }

  /** Saves a finished exchange. The number keeps a repeated save of the same exchange from being stored twice. */
  async function saveTurn({ question, reply, clientId, askedAt }, guard, stillWanted = () => live(guard)) {
    const result = await api.chat.append({ threadId: chat.thread?.id ?? null, question, reply, clientId, askedAt, ...guard });
    if (!stillWanted() || result.ledgerMode !== guard.expectedMode) return false;
    adoptThread(result.thread);
    document.dispatchEvent(new Event("chaosland:chat-reply"));
    return true;
  }

  /** The first message of a new conversation gives it its number; the messages on screen stay as they are. */
  function adoptThread(thread) {
    if (chat.thread === null && log.id === null && log.epoch === chat.epoch) log.id = thread.id;
    setThread(thread);
  }

  async function targetFor(raw, guard, allowOtherHoldings = false) {
    const selection = scope().holding;
    const requested = raw?.trim() ?? "";
    const key =
      !requested || /^(?:当前|目前)?选中(?:的标的|标的)?$|^这只(?:股票|标的)?$/.test(requested) ? selection?.symbol : requested;
    if (!key) return null;
    const normalized = key.toUpperCase();
    if (allowOtherHoldings) {
      for (const group of state.overview?.groups ?? []) {
        const holding = group.rows.find(
          (row) => row.symbol.toUpperCase() === normalized || row.name.toUpperCase() === normalized,
        );
        if (holding?.assetClassLabel !== "现金" && holding?.symbol) return { symbol: holding.symbol, displayName: holding.name };
      }
    }
    const result = await api.advisor.candidates();
    if (!live(guard) || result.ledgerMode !== guard.expectedMode) return null;
    const candidates = result.candidates.filter(
      (item) =>
        item.symbol.toUpperCase() === normalized ||
        item.displayName.split("（")[0].toUpperCase() === normalized ||
        item.displayName.toUpperCase() === normalized ||
        (normalized === "苹果" && item.symbol === "AAPL"),
    );
    return candidates.length === 1 ? candidates[0] : null;
  }

  async function evaluate(route, guard) {
    const picked = await targetFor(route.target, guard);
    if (!picked) return text("没找到这只股票，先点选或写全名。");
    const view = await api.advisor.lynch({ instrumentId: picked.instrumentId });
    if (!live(guard) || view.ledgerMode !== guard.expectedMode) return null;
    if (view.blocked || !view.verified || !view.scoreFactId || !Object.hasOwn(view.factDetails, view.scoreFactId)) {
      return { ...text(view.blockedReason ?? "数字出处核对未通过，未显示。"), failed: true };
    }
    const paragraphs = [
      [
        { type: "text", text: `${view.displayName} · 林奇评估：${view.scoreText} ${view.scoreUnit} ` },
        { type: "fact", factId: view.scoreFactId },
      ],
      [{ type: "text", text: view.verdictLabel }],
      ...view.sections.map((s) => s.segments),
    ];
    return {
      kind: "answer",
      symbols: [view.symbol],
      evaluation: { instrumentId: view.instrumentId, category: view.category, knownAt: view.knownAt, name: view.displayName },
      paragraphs,
      factDetails: view.factDetails,
      footer: view.footer,
      toolTraces: [{ tool: "lynch", label: "林奇评估", ok: true }, ...checkedNumbersTrace(paragraphs)],
    };
  }

  function replyPlainText(reply) {
    if (!reply) return "";
    if (reply.kind === "text") return typeof reply.text === "string" ? reply.text : "";
    if (reply.kind === "answer" && Array.isArray(reply.paragraphs)) {
      return reply.paragraphs
        .map((segs) =>
          (Array.isArray(segs) ? segs : [])
            .map((seg) => (seg?.type === "text" ? seg.text : seg?.type === "fact" ? "[出处]" : ""))
            .join(""),
        )
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }

  function recentHistory() {
    const turns = chat.thread?.turns ?? [];
    const out = [];
    for (const turn of turns.slice(-6)) {
      const q = typeof turn.question === "string" ? turn.question.trim().slice(0, input.maxLength) : "";
      const a = replyPlainText(turn.reply).trim().slice(0, 4000);
      if (q) out.push({ question: q, answer: a });
    }
    return out;
  }

  function captureAskView() {
    const selected = scope().holding;
    const date =
      state.activeTab === "portfolio" && state.overview?.availableDates.at(-1) !== state.selectedDate ? state.selectedDate : null;
    return {
      page: WORKBENCH_PAGES[state.activeTab],
      ...(selected?.symbol ? { symbol: selected.symbol } : {}),
      ...(date && !state.overview?.isEmpty ? { date } : {}),
    };
  }

  async function ask({ question, clientId, attemptId, view, choice }, guard) {
    const history = recentHistory();
    const answer = await api.advisor.ask({
      question,
      view,
      clientId,
      attemptId,
      ...choice,
      ...(history.length > 0 ? { history } : {}),
      ...guard,
    });
    if (!live(guard) || answer.ledgerMode !== guard.expectedMode) return null;
    const toolTraces = answer.toolTraces ?? [];
    if (!answer.verified || answer.failed) {
      const reason = Array.isArray(answer.paragraphs)
        ? answer.paragraphs
            .map((p) => (Array.isArray(p) ? p.map((s) => (s && typeof s.text === "string" ? s.text : "")).join("") : ""))
            .filter(Boolean)
            .join("\n")
            .trim()
        : "";
      // The assistant could not answer at all: nothing is saved and the question can be sent again.
      if (answer.failed) throw new Error(reason);
      return { ...text(reason || "数字出处核对未通过，未显示。"), failed: true, toolTraces };
    }
    const symbols = [
      ...new Set(
        Object.values(answer.factDetails)
          .map((detail) => detail.instrumentSymbol)
          .filter(Boolean),
      ),
    ];
    const footerParts = [answer.footer, answer.modeLabel, answer.usage].filter(Boolean);
    return {
      kind: "answer",
      symbols,
      paragraphs: answer.paragraphs,
      factDetails: answer.factDetails,
      footer: footerParts.join(" · "),
      toolTraces,
    };
  }

  async function propose(route, question, guard) {
    let args = {};
    let title;
    let detail;
    switch (route.command) {
      case "sync.trigger":
        title = "立即同步";
        detail = guard.expectedMode === "demo" ? "刷新演示账本" : "同步已连接来源";
        break;
      case "advisor.tasks.add": {
        if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(route.time)) return text("时间格式如 09:00。");
        const picked = await targetFor(route.target, guard);
        if (!picked) return text("没找到这只股票，先点选或写全名。");
        title = "新增每日林奇评估";
        detail = `每天 ${route.time} 评估${picked.displayName}`;
        args = { instrumentId: picked.instrumentId, time: route.time };
        break;
      }
      case "advisor.saveLynch": {
        const previous = chat.thread?.turns.findLast((t) => t.reply.evaluation)?.reply.evaluation;
        if (!previous) return text("先做一次林奇评估。");
        title = "保存林奇报告";
        detail = `保存当前林奇报告：${previous.name}`;
        args = { instrumentId: previous.instrumentId, category: previous.category, knownAt: previous.knownAt };
        break;
      }
      case "notes.suggest": {
        const picked = await targetFor(route.target, guard, true);
        if (!picked) return text("没找到这个标的，先点选或写全名。");
        title = "生成持仓逻辑修改建议";
        detail = `起草${picked.displayName}的修改建议，原文不变`;
        args = { instrument: picked.symbol };
        break;
      }
      default:
        return text("对话里不能执行这项操作。");
    }
    if (!live(guard)) return null;
    chat.pending = {
      question,
      askedAt: new Date().toISOString(),
      threadId: chat.thread?.id ?? null,
      guard,
      reply: {
        kind: "action",
        action: { id: crypto.randomUUID(), status: "pending", command: route.command, title, detail, args },
      },
    };
    return null;
  }

  async function decide(turn, decision) {
    const guard = turn.guard;
    if (!live(guard) || chat.busy || chat.pending !== turn) return;
    chat.busy = true;
    feedback.textContent = "";
    render();
    try {
      const { id, command, args, detail } = turn.reply.action;
      const result = await api.chat.updateAction({
        threadId: turn.threadId,
        actionId: id,
        question: turn.question,
        command,
        args,
        detail,
        decision,
        ...guard,
      });
      if (!live(guard) || result.ledgerMode !== guard.expectedMode) return;
      chat.pending = null;
      adoptThread(result.thread);
      if (decision === "confirm" && command === "sync.trigger") {
        void refreshSyncHistory();
        void refreshPortfolio();
      }
      if (
        decision === "confirm" &&
        (command === "advisor.tasks.add" || command === "advisor.saveLynch") &&
        state.activeTab === "advisor"
      ) {
        void loadAdvisorPage().catch((err) => {
          if (live(guard)) failure(err);
        });
      }
      if (decision === "confirm" && command === "notes.suggest" && state.activeTab === "notes") {
        void loadNoteProposals().catch((err) => {
          if (live(guard)) failure(err);
        });
      }
    } catch (err) {
      if (live(guard)) {
        chat.pending = null;
        // Not offered again: it may have been carried out although the answer got lost.
        chat.attempt = {
          question: turn.question,
          askedAt: turn.askedAt,
          phase: "failed",
          noRetry: true,
          problem: "结果未确认，请到对应页面查看，勿重复执行。",
        };
        failure(err);
      }
    } finally {
      if (live(guard)) {
        chat.busy = false;
        render();
        if (!chat.pending) focusInput();
      }
    }
  }

  async function applyView(route, guard) {
    if (route.key === "date" && !state.overview?.availableDates.includes(route.value)) {
      return { reply: text("这天没有记录，视图未变。") };
    }
    const result = await applyWorkbenchView(route, {
      read: (key) => currentView()[key],
      write: async (key, value) => {
        if (!live(guard)) return false;
        if (key === "tab") {
          switchTab(value);
          return true;
        }
        return refreshPortfolio({ [key]: value });
      },
    });
    if (result.status === "applied") return { reply: { kind: "view", text: `已切到${route.label}` }, undo: result.undo };
    return { reply: text(result.status === "unchanged" ? `已经是${route.label}。` : "切换失败，请重试。") };
  }

  async function performUndo(index = Array.from(chat.undos.keys()).at(-1)) {
    const undo = chat.undos.get(index);
    if (!undo || !(await undo())) return false;
    chat.undos.delete(index);
    return true;
  }

  function undoReply(restored) {
    return restored ? { kind: "view", text: "已恢复之前的视图" } : text("没有可撤销的操作。");
  }

  function undoFromButton(index) {
    return change(async (guard) => {
      const reply = undoReply(await performUndo(index));
      if (!live(guard)) return;
      const exchange = { question: "撤销刚才的操作", reply, clientId: crypto.randomUUID(), askedAt: new Date().toISOString() };
      await saveTurn(exchange, guard);
    }, true);
  }

  /** Back to the question box, unless the user went on to something else on the page meanwhile. */
  function focusInput() {
    const active = document.activeElement;
    if (!active || active === document.body || el("chat-panel").contains(active)) input.focus();
  }

  /** Carries out the request. Returns its reply (and how to undo it), or nothing once it waits for a decision. */
  async function answerTo(attempt, guard) {
    const { question } = attempt;
    const route = routeWorkbenchPrompt(question);
    switch (route.type) {
      case "refuse": {
        const refused = { tool: "trade", label: "交易指令", ok: false, summary: "只用于研究和记账，不能买卖" };
        return { reply: { ...text(route.message), toolTraces: [refused] } };
      }
      case "undo":
        return { reply: undoReply(await performUndo()) };
      case "view":
        return applyView(route, guard);
      case "lynch":
        return { reply: await evaluate(route, guard) };
      case "action":
        return { reply: await propose(route, question, guard) };
      default:
        return { reply: await ask(attempt, guard) };
    }
  }

  /**
   * Works on one question until its checked reply is saved. Until then nothing is written and the typed text stays in
   * the box, so a failure never loses it. A newer run of the same question makes an older one that still comes back
   * count for nothing.
   */
  async function run(attempt) {
    const guard = chat.guard;
    const turn = {};
    const current = () => live(guard) && chat.attempt === attempt && attempt.turn === turn;
    attempt.watch?.stop();
    // Every run gets a fresh attemptId for live progress routing while keeping clientId stable for dedup.
    Object.assign(attempt, {
      turn,
      attemptId: crypto.randomUUID(),
      // Trying again uses the service picked now: switching to another one is what a failure asks for.
      choice: chatAiChoice(),
      phase: "working",
      stage: "",
      label: "",
      draft: "",
      slow: false,
      problem: "",
    });
    attempt.lastSign = Date.now();
    attempt.watch = createActivityWatch({
      timings: CHAT_TIMINGS,
      later: (fn, ms) => setTimeout(fn, ms),
      cancel: (id) => clearTimeout(id),
      onSlow: () => {
        if (!current() || attempt.phase !== "working") return;
        attempt.slow = true;
        announce("正在整理回复，请稍候…");
        refreshLive();
      },
      onQuiet: () => {
        if (!current()) return;
        attempt.phase = "quiet";
        attempt.problem = `暂时还没有回复，最后一次动静在 ${chatClock(attempt.lastSign)}`;
        announce(attempt.problem);
        refreshLive();
      },
    });
    chat.attempt = attempt;
    chat.busy = true;
    feedback.textContent = "";
    announce("已发送，正在处理");
    render();
    followEnd(true);
    try {
      if (!attempt.reply) {
        const { reply, undo } = await answerTo(attempt, guard);
        if (!current()) return;
        if (chat.pending) {
          dropAttempt();
          clearSent(attempt);
          announce("请确认是否执行");
          document.dispatchEvent(new Event("chaosland:chat-reply"));
          return;
        }
        if (!reply) throw new Error("没有完成，请重试。");
        attempt.reply = reply;
        if (undo) chat.undos.set(chat.thread?.turns.length ?? 0, undo);
      }
      if (!(await saveTurn(attempt, guard, current))) {
        if (current()) throw new Error("没有完成，请重试。");
        return;
      }
      dropAttempt();
      clearSent(attempt);
      announce("");
    } catch (err) {
      if (!current()) return;
      attempt.watch.stop();
      attempt.phase = "failed";
      const reason = extractFriendlyError(err);
      attempt.problem = attempt.reply ? `这条回复还没有保存：${reason}` : reason;
      announce(`没有完成：${attempt.problem}`);
      document.dispatchEvent(new Event("chaosland:chat-reply"));
    } finally {
      // Still this run's turn: finished, waiting for a decision, or failed (never taken over by a newer one).
      if (live(guard) && attempt.turn === turn) {
        chat.busy = false;
        render();
        if (!chat.pending) focusInput();
        else if (el("chat-panel").contains(document.activeElement) || document.activeElement === document.body)
          liveSlot.querySelector('.ai-action[data-status="pending"] .primary-btn')?.focus();
      }
    }
  }

  function refreshLive() {
    renderLive();
    followEnd();
  }

  /** Empties the box once its question is safely saved (or waits for a decision); another draft is left alone. */
  function clearSent(attempt) {
    if (attempt.typed && input.value.trim() === attempt.question) input.value = "";
  }

  /** Puts waiting pictures and typed holdings into the draft card, or carries out a sentence about the open draft. */
  async function sendHoldings(words, intent = null) {
    const guard = chat.guard;
    if (chat.attempt?.phase === "failed") {
      dropAttempt();
      render();
    }
    let taken = false;
    if (intent && intent.kind !== "start") taken = await holdings.follow(intent, words);
    else {
      const sent = await holdings.send({ words, pictures: pictures.list() });
      if (!live(guard)) return;
      pictures.remove(sent.done);
      taken = sent.textTaken;
    }
    if (!live(guard)) return;
    // Whatever did not get through stays in the box, so it can be corrected and sent again.
    if (taken && input.value.trim() === words) input.value = "";
    pictures.render();
    focusInput();
  }

  /** Shows the draft card from its beginning, or its end (a correction waiting there). */
  function revealHoldings(end) {
    following = false;
    const slot = el("chat-holdings-slot");
    messages.scrollTop = end ? messages.scrollHeight : slot.offsetTop - messages.offsetTop;
    following = isChatAtEnd(messages);
    toBottom.hidden = following;
  }

  /** Notes in the conversation what was written to the ledger (the ledger itself is already final here). */
  async function keepHoldings({ question, askedAt, clientId, message }, guard) {
    const save = () => saveTurn({ question, askedAt, clientId, reply: text(message) }, guard);
    if (!live(guard)) return;
    // Written from the full page while a question is being answered: that question keeps the panel busy itself.
    const alone = !chat.busy;
    if (alone) chat.busy = true;
    render();
    try {
      await save().catch(() => (live(guard) ? save() : false));
    } catch {
      if (live(guard)) feedback.textContent = `${message} 这条记录没能存进对话。`;
    } finally {
      if (live(guard)) {
        if (alone) chat.busy = false;
        render();
        followEnd(true);
      }
    }
  }

  /** Sends the typed text, or one of the suggested questions as it is (a typed draft then stays in the box). */
  function send(suggested) {
    const question = suggested ?? input.value.trim();
    if (!live(chat.guard) || chat.busy || chat.pending || holdings.busy()) return undefined;
    // A suggested question is never about the pictures or the words waiting in the box.
    if (suggested === undefined) {
      if (pictures.count() > 0) return sendHoldings(question);
      const intent = question
        ? chatHoldingsIntent(question, holdings.active(), holdings.names(), holdings.accountLabels())
        : null;
      if (intent) return sendHoldings(question, intent);
    }
    if (!question) return undefined;
    const failed = chat.attempt;
    // The same question again after a failure keeps its number, so it can never be saved twice.
    if (failed?.phase === "failed" && !failed.noRetry && failed.question === question) return run(failed);
    return run({
      question,
      typed: suggested === undefined,
      clientId: crypto.randomUUID(),
      view: captureAskView(),
      askedAt: new Date().toISOString(),
    });
  }

  function retry(attempt) {
    if (!live(chat.guard) || chat.attempt !== attempt || attempt.phase === "working" || attempt.noRetry) return undefined;
    return run(attempt);
  }

  /** Live progress of the question on screen; it changes only what is shown and is never saved. */
  function onStatus(status) {
    const attempt = chat.attempt;
    if (!attempt || attempt.attemptId !== status.attemptId || status.modeEpoch !== chat.guard?.modeEpoch) return;
    if (attempt.phase === "failed" || attempt.reply || status.stage === "idle") return;
    attempt.watch.touch();
    attempt.lastSign = Date.now();
    if (attempt.phase === "quiet") {
      attempt.phase = "working";
      attempt.problem = "";
    }
    attempt.stage = status.stage;
    attempt.label = status.label ?? "";
    if (status.stage === "writing") attempt.draft = status.draft ?? attempt.draft;
    else if (status.stage !== "verifying") attempt.draft = "";
    refreshLive();
  }

  function insertPrompt(value, replace = false) {
    openChat(true);
    if (!input.disabled && !input.readOnly) input.value = (replace ? value : `${input.value}${value}`).slice(0, input.maxLength);
  }

  registerDraftWiper(reset);
  document.addEventListener("chaosland:mode", () => void load(captureFormGuard()));
  document.addEventListener("chaosland:view", updateContext);
  document.addEventListener("chaosland:tab", (event) => {
    // Another page starts by following what is picked there.
    if (event.detail.tab !== chat.tab) chat.everything = false;
    chat.tab = event.detail.tab;
  });
  api.chat.onStatus(onStatus);
  document.addEventListener("chaosland:providers-refresh", () => void checkProviders(true));
  document.addEventListener("chaosland:ai-saved", () => void checkProviders(false));
  el("chat-new").addEventListener("click", () => void add());
  el("chat-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void send();
  });
  input.addEventListener("keydown", (event) => {
    if (!isChatSendKey(event)) return;
    event.preventDefault();
    if (!event.repeat) void send();
  });
  input.addEventListener("paste", (event) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    // Text copied together with a picture of itself (from a table, say) is pasted as text.
    if (files.length === 0 || event.clipboardData.getData("text/plain")) return;
    event.preventDefault();
    pictures.add(files);
  });

  const panel = el("ai-panel");
  const holdsFiles = (event) => event.dataTransfer?.types.includes("Files") === true;
  const showDrop = (shown) => {
    el("chat-drop").hidden = !shown;
  };
  panel.addEventListener("dragover", (event) => {
    if (!holdsFiles(event)) return;
    event.preventDefault();
    showDrop(live(chat.guard));
  });
  panel.addEventListener("dragleave", (event) => {
    if (!(event.relatedTarget instanceof Node) || !panel.contains(event.relatedTarget)) showDrop(false);
  });
  panel.addEventListener("drop", (event) => {
    if (!holdsFiles(event)) return;
    event.preventDefault();
    showDrop(false);
    if (!live(chat.guard)) return;
    setAiTab("chat");
    pictures.add(Array.from(event.dataTransfer.files));
  });

  messages.addEventListener("scroll", () => {
    following = isChatAtEnd(messages);
    toBottom.hidden = following;
  });
  toBottom.addEventListener("click", () => {
    followEnd(true);
    messages.focus();
  });
  // A growing question box, a wider panel or a reopened one keeps the end in view for a reader who was there.
  new ResizeObserver(() => followEnd()).observe(messages);
  el("chat-ai-status").addEventListener("click", () => showStatus(el("ai-status-popover").hidden));
  el("advisor-providers-refresh").addEventListener("click", () => void checkProviders(true));
  el("ai-status-settings").addEventListener("click", () => {
    showStatus(false);
    showAiServices();
  });
  document.addEventListener("click", (event) => {
    if (el("ai-status-popover").hidden || !(event.target instanceof Element)) return;
    if (!event.target.closest("#ai-status-popover, #chat-ai-status")) showStatus(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || el("ai-status-popover").hidden) return;
    showStatus(false);
    el("chat-ai-status").focus();
  });
  el("chat-current").addEventListener("click", () => {
    const current = activeContextHolding();
    if (!current?.name) return;
    insertPrompt(current.name);
  });
  el("chat-lynch").addEventListener("click", () => insertPrompt("林奇评估", true));
  el("chat-currency").addEventListener("click", () => insertPrompt("换成人民币", true));
  el("chat-screenshot").addEventListener("click", () => void pictures.pick());
  const aiTabs = Array.from(document.querySelectorAll(".ai-tabs [role=tab]"));
  for (const [index, tab] of aiTabs.entries()) {
    tab.addEventListener("keydown", (event) => {
      let next = -1;
      if (event.key === "ArrowRight") next = (index + 1) % aiTabs.length;
      else if (event.key === "ArrowLeft") next = (index - 1 + aiTabs.length) % aiTabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = aiTabs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      const target = aiTabs[next];
      target.focus();
      setAiTab(target.id === "source-tab" ? "source" : "chat");
    });
  }
  render();
  void load(captureFormGuard());
})();
