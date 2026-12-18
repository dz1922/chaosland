const api = window.chaosland;

const state = {
  activeTab: "portfolio",
  ledgerMode: "live",
  selectedDate: null,
  displayCurrency: null,
  groupBy: "instrument",
  overview: null,
  syncHistory: null,
  settings: null,
  toastTimer: null,
  overviewRequestSeq: 0,
  lineageRequestSeq: 0,
  syncHistoryRequestSeq: 0,
  settingsRequestSeq: 0,
};

function el(id) {
  return document.getElementById(id);
}

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function create(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function extractFriendlyError(err) {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const stripped = raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, "").trim();
  if (stripped && /[\u4e00-\u9fff]/.test(stripped)) {
    return stripped;
  }
  return "操作暂时未能完成，请稍后重试。";
}

function showErrorBanner(message) {
  const banner = el("error-banner");
  const text = el("error-banner-text");
  if (!banner || !text) return;
  text.textContent = message;
  banner.hidden = false;
}

function hideErrorBanner() {
  const banner = el("error-banner");
  if (banner) banner.hidden = true;
}

function showToast(message) {
  const toast = el("global-toast");
  if (!toast) return;
  toast.textContent = message;
  toast.hidden = false;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 4000);
}

function updateModeChrome(ledgerMode) {
  state.ledgerMode = ledgerMode;
  const isDemo = ledgerMode === "demo";
  const banner = el("demo-mode-banner");
  if (banner) banner.hidden = !isDemo;

  const modeToggleBtn = el("ledger-mode-toggle-btn");
  if (modeToggleBtn && !modeToggleBtn.disabled) {
    modeToggleBtn.textContent = isDemo ? "返回我的账本" : "体验演示账本";
  }

  const topSyncBtn = el("top-sync-btn");
  if (topSyncBtn && !topSyncBtn.disabled) {
    topSyncBtn.textContent = isDemo ? "演示同步" : "立即同步";
  }
  const syncTriggerBtn = el("sync-trigger-btn");
  if (syncTriggerBtn && !syncTriggerBtn.disabled) {
    syncTriggerBtn.textContent = isDemo ? "触发演示同步" : "立即同步";
  }
  const syncHint = el("sync-mode-hint");
  if (syncHint) {
    syncHint.textContent = isDemo
      ? "当前为独立演示账本，手动触发将执行模拟同步，不会影响您的正式账本。"
      : "正式账本在接入真实券商或行情数据源后可执行同步；单个来源失败不影响其他账户，也绝不会被误算为 0。";
  }
}

