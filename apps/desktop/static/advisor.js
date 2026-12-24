// 投资顾问 page: multi-master single-stock evaluation (Peter Lynch, Warren Buffett, Duan Yongping, Charlie Munger),
// scheduled tasks, saved reports. Questions are asked in the AI panel (workbench.js).

const DEFAULT_MASTERS = [
  {
    id: "lynch",
    name: "彼得·林奇",
    shortName: "林奇",
    subtitle: "成长股与十倍股",
    tagline: "按六大企业分类衡量盈利增速、财务质量与估值匹配度，结合日常可见的基本面线索持续跟踪。",
    checklistTitle: "林奇警示与证伪清单",
    focusTags: ["六大企业分类", "盈利增速与估值", "财务质量体检", "证伪条件核对"],
    usesLynchCategory: true,
    actionLabel: "开始评估",
  },
  {
    id: "buffett",
    name: "沃伦·巴菲特",
    shortName: "巴菲特",
    subtitle: "护城河与长期复利",
    tagline: "先划清能力圈，再检验护城河、所有者盈余、资本配置与安全边际，重视反论与永久性亏损防线。",
    checklistTitle: "否决项与反论追问",
    focusTags: ["能力圈边界", "护城河与定价权", "所有者盈余", "资本配置与安全边际"],
    usesLynchCategory: false,
    actionLabel: "请巴菲特评估",
  },
  {
    id: "duan",
    name: "段永平",
    shortName: "段永平",
    subtitle: "对的生意与不为清单",
    tagline: "不懂不做，先守住「不为清单」，再按「对的生意大于对的人大于对的价格」和未来现金流折现做判断。",
    checklistTitle: "不为清单与反论追问",
    focusTags: ["对的生意与商业模式", "不为清单排雷", "本分与企业文化", "机会成本与平常心"],
    usesLynchCategory: false,
    actionLabel: "请段永平评估",
  },
  {
    id: "munger",
    name: "查理·芒格",
    shortName: "芒格",
    subtitle: "逆向思维与多元模型",
    tagline: "先反过来想这笔投资会怎么亏大钱，再用多元思维模型检验竞争优势、激励机制与心理误判。",
    checklistTitle: "逆向避坑与反论追问",
    focusTags: ["逆向风险推演", "多元思维模型", "激励机制审视", "心理误判自查"],
    usesLynchCategory: false,
    actionLabel: "请查理·芒格评估",
  },
];

const advisor = {
  masters: DEFAULT_MASTERS,
  selectedMasterId: "lynch",
  lastResultKind: null,
  lastView: null,
  lastMasterView: null,
  /** `{ expectedMode, modeEpoch }` the shown evaluation was produced for (saving it is bound to that ledger). */
  lastViewGuard: null,
  /** Per-session comparison cache keyed by `${instrumentId}:${masterId}` so users can switch masters smoothly. */
  sessionCache: new Map(),
  candidatesLoadedFor: null,
  /** `{ expectedMode, modeEpoch }` the task form was loaded for. */
  formGuard: null,
};

function activeMaster() {
  return advisor.masters.find((m) => m.id === advisor.selectedMasterId) || advisor.masters[0] || DEFAULT_MASTERS[0];
}

function renderMasterSelector() {
  const container = el("master-selector");
  if (!container) return;
  clear(container);
  for (const m of advisor.masters) {
    const selected = m.id === advisor.selectedMasterId;
    const btn = create("button", `master-card${selected ? " is-active" : ""}`);
    btn.type = "button";
    btn.role = "radio";
    btn.dataset.masterId = m.id;
    btn.setAttribute("aria-checked", selected ? "true" : "false");
    btn.append(create("span", "master-card-name", m.name), create("span", "master-card-sub", m.subtitle));
    btn.addEventListener("click", () => selectMaster(m.id));
    container.appendChild(btn);
  }
  const current = activeMaster();
  const brief = el("master-brief");
  const phil = el("master-brief-philosophy");
  const focus = el("master-brief-focus");
  if (brief && phil && focus) {
    phil.textContent = current.tagline || "";
    clear(focus);
    for (const label of (current.focusTags || []).slice(0, 4)) {
      focus.appendChild(create("span", "master-focus-pill", label));
    }
    brief.hidden = false;
  }
  const catField = el("lynch-category-field");
  if (catField) catField.hidden = !current.usesLynchCategory;
  const runBtn = el("lynch-run-btn");
  if (runBtn && !runBtn.dataset.busy) {
    runBtn.textContent =
      current.actionLabel || (current.id === "lynch" ? "开始评估" : `请${current.shortName || current.name}评估`);
  }
}

