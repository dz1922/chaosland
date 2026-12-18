// 投资顾问 page: local AI assistant status, Peter Lynch evaluation, read-only 持仓问答, scheduled tasks, saved reports.

const advisor = {
  lastView: null,
  /** `{ expectedMode, modeEpoch }` the shown evaluation was produced for (saving it is bound to that ledger). */
  lastViewGuard: null,
  candidatesLoadedFor: null,
  /** `{ expectedMode, modeEpoch }` the question / task forms were loaded for. */
  formGuard: null,
};

/** The question and task forms (and the evaluation shown) never survive a ledger switch. */
function wipeAdvisorDrafts() {
  advisor.formGuard = null;
  advisor.lastView = null;
  advisor.lastViewGuard = null;
  for (const id of ["qa-input", "task-question"]) {
    const input = el(id);
    if (input) input.value = "";
  }
  const taskKind = el("task-kind");
  if (taskKind) taskKind.value = "lynch";
  const taskTime = el("task-time");
  if (taskTime) taskTime.value = "08:30";
  const lynchCategory = el("lynch-category");
  if (lynchCategory) lynchCategory.value = "";
  const taskInstrument = el("task-instrument");
  if (taskInstrument) taskInstrument.hidden = false;
  const taskQuestion = el("task-question");
  if (taskQuestion) taskQuestion.hidden = true;
  for (const id of ["lynch-instrument", "task-instrument"]) {
    const select = el(id);
    if (select) clear(select);
  }
  for (const id of ["lynch-result", "qa-answer", "report-view"]) {
    const panel = el(id);
    if (panel) panel.hidden = true;
  }
  const saveBtn = el("lynch-save-btn");
  if (saveBtn) saveBtn.disabled = true;
}

registerDraftWiper(wipeAdvisorDrafts);

function advisorGuardOrRefuse() {
  if (formGuardCurrent(advisor.formGuard)) return advisor.formGuard;
  wipeAdvisorDrafts();
  showErrorBanner("账本模式刚刚切换，请刷新后再操作");
  return null;
}

const OFFLINE_QA_LABEL = "本地离线规则核验（只读）";
const ASSISTANT_QA_LABEL = "本机 AI 助手（已锁定只读）";

async function loadProviders(refresh) {
  const epoch = currentEpoch();
  const result = await api.advisor.providers({ refresh: Boolean(refresh) });
  if (!stillCurrent(epoch)) return;
  const list = el("advisor-providers");
  clear(list);
  for (const p of result.providers) {
    const li = create("li", `provider-item provider-${p.status}`);
    li.dataset.provider = p.provider;
    li.appendChild(create("strong", "", p.name));
    li.appendChild(create("span", `status-pill provider-status-${p.status}`, p.statusLabel));
    li.appendChild(create("span", "hint-text", p.guidance));
    list.appendChild(li);
  }
  // The label only says which engine answers; each answer shows the engine that actually produced it.
  const assistantPossible = result.anyReady && features.mode === "live";
  el("qa-mode-label").textContent = assistantPossible
    ? `${ASSISTANT_QA_LABEL}：已就绪时由它回答，不可用时自动改用${OFFLINE_QA_LABEL}。回答里的每个数字都先在本机账本核对出处。`
    : `${OFFLINE_QA_LABEL}：回答里的每个数字都来自本机账本，并附有出处。`;
}

async function loadCandidates() {
  const epoch = currentEpoch();
  const result = await api.advisor.candidates();
  if (!stillCurrent(epoch)) return;
  const fill = (select, withAuto) => {
    const prev = select.value;
    clear(select);
    for (const c of result.candidates) {
      const opt = create("option", "", c.hasFundamentals ? c.displayName : `${c.displayName}（缺财报数据）`);
      opt.value = String(c.instrumentId);
      opt.dataset.symbol = c.symbol;
      select.appendChild(opt);
    }
    if (prev && Array.from(select.options).some((o) => o.value === prev)) select.value = prev;
    if (withAuto) return;
  };
  fill(el("lynch-instrument"), true);
  fill(el("task-instrument"), false);
  const cat = el("lynch-category");
  if (cat.options.length === 0) {
    const auto = create("option", "", "自动判断");
    auto.value = "";
    cat.appendChild(auto);
    for (const c of result.categories) {
      const opt = create("option", "", c.label);
      opt.value = c.value;
      cat.appendChild(opt);
    }
  }
  advisor.candidatesLoadedFor = features.mode;
  // The question and task forms are bound to the ledger this list was loaded for.
  advisor.formGuard = captureFormGuard();
  if (result.candidates.length === 0) {
    el("lynch-run-btn").disabled = true;
    el("lynch-run-btn").title = "账本里还没有股票，暂时无法评估";
  } else {
    el("lynch-run-btn").disabled = false;
    el("lynch-run-btn").title = "";
  }
}