function renderTopControls(overview) {
  const dateSelect = el("date-select");
  if (dateSelect) {
    clear(dateSelect);
    if (overview.availableDates.length === 0) {
      const opt = create("option", "", "暂无历史记录");
      opt.value = "";
      dateSelect.appendChild(opt);
      dateSelect.disabled = true;
    } else {
      dateSelect.disabled = false;
      for (const date of [...overview.availableDates].reverse()) {
        const opt = create("option", "", date);
        opt.value = date;
        if (date === overview.selectedDate) opt.selected = true;
        dateSelect.appendChild(opt);
      }
    }
  }

  const currencySelect = el("currency-select");
  if (currencySelect) {
    clear(currencySelect);
    for (const c of overview.supportedCurrencies) {
      const opt = create("option", "", c.label);
      opt.value = c.code;
      if (c.code === (state.displayCurrency ?? overview.displayCurrency)) opt.selected = true;
      currencySelect.appendChild(opt);
    }
  }

  for (const btn of document.querySelectorAll(".seg-btn[data-group-by]")) {
    const active = btn.dataset.groupBy === overview.groupBy;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
}

function renderSummary(overview) {
  const s = overview.summary;
  const totalEl = el("summary-total-display");
  totalEl.textContent = s.totalDisplay;
  totalEl.dataset.decimal = s.totalDisplayDecimal;

  el("summary-fx-note").textContent = s.displayFxNote ?? "当前按基准美元直接汇总";

  const usdEl = el("summary-total-usd");
  usdEl.textContent = s.totalUsd;
  usdEl.dataset.decimal = s.totalUsdDecimal;

  const unpricedSuffix = s.unpricedPositionCount > 0 ? ` · ${s.unpricedPositionCount} 笔暂无估值` : "";
  el("summary-meta").textContent = `${s.accountCount} 个账户 · ${s.holdingCount} 项合并标的${unpricedSuffix}`;

  const changeEl = el("summary-daily-change");
  changeEl.textContent = s.dailyChangeDisplay ?? "—";
  changeEl.dataset.direction = s.dailyChangeDirection;
  changeEl.dataset.currency = s.dailyChangeCurrency;

  const pctParts = [];
  if (s.dailyChangePct) pctParts.push(`涨跌幅 ${s.dailyChangePct}`);
  if (s.dailyChangeCurrencyNote) {
    pctParts.push(s.dailyChangeCurrencyNote);
  } else if (overview.prevDate) {
    pctParts.push(`对比 ${overview.prevDate}`);
  } else {
    pctParts.push("暂无更早历史记录");
  }
  el("summary-daily-pct").textContent = pctParts.join(" · ");

  const compEl = el("summary-completeness");
  compEl.textContent = s.completenessLabel;
  compEl.dataset.incomplete = s.incomplete ? "true" : "false";
  el("summary-date-caption").textContent = `记录日期：${overview.selectedDate}`;
}

function renderGaps(overview) {
  const section = el("gaps-section");
  const list = el("gaps-list");
  clear(list);
  if (!overview.gaps || overview.gaps.length === 0) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  el("gaps-count").textContent = `共 ${overview.gaps.length} 项提醒`;

  for (const gap of overview.gaps) {
    const item = create("div", "gap-item");
    item.dataset.severity = gap.severity;
    const head = create("div", "gap-item-head");
    head.appendChild(create("span", "gap-tag", gap.tag));
    head.appendChild(create("strong", "gap-item-title", gap.title));
    item.appendChild(head);
    item.appendChild(create("p", "gap-reason", gap.reason));
    item.appendChild(create("p", "gap-suggestion", `建议：${gap.suggestion}`));
    list.appendChild(item);
  }
}

function buildRowSnapshotContext(overview) {
  return {
    date: overview.selectedDate,
    prevDate: overview.prevDate ?? null,
    displayCurrency: overview.displayCurrency,
    groupBy: overview.groupBy,
    ledgerMode: overview.ledgerMode,
  };
}

function createLineageButton(text, lineageKey, rowContext, extraClass, attrs) {
  const btn = create("button", `num-btn tabular ${extraClass ?? ""}`.trim(), text);
  btn.type = "button";
  btn.dataset.lineageKey = lineageKey;
  btn.dataset.snapshotDate = rowContext.date;
  btn.dataset.snapshotCompareDate = rowContext.prevDate ?? "";
  btn.dataset.snapshotCurrency = rowContext.displayCurrency;
  btn.dataset.snapshotGroupBy = rowContext.groupBy;
  btn.dataset.snapshotLedgerMode = rowContext.ledgerMode;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      btn.dataset[k] = v;
    }
  }
  btn.addEventListener("click", () => {
    void openLineageByKey(lineageKey, rowContext);
  });
  return btn;
}

