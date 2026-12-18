const state = {
  activeTab: "portfolio",
  selectedDate: null,
  displayCurrency: null,
  groupBy: "instrument",
  overview: null,
  settings: null,
  syncHistory: null,
  overviewSeq: 0,
  lineageMap: new Map(),
};

const el = {
  health: document.getElementById("health"),
  dateSelect: document.getElementById("date-select"),
  currencySelect: document.getElementById("currency-select"),
  topSyncBtn: document.getElementById("top-sync-btn"),
  globalToast: document.getElementById("global-toast"),
  navTabs: Array.from(document.querySelectorAll(".nav-tab")),
  pages: Array.from(document.querySelectorAll(".page-panel")),
  groupBtns: Array.from(document.querySelectorAll(".seg-btn")),
  summaryTotalDisplay: document.getElementById("summary-total-display"),
  summaryFxNote: document.getElementById("summary-fx-note"),
  summaryTotalUsd: document.getElementById("summary-total-usd"),
  summaryMeta: document.getElementById("summary-meta"),
  summaryDailyChange: document.getElementById("summary-daily-change"),
  summaryDailyPct: document.getElementById("summary-daily-pct"),
  summaryCompleteness: document.getElementById("summary-completeness"),
  summaryDateCaption: document.getElementById("summary-date-caption"),
  gapsSection: document.getElementById("gaps-section"),
  gapsCount: document.getElementById("gaps-count"),
  gapsList: document.getElementById("gaps-list"),
  holdingsGroups: document.getElementById("holdings-groups"),
  changesRange: document.getElementById("changes-range"),
  changesRoundingNote: document.getElementById("changes-rounding-note"),
  changesList: document.getElementById("changes-list"),
  changesSum: document.getElementById("changes-sum"),
  changesTotal: document.getElementById("changes-total"),
  changesMatchPill: document.getElementById("changes-match-pill"),
  syncTriggerBtn: document.getElementById("sync-trigger-btn"),
  syncLastSummary: document.getElementById("sync-last-summary"),
  syncFeedback: document.getElementById("sync-feedback"),
  syncRunsList: document.getElementById("sync-runs-list"),
  settingsForm: document.getElementById("settings-form"),
  settingsCurrency: document.getElementById("settings-currency"),
  settingsSnapshotTime: document.getElementById("settings-snapshot-time"),
  settingsUseRecommended: document.getElementById("settings-use-recommended"),
  settingsMarkets: document.getElementById("settings-markets"),
  settingsRecommendedTime: document.getElementById("settings-recommended-time"),
  settingsRecommendationReason: document.getElementById("settings-recommendation-reason"),
  settingsFeedback: document.getElementById("settings-feedback"),
  settingsBackupTitle: document.getElementById("settings-backup-title"),
  settingsBackupNotice: document.getElementById("settings-backup-notice"),
  settingsPurgeNotice: document.getElementById("settings-purge-notice"),
  lineageBackdrop: document.getElementById("lineage-backdrop"),
  lineageDrawer: document.getElementById("lineage-drawer"),
  lineageClose: document.getElementById("lineage-close"),
  lineageTitle: document.getElementById("lineage-title"),
  lineageSummary: document.getElementById("lineage-summary"),
  lineageRef: document.getElementById("lineage-ref"),
  lineageSource: document.getElementById("lineage-source"),
  lineageAccount: document.getElementById("lineage-account"),
  lineageRecorded: document.getElementById("lineage-recorded"),
  lineageDataTime: document.getElementById("lineage-data-time"),
  lineagePricing: document.getElementById("lineage-pricing"),
  lineageFxRow: document.getElementById("lineage-fx-row"),
  lineageFx: document.getElementById("lineage-fx"),
  lineageBreakdown: document.getElementById("lineage-breakdown"),
  lineageNoteBox: document.getElementById("lineage-note-box"),
  lineageNote: document.getElementById("lineage-note"),
};

