(() => {
  const chat = {
    epoch: 0,
    guard: null,
    threads: [],
    thread: null,
    pending: null,
    preview: null,
    undos: new Map(),
    busy: false,
    deleteId: null,
  };
  const input = el("chat-input");
  const list = el("chat-list");
  const messages = el("chat-messages");
  const feedback = el("chat-feedback");
  const live = (guard) => formGuardCurrent(guard);
  const ledgerName = () => (chat.guard?.expectedMode === "demo" ? "演示账本" : "正式账本");
  const failure = (err) => {
    feedback.textContent = extractFriendlyError(err);
  };

  function button(className, label, onClick, disabled = false) {
    const node = create("button", className, label);
    node.type = "button";
    node.disabled = disabled;
    node.addEventListener("click", onClick);
    return node;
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

  function updateContext() {
    const holding = state.selectedHolding;
    const page = WORKBENCH_PAGES[state.activeTab];
    const date = !state.modeSwitching && state.overview?.isEmpty === false ? state.selectedDate : null;
    el("chat-context").textContent = `当前视野：${page}${holding ? ` · ${holding.name}` : date ? ` · ${date}` : ""}`;
    const referenced = (chat.preview?.reply ?? chat.thread?.turns.at(-1)?.reply)?.symbols ?? [];
    const rows = el("holdings-groups");
    for (const row of rows.querySelectorAll(".is-current-holding, .is-ai-referenced")) {
      row.classList.remove("is-current-holding", "is-ai-referenced");
      row.querySelector(".holding-select").setAttribute("aria-pressed", "false");
    }
    if (holding?.symbol) {
      for (const row of rows.querySelectorAll(`tr[data-holding-symbol="${CSS.escape(holding.symbol)}"]`)) {
        row.classList.add("is-current-holding");
        row.querySelector(".holding-select").setAttribute("aria-pressed", "true");
      }
    }
    for (const symbol of referenced) {
      for (const row of rows.querySelectorAll(`tr[data-holding-symbol="${CSS.escape(symbol)}"]`))
        row.classList.add("is-ai-referenced");
    }
    el("chat-current").disabled = !holding || !live(chat.guard) || chat.busy || Boolean(chat.pending);
  }

  function localDay(value) {
    return new Date(value).toDateString();
  }

  function renderList() {
    clear(list);
    if (chat.threads.length === 0) {
      list.append(create("p", "ai-empty", "还没有对话记录"));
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
        const open = button("thread-open", t.title, () => void select(t.id), locked);
        open.dataset.threadId = t.id;
        open.setAttribute("aria-current", String(current));
        open.title = t.title;
        row.append(open);
        if (chat.deleteId === t.id) {
          row.append(button("thread-delete", "删除", () => void remove(t.id), locked));
          const cancel = button(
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
          const removeButton = button(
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
    card.append(create("strong", "", action.title), create("p", "", `目标：${ledgerName()} · ${action.detail}`));
    if (action.status === "pending") {
      card.append(
        button("primary-btn", chat.busy ? "正在处理…" : "确认执行", () => void decide(turn, "confirm"), chat.busy),
        document.createTextNode(" "),
        button("secondary-btn", "取消", () => void decide(turn, "cancel"), chat.busy),
      );
    } else {
      const status = { confirmed: "已执行", cancelled: "已取消", failed: "未完成" }[action.status];
      card.append(create("p", "", `${status} · ${action.message}`));
    }
    return card;
  }

  function renderTurn(turn, index) {
    const wrapper = create("article", "ai-turn");
    wrapper.append(create("p", "ai-question", turn.question));
    const reply = turn.reply;
    if (!reply) {
      wrapper.append(create("p", "ai-reply", "正在处理…"));
    } else if (reply.kind === "action") {
      wrapper.append(renderAction(reply.action, turn));
    } else if (reply.kind === "view") {
      const strip = create("div", "ai-execution", `✓ ${reply.text}`);
      if (chat.undos.has(index) && live(chat.guard)) {
        strip.append(button("secondary-btn", "撤销", () => void undoFromButton(index), chat.busy || Boolean(chat.pending)));
      }
      wrapper.append(strip);
    } else if (reply.kind === "answer") {
      const body = create("div", "ai-reply");
      for (const segments of reply.paragraphs) {
        const paragraph = create("p");
        renderSegments(paragraph, segments, reply.factDetails);
        body.append(paragraph);
      }
      if (reply.footer) body.append(create("p", "hint-text", reply.footer));
      wrapper.append(body);
    } else {
      wrapper.append(create("p", "ai-reply", reply.text));
    }
    return wrapper;
  }

  function render() {
    el("chat-title").textContent = chat.thread?.title ?? "新对话";
    renderList();
    clear(messages);
    const turns = chat.thread?.turns ?? [];
    if (turns.length === 0 && !chat.pending && !chat.preview) {
      messages.append(create("p", "ai-empty", "可以问「我一共有多少资产？」，也可以说「按市场分组」。"));
    }
    for (const [index, turn] of turns.entries()) messages.append(renderTurn(turn, index));
    if (chat.pending) messages.append(renderTurn(chat.pending, turns.length));
    if (chat.preview) messages.append(renderTurn(chat.preview, turns.length));
    messages.scrollTop = messages.scrollHeight;
    const disabled = !live(chat.guard) || chat.busy;
    el("chat-new").disabled = disabled || Boolean(chat.pending);
    for (const id of ["chat-send", "chat-lynch", "chat-currency"]) el(id).disabled = disabled || Boolean(chat.pending);
    el("chat-screenshot").disabled = disabled;
    input.disabled = disabled || Boolean(chat.pending);
    updateContext();
  }

  function setThread(thread) {
    chat.thread = thread;
    const { id, title, updatedAt } = thread;
    chat.threads = [{ id, title, updatedAt }, ...chat.threads.filter((t) => t.id !== id)];
  }

  function clearComposer() {
    input.value = "";
    feedback.textContent = "";
    chat.preview = null;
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
    clearComposer();
    const ready = el("chat-ready");
    ready.dataset.status = "pending";
    ready.textContent = "正在检查本机 AI…";
    render();
  }

  async function connected(guard) {
    const ready = el("chat-ready");
    if (guard.expectedMode === "demo") {
      ready.dataset.status = "offline";
      ready.textContent = "演示账本 · 本地问答";
      return;
    }
    try {
      const value = await api.advisor.providers({ ...guard });
      if (!live(guard) || value.ledgerMode !== guard.expectedMode) return;
      const ok = value.assistantReady === true;
      ready.dataset.status = ok ? "ok" : "offline";
      ready.textContent = ok ? "本机 AI 就绪" : "可使用本地问答";
    } catch {
      if (!live(guard)) return;
      ready.dataset.status = "offline";
      ready.textContent = "暂时无法确认 AI 状态";
    }
  }

  async function load(guard) {
    if (!live(guard) || chat.epoch === guard.modeEpoch) return;
    chat.guard = guard;
    chat.epoch = guard.modeEpoch;
    chat.busy = true;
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

  async function saveTurn(question, reply, guard) {
    chat.preview = { question, reply };
    const result = await api.chat.append({ threadId: chat.thread?.id ?? null, question, reply, ...guard });
    if (!live(guard) || result.ledgerMode !== guard.expectedMode) return;
    setThread(result.thread);
    chat.preview = null;
  }

  async function targetFor(raw, guard, allowOtherHoldings = false) {
    const selection = state.selectedHolding;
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
    if (!picked) return text("没有找到唯一可评估的股票。请先点选一只股票，或写出它的完整名称。");
    const view = await api.advisor.lynch({ instrumentId: picked.instrumentId });
    if (!live(guard) || view.ledgerMode !== guard.expectedMode) return null;
    if (view.blocked || !view.verified || !view.scoreFactId || !Object.hasOwn(view.factDetails, view.scoreFactId)) {
      return text(view.blockedReason ?? "这份评估没有通过出处核对，暂不能显示。");
    }
    return {
      kind: "answer",
      symbols: [view.symbol],
      evaluation: { instrumentId: view.instrumentId, category: view.category, knownAt: view.knownAt, name: view.displayName },
      paragraphs: [
        [
          { type: "text", text: `${view.displayName} · 林奇评估：${view.scoreText} ${view.scoreUnit} ` },
          { type: "fact", factId: view.scoreFactId },
        ],
        [{ type: "text", text: view.verdictLabel }],
        ...view.sections.map((s) => s.segments),
      ],
      factDetails: view.factDetails,
      footer: view.footer,
    };
  }

  async function ask(question, guard) {
    const selected = state.selectedHolding;
    const date = state.overview?.availableDates.at(-1) !== state.selectedDate ? state.selectedDate : null;
    const view = {
      page: WORKBENCH_PAGES[state.activeTab],
      ...(selected?.symbol ? { symbol: selected.symbol } : {}),
      ...(date && !state.overview?.isEmpty ? { date } : {}),
    };
    const answer = await api.advisor.ask({ question, view, ...guard });
    if (!live(guard) || answer.ledgerMode !== guard.expectedMode) return null;
    if (!answer.verified) return text("这次回答没能核对出处，已停止显示。请稍后再试。");
    const symbols = [
      ...new Set(
        Object.values(answer.factDetails)
          .map((detail) => detail.instrumentSymbol)
          .filter(Boolean),
      ),
    ];
    return {
      kind: "answer",
      symbols,
      paragraphs: answer.paragraphs,
      factDetails: answer.factDetails,
      footer: `${answer.footer} · ${answer.modeLabel}`,
    };
  }

  async function propose(route, question, guard) {
    let args = {};
    let title;
    let detail;
    switch (route.command) {
      case "sync.trigger":
        title = "立即同步一次";
        detail =
          guard.expectedMode === "demo"
            ? "刷新演示持仓和同步记录，不访问真实账户。"
            : "从已连接的数据来源读取持仓和行情，更新本机账本。不进行交易。";
        break;
      case "advisor.tasks.add": {
        if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(route.time)) return text("请给出有效的每日时间，例如 09:00。");
        const picked = await targetFor(route.target, guard);
        if (!picked) return text("没有找到唯一可评估的股票。请先点选一只股票，或写出它的完整名称。");
        title = "新增每日林奇评估";
        detail = `每天 ${route.time} 评估${picked.displayName}，报告会保存在这个账本。`;
        args = { instrumentId: picked.instrumentId, time: route.time };
        break;
      }
      case "advisor.saveLynch": {
        const previous = chat.thread?.turns.findLast((t) => t.reply.evaluation)?.reply.evaluation;
        if (!previous) return text("这段对话还没有通过出处核对的林奇评估。请先评估，再保存报告。");
        title = "保存林奇报告";
        detail = `将${previous.name}的这次评估保存到本账本的历史报告，不改变持仓。`;
        args = { instrumentId: previous.instrumentId, category: previous.category, knownAt: previous.knownAt };
        break;
      }
      case "notes.suggest": {
        const picked = await targetFor(route.target, guard, true);
        if (!picked) return text("没有找到对应标的。请先点选一个标的，或写出它的完整名称。");
        title = "生成持仓逻辑修改建议";
        detail = `为${picked.displayName}已有的持仓逻辑起草建议。原文不变，采纳还需要另行确认。`;
        args = { instrument: picked.symbol };
        break;
      }
      default:
        return text("这项操作不能在对话中执行。");
    }
    if (!live(guard)) return null;
    chat.preview = null;
    chat.pending = {
      question,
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
      setThread(result.thread);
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
        chat.preview = { question: turn.question, reply: text("未能确认结果。请在相应页面核对，不要重复执行。") };
        failure(err);
      }
    } finally {
      if (live(guard)) {
        chat.busy = false;
        render();
        if (!chat.pending) input.focus();
      }
    }
  }

  async function applyView(route, guard) {
    if (route.key === "date" && !state.overview?.availableDates.includes(route.value)) {
      return { reply: text("这个日期没有可查看的持仓记录，当前视图没有改变。") };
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
    if (result.status === "applied")
      return { reply: { kind: "view", text: `已替你切换视图：${route.label}` }, undo: result.undo };
    return { reply: text(result.status === "unchanged" ? `当前已经是这个视图：${route.label}。` : "没能切换视图，请稍后再试。") };
  }

  async function performUndo(index = Array.from(chat.undos.keys()).at(-1)) {
    const undo = chat.undos.get(index);
    if (!undo || !(await undo())) return false;
    chat.undos.delete(index);
    return true;
  }

  function undoReply(restored) {
    return restored ? { kind: "view", text: "已恢复之前的视图" } : text("目前没有可撤销的视图切换，或视图后来已改变。");
  }

  function undoFromButton(index) {
    return change(async (guard) => {
      const reply = undoReply(await performUndo(index));
      if (live(guard)) await saveTurn("撤销刚才的操作", reply, guard);
    }, true);
  }

  async function send() {
    const question = input.value.trim();
    const guard = chat.guard;
    if (!question || !live(guard) || chat.busy || chat.pending) return;
    chat.busy = true;
    feedback.textContent = "";
    input.value = "";
    chat.preview = { question };
    render();
    try {
      const route = routeWorkbenchPrompt(question);
      let reply;
      let undo;
      switch (route.type) {
        case "refuse":
          reply = text(route.message);
          break;
        case "undo":
          reply = undoReply(await performUndo());
          break;
        case "view":
          ({ reply, undo } = await applyView(route, guard));
          break;
        case "lynch":
          reply = await evaluate(route, guard);
          break;
        case "action":
          reply = await propose(route, question, guard);
          break;
        default:
          reply = await ask(question, guard);
      }
      if (!live(guard) || !reply) return;
      if (undo) chat.undos.set(chat.thread?.turns.length ?? 0, undo);
      await saveTurn(question, reply, guard);
    } catch (err) {
      if (live(guard)) {
        if (!chat.preview?.reply) chat.preview = { question, reply: text("这次没有完成，请稍后再试。") };
        failure(err);
      }
    } finally {
      if (live(guard)) {
        chat.busy = false;
        render();
        if (chat.pending) messages.querySelector('.ai-action[data-status="pending"] .primary-btn')?.focus();
        else input.focus();
      }
    }
  }

  function insertPrompt(value, replace = false) {
    openChat(true);
    if (!input.disabled) input.value = (replace ? value : `${input.value}${value}`).slice(0, input.maxLength);
  }

  registerDraftWiper(reset);
  document.addEventListener("chaosland:mode", () => void load(captureFormGuard()));
  document.addEventListener("chaosland:view", updateContext);
  el("chat-new").addEventListener("click", () => void add());
  el("chat-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void send();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    void send();
  });
  el("chat-current").addEventListener("click", () => insertPrompt(state.selectedHolding?.name ?? ""));
  el("chat-lynch").addEventListener("click", () => insertPrompt("林奇评估", true));
  el("chat-currency").addEventListener("click", () => insertPrompt("换成", true));
  el("chat-screenshot").addEventListener("click", () => switchTab("screenshot"));
  render();
  void load(captureFormGuard());
})();