function renderHoldingGroups(overview) {
  const container = el("holdings-groups");
  clear(container);
  if (!overview.groups || overview.groups.length === 0) {
    container.appendChild(create("div", "card empty-state", "该日期暂无可展示的持仓记录"));
    return;
  }

  const rowContext = buildRowSnapshotContext(overview);

  for (const group of overview.groups) {
    const card = create("article", "card group-card");

    const head = create("div", "group-head");
    const left = create("div", "group-head-left");
    left.appendChild(create("h3", "group-title", group.groupTitle));
    const subParts = [group.subtitle, `${group.itemCount} 项`];
    if (group.unpricedNote) subParts.push(group.unpricedNote);
    left.appendChild(create("span", "group-subtitle", subParts.join(" · ")));

    const right = create("div", "group-head-right");
    right.appendChild(create("span", "group-weight tabular", `占比 ${group.weightPct}`));
    const gTotal = create("strong", "group-total tabular", group.totalDisplay);
    if (group.totalDisplayDecimal !== null) gTotal.dataset.decimal = group.totalDisplayDecimal;
    right.appendChild(gTotal);

    head.appendChild(left);
    head.appendChild(right);
    card.appendChild(head);

    const tableWrap = create("div", "table-wrap");
    const table = create("table", "holdings-table");
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const col of ["标的", "账户 / 市场", "持仓数量", "单价与时间", "已估值金额", "占比"]) {
      const th = create("th", "", col);
      if (col === "持仓数量" || col === "单价与时间" || col === "已估值金额" || col === "占比") {
        th.className = "align-right";
      }
      hr.appendChild(th);
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const row of group.rows) {
      const tr = document.createElement("tr");
      tr.dataset.snapshotDate = rowContext.date;
      tr.dataset.snapshotCompareDate = rowContext.prevDate ?? "";
      tr.dataset.snapshotCurrency = rowContext.displayCurrency;
      tr.dataset.snapshotGroupBy = rowContext.groupBy;
      tr.dataset.snapshotLedgerMode = rowContext.ledgerMode;
      if (row.unpriced) tr.classList.add("is-unpriced");

      // Col 1: Name & symbol
      const tdName = document.createElement("td");
      const nameWrap = create("div", "holding-name-cell");
      const titleLine = create("div", "holding-name", row.name);
      if (row.splitBadge) titleLine.appendChild(create("span", "split-pill", row.splitBadge));
      if (row.stale) titleLine.appendChild(create("span", "stale-pill", "行情偏旧"));
      nameWrap.appendChild(titleLine);
      nameWrap.appendChild(create("div", "holding-symbol", `${row.symbol} · ${row.assetClassLabel}`));
      tdName.appendChild(nameWrap);
      tr.appendChild(tdName);

      // Col 2: Account / market
      const tdAcc = document.createElement("td");
      tdAcc.appendChild(create("div", "cell-primary", row.accountLabel));
      tdAcc.appendChild(create("div", "cell-sub", row.marketLabel));
      tr.appendChild(tdAcc);

      // Col 3: Qty (clickable -> lazy lineage bound to rendered row snapshot)
      const tdQty = create("td", "align-right");
      tdQty.appendChild(createLineageButton(row.qty, row.qtyLineageKey, rowContext, "qty-btn"));
      tr.appendChild(tdQty);

      // Col 4: Price & data time
      const tdPrice = create("td", "align-right");
      tdPrice.appendChild(create("div", "cell-primary tabular", row.unitPrice ?? "暂无报价"));
      tdPrice.appendChild(create("div", "cell-sub tabular", `${row.priceSourceLabel} · ${row.dataTime}`));
      tr.appendChild(tdPrice);

      // Col 5: Value (clickable -> lazy lineage bound to rendered row snapshot)
      const tdVal = create("td", "align-right");
      const valBtn = createLineageButton(
        row.valueDisplay,
        row.valueLineageKey,
        rowContext,
        row.unpriced ? "val-btn is-muted" : "val-btn",
      );
      if (row.valueDisplayDecimal !== null) valBtn.dataset.decimal = row.valueDisplayDecimal;
      tdVal.appendChild(valBtn);
      if (row.unpricedNote && !row.unpriced) {
        tdVal.appendChild(create("div", "unpriced-tag", row.unpricedNote));
      }
      tr.appendChild(tdVal);

      // Col 6: Weight
      const tdWeight = create("td", "align-right tabular");
      tdWeight.textContent = row.weightPct;
      tr.appendChild(tdWeight);

      tbody.appendChild(tr);
    }

    table.appendChild(tbody);
    tableWrap.appendChild(table);
    card.appendChild(tableWrap);
    container.appendChild(card);
  }
}