function syncResultVisibilityForSelection() {
  const currentId = advisor.selectedMasterId;
  const instrumentId = Number(el("lynch-instrument")?.value || 0);
  const cached = instrumentId ? advisor.sessionCache.get(`${instrumentId}:${currentId}`) : null;
  if (cached) {
    if (cached.kind === "lynch") {
      renderLynch(cached.view);
      return;
    }
    if (cached.kind === "master") {
      renderMaster(cached.view);
      return;
    }
  }
  setHidden("lynch-result", true);
  setHidden("master-result", true);
  advisor.lastResultKind = null;
  advisor.lastView = null;
  advisor.lastMasterView = null;
  const saveBtn = el("lynch-save-btn");
  if (saveBtn) saveBtn.disabled = true;
}

function selectMaster(masterId) {
  if (!advisor.masters.some((m) => m.id === masterId)) return;
  advisor.selectedMasterId = masterId;
  renderMasterSelector();
  syncResultVisibilityForSelection();
  updateAdvisorButtons();
}

async function loadMasters() {
  if (!api.advisor?.masters) {
    renderMasterSelector();
    return;
  }
  const epoch = currentEpoch();
  const result = await api.advisor.masters();
  if (!stillCurrent(epoch)) return;
  if (Array.isArray(result?.masters) && result.masters.length > 0) {
    advisor.masters = result.masters;
  }
  renderMasterSelector();
}

/** Fills a 标的 list; an empty one says so instead of collapsing into a blank control. */
function fillInstruments(select, candidates) {
  const prev = select.value;
  clear(select);
  if (candidates.length === 0) {
    const none = create("option", "", "暂无可选标的");
    none.value = "";
    none.disabled = true;
    select.appendChild(none);
    none.selected = true;
  }
  for (const c of candidates) {
    const opt = create("option", "", c.hasFundamentals ? c.displayName : `${c.displayName}（缺财报）`);
    opt.value = String(c.instrumentId);
    opt.dataset.symbol = c.symbol;
    select.appendChild(opt);
  }
  select.disabled = candidates.length === 0;
  if (prev && Array.from(select.options).some((o) => o.value === prev)) select.value = prev;
}

/** Without a stock there is nothing to evaluate in Lynch single-stock mode; portfolio scheduled tasks remain available. */
function updateAdvisorButtons() {
  const empty = el("lynch-instrument").disabled;
  el("lynch-category").disabled = empty;
  setHidden("advisor-empty-callout", !empty);
  const run = el("lynch-run-btn");
  run.disabled = empty;
  run.title = empty ? "还没有股票" : "";
}