let toastTimer = null;

function showToast(message) {
  if (toastTimer) clearTimeout(toastTimer);
  el.globalToast.textContent = message;
  el.globalToast.hidden = false;
  toastTimer = setTimeout(() => {
    el.globalToast.hidden = true;
  }, 4000);
}

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function directionClass(direction) {
  if (direction === "up") return "text-up";
  if (direction === "down") return "text-down";
  return "";
}

function setActiveTab(tabName) {
  state.activeTab = tabName;
  for (const btn of el.navTabs) {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  }
  for (const panel of el.pages) {
    const active = panel.dataset.page === tabName;
    panel.classList.toggle("is-active", active);
    panel.hidden = !active;
  }
  if (tabName === "sync") {
    void loadSyncHistory();
  } else if (tabName === "settings") {
    void loadSettings();
  }
}

function openLineage(lineageId) {
  const detail = state.lineageMap.get(lineageId);
  if (!detail) return;

  el.lineageTitle.textContent = detail.title;
  el.lineageSummary.textContent = detail.summary;
  el.lineageRef.textContent = detail.refLabel;
  el.lineageSource.textContent = detail.sourceLabel;
  el.lineageAccount.textContent = detail.accountName;
  el.lineageRecorded.textContent = detail.recordedTime;
  el.lineageDataTime.textContent = detail.dataTime;
  el.lineagePricing.textContent = detail.pricingLabel;

  if (detail.fxLabel) {
    el.lineageFx.textContent = detail.fxLabel;
    el.lineageFxRow.hidden = false;
  } else {
    el.lineageFxRow.hidden = true;
  }

  el.lineageBreakdown.replaceChildren();
  for (const item of detail.breakdown) {
    const li = createEl("li", "breakdown-item");
    li.append(createEl("span", "breakdown-label", item.label));
    li.append(createEl("span", "breakdown-value tabular", item.value));
    el.lineageBreakdown.append(li);
  }

  if (detail.note) {
    el.lineageNote.textContent = detail.note;
    el.lineageNoteBox.hidden = false;
  } else {
    el.lineageNoteBox.hidden = true;
  }

  el.lineageBackdrop.hidden = false;
  el.lineageDrawer.hidden = false;
}

function closeLineage() {
  el.lineageBackdrop.hidden = true;
  el.lineageDrawer.hidden = true;
}

function renderSelectOptions(selectEl, options, selectedValue) {
  selectEl.replaceChildren();
  for (const opt of options) {
    const node = document.createElement("option");
    node.value = opt.value;
    node.textContent = opt.label;
    if (opt.value === selectedValue) node.selected = true;
    selectEl.append(node);
  }
}