function renderLynch(view) {
  advisor.lastView = view;
  advisor.lastViewGuard = captureFormGuard();
  setHidden("lynch-result", false);
  const scoreBtn = el("lynch-score");
  const verified = el("lynch-verified");
  if (view.blocked) {
    // Nothing unchecked is shown: no score, no items, no text, no sources — only the reason.
    scoreBtn.textContent = "—";
    scoreBtn.onclick = null;
    scoreBtn.disabled = true;
    el("lynch-score-unit").textContent = "";
    el("lynch-verdict").textContent = view.blockedReason || "这份评估没有通过出处核对，已停止显示";
    for (const id of ["lynch-category-label", "lynch-category-check", "lynch-judgment-note", "lynch-valuation-note"]) {
      el(id).textContent = "";
    }
    for (const id of ["lynch-blocks", "lynch-falsifiers", "lynch-sections"]) clear(el(id));
    verified.textContent = "出处核对未通过";
    verified.dataset.matched = "false";
    verified.title = (view.verifyIssues || []).join("；");
    el("lynch-save-btn").disabled = true;
    el("lynch-footer").textContent = view.footer || "";
    return;
  }
  scoreBtn.disabled = false;
  // Same value and unit as the score's source drawer (older saved reports are brought to this by the app).
  scoreBtn.textContent = view.scoreText || "—";
  scoreBtn.onclick = () => openFactSource(view.scoreFactId, view.factDetails);
  el("lynch-score-unit").textContent = view.scoreUnit || "/ 10 分";
  el("lynch-verdict").textContent = view.verdictLabel;
  el("lynch-category-label").textContent =
    `企业分类：${view.categoryLabel}${view.categoryAuto ? "（自动判断）" : ""}。${view.categoryNote}`;
  el("lynch-category-check").textContent = view.categoryCheckLabel;
  el("lynch-judgment-note").textContent = view.judgmentNote;
  verified.textContent = view.verified ? "出处核对通过" : "出处核对未通过";
  verified.dataset.matched = view.verified ? "true" : "false";
  verified.title = view.verifyIssues.join("；");
  el("lynch-save-btn").disabled = !view.verified;

  const blocks = el("lynch-blocks");
  clear(blocks);
  for (const b of view.blocks) {
    const card = create("article", "lynch-block");
    const head = create("div", "lynch-block-head");
    head.appendChild(create("h4", "lynch-block-title", b.title));
    const score = create("button", "num-btn tabular", b.scoreText);
    score.type = "button";
    score.addEventListener("click", () => openFactSource(b.scoreFactId, view.factDetails));
    head.appendChild(score);
    card.appendChild(head);
    const ul = create("ul", "lynch-items");
    for (const item of b.items) {
      const li = create("li", "lynch-item");
      li.appendChild(create("span", "lynch-item-label", item.label));
      li.appendChild(create("span", `mark-pill mark-${item.mark}`, item.markLabel));
      li.appendChild(create("span", "lynch-item-reason", item.reason));
      for (const id of item.factIds.slice(0, 3)) {
        const chip = create("button", "source-chip", "出处");
        chip.type = "button";
        chip.addEventListener("click", () => openFactSource(id, view.factDetails));
        li.appendChild(chip);
      }
      ul.appendChild(li);
    }
    card.appendChild(ul);
    blocks.appendChild(card);
  }
  el("lynch-valuation-note").textContent = view.valuationNote;

  const fl = el("lynch-falsifiers");
  clear(fl);
  if (!view.hasThesis) {
    const li = create("li", "hint-text", "还没有这只标的的持仓逻辑。写下买入理由和证伪条件后，评估会逐条帮你核对。");
    const btn = create("button", "link-btn", "去写持仓逻辑");
    btn.type = "button";
    btn.addEventListener("click", () => openNoteAt(view.symbol, 0, 0));
    li.appendChild(btn);
    fl.appendChild(li);
  }
  for (const f of view.falsifiers) {
    const li = create("li", `falsifier-check status-${f.status}`);
    li.appendChild(create("span", `status-pill falsifier-${f.status}`, f.statusLabel));
    li.appendChild(create("span", "", f.text));
    const chip = create("button", "note-chip", `笔记第 ${f.line} 行`);
    chip.type = "button";
    chip.addEventListener("click", () => openNoteAt(view.symbol, f.revision, f.line));
    li.appendChild(chip);
    fl.appendChild(li);
  }

  const sections = el("lynch-sections");
  clear(sections);
  for (const s of view.sections) {
    const sec = create("section", "report-section");
    sec.appendChild(create("h4", "report-section-title", s.title));
    const body = create("div", "report-section-body");
    renderSegments(body, s.segments, view.factDetails);
    sec.appendChild(body);
    sections.appendChild(sec);
  }
  el("lynch-footer").textContent = view.footer;
}

