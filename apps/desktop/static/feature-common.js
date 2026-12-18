// Shared helpers for the P7 pages (loaded after renderer.js; uses its el / create / clear / showToast helpers).

const features = {
  mode: "live",
  noteOpeners: [],
};

document.addEventListener("chaosland:mode", (event) => {
  const mode = event.detail?.mode;
  if (mode !== "live" && mode !== "demo") return;
  if (features.mode === mode) return;
  features.mode = mode;
  document.dispatchEvent(new CustomEvent("chaosland:mode-changed", { detail: { mode } }));
});

// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
function isTabActive(tab) {
  return state.activeTab === tab;
}

// biome-ignore lint/correctness/noUnusedVariables: shared with the other page scripts
async function runAction(button, fn, busyText) {
  const original = button ? button.textContent : "";
  if (button) {
    button.disabled = true;
    if (busyText) button.textContent = busyText;
  }
  try {
    hideErrorBanner();
    return await fn();
  } catch (err) {
    showErrorBanner(extractFriendlyError(err));
    return undefined;
  } finally {
    if (button) {
      button.disabled = false;
      if (busyText) button.textContent = original;
    }
  }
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