function renderDailyChanges(overview) {
  const dc = overview.dailyChanges;
  const rowContext = buildRowSnapshotContext(overview);
  el("changes-range").textContent = dc.prevDate
    ? `${dc.prevDate} → ${dc.currDate}（核对币种：${dc.comparisonCurrency}）`
    : `${dc.currDate}（暂无更早历史记录）`;
  el("changes-rounding-note").textContent = dc.roundingNote;

  const fxWarn = el("changes-fx-warning");
  if (dc.comparisonWarning) {
    fxWarn.textContent = dc.comparisonWarning;
    fxWarn.hidden = false;
  } else {
    fxWarn.hidden = true;
  }

  const list = el("changes-list");
  clear(list);

  if (dc.comparisonStatus === "not_applicable") {
    list.appendChild(create("div", "empty-state", "当前日期之前尚无有效历史持仓快照，无法计算逐项每日变化。"));
  } else if (dc.rows.length === 0) {
    list.appendChild(create("div", "empty-state", "对比上一记录日，各项持仓与汇率均无变化。"));
  } else {
    for (const row of dc.rows) {
      const item = create("div", "change-row");
      item.dataset.snapshotDate = rowContext.date;
      item.dataset.snapshotCompareDate = rowContext.prevDate ?? "";
      item.dataset.snapshotCurrency = rowContext.displayCurrency;
      item.dataset.snapshotGroupBy = rowContext.groupBy;
      item.dataset.snapshotLedgerMode = rowContext.ledgerMode;

      const left = create("div");
      left.appendChild(create("div", "change-title", row.title));
      left.appendChild(create("div", "change-account", row.accountLabel));
      item.appendChild(left);

      const badge = create("span", "reason-badge", row.reasonLabel);
      badge.dataset.reason = row.reasonCode;
      item.appendChild(badge);

      item.appendChild(create("div", "change-detail", row.detail));

      const deltaWrap = create("div", "change-delta");
      const deltaBtn = createLineageButton(row.deltaDisplay, row.lineageKey, rowContext, `delta-${row.direction}`, {
        changeDelta: row.deltaDisplayDecimal,
        changeDirection: row.direction,
      });
      deltaWrap.appendChild(deltaBtn);
      item.appendChild(deltaWrap);

      list.appendChild(item);
    }
  }

  // Render all 4 independent V2 figures separately — never reuse totalDelta into sum!
  const prevTotalEl = el("changes-prev-total");
  prevTotalEl.textContent = dc.prevTotalDisplay ?? "—";
  if (dc.prevTotalDecimal !== null) prevTotalEl.dataset.decimal = dc.prevTotalDecimal;
  else delete prevTotalEl.dataset.decimal;

  const currTotalEl = el("changes-curr-total");
  currTotalEl.textContent = dc.currTotalDisplay;
  currTotalEl.dataset.decimal = dc.currTotalDecimal;

  const totalEl = el("changes-total");
  totalEl.textContent = dc.totalDeltaDisplay ?? "—";
  if (dc.totalDeltaDisplayDecimal !== null) totalEl.dataset.decimal = dc.totalDeltaDisplayDecimal;
  else delete totalEl.dataset.decimal;

  const sumEl = el("changes-sum");
  sumEl.textContent = dc.sumDisplay ?? "—";
  if (dc.sumDisplayDecimal !== null) sumEl.dataset.decimal = dc.sumDisplayDecimal;
  else delete sumEl.dataset.decimal;

  const pill = el("changes-match-pill");
  pill.textContent = dc.verificationBadge;
  if (dc.comparisonStatus === "not_applicable") {
    pill.dataset.matched = "na";
  } else if (dc.comparisonStatus === "fx_unavailable") {
    pill.dataset.matched = "warn";
  } else {
    pill.dataset.matched = dc.sumMatchesTotal ? "true" : "false";
  }
}

function renderPortfolio(overview) {
  state.overview = overview;
  state.selectedDate = overview.selectedDate;
  if (!state.displayCurrency) state.displayCurrency = overview.displayCurrency;
  state.groupBy = overview.groupBy;

  updateModeChrome(overview.ledgerMode);
  renderTopControls(overview);

  const emptySection = el("empty-live-state");
  const populated = el("portfolio-populated");
  if (overview.isEmpty) {
    emptySection.hidden = false;
    populated.hidden = true;
    return;
  }
  emptySection.hidden = true;
  populated.hidden = false;

  renderSummary(overview);
  renderGaps(overview);
  renderHoldingGroups(overview);
  renderDailyChanges(overview);
}