/** The task form (and the evaluation shown) never survives a ledger switch. */
function wipeAdvisorDrafts() {
  advisor.formGuard = null;
  advisor.lastResultKind = null;
  advisor.lastView = null;
  advisor.lastMasterView = null;
  advisor.lastViewGuard = null;
  advisor.sessionCache.clear();
  const taskTime = el("task-time");
  if (taskTime) taskTime.value = "08:30";
  const taskFocus = el("task-focus");
  if (taskFocus) taskFocus.value = "";
  const lynchCategory = el("lynch-category");
  if (lynchCategory) lynchCategory.value = "";
  const lynchInstrument = el("lynch-instrument");
  if (lynchInstrument) fillInstruments(lynchInstrument, []);
  updateAdvisorButtons();
  for (const id of ["lynch-result", "master-result", "report-view"]) {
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

async function loadCandidates() {
  const epoch = currentEpoch();
  const result = await api.advisor.candidates();
  if (!stillCurrent(epoch)) return;
  fillInstruments(el("lynch-instrument"), result.candidates);
  const cat = el("lynch-category");
  // 「自动判断」 is always there; the categories are added once.
  if (cat.options.length <= 1) {
    for (const c of result.categories) {
      const opt = create("option", "", c.label);
      opt.value = c.value;
      cat.appendChild(opt);
    }
  }
  advisor.candidatesLoadedFor = features.mode;
  // The task form is bound to the ledger this list was loaded for.
  advisor.formGuard = captureFormGuard();
  updateAdvisorButtons();
  publishWorkbenchContext();
}

function renderLynch(view) {
  advisor.lastResultKind = "lynch";
  advisor.lastView = view;
  advisor.lastMasterView = null;
  advisor.lastViewGuard = captureFormGuard();
  if (view.instrumentId) advisor.sessionCache.set(`${view.instrumentId}:lynch`, { kind: "lynch", view });
  publishWorkbenchContext();
  setHidden("master-result", true);
  setHidden("lynch-result", false);
  const scoreBtn = el("lynch-score");
  const verified = el("lynch-verified");
  if (view.blocked) {
    // Nothing unchecked is shown: no score, no items, no text, no sources — only the reason.
    scoreBtn.textContent = "—";
    scoreBtn.onclick = null;
    scoreBtn.disabled = true;
    el("lynch-score-unit").textContent = "";
    el("lynch-verdict").textContent = view.blockedReason || "数字出处核对未通过，未显示";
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
      const factSlice = item.factIds.slice(0, 3);
      for (const [idx, id] of factSlice.entries()) {
        const detail = view.factDetails?.[id];
        const chipLabel = factSlice.length > 1 ? (detail?.title ? `${detail.title}出处` : `出处 ${idx + 1}`) : "出处";
        const chip = create("button", "source-chip", chipLabel);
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
    const li = create("li", "hint-text", "还没有持仓逻辑。写下证伪条件后会逐条核对。");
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

function renderMaster(view) {
  advisor.lastResultKind = "master";
  advisor.lastMasterView = view;
  advisor.lastView = null;
  advisor.lastViewGuard = captureFormGuard();
  if (view.instrumentId && view.masterId) {
    advisor.sessionCache.set(`${view.instrumentId}:${view.masterId}`, { kind: "master", view });
  }
  publishWorkbenchContext();
  setHidden("lynch-result", true);
  setHidden("master-result", false);

  const badge = el("master-verdict-badge");
  const engineTag = el("master-engine-tag");
  const titleEl = el("master-result-title");
  const stanceEl = el("master-stance-summary");
  const verified = el("master-verified");
  const fallbackEl = el("master-fallback-notice");
  const factsEl = el("master-snapshot-facts");
  const dimsEl = el("master-dimensions");
  const checklistTitle = el("master-checklist-title");
  const checklistEl = el("master-checklist");
  const thesisSummaryEl = el("master-thesis-summary");
  const thesisFalsifiersEl = el("master-thesis-falsifiers");
  const missingSec = el("master-missing-section");
  const missingList = el("master-missing-list");
  const footerEl = el("master-footer");

  if (view.blocked) {
    badge.textContent = "出处核对未通过";
    badge.dataset.verdict = "caution";
    engineTag.textContent = view.engineLabel || "";
    titleEl.textContent = `${view.masterName} · ${view.displayName}`;
    clear(stanceEl);
    stanceEl.textContent = view.blockedReason || "数字出处核对未通过，未显示。";
    verified.textContent = "出处核对未通过";
    verified.dataset.matched = "false";
    verified.title = (view.verifyIssues || []).join("；");
    fallbackEl.hidden = true;
    for (const box of [factsEl, dimsEl, checklistEl, thesisSummaryEl, thesisFalsifiersEl, missingList]) clear(box);
    missingSec.hidden = true;
    el("lynch-save-btn").disabled = true;
    footerEl.textContent = view.footer || "";
    return;
  }

  badge.textContent = view.verdictLabel;
  badge.dataset.verdict = view.verdictCode;
  engineTag.textContent = `${view.engineLabel}${view.usage ? ` · ${view.usage}` : ""}`;
  titleEl.textContent = `${view.masterName}评估：${view.displayName}`;
  clear(stanceEl);
  renderSegments(stanceEl, view.stanceSummary || [], view.factDetails);

  verified.textContent = view.verified ? "出处核对通过" : "出处核对未通过";
  verified.dataset.matched = view.verified ? "true" : "false";
  verified.title = (view.verifyIssues || []).join("；");
  el("lynch-save-btn").disabled = !view.verified;

  if (view.fallbackNotice) {
    fallbackEl.textContent = view.fallbackNotice;
    fallbackEl.hidden = false;
  } else {
    fallbackEl.textContent = "";
    fallbackEl.hidden = true;
  }

  clear(factsEl);
  for (const item of view.snapshotFacts || []) {
    const card = create("div", `master-fact-pill${item.missing ? " is-missing" : ""}`);
    card.appendChild(create("span", "master-fact-label", item.label));
    if (item.factId && view.factDetails?.[item.factId]) {
      const btn = create("button", "num-btn master-fact-value tabular", item.valueText);
      btn.type = "button";
      btn.addEventListener("click", () => openFactSource(item.factId, view.factDetails));
      card.appendChild(btn);
    } else {
      card.appendChild(create("span", "master-fact-value", item.valueText));
    }
    factsEl.appendChild(card);
  }

  clear(dimsEl);
  for (const dim of view.dimensions || []) {
    const card = create("article", "master-dim-card");
    const head = create("div", "master-dim-head");
    head.appendChild(create("h4", "lynch-block-title", dim.title));
    const pill = create("span", `master-status-pill status-${dim.status}`, dim.statusLabel);
    head.appendChild(pill);
    card.appendChild(head);

    const addField = (label, segments) => {
      const row = create("div", "master-dim-row");
      row.appendChild(create("span", "master-dim-label", label));
      const body = create("span", "master-dim-text");
      renderSegments(body, segments || [], view.factDetails);
      row.appendChild(body);
      card.appendChild(row);
    };
    addField("结论", dim.conclusion);
    addField("依据", dim.evidence);
    addField("未知与风险", dim.unknownsAndRisks);
    dimsEl.appendChild(card);
  }

  checklistTitle.textContent = view.checklistTitle || "否决项与反论追问";
  clear(checklistEl);
  for (const item of view.redFlagsAndCounterpoints || []) {
    const li = create("li", `master-check-item kind-${item.kind}`);
    const head = create("div", "master-check-head");
    head.appendChild(create("span", `master-kind-pill kind-${item.kind}`, item.kindLabel));
    head.appendChild(create("strong", "", item.title));
    li.appendChild(head);
    const body = create("p", "master-check-detail");
    renderSegments(body, item.detail || [], view.factDetails);
    li.appendChild(body);
    checklistEl.appendChild(li);
  }

  clear(thesisSummaryEl);
  renderSegments(thesisSummaryEl, view.thesisCheck?.summary || [], view.factDetails);
  clear(thesisFalsifiersEl);
  if (!view.thesisCheck?.hasThesis) {
    const li = create("li", "hint-text", "还没有持仓逻辑。写下买入理由与证伪条件后，大师会逐条对照核验。");
    const btn = create("button", "link-btn", "去写持仓逻辑");
    btn.type = "button";
    btn.addEventListener("click", () => openNoteAt(view.symbol, 0, 0));
    li.appendChild(btn);
    thesisFalsifiersEl.appendChild(li);
  } else {
    for (const f of view.thesisCheck.falsifiers || []) {
      const li = create("li", "falsifier-check");
      li.appendChild(create("span", "", f.text));
      const chip = create("button", "note-chip", `笔记第 ${f.line} 行`);
      chip.type = "button";
      chip.addEventListener("click", () => openNoteAt(view.symbol, f.revision, f.line));
      li.appendChild(chip);
      thesisFalsifiersEl.appendChild(li);
    }
  }

  clear(missingList);
  const missing = view.missingData || [];
  if (missing.length > 0) {
    for (const item of missing) missingList.appendChild(create("li", "hint-text", item));
    missingSec.hidden = false;
  } else {
    missingSec.hidden = true;
  }

  footerEl.textContent = `${view.footer || ""}${view.currency ? ` · 估值币种：${view.currency}` : ""}`;
}

async function runLynch(instrumentId) {
  const id = Number(instrumentId ?? el("lynch-instrument").value);
  if (!id) return;
  const category = el("lynch-category").value || null;
  const view = await runAction(el("lynch-run-btn"), () => api.advisor.lynch({ instrumentId: id, category }), "正在评估…");
  if (view) renderLynch(view);
}

async function runSelectedMaster(instrumentId) {
  const master = activeMaster();
  if (master.id === "lynch") {
    await runLynch(instrumentId);
    return;
  }
  const id = Number(instrumentId ?? el("lynch-instrument").value);
  if (!id) return;
  const guard = advisorGuardOrRefuse();
  if (!guard) return;
  const btn = el("lynch-run-btn");
  btn.dataset.busy = "true";
  try {
    const res = await runAction(
      btn,
      () => api.advisor.evaluateMaster({ ...guard, masterId: master.id, instrumentId: id }),
      `正在请${master.shortName || master.name}评估…`,
    );
    if (res?.kind === "master" && res.view) {
      renderMaster(res.view);
    } else if (res?.kind === "lynch" && res.view) {
      renderLynch(res.view);
    }
  } finally {
    delete btn.dataset.busy;
    renderMasterSelector();
  }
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

function renderFactValueButton(text, factId, factDetails, className = "num-btn tabular") {
  if (!factId || !factDetails?.[factId]) return create("span", "tabular", text);
  const btn = create("button", className, text);
  btn.type = "button";
  btn.addEventListener("click", () => openFactSource(factId, factDetails));
  return btn;
}

function renderPortfolioReport(container, report) {
  clear(container);
  const review = report.review;
  const wrap = create("article", "portfolio-review-view");
  wrap.dataset.reportId = report.id;

  const header = create("div", "portfolio-review-header");
  const titleGroup = create("div", "portfolio-review-title-group");
  const titleRow = create("div", "portfolio-review-title-row");
  titleRow.appendChild(create("h3", "portfolio-review-title", report.title));
  const verifiedBadge = create("span", `verify-badge`, review.verified ? "出处核对通过" : "出处核对未通过");
  verifiedBadge.dataset.matched = review.verified ? "true" : "false";
  if (review.verifyIssues?.length) verifiedBadge.title = review.verifyIssues.join("；");
  titleRow.appendChild(verifiedBadge);
  titleGroup.appendChild(titleRow);

  const metaParts = [`生成于 ${report.savedTime}`, `数据截止 ${review.knownTime}`, review.modeLabel];
  if (report.catchUp) metaParts.push("定时补跑");
  else if (report.taskId) metaParts.push("定时生成");
  if (review.focus) metaParts.push(`关注重点：${review.focus}`);
  titleGroup.appendChild(create("p", "portfolio-review-meta", metaParts.join(" · ")));

  const closeBtn = create("button", "secondary-btn small-btn", "收起报告");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => {
    container.hidden = true;
  });
  header.append(titleGroup, closeBtn);
  wrap.appendChild(header);

  // 1. Core Summary
  const summaryBox = create("section", "portfolio-review-summary");
  summaryBox.appendChild(create("p", "portfolio-review-headline", review.headline));
  if (Array.isArray(review.highlights) && review.highlights.length > 0) {
    const ul = create("ul", "portfolio-review-highlights");
    for (const item of review.highlights) {
      ul.appendChild(create("li", "", item));
    }
    summaryBox.appendChild(ul);
  }
  wrap.appendChild(summaryBox);

  // 2. Metric Cards
  if (Array.isArray(review.metrics) && review.metrics.length > 0) {
    const grid = create("div", "portfolio-review-metrics");
    for (const metric of review.metrics) {
      const card = create("div", "portfolio-metric-card");
      card.appendChild(create("div", "portfolio-metric-label", metric.label));
      const valWrap = create("div", "portfolio-metric-value");
      valWrap.appendChild(
        renderFactValueButton(metric.valueText, metric.factId, review.factDetails, "num-btn tabular portfolio-metric-num"),
      );
      card.appendChild(valWrap);
      if (metric.subtext) card.appendChild(create("div", "portfolio-metric-sub", metric.subtext));
      grid.appendChild(card);
    }
    wrap.appendChild(grid);
  }

  // 3. Alerts (Concentration & Thesis Review Reminders)
  if (Array.isArray(review.alerts) && review.alerts.length > 0) {
    const alertSec = create("section", "portfolio-review-block");
    alertSec.appendChild(create("h4", "portfolio-review-block-title", "集中度与持仓逻辑复看提醒"));
    const ul = create("ul", "portfolio-alert-list");
    for (const alert of review.alerts) {
      const tone = alert.level === "warning" ? "warn" : "info";
      const li = create("li", `portfolio-alert-item tone-${tone}`);
      const pillLabel = alert.category || (tone === "warn" ? "提醒" : "留意");
      li.appendChild(create("span", `portfolio-alert-pill tone-${tone}`, pillLabel));
      const body = create("div", "portfolio-alert-body");
      body.appendChild(create("strong", "portfolio-alert-title", alert.title));
      body.appendChild(create("p", "portfolio-alert-detail", alert.detail));
      li.appendChild(body);
      const chips = create("div", "portfolio-alert-chips");
      let hasChips = false;
      if (alert.factId && review.factDetails?.[alert.factId]) {
        const srcBtn = create("button", "source-chip", "出处");
        srcBtn.type = "button";
        srcBtn.addEventListener("click", () => openFactSource(alert.factId, review.factDetails));
        chips.appendChild(srcBtn);
        hasChips = true;
      }
      if (alert.instrument && typeof openNoteAt === "function") {
        const noteBtn = create("button", "note-chip", alert.noteRevision ? "查看持仓逻辑" : "去写持仓逻辑");
        noteBtn.type = "button";
        noteBtn.addEventListener("click", () => openNoteAt(alert.instrument, alert.noteRevision || 0, alert.noteLine || 0));
        chips.appendChild(noteBtn);
        hasChips = true;
      }
      if (hasChips) li.appendChild(chips);
      ul.appendChild(li);
    }
    alertSec.appendChild(ul);
    wrap.appendChild(alertSec);
  }

  // 4. Top Holdings & Distributions
  const hasTop = Array.isArray(review.topHoldings) && review.topHoldings.length > 0;
  const hasDist = Array.isArray(review.distributions) && review.distributions.length > 0;
  if (hasTop || hasDist) {
    const structGrid = create("div", "portfolio-structure-grid");
    if (hasTop) {
      const card = create("section", "portfolio-structure-card");
      card.appendChild(create("h4", "portfolio-review-block-title", "前几大重仓"));
      const ul = create("ul", "portfolio-allocation-list");
      for (const item of review.topHoldings) {
        const li = create("li", "portfolio-allocation-row");
        li.appendChild(create("span", "portfolio-allocation-label", item.label));
        const nums = create("span", "portfolio-allocation-nums");
        nums.appendChild(renderFactValueButton(item.valueText, item.factId, review.factDetails));
        nums.appendChild(renderFactValueButton(item.weightText, item.weightFactId, review.factDetails, "source-chip tabular"));
        li.appendChild(nums);
        ul.appendChild(li);
      }
      card.appendChild(ul);
      structGrid.appendChild(card);
    }
    if (hasDist) {
      for (const dist of review.distributions) {
        const card = create("section", "portfolio-structure-card");
        card.appendChild(create("h4", "portfolio-review-block-title", dist.title));
        const ul = create("ul", "portfolio-allocation-list");
        for (const item of dist.items) {
          const li = create("li", "portfolio-allocation-row");
          li.appendChild(create("span", "portfolio-allocation-label", item.label));
          const nums = create("span", "portfolio-allocation-nums");
          nums.appendChild(renderFactValueButton(item.valueText, item.factId, review.factDetails));
          nums.appendChild(renderFactValueButton(item.weightText, item.weightFactId, review.factDetails, "source-chip tabular"));
          li.appendChild(nums);
          ul.appendChild(li);
        }
        card.appendChild(ul);
        structGrid.appendChild(card);
      }
    }
    wrap.appendChild(structGrid);
  }

  // 5. Verified Narrative Sections
  if (Array.isArray(review.sections) && review.sections.length > 0) {
    const sectionsWrap = create("div", "portfolio-review-sections");
    for (const sec of review.sections) {
      const box = create("section", "report-section");
      box.appendChild(create("h4", "report-section-title", sec.title));
      const body = create("div", "report-section-body");
      for (const para of sec.paragraphs) {
        const p = create("p", "qa-paragraph");
        renderSegments(p, para, review.factDetails);
        body.appendChild(p);
      }
      box.appendChild(body);
      sectionsWrap.appendChild(box);
    }
    wrap.appendChild(sectionsWrap);
  }

  const footer = create("p", "hint-text qa-footer", `${review.footer} · ${review.usage} · ${review.modeLabel}`);
  footer.dataset.engine = review.engine === "assistant" ? "assistant" : "offline";
  wrap.appendChild(footer);

  container.appendChild(wrap);
  container.hidden = false;
}

async function openSavedReport(reportId, { triggerBtn = null, scroll = true } = {}) {
  const epoch = currentEpoch();
  const fetcher = () => api.advisor.report({ id: reportId });
  const res = triggerBtn
    ? await runAction(triggerBtn, fetcher)
    : await fetcher().catch((err) => {
        showErrorBanner(extractFriendlyError(err));
        return null;
      });
  if (!res || !stillCurrent(epoch)) return;
  const view = el("report-view");
  clear(view);
  if (res.report.kind === "portfolio") {
    renderPortfolioReport(view, res.report);
    if (scroll) view.scrollIntoView?.({ block: "start" });
  } else if (res.report.kind === "lynch") {
    advisor.selectedMasterId = "lynch";
    renderMasterSelector();
    renderLynch(res.report.view);
    view.appendChild(create("p", "hint-text", `已在上方打开（数据截止 ${res.report.view.knownTime}）`));
    view.hidden = false;
    if (scroll) el("lynch-result")?.scrollIntoView?.({ block: "start" });
  } else if (res.report.kind === "master") {
    advisor.selectedMasterId = res.report.view.masterId;
    renderMasterSelector();
    renderMaster(res.report.view);
    view.appendChild(
      create("p", "hint-text", `已在上方打开（${res.report.view.masterName} · 数据截止 ${res.report.view.knownTime}）`),
    );
    view.hidden = false;
    if (scroll) el("master-result")?.scrollIntoView?.({ block: "start" });
  } else {
    renderAnswer(view, res.report.answer);
    if (scroll) view.scrollIntoView?.({ block: "start" });
  }
}

async function loadTasks() {
  const epoch = currentEpoch();
  const result = await api.advisor.tasks();
  if (!stillCurrent(epoch)) return;
  advisor.formGuard = captureFormGuard();
  renderTasks(result);
}

function renderTasks(result) {
  // Each task's buttons stay bound to the ledger this list was loaded from.
  const rendered = renderedModeGuard();
  const list = el("task-list");
  clear(list);
  if (result.tasks.length === 0) {
    list.appendChild(create("li", "hint-text", "还没有整体持仓定时分析任务，设定每日时间后即可自动体检并归档"));
  }
  for (const t of result.tasks) {
    const li = create("li", `task-item${t.enabled ? "" : " is-paused"}`);
    li.dataset.taskId = t.id;
    const info = create("div", "task-info");
    const head = create("div", "task-title-row");
    head.appendChild(create("strong", "", t.title));
    head.appendChild(
      create("span", `task-state-pill${t.enabled ? " is-enabled" : " is-paused"}`, t.enabled ? "运行中" : "已暂停"),
    );
    info.appendChild(head);
    info.appendChild(
      create(
        "span",
        "hint-text",
        `${t.scheduleLabel}${t.lastRunTime ? ` · 最近运行 ${t.lastRunTime}：${t.lastResult ?? ""}` : " · 尚未运行"}`,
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
    const run = create("button", "secondary-btn small-btn task-run-btn", "立即运行一次");
    run.type = "button";
    run.addEventListener("click", async () => {
      const r = await runAction(run, () => api.advisor.runTask({ ...rendered, id: t.id }), "正在生成报告…");
      if (!r) return;
      showToast(r.message);
      renderTasks(r.tasks);
      await loadReports();
      document.dispatchEvent(
        new CustomEvent("chaosland:scheduled-report-updated", { detail: { reportId: r.report?.id ?? null } }),
      );
      if (r.report?.id) {
        await openSavedReport(r.report.id, { scroll: true });
      }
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
  if (result.reports.length === 0) list.appendChild(create("li", "hint-text", "还没有历史报告"));
  for (const r of result.reports) {
    const li = create("li");
    const btn = create("button", "report-item-btn");
    btn.type = "button";
    btn.dataset.reportId = r.id;
    const tag = r.fromTask ? " · 定时" : "";
    btn.append(
      create("span", "report-item-title", r.title),
      create("span", "report-item-meta", `${r.headline} · ${r.savedTime}${tag}`),
    );
    btn.addEventListener("click", () => void openSavedReport(r.id, { triggerBtn: btn, scroll: true }));
    li.appendChild(btn);
    list.appendChild(li);
  }
}

async function loadAdvisorPage() {
  await Promise.all([
    loadMasters().catch(() => renderMasterSelector()),
    loadCandidates().catch((err) => showErrorBanner(extractFriendlyError(err))),
    loadTasks().catch(() => {}),
    loadReports().catch(() => {}),
  ]);
}

function bindAdvisorEvents() {
  renderMasterSelector();
  el("lynch-instrument").addEventListener("change", () => {
    syncResultVisibilityForSelection();
    publishWorkbenchContext();
  });
  el("advisor-go-sync").addEventListener("click", () => switchTab("sync"));
  el("advisor-go-screenshot").addEventListener("click", () => switchTab("screenshot"));
  el("advisor-enter-demo").addEventListener("click", () => el("enter-demo-btn")?.click());
  el("lynch-run-btn").addEventListener("click", () => {
    publishWorkbenchContext();
    void runSelectedMaster();
  });
  el("lynch-save-btn").addEventListener("click", async () => {
    const guard = advisor.lastViewGuard;
    if (!advisor.lastResultKind) return;
    if (!formGuardCurrent(guard)) {
      wipeAdvisorDrafts();
      showErrorBanner("账本模式刚刚切换，请刷新后再操作");
      return;
    }
    if (advisor.lastResultKind === "master") {
      const view = advisor.lastMasterView;
      if (!view) return;
      const r = await runAction(el("lynch-save-btn"), () =>
        api.advisor.saveMaster({
          ...guard,
          evaluationId: view.evaluationId || null,
          masterId: view.masterId,
          instrumentId: view.instrumentId,
          knownAt: view.knownAt,
        }),
      );
      if (!r) return;
      showToast(r.message);
      await loadReports();
      return;
    }
    const view = advisor.lastView;
    if (!view) return;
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
  el("task-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const guard = advisorGuardOrRefuse();
    if (!guard) return;
    const focus = el("task-focus")?.value.trim() || null;
    const params = { kind: "portfolio", time: el("task-time").value, ...(focus ? { focus } : {}) };
    const r = await runAction(el("task-add-btn"), () => api.advisor.addTask({ ...guard, ...params }));
    if (r) {
      if (el("task-focus")) el("task-focus").value = "";
      renderTasks(r);
      showToast("整体持仓定时分析已创建");
    }
  });
  el("holdings-groups").addEventListener("click", async (event) => {
    const target = event.target instanceof Element ? event.target.closest("button[data-lynch-symbol]") : null;
    if (!(target instanceof HTMLElement) || !target.dataset.lynchSymbol) return;
    switchTab("advisor");
    await loadCandidates().catch(() => {});
    const option = Array.from(el("lynch-instrument").options).find((o) => o.dataset.symbol === target.dataset.lynchSymbol);
    if (!option) {
      showErrorBanner("大师单股评估只支持股票");
      return;
    }
    el("lynch-instrument").value = option.value;
    await runSelectedMaster(option.value);
  });
}

bindAdvisorEvents();

document.addEventListener("chaosland:tab", (event) => {
  if (event.detail?.tab === "advisor") void loadAdvisorPage();
});
document.addEventListener("chaosland:open-report", async (event) => {
  const reportId = event.detail?.id;
  if (!reportId) return;
  await loadAdvisorPage();
  await openSavedReport(reportId, { scroll: true });
});
document.addEventListener("chaosland:focus-tasks", async () => {
  await loadAdvisorPage();
  const card = el("scheduled-tasks-card");
  if (card) card.scrollIntoView?.({ block: "start" });
  el("task-time")?.focus();
});
document.addEventListener("chaosland:mode-changed", () => {
  // Nothing from the previous ledger stays on screen.
  wipeAdvisorDrafts();
  advisor.candidatesLoadedFor = null;
  for (const id of [
    "lynch-blocks",
    "lynch-falsifiers",
    "lynch-sections",
    "master-snapshot-facts",
    "master-dimensions",
    "master-checklist",
    "master-thesis-falsifiers",
    "master-missing-list",
    "report-view",
    "task-list",
    "report-list",
  ]) {
    const node = el(id);
    if (node) clear(node);
  }
  if (el("lynch-result")) setHidden("lynch-result", true);
  if (el("master-result")) setHidden("master-result", true);
  if (el("report-view")) setHidden("report-view", true);
  el("lynch-save-btn").disabled = true;
  if (isTabActive("advisor")) void loadAdvisorPage();
});