async function runLynch(instrumentId) {
  const id = Number(instrumentId ?? el("lynch-instrument").value);
  if (!id) return;
  const category = el("lynch-category").value || null;
  const view = await runAction(el("lynch-run-btn"), () => api.advisor.lynch({ instrumentId: id, category }), "正在评估…");
  if (view) renderLynch(view);
}

function renderAnswer(container, answer) {
  clear(container);
  container.appendChild(create("p", "qa-question", `问：${answer.question}`));
  for (const para of answer.paragraphs) {
    const p = create("p", "qa-paragraph");
    renderSegments(p, para, answer.factDetails);
    container.appendChild(p);
  }
  const label = create("p", "hint-text qa-footer", `${answer.footer} · ${answer.usage} · ${answer.modeLabel}`);
  label.dataset.engine = answer.engine === "assistant" ? "assistant" : "offline";
  container.appendChild(label);
  container.hidden = false;
}

async function loadTasks() {
  const epoch = currentEpoch();
  const result = await api.advisor.tasks();
  if (stillCurrent(epoch)) renderTasks(result);
}

function renderTasks(result) {
  // Each task's buttons stay bound to the ledger this list was loaded from.
  const rendered = renderedModeGuard();
  const list = el("task-list");
  clear(list);
  if (result.tasks.length === 0) list.appendChild(create("li", "hint-text", "还没有定时任务。"));
  for (const t of result.tasks) {
    const li = create("li", `task-item${t.enabled ? "" : " is-paused"}`);
    li.dataset.taskId = t.id;
    const info = create("div", "task-info");
    info.appendChild(create("strong", "", t.title));
    info.appendChild(
      create(
        "span",
        "hint-text",
        `${t.scheduleLabel}${t.lastRunTime ? ` · 上次运行 ${t.lastRunTime}：${t.lastResult ?? ""}` : " · 尚未运行"}`,
      ),
    );
    if (t.recentRuns && t.recentRuns.length > 0) {
      const runs = create("ul", "task-runs");
      for (const r of t.recentRuns) {
        const item = create("li", `task-run status-${r.status}`, `${r.slotDate}：${r.statusLabel}`);
        item.dataset.runStatus = r.status;
        runs.appendChild(item);
      }
      info.appendChild(runs);
    }
    li.appendChild(info);
    const actions = create("div", "form-actions");
    const run = create("button", "secondary-btn small-btn task-run-btn", "立即试跑一次");
    run.type = "button";
    run.addEventListener("click", async () => {
      const r = await runAction(run, () => api.advisor.runTask({ ...rendered, id: t.id }), "正在运行…");
      if (!r) return;
      showToast(r.message);
      renderTasks(r.tasks);
      await loadReports();
    });
    const toggle = create("button", "secondary-btn small-btn", t.enabled ? "暂停" : "启用");
    toggle.type = "button";
    toggle.addEventListener("click", async () => {
      const r = await runAction(toggle, () => api.advisor.toggleTask({ ...rendered, id: t.id, enabled: !t.enabled }));
      if (r) renderTasks(r);
    });
    const del = create("button", "secondary-btn small-btn danger-text", "删除");
    del.type = "button";
    del.addEventListener("click", async () => {
      const r = await runAction(del, () => api.advisor.deleteTask({ ...rendered, id: t.id }));
      if (r) renderTasks(r);
    });
    actions.append(run, toggle, del);
    li.appendChild(actions);
    list.appendChild(li);
  }
}

async function loadReports() {
  const epoch = currentEpoch();
  const result = await api.advisor.reports();
  if (!stillCurrent(epoch)) return;
  const list = el("report-list");
  clear(list);
  if (result.reports.length === 0) list.appendChild(create("li", "hint-text", "还没有保存的报告。"));
  for (const r of result.reports) {
    const li = create("li");
    const btn = create("button", "report-item-btn");
    btn.type = "button";
    btn.dataset.reportId = r.id;
    btn.textContent = `${r.title} · ${r.headline} · 保存于 ${r.savedTime}（数据截止 ${r.knownTime}）${r.fromTask ? " · 定时任务" : ""}`;
    btn.addEventListener("click", async () => {
      const res = await runAction(btn, () => api.advisor.report({ id: r.id }));
      if (!res) return;
      const view = el("report-view");
      clear(view);
      if (res.report.kind === "lynch") {
        renderLynch(res.report.view);
        view.appendChild(
          create("p", "hint-text", `已在上方「彼得·林奇评估」里打开这份报告（数据截止 ${res.report.view.knownTime}）。`),
        );
        el("lynch-result").scrollIntoView({ block: "start" });
      } else {
        renderAnswer(view, res.report.answer);
      }
      view.hidden = false;
    });
    li.appendChild(btn);
    list.appendChild(li);
  }
}