async function openLineageByKey(lineageKey, rowContext) {
  const seq = ++state.lineageRequestSeq;
  const ctx = rowContext ?? {
    date: state.selectedDate,
    prevDate: state.overview?.prevDate ?? null,
    displayCurrency: state.displayCurrency ?? undefined,
    groupBy: state.groupBy,
    ledgerMode: state.ledgerMode,
  };
  try {
    hideErrorBanner();
    const params = {
      mode: ctx.ledgerMode,
      lineageKey,
      date: ctx.date,
      groupBy: ctx.groupBy,
    };
    if (ctx.prevDate) params.prevDate = ctx.prevDate;
    if (ctx.displayCurrency) params.displayCurrency = ctx.displayCurrency;
    const detail = await api.getPortfolioLineage(params);
    if (seq !== state.lineageRequestSeq) return;
    openLineageDrawer(detail);
  } catch (err) {
    if (seq !== state.lineageRequestSeq) return;
    showErrorBanner(extractFriendlyError(err));
  }
}

function openLineageDrawer(detail) {
  el("lineage-title").textContent = detail.title;
  el("lineage-summary").textContent = detail.summary;
  el("lineage-ref").textContent = detail.refLabel;
  el("lineage-source").textContent = detail.sourceLabel;
  el("lineage-account").textContent = detail.accountName;
  el("lineage-recorded").textContent = detail.recordedTime;
  el("lineage-data-time").textContent = detail.dataTime;
  el("lineage-pricing").textContent = detail.pricingLabel;

  const fxRow = el("lineage-fx-row");
  if (detail.fxLabel) {
    el("lineage-fx").textContent = detail.fxLabel;
    fxRow.hidden = false;
  } else {
    fxRow.hidden = true;
  }

  const accSection = el("lineage-accounts-section");
  const accList = el("lineage-accounts");
  clear(accList);
  if (detail.accounts && detail.accounts.length > 0) {
    accSection.hidden = false;
    for (const acc of detail.accounts) {
      const card = create("div", "lineage-account-card");
      const head = create("div", "lineage-account-head");
      head.appendChild(create("span", "", acc.accountName));
      head.appendChild(create("span", "tabular", acc.valuedDisplay));
      card.appendChild(head);

      const addRow = (label, value) => {
        if (!value) return;
        const r = create("div", "lineage-account-row");
        r.appendChild(create("span", "", label));
        r.appendChild(create("strong", "tabular", value));
        card.appendChild(r);
      };

      addRow("快照编号", acc.snapshotRef);
      addRow("数据来源", acc.sourceLabel);
      addRow("记录时间", acc.recordedTime);
      addRow("实际报价/估值时间", acc.dataTime);
      addRow("券商原始数量", acc.rawQty);
      if (acc.splitNote) {
        addRow("拆股调整后数量", acc.adjustedQty);
        addRow("拆股说明", acc.splitNote);
      }
      if (acc.rawUnitPriceLabel && acc.rawUnitPrice) {
        addRow(acc.rawUnitPriceLabel, acc.rawUnitPrice);
      }
      if (acc.adjustedUnitPriceLabel && acc.adjustedUnitPrice) {
        addRow(acc.adjustedUnitPriceLabel, acc.adjustedUnitPrice);
      }
      addRow("估值口径", acc.pricingLabel);
      if (acc.fxLabel) addRow("所用汇率", acc.fxLabel);
      if (acc.buckets && acc.buckets.length > 1) {
        const bucketText = acc.buckets.map((b) => `${b.bucket}（数量 ${b.adjustedQty}，${b.valuedDisplay}）`).join("；");
        addRow("账户内分桶明细", bucketText);
      }
      accList.appendChild(card);
    }
  } else {
    accSection.hidden = true;
  }

  const bdList = el("lineage-breakdown");
  clear(bdList);
  for (const item of detail.breakdown) {
    const li = create("li", "breakdown-item");
    li.appendChild(create("span", "breakdown-label", item.label));
    li.appendChild(create("span", "breakdown-value tabular", item.value));
    bdList.appendChild(li);
  }

  const noteBox = el("lineage-note-box");
  if (detail.note) {
    el("lineage-note").textContent = detail.note;
    noteBox.hidden = false;
  } else {
    noteBox.hidden = true;
  }

  el("lineage-backdrop").hidden = false;
  el("lineage-drawer").hidden = false;
}