function renderOverview(overview) {
  state.overview = overview;
  state.selectedDate = overview.selectedDate;
  state.displayCurrency = overview.displayCurrency;
  state.groupBy = overview.groupBy;
  state.lineageMap.clear();

  renderSelectOptions(
    el.dateSelect,
    overview.availableDates.map((d) => ({ value: d, label: d })),
    overview.selectedDate,
  );
  renderSelectOptions(
    el.currencySelect,
    overview.supportedCurrencies.map((c) => ({ value: c.code, label: c.label })),
    overview.displayCurrency,
  );

  for (const btn of el.groupBtns) {
    const active = btn.dataset.groupBy === overview.groupBy;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }

  // 顶部汇总卡片
  el.summaryTotalDisplay.textContent = overview.summary.totalDisplay;
  el.summaryTotalDisplay.dataset.decimal = overview.summary.totalDisplayDecimal;
  el.summaryFxNote.textContent = overview.summary.displayFxNote || "按基准美元直接汇总";

  el.summaryTotalUsd.textContent = overview.summary.totalUsd;
  el.summaryMeta.textContent = `${overview.summary.accountCount} 个账户 · ${overview.summary.holdingCount} 项合并标的`;

  el.summaryDailyChange.className = `summary-figure-md tabular ${directionClass(overview.summary.dailyChangeDirection)}`.trim();
  el.summaryDailyChange.textContent = overview.summary.dailyChangeDisplay ?? "暂无对比";
  el.summaryDailyChange.dataset.decimal = overview.summary.dailyChangeDisplayDecimal ?? "0";
  el.summaryDailyPct.textContent = overview.prevDate
    ? `较 ${overview.prevDate} ${overview.summary.dailyChangePct ? `(${overview.summary.dailyChangePct})` : ""}`.trim()
    : "当前为最早历史记录";

  el.summaryCompleteness.textContent = overview.summary.completenessLabel;
  el.summaryCompleteness.dataset.incomplete = overview.summary.incomplete ? "true" : "false";
  el.summaryDateCaption.textContent = `快照日期：${overview.selectedDate}`;

  // 缺口提示横幅
  if (overview.gaps.length > 0) {
    el.gapsSection.hidden = false;
    el.gapsCount.textContent = `共 ${overview.gaps.length} 项提醒`;
    el.gapsList.replaceChildren();
    for (const gap of overview.gaps) {
      const card = createEl("article", "gap-item");
      card.dataset.severity = gap.severity;
      const head = createEl("div", "gap-item-head");
      head.append(createEl("span", "gap-tag", gap.tag));
      head.append(createEl("span", "gap-item-title", gap.title));
      card.append(head);
      card.append(createEl("p", "gap-item-reason", gap.reason));
      card.append(createEl("p", "gap-item-suggestion", gap.suggestion));
      el.gapsList.append(card);
    }
  } else {
    el.gapsSection.hidden = true;
    el.gapsList.replaceChildren();
  }

  // 分组持仓
  el.holdingsGroups.replaceChildren();
  if (overview.groups.length === 0) {
    el.holdingsGroups.append(createEl("div", "card empty-state", "该日期暂无持仓记录"));
  } else {
    for (const group of overview.groups) {
      const groupCard = createEl("article", "card group-card");
      groupCard.dataset.groupKey = group.groupKey;
      groupCard.dataset.groupTotalDecimal = group.totalDisplayDecimal;

      const head = createEl("div", "group-head");
      const headLeft = createEl("div", "group-head-left");
      headLeft.append(createEl("h3", "group-title", group.groupTitle));
      headLeft.append(createEl("span", "group-subtitle", `${group.subtitle} · ${group.itemCount} 项`));

      const headRight = createEl("div", "group-head-right");
      headRight.append(createEl("span", "group-total tabular", group.totalDisplay));
      headRight.append(createEl("span", "group-weight tabular", group.weightPct));
      head.append(headLeft, headRight);
      groupCard.append(head);

      const table = createEl("table", "holdings-table");
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      const cols = [
        { text: "标的与代码", num: false },
        { text: "市场 / 账户", num: false },
        { text: "数量", num: true },
        { text: "参考单价与来源", num: true },
        { text: `市值 (${overview.displayCurrency})`, num: true },
        { text: "占比", num: true },
      ];
      for (const col of cols) {
        const th = createEl("th", col.num ? "col-num" : "", col.text);
        headRow.append(th);
      }
      thead.append(headRow);
      table.append(thead);

      const tbody = document.createElement("tbody");
      for (const row of group.rows) {
        state.lineageMap.set(row.qtyLineage.id, row.qtyLineage);
        state.lineageMap.set(row.valueLineage.id, row.valueLineage);

        const tr = document.createElement("tr");
        tr.dataset.rowId = row.rowId;

        // 名称与代码
        const tdName = document.createElement("td");
        tdName.append(createEl("div", "holding-name", row.name));
        tdName.append(createEl("div", "holding-symbol", `${row.symbol} · ${row.assetClassLabel}`));
        tr.append(tdName);

        // 市场 / 账户
        const tdScope = document.createElement("td");
        tdScope.append(createEl("span", "meta-pill", `${row.marketLabel} · ${row.accountLabel}`));
        tr.append(tdScope);

        // 数量（可点击查出处）
        const tdQty = createEl("td", "col-num");
        const qtyBtn = createEl("button", "num-btn tabular", row.qty);
        qtyBtn.type = "button";
        qtyBtn.dataset.lineageId = row.qtyLineage.id;
        qtyBtn.title = "点击查看数量出处";
        tdQty.append(qtyBtn);
        if (row.splitBadge) {
          tdQty.append(document.createElement("br"));
          tdQty.append(createEl("span", "split-badge", row.splitBadge));
        }
        tr.append(tdQty);

        // 参考单价与来源
        const tdPrice = createEl("td", "col-num");
        tdPrice.append(createEl("div", "tabular", row.unitPrice ?? "—"));
        tdPrice.append(createEl("div", "price-sub", `${row.priceSourceLabel} · ${row.dataTime}`));
        tr.append(tdPrice);

        // 市值（可点击查出处）
        const tdValue = createEl("td", "col-num");
        const valBtn = createEl("button", "num-btn tabular", row.valueDisplay);
        valBtn.type = "button";
        valBtn.dataset.lineageId = row.valueLineage.id;
        valBtn.dataset.valueDecimal = row.valueDisplayDecimal;
        valBtn.title = "点击查看估值出处";
        tdValue.append(valBtn);
        if (overview.displayCurrency !== "USD" && !row.unpriced) {
          tdValue.append(createEl("div", "price-sub tabular", row.valueUsd));
        }
        tr.append(tdValue);

        // 占比
        const tdWeight = createEl("td", "col-num tabular", row.weightPct);
        tr.append(tdWeight);

        tbody.append(tr);
      }

      table.append(tbody);
      groupCard.append(table);
      el.holdingsGroups.append(groupCard);
    }
  }

  // 每日变化
  const dc = overview.dailyChanges;
  el.changesRange.textContent = dc.prevDate
    ? `对比区间：${dc.prevDate} → ${dc.currDate}（共 ${dc.rows.length} 条变化）`
    : `${dc.currDate} 为最早历史日期，暂无前一日对比`;
  el.changesRoundingNote.textContent = dc.roundingNote;

  el.changesList.replaceChildren();
  if (!dc.prevDate || dc.rows.length === 0) {
    el.changesList.append(
      createEl("div", "empty-state", dc.prevDate ? "所选两日之间资产无变化" : "请切换到更晚的日期以查看每日变化分解"),
    );
  } else {
    for (const row of dc.rows) {
      state.lineageMap.set(row.lineage.id, row.lineage);

      const item = createEl("div", "change-row");
      item.dataset.changeRowId = row.rowId;

      const colTitle = document.createElement("div");
      colTitle.append(createEl("div", "change-title", row.title));
      colTitle.append(createEl("div", "change-account", row.accountLabel));

      const colReason = document.createElement("div");
      const badge = createEl("span", "reason-badge", row.reasonLabel);
      badge.dataset.reason = row.reasonCode;
      colReason.append(badge);

      const colDetail = createEl("div", "change-detail", row.detail);

      const colDelta = createEl("div", `change-delta ${directionClass(row.direction)}`.trim());
      const deltaBtn = createEl("button", "num-btn tabular", row.deltaDisplay);
      deltaBtn.type = "button";
      deltaBtn.dataset.lineageId = row.lineage.id;
      deltaBtn.dataset.changeDelta = row.deltaDisplayDecimal;
      deltaBtn.title = "点击查看变化出处";
      colDelta.append(deltaBtn);

      item.append(colTitle, colReason, colDetail, colDelta);
      el.changesList.append(item);
    }
  }

  el.changesSum.textContent = dc.prevDate ? dc.totalDeltaDisplay : "—";
  el.changesSum.dataset.decimal = dc.sumDisplayDecimal;
  el.changesTotal.textContent = dc.prevDate ? dc.totalDeltaDisplay : "—";
  el.changesTotal.dataset.decimal = dc.totalDeltaDisplayDecimal;
  el.changesMatchPill.textContent = dc.sumMatchesTotal ? "零尾差核对通过" : "存在尾差";
  el.changesMatchPill.dataset.matched = dc.sumMatchesTotal ? "true" : "false";
}

