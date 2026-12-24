const rawApi = window.chaosland;

// Ledger-mode guard (P1-1): every action carries the ledger mode and generation this page is showing — either the pair
// captured when the item being acted on was rendered (passed explicitly), or the page's current pair. The preload and
// the main process refuse it when the ledger was switched in between, so an action from an old page can never land
// in the other ledger.
function withPageMode(params) {
  if (!(state.modeEpoch > 0)) return params;
  const base = params && typeof params === "object" ? params : {};
  if (base.expectedMode !== undefined || base.modeEpoch !== undefined) return base;
  return { ...base, expectedMode: state.ledgerMode, modeEpoch: state.modeEpoch };
}

/** The pair to bind to something rendered now (pass it back with the action on that item). */
function renderedModeGuard() {
  return state.modeEpoch > 0 ? { expectedMode: state.ledgerMode, modeEpoch: state.modeEpoch } : {};
}

// Every write method (including picking or dropping screenshots) carries the ledger guard.
const READ_METHODS = new Set([
  "list",
  "get",
  "ref",
  "history",
  "diff",
  "accounts",
  "candidates",
  "lynch",
  "reports",
  "report",
  "latestScheduledReport",
  "tasks",
  "onStatus",
]);

function guardNamespace(ns) {
  const out = {};
  for (const [name, fn] of Object.entries(ns || {})) {
    out[name] = READ_METHODS.has(name) ? fn : (params) => fn(withPageMode(params));
  }
  return Object.freeze(out);
}

const api = Object.freeze({
  ...rawApi,
  triggerSync: (params) => rawApi.triggerSync(withPageMode(params)),
  updateSettings: (params) => rawApi.updateSettings(withPageMode(params)),
  notes: guardNamespace(rawApi.notes),
  screenshot: guardNamespace(rawApi.screenshot),
  advisor: guardNamespace(rawApi.advisor),
  sources: guardNamespace(rawApi.sources),
  chat: guardNamespace(rawApi.chat),
});

const state = {
  activeTab: "portfolio",
  selectedHolding: null,
  ledgerMode: "live",
  /** Ledger-mode generation reported by the main process (changes on every switch). */
  modeEpoch: 0,
  modeSwitching: false,
  selectedDate: null,
  displayCurrency: null,
  groupBy: "instrument",
  overview: null,
  syncHistory: null,
  settings: null,
  /** `{ expectedMode, modeEpoch }` of the ledger the settings form was loaded from. */
  settingsGuard: null,
  toastTimer: null,
  overviewRequestSeq: 0,
  requestedPortfolio: null,
  lineageRequestSeq: 0,
  syncHistoryRequestSeq: 0,
  settingsRequestSeq: 0,
  latestScheduledReportSeq: 0,
  latestScheduledReportId: null,
  renderedDatesSig: "",
  renderedCurrenciesSig: "",
};

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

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
  return "操作未完成，请重试。";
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
  const ledgerCurrent = el("ledger-current");
  if (ledgerCurrent) {
    ledgerCurrent.textContent = isDemo ? "演示账本" : "正式账本";
    ledgerCurrent.dataset.status = isDemo ? "degraded" : "ok";
  }

  const modeToggleBtn = el("ledger-mode-toggle-btn");
  if (modeToggleBtn) {
    modeToggleBtn.textContent = isDemo ? "返回正式账本" : "试试演示";
  }

  const topSyncBtn = el("top-sync-btn");
  if (topSyncBtn && !topSyncBtn.disabled) {
    topSyncBtn.textContent = isDemo ? "演示同步" : "立即同步";
  }
  const syncTriggerBtn = el("sync-trigger-btn");
  if (syncTriggerBtn && !syncTriggerBtn.disabled) {
    syncTriggerBtn.textContent = isDemo ? "演示同步" : "立即同步";
  }
  const syncHint = el("sync-mode-hint");
  if (syncHint) {
    syncHint.textContent = isDemo ? "模拟同步，不影响正式账本" : "单个来源失败不影响其他账户";
  }
  document.dispatchEvent(
    new CustomEvent("chaosland:mode", { detail: { mode: ledgerMode, epoch: state.modeEpoch, switching: state.modeSwitching } }),
  );
}

function applyModeState(result) {
  if (result && (result.mode === "live" || result.mode === "demo") && typeof result.modeEpoch === "number") {
    state.ledgerMode = result.mode;
    state.modeEpoch = result.modeEpoch;
  }
}

/** Locks the whole window while the ledger switches: no action can start, and in-flight results are dropped. */
function beginModeSwitch() {
  state.modeSwitching = true;
  // The settings form loaded for the previous ledger can no longer be saved (it is reloaded for the new one).
  state.settingsGuard = null;
  state.selectedHolding = null;
  state.requestedPortfolio = null;
  state.syncHistory = null;
  el("sidebar-sync").textContent = "读取中…";
  closeLineageDrawer({ wipe: true });
  const settingsFeedback = el("settings-feedback");
  if (settingsFeedback) settingsFeedback.textContent = "";
  state.overviewRequestSeq += 1;
  state.lineageRequestSeq += 1;
  state.syncHistoryRequestSeq += 1;
  state.settingsRequestSeq += 1;
  state.latestScheduledReportSeq += 1;
  clearHomeScheduledReport();
  const overlay = el("mode-switch-overlay");
  if (overlay) overlay.hidden = false;
  el("workbench").inert = true;
  document.body.classList.add("is-mode-switching");
  document.dispatchEvent(new CustomEvent("chaosland:mode-switching"));
}

function endModeSwitch() {
  state.modeSwitching = false;
  const overlay = el("mode-switch-overlay");
  if (overlay) overlay.hidden = true;
  el("workbench").inert = false;
  document.body.classList.remove("is-mode-switching");
  updateModeChrome(state.ledgerMode);
}