function closeLineageDrawer() {
  el("lineage-backdrop").hidden = true;
  el("lineage-drawer").hidden = true;
}

function renderSyncHistory(history) {
  state.syncHistory = history;
  updateModeChrome(history.ledgerMode);
  el("sync-last-summary").textContent = history.lastCompletedSummary;

  const list = el("sync-runs-list");
  clear(list);
  if (!history.runs || history.runs.length === 0) {
    list.appendChild(
      create(
        "div",
        "card empty-state",
        history.ledgerMode === "live"
          ? "正式账本尚未接入数据源，暂无同步任务记录。"
          : "暂无演示同步记录，可点击上方按钮触发一次演示同步。",
      ),
    );
    return;
  }

  for (const run of history.runs) {
    const card = create("article", "card sync-run-card");
    const head = create("div", "sync-run-head");
    const titleBox = create("div");
    titleBox.appendChild(create("div", "sync-run-title", `${run.triggerLabel} · 第 ${run.runId} 次`));
    titleBox.appendChild(
      create("div", "sync-run-meta tabular", `${run.startedTime}${run.endedTime ? ` → ${run.endedTime}` : ""}`),
    );
    head.appendChild(titleBox);

    const pill = create("span", "status-pill", run.statusLabel);
    pill.dataset.status = run.status;
    head.appendChild(pill);
    card.appendChild(head);

    card.appendChild(create("p", "sync-run-summary", run.summary));

    if (run.sources.length > 0) {
      const sourcesList = create("div", "sync-sources-list");
      for (const src of run.sources) {
        const row = create("div", "sync-source-row");
        const sHead = create("div", "sync-source-head");
        sHead.appendChild(create("strong", "", `${src.sourceName}（${src.kindLabel}）`));
        const sp = create("span", "status-pill", src.statusLabel);
        sp.dataset.status = src.status;
        sHead.appendChild(sp);
        row.appendChild(sHead);
        row.appendChild(create("div", "sync-source-meta tabular", `${src.itemSummary} · ${src.recordedTime}`));
        if (src.reason) row.appendChild(create("div", "sync-source-reason", `原因：${src.reason}`));
        if (src.suggestion) row.appendChild(create("div", "sync-source-suggestion", `建议：${src.suggestion}`));
        sourcesList.appendChild(row);
      }
      card.appendChild(sourcesList);
    }
    list.appendChild(card);
  }
}

function renderSettings(settings) {
  state.settings = settings;
  updateModeChrome(settings.ledgerMode);
  const select = el("settings-currency");
  clear(select);
  for (const c of settings.supportedCurrencies) {
    const opt = create("option", "", c.label);
    opt.value = c.code;
    if (c.code === settings.displayCurrency) opt.selected = true;
    select.appendChild(opt);
  }
  el("settings-snapshot-time").value = settings.dailySnapshotTime;
  el("settings-markets").textContent = settings.detectedMarketsLabel;
  el("settings-recommended-time").textContent = settings.recommendedSnapshotTime;
  el("settings-recommendation-reason").textContent = settings.recommendationReason;
  const scheduleNoticeEl = el("settings-schedule-notice");
  scheduleNoticeEl.textContent = settings.scheduleNotice;
  scheduleNoticeEl.dataset.saved = settings.snapshotTimeSaved ? "true" : "false";
  el("settings-backup-title").textContent = settings.backupTitle;
  el("settings-backup-notice").textContent = settings.backupNotice;
  el("settings-purge-notice").textContent = settings.purgeNotice;
}

async function refreshPortfolio(overrides = {}) {
  const seq = ++state.overviewRequestSeq;
  try {
    hideErrorBanner();
    const params = {
      date: overrides.date !== undefined ? overrides.date : state.selectedDate,
      displayCurrency: overrides.displayCurrency !== undefined ? overrides.displayCurrency : state.displayCurrency,
      groupBy: overrides.groupBy !== undefined ? overrides.groupBy : state.groupBy,
    };
    const cleaned = {};
    if (params.date) cleaned.date = params.date;
    if (params.displayCurrency) cleaned.displayCurrency = params.displayCurrency;
    if (params.groupBy) cleaned.groupBy = params.groupBy;
    const overview = await api.getPortfolioOverview(cleaned);
    if (seq !== state.overviewRequestSeq) return;
    renderPortfolio(overview);
  } catch (err) {
    if (seq !== state.overviewRequestSeq) return;
    showErrorBanner(extractFriendlyError(err));
  }
}