function renderSyncHistory(history) {
  state.syncHistory = history;
  el.syncLastSummary.textContent = `最近同步：${history.lastCompletedSummary}`;
  el.syncTriggerBtn.disabled = history.isSyncing;
  el.topSyncBtn.disabled = history.isSyncing;

  el.syncRunsList.replaceChildren();
  if (history.runs.length === 0) {
    el.syncRunsList.append(createEl("div", "card empty-state", "暂无同步历史记录"));
    return;
  }

  for (const run of history.runs) {
    const card = createEl("article", "card sync-run-card");
    card.dataset.runId = String(run.runId);

    const head = createEl("div", "sync-run-head");
    const titleWrap = createEl("div", "sync-run-title");
    titleWrap.append(createEl("span", "", `${run.triggerLabel} · #${run.runId}`));
    const badge = createEl("span", "status-badge", run.statusLabel);
    badge.dataset.status = run.status;
    titleWrap.append(badge);

    const meta = createEl("div", "sync-run-meta tabular", `${run.startedTime} · ${run.slotLabel}`);
    head.append(titleWrap, meta);
    card.append(head);

    card.append(createEl("div", "sync-source-sub", run.summary));

    if (run.sources.length > 0) {
      const grid = createEl("div", "sync-sources-grid");
      for (const src of run.sources) {
        const sCard = createEl("div", "sync-source-card");
        const sHead = createEl("div", "sync-source-head");
        sHead.append(createEl("span", "sync-source-name", src.sourceName));
        const sBadge = createEl("span", "status-badge", src.statusLabel);
        sBadge.dataset.status = src.status;
        sHead.append(sBadge);
        sCard.append(sHead);
        sCard.append(createEl("div", "sync-source-sub", `${src.kindLabel} · ${src.itemSummary}`));
        if (src.reason) {
          sCard.append(createEl("div", "sync-source-advice", `原因：${src.reason}`));
        }
        if (src.suggestion) {
          sCard.append(createEl("div", "sync-source-sub", `建议：${src.suggestion}`));
        }
        grid.append(sCard);
      }
      card.append(grid);
    }

    el.syncRunsList.append(card);
  }
}

