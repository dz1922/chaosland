// Shared helpers for the P7 pages (loaded after renderer.js; uses its el / create / clear / showToast helpers).

const features = {
  mode: "live",
  /** Ledger-mode generation from the main process; any result started under an older one is dropped. */
  epoch: 0,
  /** True while switching between the 正式 and 演示 ledgers: every action is refused. */
  switching: false,
  noteOpeners: [],
};

document.addEventListener("chaosland:mode-switching", () => {
  features.switching = true;
});

document.addEventListener("chaosland:mode", (event) => {
  const mode = event.detail?.mode;
  const epoch = typeof event.detail?.epoch === "number" ? event.detail.epoch : features.epoch;
  const switching = event.detail?.switching === true;
  if (mode !== "live" && mode !== "demo") return;
  features.switching = switching;
  if (features.mode === mode && features.epoch === epoch) return;
  features.mode = mode;
  features.epoch = epoch;
  // Pages clear everything rendered for the previous ledger right away (before any new request returns).
  document.dispatchEvent(new CustomEvent("chaosland:mode-changed", { detail: { mode, epoch } }));
});

// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
function isTabActive(tab) {
  return state.activeTab === tab;
}

/** The ledger generation a page captured when it rendered something (pass it back with the action). */
// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
function currentEpoch() {
  return features.epoch;
}

/**
 * Runs one page action. Refused while the ledger is switching; a result that comes back after a switch belongs to
 * the previous ledger and is dropped (the caller gets `undefined` and renders nothing).
 */
// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
async function runAction(button, fn, busyText) {
  if (features.switching) {
    showErrorBanner("账本模式刚刚切换，请刷新后再操作");
    return undefined;
  }
  const startedEpoch = features.epoch;
  const original = button ? button.textContent : "";
  if (button) {
    button.disabled = true;
    if (busyText) button.textContent = busyText;
  }
  try {
    hideErrorBanner();
    const result = await fn();
    if (features.epoch !== startedEpoch || features.switching) return undefined;
    return result;
  } catch (err) {
    if (features.epoch !== startedEpoch) return undefined;
    showErrorBanner(extractFriendlyError(err));
    return undefined;
  } finally {
    if (button) {
      button.disabled = false;
      if (busyText) button.textContent = original;
    }
  }
}

/** For page loads outside runAction: true when the result still belongs to the ledger shown now. */
// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
function stillCurrent(epoch) {
  return !features.switching && features.epoch === epoch;
}

/** Opens the shared 出处 drawer for one fact of an evaluation / answer. */
function openFactSource(factId, factDetails) {
  const detail = factDetails?.[factId];
  if (!detail) {
    showErrorBanner("这条出处暂时无法显示，请重新评估后再试。");
    return;
  }
  const inputs = (detail.inputFactIds || [])
    .map((id) => factDetails[id])
    .filter(Boolean)
    .map((d) => ({ label: `参与计算：${d.title}`, value: d.summary }));
  openLineageDrawer({ ...detail, breakdown: [...detail.breakdown, ...inputs] });
}

/** Renders text + clickable source chips. Raw citation markers never reach the screen. */
// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
function renderSegments(container, segments, factDetails) {
  for (const seg of segments) {
    if (seg.type === "text") {
      container.appendChild(document.createTextNode(seg.text));
    } else if (seg.type === "fact") {
      const btn = create("button", "source-chip", "出处");
      btn.type = "button";
      btn.dataset.factId = seg.factId;
      btn.title = "查看这个数字的来源";
      btn.addEventListener("click", () => openFactSource(seg.factId, factDetails));
      container.appendChild(btn);
    } else if (seg.type === "method") {
      const tag = create("span", "method-chip", seg.label);
      tag.title = "这是彼得·林奇方法里规定的标准值";
      container.appendChild(tag);
    } else if (seg.type === "note") {
      const btn = create("button", "note-chip", `笔记第 ${seg.line} 行`);
      btn.type = "button";
      btn.dataset.noteInstrument = seg.instrument;
      btn.dataset.noteRevision = String(seg.revision);
      btn.dataset.noteLine = String(seg.line);
      btn.title = "打开持仓逻辑的对应版本和行";
      btn.addEventListener("click", () => openNoteAt(seg.instrument, seg.revision, seg.line));
      container.appendChild(btn);
    }
  }
}

function openNoteAt(instrument, revision, line) {
  for (const opener of features.noteOpeners) opener(instrument, revision, line);
}

// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
function setHidden(id, hidden) {
  const node = el(id);
  if (node) node.hidden = hidden;
}