async function refreshSyncHistory() {
  const seq = ++state.syncHistoryRequestSeq;
  try {
    hideErrorBanner();
    const history = await api.getSyncHistory();
    if (seq !== state.syncHistoryRequestSeq) return;
    renderSyncHistory(history);
  } catch (err) {
    if (seq !== state.syncHistoryRequestSeq) return;
    showErrorBanner(extractFriendlyError(err));
  }
}

async function refreshSettings() {
  const seq = ++state.settingsRequestSeq;
  try {
    hideErrorBanner();
    const settings = await api.getSettings();
    if (seq !== state.settingsRequestSeq) return;
    renderSettings(settings);
  } catch (err) {
    if (seq !== state.settingsRequestSeq) return;
    showErrorBanner(extractFriendlyError(err));
  }
}

async function handleTriggerSync() {
  const topBtn = el("top-sync-btn");
  const syncBtn = el("sync-trigger-btn");
  const feedback = el("sync-feedback");
  const isDemo = state.ledgerMode === "demo";

  topBtn.disabled = true;
  syncBtn.disabled = true;
  topBtn.textContent = isDemo ? "演示同步中…" : "同步中…";
  syncBtn.textContent = isDemo ? "演示同步中…" : "同步中…";

  try {
    hideErrorBanner();
    const result = await api.triggerSync();
    feedback.textContent = result.summary;
    feedback.dataset.tone = result.status === "ok" ? "ok" : "warning";
    feedback.hidden = false;
    showToast(result.summary);
    await Promise.all([refreshSyncHistory(), refreshPortfolio({ date: null })]);
  } catch (err) {
    const msg = extractFriendlyError(err);
    showErrorBanner(msg);
    feedback.textContent = msg;
    feedback.dataset.tone = "warning";
    feedback.hidden = false;
  } finally {
    topBtn.disabled = false;
    syncBtn.disabled = false;
    updateModeChrome(state.ledgerMode);
  }
}

async function handleEnterDemo() {
  const onboardingBtn = el("enter-demo-btn");
  const toggleBtn = el("ledger-mode-toggle-btn");
  if (onboardingBtn) {
    onboardingBtn.disabled = true;
    onboardingBtn.textContent = "正在准备演示账本…";
  }
  if (toggleBtn) {
    toggleBtn.disabled = true;
    toggleBtn.textContent = "正在准备演示账本…";
  }
  try {
    hideErrorBanner();
    await api.activateDemoMode();
    state.overviewRequestSeq += 1;
    state.lineageRequestSeq += 1;
    state.syncHistoryRequestSeq += 1;
    state.settingsRequestSeq += 1;
    state.selectedDate = null;
    state.displayCurrency = null;
    closeLineageDrawer();
    await Promise.all([refreshPortfolio({ date: null, displayCurrency: null }), refreshSyncHistory(), refreshSettings()]);
    showToast("已切换至独立的演示账本（模拟数据）");
  } catch (err) {
    showErrorBanner(extractFriendlyError(err));
  } finally {
    if (onboardingBtn) {
      onboardingBtn.disabled = false;
      onboardingBtn.textContent = "体验演示账本";
    }
    if (toggleBtn) {
      toggleBtn.disabled = false;
    }
    updateModeChrome(state.ledgerMode);
  }
}