function renderSettings(settings) {
  state.settings = settings;
  renderSelectOptions(
    el.settingsCurrency,
    settings.supportedCurrencies.map((c) => ({ value: c.code, label: c.label })),
    settings.displayCurrency,
  );
  el.settingsSnapshotTime.value = settings.dailySnapshotTime;
  el.settingsMarkets.textContent = settings.detectedMarketsLabel;
  el.settingsRecommendedTime.textContent = settings.recommendedSnapshotTime;
  el.settingsRecommendationReason.textContent = settings.recommendationReason;
  el.settingsBackupTitle.textContent = settings.backupTitle;
  el.settingsBackupNotice.textContent = settings.backupNotice;
  el.settingsPurgeNotice.textContent = settings.purgeNotice;
}

async function loadOverview(overrides = {}) {
  const seq = ++state.overviewSeq;
  const params = {
    date: overrides.date !== undefined ? overrides.date : state.selectedDate,
    displayCurrency: overrides.displayCurrency !== undefined ? overrides.displayCurrency : state.displayCurrency,
    groupBy: overrides.groupBy !== undefined ? overrides.groupBy : state.groupBy,
  };
  const overview = await window.chaosland.getPortfolioOverview(params);
  if (seq !== state.overviewSeq) return overview;
  renderOverview(overview);
  return overview;
}