async function resyncModeState() {
  try {
    applyModeState(await api.getModeState());
  } catch {
    // Keep the last known state; writes stay refused by the main process if it is stale.
  }
}

function renderTopControls(overview) {
  const dateSelect = el("date-select");
  if (dateSelect) {
    const dates = overview.availableDates;
    const datesSig = dates.length === 0 ? "empty" : dates.join(",");
    if (datesSig !== state.renderedDatesSig) {
      state.renderedDatesSig = datesSig;
      if (dates.length === 0) {
        dateSelect.innerHTML = '<option value="">暂无历史记录</option>';
        dateSelect.disabled = true;
      } else {
        dateSelect.disabled = false;
        const opts = new Array(dates.length);
        for (let i = 0; i < dates.length; i += 1) {
          const d = escapeHtml(dates[dates.length - 1 - i]);
          opts[i] = `<option value="${d}">${d}</option>`;
        }
        dateSelect.innerHTML = opts.join("");
      }
    }
    if (dates.length > 0 && overview.selectedDate) {
      dateSelect.value = overview.selectedDate;
    }
  }

  const currencySelect = el("currency-select");
  if (currencySelect) {
    const curSig = overview.supportedCurrencies.map((c) => `${c.code}:${c.label}`).join("|");
    if (curSig !== state.renderedCurrenciesSig) {
      state.renderedCurrenciesSig = curSig;
      currencySelect.innerHTML = overview.supportedCurrencies
        .map((c) => `<option value="${escapeHtml(c.code)}">${escapeHtml(c.label)}</option>`)
        .join("");
    }
    currencySelect.value = state.displayCurrency ?? overview.displayCurrency;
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

  el("summary-fx-note").textContent = s.displayFxNote ?? "美元汇总";

  const usdEl = el("summary-total-usd");
  usdEl.textContent = s.totalUsd;
  usdEl.dataset.decimal = s.totalUsdDecimal;

  const unpricedSuffix = s.unpricedPositionCount > 0 ? ` · ${s.unpricedPositionCount} 笔无估值` : "";
  el("summary-meta").textContent = `${s.accountCount} 个账户 · ${s.holdingCount} 个标的${unpricedSuffix}`;

  const changeEl = el("summary-daily-change");
  changeEl.textContent = s.dailyChangeDisplay ?? "—";
  changeEl.dataset.direction = s.dailyChangeDirection;
  changeEl.dataset.currency = s.dailyChangeCurrency;

  const pctParts = [];
  if (s.dailyChangePct) pctParts.push(s.dailyChangePct);
  if (s.dailyChangeCurrencyNote) {
    pctParts.push(s.dailyChangeCurrencyNote);
  } else if (overview.prevDate) {
    pctParts.push(`对比 ${overview.prevDate}`);
  } else {
    pctParts.push("无更早记录");
  }
  el("summary-daily-pct").textContent = pctParts.join(" · ");

  const compEl = el("summary-completeness");
  compEl.textContent = s.completenessLabel;
  compEl.dataset.incomplete = s.incomplete ? "true" : "false";
  el("summary-date-caption").textContent = overview.selectedDate;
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
  el("gaps-count").textContent = `${overview.gaps.length} 项`;

  for (const gap of overview.gaps) {
    const item = create("div", "gap-item");
    item.dataset.severity = gap.severity;
    const head = create("div", "gap-item-head");
    head.appendChild(create("span", "gap-tag", gap.tag));
    head.appendChild(create("strong", "gap-item-title", gap.title));
    item.appendChild(head);
    // One short line: the fact, then clickable remediation links when applicable.
    const reasonEl = create("p", "gap-reason");
    reasonEl.appendChild(document.createTextNode(`${gap.reason} · `));
    const parts = String(gap.suggestion || "").split(/(同步|截图导入)/g);
    for (const part of parts) {
      if (part === "同步" || part === "截图导入") {
        const targetTab = part === "同步" ? "sync" : "screenshot";
        const link = create("button", "gap-link", part);
        link.type = "button";
        link.addEventListener("click", () => switchTab(targetTab));
        reasonEl.appendChild(link);
      } else if (part) {
        reasonEl.appendChild(document.createTextNode(part));
      }
    }
    item.appendChild(reasonEl);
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

const renderedGroupPool = [];
const renderedChangePool = [];

function applySnapshotAttrs(btn, prev, ctx) {
  if (prev.snapDate !== ctx.date) {
    btn.setAttribute("data-snapshot-date", ctx.date);
    prev.snapDate = ctx.date;
  }
  const cmp = ctx.prevDate ?? "";
  if (prev.snapCompare !== cmp) {
    btn.setAttribute("data-snapshot-compare-date", cmp);
    prev.snapCompare = cmp;
  }
  if (prev.snapCurrency !== ctx.displayCurrency) {
    btn.setAttribute("data-snapshot-currency", ctx.displayCurrency);
    prev.snapCurrency = ctx.displayCurrency;
  }
  if (prev.snapGroupBy !== ctx.groupBy) {
    btn.setAttribute("data-snapshot-group-by", ctx.groupBy);
    prev.snapGroupBy = ctx.groupBy;
  }
  if (prev.snapMode !== ctx.ledgerMode) {
    btn.setAttribute("data-snapshot-ledger-mode", ctx.ledgerMode);
    prev.snapMode = ctx.ledgerMode;
  }
}

function createHoldingRowNode() {
  const tr = document.createElement("tr");

  const tdName = document.createElement("td");
  const nameCell = document.createElement("div");
  nameCell.className = "holding-name-cell";
  const nameWrap = document.createElement("div");
  nameWrap.className = "holding-name";
  const selectBtn = create("button", "holding-select");
  selectBtn.type = "button";
  const nameText = document.createTextNode("");
  selectBtn.append(nameText);
  const splitEl = document.createElement("span");
  splitEl.className = "split-pill";
  splitEl.hidden = true;
  const staleEl = document.createElement("span");
  staleEl.className = "stale-pill";
  staleEl.textContent = "行情偏旧";
  staleEl.hidden = true;
  const aiTag = create("span", "holding-ai-tag", "AI 在看");
  nameWrap.append(selectBtn, splitEl, staleEl, aiTag);
  const symbolEl = document.createElement("div");
  symbolEl.className = "holding-symbol";
  const actionsEl = document.createElement("div");
  actionsEl.className = "holding-actions";
  actionsEl.hidden = true;
  const noteBtn = document.createElement("button");
  noteBtn.type = "button";
  noteBtn.className = "link-btn holding-note-btn";
  noteBtn.textContent = "持仓逻辑";
  const lynchBtn = document.createElement("button");
  lynchBtn.type = "button";
  lynchBtn.className = "link-btn holding-lynch-btn";
  lynchBtn.textContent = "林奇评估";
  actionsEl.append(noteBtn, lynchBtn);
  nameCell.append(nameWrap, symbolEl, actionsEl);
  tdName.appendChild(nameCell);

  const tdAcc = document.createElement("td");
  const accEl = document.createElement("div");
  accEl.className = "cell-primary";
  const mktEl = document.createElement("div");
  mktEl.className = "cell-sub";
  tdAcc.append(accEl, mktEl);

  const tdQty = document.createElement("td");
  tdQty.className = "align-right";
  const qtyBtn = document.createElement("button");
  qtyBtn.type = "button";
  qtyBtn.className = "num-btn tabular qty-btn";
  tdQty.appendChild(qtyBtn);

  const tdPrice = document.createElement("td");
  tdPrice.className = "align-right";
  const priceEl = document.createElement("div");
  priceEl.className = "cell-primary tabular";
  const priceSubEl = document.createElement("div");
  priceSubEl.className = "cell-sub tabular";
  tdPrice.append(priceEl, priceSubEl);

  const tdVal = document.createElement("td");
  tdVal.className = "align-right";
  const valBtn = document.createElement("button");
  valBtn.type = "button";
  valBtn.className = "num-btn tabular val-btn";
  const unpricedEl = document.createElement("div");
  unpricedEl.className = "unpriced-tag";
  unpricedEl.hidden = true;
  tdVal.append(valBtn, unpricedEl);

  const tdWeight = document.createElement("td");
  tdWeight.className = "align-right tabular";

  tr.append(tdName, tdAcc, tdQty, tdPrice, tdVal, tdWeight);
  return {
    tr,
    nameText,
    splitEl,
    staleEl,
    symbolEl,
    actionsEl,
    noteBtn,
    lynchBtn,
    accEl,
    mktEl,
    qtyBtn,
    priceEl,
    priceSubEl,
    valBtn,
    unpricedEl,
    tdWeight,
    qtyPrev: {},
    valPrev: {},
    prev: {},
  };
}

function updateHoldingRowNode(node, row, ctx) {
  const p = node.prev;
  if (p.unpriced !== row.unpriced) {
    node.tr.className = row.unpriced ? "is-unpriced" : "";
    node.valBtn.className = row.unpriced ? "num-btn tabular val-btn is-muted" : "num-btn tabular val-btn";
    p.unpriced = row.unpriced;
  }
  if (p.name !== row.name) {
    node.nameText.nodeValue = row.name;
    p.name = row.name;
  }
  const split = row.splitBadge ?? "";
  if (p.split !== split) {
    node.splitEl.textContent = split;
    node.splitEl.hidden = !split;
    p.split = split;
  }
  if (p.stale !== row.stale) {
    node.staleEl.hidden = !row.stale;
    p.stale = row.stale;
  }
  const actionable = Boolean(row.symbol) && row.assetClassLabel !== "现金";
  const actionSymbol = actionable ? row.symbol : "";
  if (p.actionSymbol !== actionSymbol) {
    node.actionsEl.hidden = !actionable;
    node.noteBtn.dataset.noteSymbol = actionSymbol;
    node.lynchBtn.dataset.lynchSymbol = actionSymbol;
    node.lynchBtn.hidden = row.assetClassLabel !== "股票";
    p.actionSymbol = actionSymbol;
  }
  const symLine = `${row.symbol} · ${row.assetClassLabel}`;
  if (p.symLine !== symLine) {
    node.symbolEl.textContent = symLine;
    p.symLine = symLine;
  }
  if (p.holdingSymbol !== row.symbol || p.holdingName !== row.name) {
    node.tr.dataset.holdingSymbol = row.symbol;
    node.tr.dataset.holdingName = row.name;
    p.holdingSymbol = row.symbol;
    p.holdingName = row.name;
  }
  if (p.acc !== row.accountLabel) {
    node.accEl.textContent = row.accountLabel;
    p.acc = row.accountLabel;
  }
  if (p.mkt !== row.marketLabel) {
    node.mktEl.textContent = row.marketLabel;
    p.mkt = row.marketLabel;
  }
  if (p.qty !== row.qty) {
    node.qtyBtn.textContent = row.qty;
    p.qty = row.qty;
  }
  if (p.qtyKey !== row.qtyLineageKey) {
    node.qtyBtn.setAttribute("data-lineage-key", row.qtyLineageKey);
    p.qtyKey = row.qtyLineageKey;
  }
  applySnapshotAttrs(node.qtyBtn, node.qtyPrev, ctx);

  const unitPrice = row.unitPrice ?? "无报价";
  if (p.unitPrice !== unitPrice) {
    node.priceEl.textContent = unitPrice;
    p.unitPrice = unitPrice;
  }
  const priceSub = `${row.priceSourceLabel} · ${row.dataTime}`;
  if (p.priceSub !== priceSub) {
    // 窄窗口换行时，日期不从中间断开，分隔点留在上一行
    const sourceEl = document.createElement("span");
    sourceEl.className = "nowrap";
    sourceEl.textContent = `${row.priceSourceLabel} ·`;
    const timeEl = document.createElement("span");
    timeEl.className = "nowrap";
    timeEl.textContent = row.dataTime;
    node.priceSubEl.replaceChildren(sourceEl, " ", timeEl);
    p.priceSub = priceSub;
  }
  if (p.val !== row.valueDisplay) {
    node.valBtn.textContent = row.valueDisplay;
    p.val = row.valueDisplay;
  }
  if (p.valKey !== row.valueLineageKey) {
    node.valBtn.setAttribute("data-lineage-key", row.valueLineageKey);
    p.valKey = row.valueLineageKey;
  }
  const valDec = row.valueDisplayDecimal ?? null;
  if (p.valDec !== valDec) {
    if (valDec !== null) node.valBtn.setAttribute("data-decimal", valDec);
    else node.valBtn.removeAttribute("data-decimal");
    p.valDec = valDec;
  }
  applySnapshotAttrs(node.valBtn, node.valPrev, ctx);

  const unpricedText = row.unpricedNote && !row.unpriced ? row.unpricedNote : "";
  if (p.unpricedText !== unpricedText) {
    node.unpricedEl.textContent = unpricedText;
    node.unpricedEl.hidden = !unpricedText;
    p.unpricedText = unpricedText;
  }
  if (p.weight !== row.weightPct) {
    node.tdWeight.textContent = row.weightPct;
    p.weight = row.weightPct;
  }
}

function createGroupCardNode() {
  const article = document.createElement("article");
  article.className = "card group-card";
  article.innerHTML =
    '<div class="group-head">' +
    '<div class="group-head-left"><h3 class="group-title"></h3><span class="group-subtitle"></span></div>' +
    '<div class="group-head-right"><span class="group-weight tabular"></span><strong class="group-total tabular"></strong></div>' +
    "</div>" +
    '<div class="table-wrap"><table class="holdings-table"><thead><tr>' +
    "<th>标的</th><th>账户 / 市场</th>" +
    '<th class="align-right">持仓数量</th><th class="align-right">单价与时间</th>' +
    '<th class="align-right">已估值金额</th><th class="align-right">占比</th>' +
    "</tr></thead><tbody></tbody></table></div>";
  return {
    article,
    titleEl: article.querySelector(".group-title"),
    subEl: article.querySelector(".group-subtitle"),
    weightEl: article.querySelector(".group-weight"),
    totalEl: article.querySelector(".group-total"),
    tbody: article.querySelector("tbody"),
    rows: [],
    prev: {},
  };
}

function renderHoldingGroups(overview) {
  const container = el("holdings-groups");
  if (!overview.groups || overview.groups.length === 0) {
    renderedGroupPool.length = 0;
    container.innerHTML = '<div class="card empty-state">这天没有持仓记录</div>';
    return;
  }

  if (renderedGroupPool.length === 0) {
    container.textContent = "";
  }

  const rowContext = buildRowSnapshotContext(overview);
  const groups = overview.groups;

  while (renderedGroupPool.length > groups.length) {
    renderedGroupPool.pop().article.remove();
  }

  const newCardsFrag = renderedGroupPool.length < groups.length ? document.createDocumentFragment() : null;
  for (let gi = 0; gi < groups.length; gi += 1) {
    const group = groups[gi];
    let card = renderedGroupPool[gi];
    if (!card) {
      card = createGroupCardNode();
      renderedGroupPool.push(card);
      newCardsFrag.appendChild(card.article);
    }

    const gp = card.prev;
    if (gp.title !== group.groupTitle) {
      card.titleEl.textContent = group.groupTitle;
      gp.title = group.groupTitle;
    }
    const subParts = [];
    if (group.subtitle) subParts.push(group.subtitle);
    subParts.push(`${group.itemCount} 项`);
    if (group.unpricedNote) subParts.push(group.unpricedNote);
    const subText = subParts.join(" · ");
    if (gp.sub !== subText) {
      card.subEl.textContent = subText;
      gp.sub = subText;
    }
    const wText = `占比 ${group.weightPct}`;
    if (gp.weight !== wText) {
      card.weightEl.textContent = wText;
      gp.weight = wText;
    }
    if (gp.total !== group.totalDisplay) {
      card.totalEl.textContent = group.totalDisplay;
      gp.total = group.totalDisplay;
    }
    const totalDec = group.totalDisplayDecimal ?? null;
    if (gp.totalDec !== totalDec) {
      if (totalDec !== null) card.totalEl.setAttribute("data-decimal", totalDec);
      else card.totalEl.removeAttribute("data-decimal");
      gp.totalDec = totalDec;
    }

    const rows = group.rows;
    while (card.rows.length > rows.length) {
      card.rows.pop().tr.remove();
    }
    const newRowsFrag = card.rows.length < rows.length ? document.createDocumentFragment() : null;
    for (let ri = 0; ri < rows.length; ri += 1) {
      let rowNode = card.rows[ri];
      if (!rowNode) {
        rowNode = createHoldingRowNode();
        card.rows.push(rowNode);
        newRowsFrag.appendChild(rowNode.tr);
      }
      updateHoldingRowNode(rowNode, rows[ri], rowContext);
    }
    if (newRowsFrag) card.tbody.appendChild(newRowsFrag);
  }
  if (newCardsFrag) container.appendChild(newCardsFrag);
}

function createChangeRowNode() {
  const rowEl = document.createElement("div");
  rowEl.className = "change-row";

  const infoWrap = document.createElement("div");
  const titleEl = document.createElement("div");
  titleEl.className = "change-title";
  const accEl = document.createElement("div");
  accEl.className = "change-account";
  infoWrap.append(titleEl, accEl);

  const reasonEl = document.createElement("span");
  reasonEl.className = "reason-badge";

  const detailEl = document.createElement("div");
  detailEl.className = "change-detail";

  const deltaWrap = document.createElement("div");
  deltaWrap.className = "change-delta";
  const deltaBtn = document.createElement("button");
  deltaBtn.type = "button";
  deltaWrap.appendChild(deltaBtn);

  rowEl.append(infoWrap, reasonEl, detailEl, deltaWrap);
  return { rowEl, titleEl, accEl, reasonEl, detailEl, deltaBtn, deltaPrev: {}, prev: {} };
}

function updateChangeRowNode(node, row, ctx) {
  const p = node.prev;
  if (p.title !== row.title) {
    node.titleEl.textContent = row.title;
    p.title = row.title;
  }
  if (p.acc !== row.accountLabel) {
    node.accEl.textContent = row.accountLabel;
    p.acc = row.accountLabel;
  }
  if (p.reasonCode !== row.reasonCode) {
    node.reasonEl.setAttribute("data-reason", row.reasonCode);
    p.reasonCode = row.reasonCode;
  }
  if (p.reasonLabel !== row.reasonLabel) {
    node.reasonEl.textContent = row.reasonLabel;
    p.reasonLabel = row.reasonLabel;
  }
  if (p.detail !== row.detail) {
    node.detailEl.textContent = row.detail;
    p.detail = row.detail;
  }
  if (p.direction !== row.direction) {
    node.deltaBtn.className = `num-btn tabular delta-${row.direction}`;
    node.deltaBtn.setAttribute("data-change-direction", row.direction);
    p.direction = row.direction;
  }
  if (p.delta !== row.deltaDisplay) {
    node.deltaBtn.textContent = row.deltaDisplay;
    p.delta = row.deltaDisplay;
  }
  if (p.deltaDec !== row.deltaDisplayDecimal) {
    node.deltaBtn.setAttribute("data-change-delta", row.deltaDisplayDecimal);
    p.deltaDec = row.deltaDisplayDecimal;
  }
  if (p.key !== row.lineageKey) {
    node.deltaBtn.setAttribute("data-lineage-key", row.lineageKey);
    p.key = row.lineageKey;
  }
  applySnapshotAttrs(node.deltaBtn, node.deltaPrev, ctx);
}

function renderDailyChanges(overview) {
  const dc = overview.dailyChanges;
  const rowContext = buildRowSnapshotContext(overview);
  el("changes-range").textContent = dc.prevDate
    ? `${dc.prevDate} → ${dc.currDate} · ${dc.comparisonCurrency}`
    : `${dc.currDate} · 无更早记录`;
  el("changes-rounding-note").textContent = dc.roundingNote;

  const fxWarn = el("changes-fx-warning");
  if (dc.comparisonWarning) {
    fxWarn.textContent = dc.comparisonWarning;
    fxWarn.hidden = false;
  } else {
    fxWarn.hidden = true;
  }

  const list = el("changes-list");

  if (dc.comparisonStatus === "not_applicable") {
    renderedChangePool.length = 0;
    list.innerHTML = '<div class="empty-state">之前没有记录，无法对比</div>';
  } else if (dc.rows.length === 0) {
    renderedChangePool.length = 0;
    list.innerHTML = '<div class="empty-state">没有变化</div>';
  } else {
    if (renderedChangePool.length === 0) {
      list.textContent = "";
    }
    const rows = dc.rows;
    while (renderedChangePool.length > rows.length) {
      renderedChangePool.pop().rowEl.remove();
    }
    const newFrag = renderedChangePool.length < rows.length ? document.createDocumentFragment() : null;
    for (let i = 0; i < rows.length; i += 1) {
      let node = renderedChangePool[i];
      if (!node) {
        node = createChangeRowNode();
        renderedChangePool.push(node);
        newFrag.appendChild(node.rowEl);
      }
      updateChangeRowNode(node, rows[i], rowContext);
    }
    if (newFrag) list.appendChild(newFrag);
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
  state.displayCurrency = overview.displayCurrency;
  state.groupBy = overview.groupBy;

  updateModeChrome(overview.ledgerMode);
  renderTopControls(overview);

  const emptySection = el("empty-live-state");
  const populated = el("portfolio-populated");
  el("workbench").dataset.empty = String(overview.isEmpty);
  if (overview.isEmpty) {
    renderedGroupPool.length = 0;
    renderedChangePool.length = 0;
    const holdingsContainer = el("holdings-groups");
    if (holdingsContainer) holdingsContainer.textContent = "";
    const changesList = el("changes-list");
    if (changesList) changesList.textContent = "";
    const gapsList = el("gaps-list");
    if (gapsList) gapsList.textContent = "";
    const gapsSection = el("gaps-section");
    if (gapsSection) gapsSection.hidden = true;
    emptySection.hidden = false;
    populated.hidden = true;
    publishWorkbenchContext();
    return;
  }
  emptySection.hidden = true;
  populated.hidden = false;

  renderSummary(overview);
  renderGaps(overview);
  renderHoldingGroups(overview);
  renderDailyChanges(overview);
  publishWorkbenchContext();
}

function publishWorkbenchContext() {
  document.dispatchEvent(new Event("chaosland:view"));
}

async function openLineageByKey(lineageKey, rowContext) {
  if (state.modeSwitching || (rowContext && rowContext.ledgerMode !== state.ledgerMode)) return;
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
      addRow("报价时间", acc.dataTime);
      addRow("原始数量", acc.rawQty);
      if (acc.splitNote) {
        addRow("拆股后数量", acc.adjustedQty);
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
        addRow("分笔明细", bucketText);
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

  if (state.modeSwitching) return;
  state.lineageRequestSeq += 1;
  if (el("source-panel").hidden) lineageOpener = document.activeElement;
  el("lineage-drawer").hidden = false;
  el("source-empty").hidden = true;
  setAiCollapsed(false);
  setAiTab("source");
  el("lineage-close").focus();
}

let lineageOpener = null;

function closeLineageDrawer({ wipe = false } = {}) {
  state.lineageRequestSeq += 1;
  const wasOpen = !el("lineage-drawer").hidden && !el("source-panel").hidden;
  el("lineage-drawer").hidden = true;
  el("source-empty").hidden = false;
  if (wasOpen || wipe) setAiTab("chat");
  if (wasOpen && !wipe && lineageOpener instanceof HTMLElement && lineageOpener.isConnected) lineageOpener.focus();
  lineageOpener = null;
  if (wipe) {
    for (const id of [
      "lineage-title",
      "lineage-summary",
      "lineage-ref",
      "lineage-source",
      "lineage-account",
      "lineage-recorded",
      "lineage-data-time",
      "lineage-pricing",
      "lineage-fx",
      "lineage-accounts",
      "lineage-breakdown",
      "lineage-note",
    ])
      el(id).textContent = "";
  }
}

function setAiTab(tab) {
  const chat = tab === "chat";
  el("chat-tab").setAttribute("aria-selected", String(chat));
  el("source-tab").setAttribute("aria-selected", String(!chat));
  el("chat-panel").hidden = !chat;
  el("source-panel").hidden = chat;
}

function setAiCollapsed(collapsed) {
  el("workbench").classList.toggle("ai-collapsed", collapsed);
  el("ai-panel").hidden = collapsed;
  el("chat-expand").hidden = !collapsed;
  document.dispatchEvent(new CustomEvent("chaosland:ai-collapsed", { detail: { collapsed } }));
}

function formatSidebarSync(summary) {
  const compact = String(summary || "")
    .replace(/\b\d{4}-(\d{2}-\d{2})\b/, "$1")
    .replace(/（演示部分成功）/g, "·部分成功")
    .replace(/（部分成功）/g, "·部分成功")
    .replace(/（演示完成）/g, "·完成")
    .replace(/（完成）/g, "·完成");
  return `上次同步 ${compact}`;
}

function renderSyncHistory(history) {
  state.syncHistory = history;
  updateModeChrome(history.ledgerMode);
  el("sync-last-summary").textContent = history.lastCompletedSummary;
  const fullSync = history.runs.some((r) => r.endedTime) ? `上次同步：${history.lastCompletedSummary}` : "未同步过";
  el("sidebar-sync").textContent = history.runs.some((r) => r.endedTime)
    ? formatSidebarSync(history.lastCompletedSummary)
    : "未同步过";
  el("sidebar-sync").title = fullSync;

  const list = el("sync-runs-list");
  clear(list);
  if (!history.runs || history.runs.length === 0) {
    list.appendChild(create("div", "card empty-state", history.ledgerMode === "live" ? "还没有同步记录" : "还没有演示同步记录"));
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
        if (src.reason) row.appendChild(create("div", "sync-source-reason", src.reason));
        if (src.suggestion) row.appendChild(create("div", "sync-source-suggestion", src.suggestion));
        sourcesList.appendChild(row);
      }
      card.appendChild(sourcesList);
    }
    list.appendChild(card);
  }
}

function renderSettings(settings) {
  state.settings = settings;
  // The settings form belongs to the ledger it was loaded from; saving it later is bound to that ledger.
  state.settingsGuard = renderedModeGuard();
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

function clearHomeScheduledReport() {
  state.latestScheduledReportId = null;
  const title = el("home-review-title");
  if (title) title.textContent = "最新持仓定时分析";
  for (const id of [
    "home-review-badge",
    "home-review-meta",
    "home-review-headline",
    "home-review-open-btn",
    "home-review-manage-btn",
  ]) {
    const node = el(id);
    if (node) node.hidden = true;
  }
  const highlights = el("home-review-highlights");
  if (highlights) {
    clear(highlights);
    highlights.hidden = true;
  }
  const empty = el("home-review-empty");
  if (empty) empty.hidden = false;
  const card = el("home-scheduled-report");
  if (card) card.dataset.hasReport = "false";
}

function renderHomeScheduledReport(result) {
  const card = el("home-scheduled-report");
  if (!card) return;
  if (!result?.hasReport || !result.id) {
    clearHomeScheduledReport();
    return;
  }
  state.latestScheduledReportId = result.id;
  card.dataset.hasReport = "true";
  card.dataset.reportId = result.id;
  const title = el("home-review-title");
  if (title) title.textContent = result.title || "最新持仓定时分析";
  const badge = el("home-review-badge");
  if (badge) {
    badge.textContent = result.catchUp ? "定时补跑" : "定时报告";
    badge.hidden = false;
  }
  const meta = el("home-review-meta");
  if (meta) {
    const parts = [];
    if (result.savedTime) parts.push(`生成于 ${result.savedTime}`);
    if (result.knownTime) parts.push(`数据截止 ${result.knownTime}`);
    if (result.modeLabel) parts.push(result.modeLabel);
    meta.textContent = parts.join(" · ");
    meta.hidden = parts.length === 0;
  }
  const headline = el("home-review-headline");
  if (headline) {
    headline.textContent = result.headline || "";
    headline.hidden = !result.headline;
  }
  const list = el("home-review-highlights");
  if (list) {
    clear(list);
    const items = Array.isArray(result.highlights) ? result.highlights.slice(0, 3) : [];
    for (const text of items) {
      list.appendChild(create("li", "home-review-highlight", text));
    }
    list.hidden = items.length === 0;
  }
  const openBtn = el("home-review-open-btn");
  if (openBtn) openBtn.hidden = false;
  const manageBtn = el("home-review-manage-btn");
  if (manageBtn) manageBtn.hidden = false;
  const empty = el("home-review-empty");
  if (empty) empty.hidden = true;
}

async function refreshHomeScheduledReport() {
  if (!el("home-scheduled-report") || typeof api.advisor?.latestScheduledReport !== "function") return;
  const seq = ++state.latestScheduledReportSeq;
  const expectedMode = state.ledgerMode;
  const expectedEpoch = state.modeEpoch;
  try {
    const result = await api.advisor.latestScheduledReport();
    if (
      seq !== state.latestScheduledReportSeq ||
      state.modeSwitching ||
      state.ledgerMode !== expectedMode ||
      state.modeEpoch !== expectedEpoch ||
      !result ||
      result.ledgerMode !== state.ledgerMode
    ) {
      return;
    }
    renderHomeScheduledReport(result);
  } catch {
    if (seq === state.latestScheduledReportSeq && state.ledgerMode === expectedMode && state.modeEpoch === expectedEpoch) {
      clearHomeScheduledReport();
    }
  }
}

async function refreshPortfolio(overrides = {}) {
  const seq = ++state.overviewRequestSeq;
  const params = {
    ...(state.requestedPortfolio ?? { date: state.selectedDate, displayCurrency: state.displayCurrency, groupBy: state.groupBy }),
    ...overrides,
  };
  state.requestedPortfolio = params;
  try {
    hideErrorBanner();
    const cleaned = {};
    if (params.date) cleaned.date = params.date;
    if (params.displayCurrency) cleaned.displayCurrency = params.displayCurrency;
    if (params.groupBy) cleaned.groupBy = params.groupBy;
    const overview = await api.getPortfolioOverview(cleaned);
    if (seq !== state.overviewRequestSeq || overview.ledgerMode !== state.ledgerMode) return false;
    renderPortfolio(overview);
    void refreshHomeScheduledReport();
    return true;
  } catch (err) {
    if (seq === state.overviewRequestSeq) {
      if (state.overview) renderTopControls(state.overview);
      showErrorBanner(extractFriendlyError(err));
    }
    return false;
  } finally {
    if (seq === state.overviewRequestSeq) state.requestedPortfolio = null;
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

  const startedEpoch = state.modeEpoch;
  try {
    hideErrorBanner();
    const result = await api.triggerSync();
    if (startedEpoch !== state.modeEpoch) return;
    feedback.textContent = result.summary;
    feedback.dataset.tone = result.status === "ok" ? "ok" : "warning";
    feedback.hidden = false;
    showToast(result.summary);
    await Promise.all([refreshSyncHistory(), refreshPortfolio({ date: null })]);
  } catch (err) {
    if (startedEpoch !== state.modeEpoch) return;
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
    onboardingBtn.textContent = "准备中…";
  }
  if (toggleBtn) {
    toggleBtn.disabled = true;
    toggleBtn.textContent = "准备中…";
  }
  beginModeSwitch();
  let switched = false;
  try {
    hideErrorBanner();
    applyModeState(await api.activateDemoMode());
    switched = true;
  } catch (err) {
    await resyncModeState();
    showErrorBanner(extractFriendlyError(err));
  }
  closeLineageDrawer();
  if (switched) hidePreviousPortfolio();
  // Clear everything shown for the previous ledger before any new data arrives, then unlock.
  endModeSwitch();
  if (onboardingBtn) {
    onboardingBtn.disabled = false;
    onboardingBtn.textContent = "试试演示账本";
  }
  if (toggleBtn) toggleBtn.disabled = false;
  if (switched) {
    await Promise.all([refreshPortfolio({ date: null, displayCurrency: null }), refreshSyncHistory(), refreshSettings()]);
    showToast("已进入演示");
  }
}

async function handleExitDemo() {
  const exitBtn = el("exit-demo-btn");
  const toggleBtn = el("ledger-mode-toggle-btn");
  if (exitBtn) exitBtn.disabled = true;
  if (toggleBtn) toggleBtn.disabled = true;
  beginModeSwitch();
  let switched = false;
  try {
    hideErrorBanner();
    applyModeState(await api.exitDemoMode());
    switched = true;
  } catch (err) {
    await resyncModeState();
    showErrorBanner(extractFriendlyError(err));
  }
  closeLineageDrawer();
  if (switched) hidePreviousPortfolio();
  endModeSwitch();
  if (exitBtn) exitBtn.disabled = false;
  if (toggleBtn) toggleBtn.disabled = false;
  if (switched) {
    await Promise.all([refreshPortfolio({ date: null, displayCurrency: null }), refreshSyncHistory(), refreshSettings()]);
    showToast("已退出演示");
  }
}

function hidePreviousPortfolio() {
  state.overview = null;
  state.selectedDate = null;
  state.displayCurrency = null;
  el("portfolio-populated").hidden = true;
  el("empty-live-state").hidden = true;
  const date = el("date-select");
  date.replaceChildren();
  date.disabled = true;
  state.renderedDatesSig = "";
}

function switchTab(tab) {
  hideErrorBanner();
  state.activeTab = tab;
  for (const btn of document.querySelectorAll(".nav-tab[data-tab]")) {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("is-active", active);
    if (btn.getAttribute("role") === "tab") {
      btn.setAttribute("aria-selected", active ? "true" : "false");
    } else if (active) {
      btn.setAttribute("aria-current", "page");
    } else {
      btn.removeAttribute("aria-current");
    }
  }
  for (const panel of document.querySelectorAll(".page-panel[data-page]")) {
    const active = panel.dataset.page === tab;
    panel.classList.toggle("is-active", active);
    panel.hidden = !active;
  }
  if (tab === "portfolio") void refreshHomeScheduledReport();
  if (tab === "sync") void refreshSyncHistory();
  if (tab === "settings") void refreshSettings();
  el("workbench").dataset.activePage = tab;
  const label = document.querySelector(".nav-tab.is-active")?.textContent.trim();
  if (label) el("workspace-title").textContent = label;
  document.dispatchEvent(new CustomEvent("chaosland:tab", { detail: { tab } }));
  publishWorkbenchContext();
}

function bindEvents() {
  const navTabs = Array.from(document.querySelectorAll(".nav-tab[data-tab]"));
  for (const [index, btn] of navTabs.entries()) {
    btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    btn.addEventListener("keydown", (event) => {
      let next = -1;
      if (event.key === "ArrowDown") next = (index + 1) % navTabs.length;
      else if (event.key === "ArrowUp") next = (index - 1 + navTabs.length) % navTabs.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = navTabs.length - 1;
      if (next < 0) return;
      event.preventDefault();
      const target = navTabs[next];
      target.focus();
      switchTab(target.dataset.tab);
    });
  }

  el("date-select").addEventListener("change", (event) => {
    const value = event.target.value;
    if (!value) return;
    void refreshPortfolio({ date: value });
  });

  el("currency-select").addEventListener("change", (event) => {
    const value = event.target.value;
    void refreshPortfolio({ displayCurrency: value });
  });

  for (const btn of document.querySelectorAll(".seg-btn[data-group-by]")) {
    btn.addEventListener("click", () => {
      const next = btn.dataset.groupBy;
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
    if (event.key === "Escape" && !el("source-panel").hidden) closeLineageDrawer();
  });
  el("chat-tab").addEventListener("click", () => setAiTab("chat"));
  el("source-tab").addEventListener("click", () => setAiTab("source"));
  el("chat-collapse").addEventListener("click", () => {
    setAiCollapsed(true);
    el("chat-expand").focus();
  });
  el("chat-expand").addEventListener("click", () => {
    setAiCollapsed(false);
    el(el("chat-panel").hidden ? "source-tab" : "chat-tab").focus();
  });

  // Delegated click handler for all holding & daily-change lineage buttons (avoids binding 1,000+ closures per date switch).
  const handleDelegatedLineageClick = (event) => {
    const target = event.target instanceof Element ? event.target.closest("button[data-lineage-key]") : null;
    if (!(target instanceof HTMLElement)) return;
    const lineageKey = target.dataset.lineageKey;
    if (!lineageKey) return;
    const rowContext = {
      date: target.dataset.snapshotDate || state.selectedDate,
      prevDate: target.dataset.snapshotCompareDate || null,
      displayCurrency: target.dataset.snapshotCurrency || state.displayCurrency || undefined,
      groupBy: target.dataset.snapshotGroupBy || state.groupBy,
      ledgerMode: target.dataset.snapshotLedgerMode || state.ledgerMode,
    };
    void openLineageByKey(lineageKey, rowContext);
  };
  el("holdings-groups").addEventListener("click", (event) => {
    const row = event.target instanceof Element ? event.target.closest("tr[data-holding-symbol]") : null;
    if (row && !state.modeSwitching && state.overview?.ledgerMode === state.ledgerMode) {
      state.selectedHolding = { symbol: row.dataset.holdingSymbol, name: row.dataset.holdingName };
      publishWorkbenchContext();
    }
    handleDelegatedLineageClick(event);
  });
  el("changes-list").addEventListener("click", handleDelegatedLineageClick);

  const openHomeReview = () => {
    const id = state.latestScheduledReportId;
    if (!id) return;
    switchTab("advisor");
    document.dispatchEvent(new CustomEvent("chaosland:open-report", { detail: { id } }));
  };
  const focusScheduledTasks = () => {
    switchTab("advisor");
    document.dispatchEvent(new CustomEvent("chaosland:focus-tasks"));
  };
  el("home-review-open-btn")?.addEventListener("click", openHomeReview);
  el("home-review-manage-btn")?.addEventListener("click", focusScheduledTasks);
  el("home-review-setup-btn")?.addEventListener("click", focusScheduledTasks);
  document.addEventListener("chaosland:scheduled-report-updated", () => {
    void refreshHomeScheduledReport();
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
    // Only a form loaded for the ledger shown now can be saved (never with the page's newer pair).
    const guard = state.settingsGuard;
    if (!guard) {
      feedback.textContent = "账本模式刚刚切换，请刷新后再操作";
      return;
    }
    feedback.textContent = "保存中…";
    const startedEpoch = state.modeEpoch;
    try {
      hideErrorBanner();
      const updated = await api.updateSettings({ displayCurrency, dailySnapshotTime, ...guard });
      if (startedEpoch !== state.modeEpoch) return;
      renderSettings(updated);
      state.displayCurrency = updated.displayCurrency;
      await refreshPortfolio({ displayCurrency: updated.displayCurrency });
      feedback.textContent = "已保存";
      showToast("已保存");
    } catch (err) {
      const msg = extractFriendlyError(err);
      feedback.textContent = msg;
      showErrorBanner(msg);
    }
  });
}

async function boot() {
  bindEvents();
  if (typeof api.onNavigate === "function") {
    api.onNavigate((target) => {
      if (target && ["portfolio", "screenshot", "notes", "advisor", "sync", "settings"].includes(target.tab))
        switchTab(target.tab);
    });
  }
  const healthEl = el("health");
  try {
    const info = await api.health();
    healthEl.textContent = "已就绪";
    healthEl.dataset.status = "ok";
    healthEl.dataset.pid = String(info.pid);
  } catch (err) {
    healthEl.textContent = "只读";
    healthEl.dataset.status = "degraded";
    showErrorBanner(extractFriendlyError(err));
  }

  await resyncModeState();
  updateModeChrome(state.ledgerMode);
  // Always load read-only views via independent chaosland-reader even if chaosland-host is unavailable!
  await Promise.all([refreshPortfolio(), refreshSettings(), refreshSyncHistory()]);
}

void boot();
