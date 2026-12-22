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
  const SUGGESTIONS = ["我一共有多少钱？", "最大的持仓是什么？", "按市场分组"];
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

  /** Shows which assistant answers (Copilot first, then Claude when both are signed in). */
  function renderReady(result) {
    const ready = el("chat-ready");
    if (chat.guard?.expectedMode === "demo") {
      ready.dataset.status = "offline";
      ready.textContent = "演示 · 本地问答";
      return;
    }
    const ok = result.assistantReady === true;
    const signedIn = result.providers.filter((p) => p.status === "logged_in");
    const active = signedIn.find((p) => p.provider === "copilot") ?? signedIn.find((p) => p.provider === "claude") ?? signedIn[0];
    ready.dataset.status = ok ? "ok" : "offline";
    ready.textContent = ok ? `${active ? active.name : "本机 AI"} 已就绪` : "本地问答";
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

  function updateContext() {
    const contextHolding = activeContextHolding();
    const page = WORKBENCH_PAGES[state.activeTab];
    const date =
      state.activeTab === "portfolio" && !state.modeSwitching && state.overview?.isEmpty === false ? state.selectedDate : null;
    el("chat-context").textContent = `当前：${page}${contextHolding ? ` · ${contextHolding.name}` : date ? ` · ${date}` : ""}`;
    const referenced = (chat.preview?.reply ?? chat.thread?.turns.at(-1)?.reply)?.symbols ?? [];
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
    el("chat-current").disabled = !contextHolding || !live(chat.guard) || chat.busy || Boolean(chat.pending);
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
    card.append(create("strong", "", action.title), create("p", "", `${ledgerName()} · ${action.detail}`));
    if (action.status === "pending") {
      const actions = create("div", "form-actions");
      actions.append(
        button("primary-btn small-btn", chat.busy ? "处理中…" : "执行", () => void decide(turn, "confirm"), chat.busy),
        button("secondary-btn small-btn", "取消", () => void decide(turn, "cancel"), chat.busy),
      );
      card.append(actions);
    } else {
      const status = { confirmed: "已执行", cancelled: "已取消", failed: "未完成" }[action.status];
      card.append(create("p", "ai-action-result", `${status} · ${action.message}`));
    }
    return card;
  }

  function renderTurn(turn, index) {
    const wrapper = create("article", "ai-turn");
    wrapper.append(create("p", "ai-question", turn.question));
    const reply = turn.reply;
    if (!reply) {
      const waiting = create("p", "ai-reply ai-waiting", "处理中");
      const dots = create("span", "ai-dots");
      dots.append(create("i"), create("i"), create("i"));
      waiting.append(dots);
      wrapper.append(waiting);
    } else if (reply.kind === "action") {
      wrapper.append(renderAction(reply.action, turn));
    } else if (reply.kind === "view") {
      const strip = create("div", "ai-execution");
      strip.append(create("span", "", `✓ ${reply.text}`));
      if (chat.undos.has(index) && live(chat.guard)) {
        strip.append(button("link-btn", "撤销", () => void undoFromButton(index), chat.busy || Boolean(chat.pending)));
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

  function renderWelcome() {
    const box = create("div", "ai-welcome");
    box.append(
      create("p", "ai-welcome-title", "想了解什么？"),
      create("p", "ai-welcome-desc", "直接提问，或让我切换视图、同步数据"),
    );
    const chips = create("div", "ai-suggestions");
    const locked = !live(chat.guard) || chat.busy;
    for (const prompt of SUGGESTIONS) chips.append(button("suggestion-btn", prompt, () => void send(prompt), locked));
    box.append(chips);
    return box;
  }

  function render() {
    el("chat-title").textContent = chat.thread?.title ?? "新对话";
    renderList();
    clear(messages);
    const turns = chat.thread?.turns ?? [];
    if (turns.length === 0 && !chat.pending && !chat.preview) messages.append(renderWelcome());
    for (const [index, turn] of turns.entries()) messages.append(renderTurn(turn, index));
    if (chat.pending) messages.append(renderTurn(chat.pending, turns.length));
    if (chat.preview) messages.append(renderTurn(chat.preview, turns.length));
    messages.scrollTop = messages.scrollHeight;
    const disabled = !live(chat.guard) || chat.busy;
    el("chat-form").setAttribute("aria-busy", String(chat.busy));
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
    const selection = activeContextHolding();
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
      return text(view.blockedReason ?? "数字出处核对未通过，未显示。");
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
      const q = typeof turn.question === "string" ? turn.question.trim().slice(0, 500) : "";
      const a = replyPlainText(turn.reply).trim().slice(0, 4000);
      if (q) out.push({ question: q, answer: a });
    }
    return out;
  }

  async function ask(question, guard) {
    const selected = activeContextHolding();
    const date =
      state.activeTab === "portfolio" && state.overview?.availableDates.at(-1) !== state.selectedDate ? state.selectedDate : null;
    const view = {
      page: WORKBENCH_PAGES[state.activeTab],
      ...(selected?.symbol ? { symbol: selected.symbol } : {}),
      ...(date && !state.overview?.isEmpty ? { date } : {}),
    };
    const history = recentHistory();
    const answer = await api.advisor.ask({ question, view, ...(history.length > 0 ? { history } : {}), ...guard });
    if (!live(guard) || answer.ledgerMode !== guard.expectedMode) return null;
    if (!answer.verified) {
      const reason = Array.isArray(answer.paragraphs)
        ? answer.paragraphs
            .map((p) => (Array.isArray(p) ? p.map((s) => (s && typeof s.text === "string" ? s.text : "")).join("") : ""))
            .filter(Boolean)
            .join("\n")
            .trim()
        : "";
      return text(reason || "数字出处核对未通过，未显示。");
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
        chat.preview = { question: turn.question, reply: text("结果未确认，请到对应页面查看，勿重复执行。") };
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
      if (live(guard)) await saveTurn("撤销刚才的操作", reply, guard);
    }, true);
  }

  /** Sends the typed text, or one of the suggested questions as it is (a typed draft then stays in the box). */
  async function send(suggested) {
    const question = suggested ?? input.value.trim();
    const guard = chat.guard;
    if (!question || !live(guard) || chat.busy || chat.pending) return;
    chat.busy = true;
    feedback.textContent = "";
    if (!suggested) input.value = "";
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
        if (!chat.preview?.reply) chat.preview = { question, reply: text("没有完成，请重试。") };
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
  document.addEventListener("chaosland:providers-refresh", () => void checkProviders(true));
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
  el("chat-ai-status").addEventListener("click", () => showStatus(el("ai-status-popover").hidden));
  el("advisor-providers-refresh").addEventListener("click", () => void checkProviders(true));
  el("ai-status-settings").addEventListener("click", () => {
    showStatus(false);
    switchTab("settings");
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
  el("chat-screenshot").addEventListener("click", () => switchTab("screenshot"));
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