async function loadAdvisorPage() {
  await Promise.all([
    loadProviders(false).catch((err) => showErrorBanner(extractFriendlyError(err))),
    loadCandidates().catch((err) => showErrorBanner(extractFriendlyError(err))),
    loadTasks().catch(() => {}),
    loadReports().catch(() => {}),
  ]);
}

function bindAdvisorEvents() {
  el("advisor-providers-refresh").addEventListener(
    "click",
    () => void runAction(el("advisor-providers-refresh"), () => loadProviders(true), "正在检查…"),
  );
  el("lynch-run-btn").addEventListener("click", () => void runLynch());
  el("lynch-save-btn").addEventListener("click", async () => {
    const view = advisor.lastView;
    const guard = advisor.lastViewGuard;
    if (!view) return;
    if (!formGuardCurrent(guard)) {
      wipeAdvisorDrafts();
      showErrorBanner("账本模式刚刚切换，请刷新后再操作");
      return;
    }
    const r = await runAction(el("lynch-save-btn"), () =>
      api.advisor.saveLynch({
        ...guard,
        instrumentId: view.instrumentId,
        category: view.categoryAuto ? null : view.category,
        knownAt: view.knownAt,
      }),
    );
    if (!r) return;
    showToast(r.message);
    await loadReports();
  });
  el("qa-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const question = el("qa-input").value.trim();
    if (!question) return;
    const guard = advisorGuardOrRefuse();
    if (!guard) return;
    const answer = await runAction(el("qa-ask-btn"), () => api.advisor.ask({ ...guard, question }), "正在核对…");
    if (answer) renderAnswer(el("qa-answer"), answer);
  });
  el("task-kind").addEventListener("change", () => {
    const isLynch = el("task-kind").value === "lynch";
    el("task-instrument").hidden = !isLynch;
    el("task-question").hidden = isLynch;
  });
  el("task-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const guard = advisorGuardOrRefuse();
    if (!guard) return;
    const kind = el("task-kind").value;
    const params =
      kind === "lynch"
        ? { kind, instrumentId: Number(el("task-instrument").value), time: el("task-time").value }
        : { kind, question: el("task-question").value.trim(), time: el("task-time").value };
    const r = await runAction(event.target.querySelector("button[type=submit]"), () =>
      api.advisor.addTask({ ...guard, ...params }),
    );
    if (r) {
      el("task-question").value = "";
      renderTasks(r);
      showToast("定时任务已添加");
    }
  });
  el("holdings-groups").addEventListener("click", async (event) => {
    const target = event.target instanceof Element ? event.target.closest("button[data-lynch-symbol]") : null;
    if (!(target instanceof HTMLElement) || !target.dataset.lynchSymbol) return;
    switchTab("advisor");
    await loadCandidates().catch(() => {});
    const option = Array.from(el("lynch-instrument").options).find((o) => o.dataset.symbol === target.dataset.lynchSymbol);
    if (!option) {
      showErrorBanner("这个标的暂时不支持彼得·林奇评估。");
      return;
    }
    el("lynch-instrument").value = option.value;
    await runLynch(option.value);
  });
}

bindAdvisorEvents();

document.addEventListener("chaosland:tab", (event) => {
  if (event.detail?.tab === "advisor") void loadAdvisorPage();
});
document.addEventListener("chaosland:mode-changed", () => {
  // Nothing from the previous ledger stays on screen.
  wipeAdvisorDrafts();
  advisor.candidatesLoadedFor = null;
  for (const id of [
    "lynch-blocks",
    "lynch-falsifiers",
    "lynch-sections",
    "qa-answer",
    "report-view",
    "task-list",
    "report-list",
  ]) {
    clear(el(id));
  }
  for (const id of ["lynch-instrument", "task-instrument"]) clear(el(id));
  setHidden("lynch-result", true);
  setHidden("qa-answer", true);
  setHidden("report-view", true);
  el("lynch-save-btn").disabled = true;
  if (isTabActive("advisor")) void loadAdvisorPage();
});