async function loadSyncHistory() {
  const history = await window.chaosland.getSyncHistory();
  renderSyncHistory(history);
  return history;
}

async function loadSettings() {
  const settings = await window.chaosland.getSettings();
  renderSettings(settings);
  return settings;
}

async function handleTriggerSync() {
  el.topSyncBtn.disabled = true;
  el.syncTriggerBtn.disabled = true;
  try {
    const res = await window.chaosland.triggerSync();
    el.syncFeedback.textContent = res.summary;
    el.syncFeedback.dataset.tone = res.reused || res.status !== "ok" ? "warning" : "ok";
    el.syncFeedback.hidden = false;
    showToast(res.summary);
    await Promise.all([loadSyncHistory(), loadOverview()]);
  } catch {
    showToast("同步请求暂时未能完成，请稍后重试");
  } finally {
    el.topSyncBtn.disabled = false;
    el.syncTriggerBtn.disabled = false;
  }
}

function bindEvents() {
  for (const btn of el.navTabs) {
    btn.addEventListener("click", () => {
      if (btn.dataset.tab) setActiveTab(btn.dataset.tab);
    });
  }

  for (const btn of el.groupBtns) {
    btn.addEventListener("click", () => {
      const nextGroup = btn.dataset.groupBy;
      if (!nextGroup || nextGroup === state.groupBy) return;
      void loadOverview({ groupBy: nextGroup });
    });
  }

  el.dateSelect.addEventListener("change", () => {
    void loadOverview({ date: el.dateSelect.value });
  });

  el.currencySelect.addEventListener("change", () => {
    void loadOverview({ displayCurrency: el.currencySelect.value });
  });

  el.topSyncBtn.addEventListener("click", () => {
    void handleTriggerSync();
  });

  el.syncTriggerBtn.addEventListener("click", () => {
    void handleTriggerSync();
  });

  el.settingsUseRecommended.addEventListener("click", () => {
    if (state.settings) {
      el.settingsSnapshotTime.value = state.settings.recommendedSnapshotTime;
    }
  });

  el.settingsForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void (async () => {
      el.settingsFeedback.textContent = "正在保存…";
      try {
        const updated = await window.chaosland.updateSettings({
          displayCurrency: el.settingsCurrency.value,
          dailySnapshotTime: el.settingsSnapshotTime.value,
        });
        renderSettings(updated);
        await loadOverview({ displayCurrency: updated.displayCurrency });
        el.settingsFeedback.textContent = "设置已保存并立即生效";
        showToast("已保存显示币种与每日快照时间设置");
      } catch {
        el.settingsFeedback.textContent = "保存失败，请检查输入内容后重试";
      }
    })();
  });

  document.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const btn = target.closest("[data-lineage-id]");
    if (btn instanceof HTMLElement && btn.dataset.lineageId) {
      openLineage(btn.dataset.lineageId);
    }
  });

  el.lineageClose.addEventListener("click", closeLineage);
  el.lineageBackdrop.addEventListener("click", closeLineage);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !el.lineageDrawer.hidden) {
      closeLineage();
    }
  });
}

async function bootstrap() {
  bindEvents();

  window.chaosland.health().then(
    (health) => {
      el.health.dataset.status = health.status;
      el.health.dataset.pid = String(health.pid);
      el.health.textContent = "已就绪";
    },
    () => {
      el.health.dataset.status = "error";
      el.health.textContent = "暂时无法启动";
    },
  );

  try {
    const settings = await loadSettings();
    state.displayCurrency = settings.displayCurrency;
    await loadOverview({ displayCurrency: settings.displayCurrency, groupBy: "instrument" });
  } catch {
    el.summaryFxNote.textContent = "暂时无法读取持仓数据，请稍后重试";
  }
}

void bootstrap();