async function handleExitDemo() {
  const exitBtn = el("exit-demo-btn");
  const toggleBtn = el("ledger-mode-toggle-btn");
  if (exitBtn) exitBtn.disabled = true;
  if (toggleBtn) toggleBtn.disabled = true;
  try {
    hideErrorBanner();
    await api.exitDemoMode();
    state.overviewRequestSeq += 1;
    state.lineageRequestSeq += 1;
    state.syncHistoryRequestSeq += 1;
    state.settingsRequestSeq += 1;
    state.selectedDate = null;
    state.displayCurrency = null;
    closeLineageDrawer();
    await Promise.all([refreshPortfolio({ date: null, displayCurrency: null }), refreshSyncHistory(), refreshSettings()]);
    showToast("已返回您的正式账本");
  } catch (err) {
    showErrorBanner(extractFriendlyError(err));
  } finally {
    if (exitBtn) exitBtn.disabled = false;
    if (toggleBtn) toggleBtn.disabled = false;
    updateModeChrome(state.ledgerMode);
  }
}

function switchTab(tab) {
  state.activeTab = tab;
  for (const btn of document.querySelectorAll(".nav-tab[data-tab]")) {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const panel of document.querySelectorAll(".page-panel[data-page]")) {
    const active = panel.dataset.page === tab;
    panel.classList.toggle("is-active", active);
    panel.hidden = !active;
  }
  if (tab === "sync") void refreshSyncHistory();
  if (tab === "settings") void refreshSettings();
}

function bindEvents() {
  for (const btn of document.querySelectorAll(".nav-tab[data-tab]")) {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
  }

  el("date-select").addEventListener("change", (event) => {
    const value = event.target.value;
    if (!value) return;
    state.selectedDate = value;
    void refreshPortfolio({ date: value });
  });

  el("currency-select").addEventListener("change", (event) => {
    const value = event.target.value;
    state.displayCurrency = value;
    void refreshPortfolio({ displayCurrency: value });
  });

  for (const btn of document.querySelectorAll(".seg-btn[data-group-by]")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.groupBy;
      state.groupBy = next;
      void refreshPortfolio({ groupBy: next });
    });
  }

  el("top-sync-btn").addEventListener("click", () => {
    void handleTriggerSync();
  });
  el("sync-trigger-btn").addEventListener("click", () => {
    void handleTriggerSync();
  });
  el("ledger-mode-toggle-btn").addEventListener("click", () => {
    if (state.ledgerMode === "demo") {
      void handleExitDemo();
    } else {
      void handleEnterDemo();
    }
  });
  el("enter-demo-btn").addEventListener("click", () => {
    void handleEnterDemo();
  });
  el("exit-demo-btn").addEventListener("click", () => {
    void handleExitDemo();
  });
  el("error-banner-close").addEventListener("click", hideErrorBanner);

  el("lineage-close").addEventListener("click", closeLineageDrawer);
  el("lineage-backdrop").addEventListener("click", closeLineageDrawer);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeLineageDrawer();
  });

  el("settings-use-recommended").addEventListener("click", () => {
    if (state.settings?.recommendedSnapshotTime) {
      el("settings-snapshot-time").value = state.settings.recommendedSnapshotTime;
    }
  });

  el("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const feedback = el("settings-feedback");
    const displayCurrency = el("settings-currency").value;
    const dailySnapshotTime = el("settings-snapshot-time").value;
    feedback.textContent = "正在保存…";
    try {
      hideErrorBanner();
      const updated = await api.updateSettings({ displayCurrency, dailySnapshotTime });
      renderSettings(updated);
      state.displayCurrency = updated.displayCurrency;
      await refreshPortfolio({ displayCurrency: updated.displayCurrency });
      feedback.textContent = "已保存并生效";
      showToast("显示币种与每日快照时间已保存");
    } catch (err) {
      const msg = extractFriendlyError(err);
      feedback.textContent = msg;
      showErrorBanner(msg);
    }
  });
}

async function boot() {
  bindEvents();
  const healthEl = el("health");
  try {
    const info = await api.health();
    healthEl.textContent = "已就绪";
    healthEl.dataset.status = "ok";
    healthEl.dataset.pid = String(info.pid);
  } catch (err) {
    healthEl.textContent = "只读浏览模式";
    healthEl.dataset.status = "degraded";
    showErrorBanner(extractFriendlyError(err));
  }

  // Always load read-only views via independent chaosland-reader even if chaosland-host is unavailable!
  await Promise.all([refreshPortfolio(), refreshSettings()]);
}

void boot();
