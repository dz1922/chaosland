// 持仓逻辑 page. Lists / search / history / compare are read-only; save / archive / restore / accept go to the writer.

const notes = {
  instrument: null,
  displayName: null,
  archived: false,
  latestRevision: 0,
  viewRevision: null,
  searchTimer: null,
  /** `{ expectedMode, modeEpoch }` of the ledger the open thesis (form, versions, suggestions) was loaded from. */
  guard: null,
};

/** Every write on the open thesis is bound to the ledger it was loaded from (never the page's newer one). */
function noteGuardOrRefuse() {
  if (formGuardCurrent(notes.guard)) return notes.guard;
  wipeNoteDraft();
  showErrorBanner("账本模式刚刚切换，请刷新后再操作");
  return null;
}

/** Empties and closes the thesis form and everything opened with it (nothing typed survives a ledger switch). */
function wipeNoteDraft() {
  notes.guard = null;
  notes.instrument = null;
  notes.displayName = null;
  notes.archived = false;
  notes.latestRevision = 0;
  notes.viewRevision = null;
  const form = el("note-form");
  if (form) form.reset();
  for (const id of ["note-instrument", "note-review-by", "note-buy", "note-assumptions", "note-sell"]) {
    const input = el(id);
    if (input) input.value = "";
  }
  for (const id of ["note-falsifiers", "note-history-list", "note-version-lines", "note-proposals-list", "note-diff"]) {
    const node = el(id);
    if (node) clear(node);
  }
  const feedback = el("note-feedback");
  if (feedback) feedback.textContent = "";
  setHidden("note-version-view", true);
  setHidden("note-form", true);
  setHidden("note-history", true);
  setHidden("note-proposals", true);
  setHidden("note-empty", false);
  publishWorkbenchContext();
}

registerDraftWiper(wipeNoteDraft);

function noteFormValues() {
  const falsifiers = Array.from(document.querySelectorAll("#note-falsifiers input"))
    .map((input) => input.value.trim())
    .filter((v) => v.length > 0);
  return {
    instrument: el("note-instrument").value.trim(),
    status: el("note-status").value,
    reviewBy: el("note-review-by").value || null,
    falsifiers,
    buyThesis: el("note-buy").value,
    assumptions: el("note-assumptions").value,
    sellCriteria: el("note-sell").value,
  };
}

function addFalsifierInput(value) {
  const li = create("li", "falsifier-edit-item");
  const input = create("input", "form-control grow");
  input.maxLength = 200;
  input.value = value ?? "";
  input.placeholder = "如：营收增速 < 5%";
  input.setAttribute("aria-label", "证伪条件");
  const remove = create("button", "icon-btn", "删除");
  remove.type = "button";
  remove.addEventListener("click", () => li.remove());
  li.append(input, remove);
  el("note-falsifiers").appendChild(li);
}

function fillNoteForm(detail) {
  // The form is bound to the ledger shown at the moment it is filled.
  notes.guard = captureFormGuard();
  notes.instrument = detail?.found && detail.instrument ? detail.instrument : null;
  notes.displayName = detail?.found && detail.instrument ? detail.displayName || detail.instrument : null;
  publishWorkbenchContext();
  const form = detail?.form ?? null;
  el("note-instrument").value = detail?.instrument ?? "";
  el("note-instrument").readOnly = Boolean(detail?.found);
  el("note-status").value = form?.status ?? "holding";
  el("note-review-by").value = form?.reviewBy ?? "";
  el("note-buy").value = form?.buyThesis ?? "";
  el("note-assumptions").value = form?.assumptions ?? "";
  el("note-sell").value = form?.sellCriteria ?? "";
  clear(el("note-falsifiers"));
  for (const f of form?.falsifiers ?? []) addFalsifierInput(f);
  if (!form || form.falsifiers.length === 0) addFalsifierInput("");
  el("note-form-title").textContent = detail?.found ? detail.displayName : "新建持仓逻辑";
  el("note-revision-label").textContent = detail?.found
    ? `当前第 ${detail.latestRevision} 版 · ${detail.recordedTime} · ${detail.sourceLabel}${detail.archived ? " · 已归档" : ""}`
    : "还没有保存过";
  el("note-feedback").textContent = detail?.formatProblem ? `格式需修正：${detail.formatProblem}` : "";
  const editable = !detail?.archived;
  for (const id of ["note-save-btn", "note-suggest-btn", "note-archive-btn"]) el(id).disabled = !editable;
  el("note-suggest-btn").disabled = !editable || !detail?.found;
  el("note-archive-btn").disabled = !editable || !detail?.found;
  setHidden("note-form", false);
  setHidden("note-empty", true);
}

async function loadNotesHealth() {
  try {
    const epoch = currentEpoch();
    const health = await api.notes.health();
    if (!stillCurrent(epoch)) return;
    el("notes-health").textContent = health.messages.join(" ");
  } catch {
    el("notes-health").textContent = "";
  }
}

async function loadNotesList() {
  const epoch = currentEpoch();
  const result = await api.notes.list({
    query: el("notes-search").value.trim(),
    status: el("notes-status-filter").value || null,
    includeArchived: el("notes-include-archived").checked,
  });
  if (!stillCurrent(epoch)) return;
  el("notes-search-note").textContent = result.searchNote ?? "";
  const due = el("notes-due");
  clear(due);
  if (result.dueReviews.length > 0) {
    due.appendChild(create("strong", "", "待复看："));
    for (const r of result.dueReviews) {
      const btn = create("button", "link-btn", r.message);
      btn.type = "button";
      btn.addEventListener("click", () => void openNote(r.instrument, false));
      due.appendChild(btn);
    }
    due.hidden = false;
  } else {
    due.hidden = true;
  }
  const list = el("notes-list");
  clear(list);
  if (result.notes.length === 0) {
    list.appendChild(create("li", "hint-text", result.query ? "没有匹配" : "还没有持仓逻辑"));
  }
  for (const n of result.notes) {
    const li = create("li", "notes-list-item");
    const btn = create("button", `note-item-btn${notes.instrument === n.instrument ? " is-active" : ""}`);
    btn.type = "button";
    btn.dataset.instrument = n.instrument;
    btn.appendChild(create("div", "note-item-title", n.displayName));
    btn.appendChild(
      create(
        "div",
        "note-item-meta",
        `${n.statusLabel} · 第 ${n.revision} 版 · ${n.updatedTime}${n.reviewBy ? ` · 复看 ${n.reviewBy}` : ""}`,
      ),
    );
    if (n.snippet) btn.appendChild(create("div", "note-item-snippet", n.snippet));
    btn.addEventListener("click", () => void openNote(n.instrument, n.archived));
    li.appendChild(btn);
    list.appendChild(li);
  }
}

function renderVersionLines(detail, highlightLine) {
  const ol = el("note-version-lines");
  clear(ol);
  for (const line of detail.lines) {
    const li = create("li", `note-line${line.line === highlightLine ? " is-highlight" : ""}`);
    li.dataset.line = String(line.line);
    li.appendChild(create("span", "line-no tabular", String(line.line)));
    li.appendChild(create("span", "line-text", line.text || " "));
    ol.appendChild(li);
  }
  const target = ol.querySelector(".is-highlight");
  if (target) target.scrollIntoView({ block: "center" });
}

async function showNoteVersion(revision, highlightLine) {
  const detail = await api.notes.get({ instrument: notes.instrument, archived: notes.archived, revision });
  notes.viewRevision = revision;
  el("note-version-title").textContent =
    `第 ${detail.revision} 版 · ${detail.recordedTime} · ${detail.sourceLabel}${detail.isHistorical ? "（历史版本）" : "（当前版本）"}`;
  renderVersionLines(detail, highlightLine ?? null);
  el("note-version-restore-btn").disabled = !detail.isHistorical || notes.archived;
  el("note-version-diff-btn").disabled = !detail.isHistorical;
  setHidden("note-diff", true);
  setHidden("note-version-view", false);
}

async function loadNoteHistory() {
  const history = await api.notes.history({ instrument: notes.instrument, archived: notes.archived });
  const list = el("note-history-list");
  clear(list);
  for (const r of history.revisions) {
    const li = create("li");
    const btn = create("button", "history-item-btn");
    btn.type = "button";
    btn.dataset.revision = String(r.revision);
    btn.textContent = `第 ${r.revision} 版 · ${r.recordedTime} · ${r.sourceLabel}${r.summary ? ` · ${r.summary}` : ""}`;
    btn.addEventListener("click", () => void runAction(btn, () => showNoteVersion(r.revision)));
    li.appendChild(btn);
    list.appendChild(li);
  }
  setHidden("note-history", history.revisions.length === 0);
}

function renderDiffLines(container, lines) {
  clear(container);
  for (const line of lines) {
    const mark = line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  ";
    container.appendChild(create("div", `diff-line diff-${line.op}`, `${mark}${line.text}`));
  }
}

async function loadNoteProposals() {
  const guard = notes.guard;
  if (!formGuardCurrent(guard)) return;
  const result = await api.notes.proposals({ ...guard, instrument: notes.instrument });
  if (formGuardCurrent(guard)) renderNoteProposals(result);
}

function renderNoteProposals(result) {
  const box = el("note-proposals-list");
  clear(box);
  if (result.message) box.appendChild(create("p", "hint-text", result.message));
  for (const p of result.proposals) {
    const card = create("div", "proposal-card");
    card.appendChild(create("p", "proposal-desc", `${p.description}（第 ${p.baseRevision} 版 · +${p.added} −${p.removed}）`));
    const diff = create("div", "diff-view");
    renderDiffLines(diff, p.lines);
    card.appendChild(diff);
    const actions = create("div", "form-actions");
    const accept = create("button", "primary-btn small-btn", "接受");
    accept.type = "button";
    accept.addEventListener("click", async () => {
      const guard = noteGuardOrRefuse();
      if (!guard) return;
      const saved = await runAction(accept, () => api.notes.acceptProposal({ ...guard, proposalId: p.proposalId }));
      if (saved) {
        showToast(saved.message);
        await openNote(notes.instrument, false);
      }
    });
    const reject = create("button", "secondary-btn small-btn", "忽略");
    reject.type = "button";
    reject.addEventListener("click", async () => {
      const guard = noteGuardOrRefuse();
      if (!guard) return;
      const r = await runAction(reject, () => api.notes.rejectProposal({ ...guard, proposalId: p.proposalId }));
      if (r) {
        showToast(r.message);
        await loadNoteProposals();
      }
    });
    actions.append(accept, reject);
    card.appendChild(actions);
    box.appendChild(card);
  }
  setHidden("note-proposals", result.proposals.length === 0 && !result.message);
}

async function openNote(instrument, archived, focus) {
  if (!isTabActive("notes")) switchTab("notes");
  notes.instrument = instrument;
  notes.archived = Boolean(archived);
  setHidden("note-version-view", true);
  const detail = await api.notes.get({ instrument, archived: notes.archived });
  notes.latestRevision = detail.found ? detail.latestRevision : 0;
  fillNoteForm(detail.found ? detail : { instrument, found: false });
  if (detail.found) {
    await loadNoteHistory();
    if (!notes.archived) await loadNoteProposals();
    else setHidden("note-proposals", true);
    if (focus?.revision) await showNoteVersion(focus.revision, focus.line);
  } else {
    setHidden("note-history", true);
    setHidden("note-proposals", true);
  }
  void loadNotesList().catch(() => {});
}

/** Shows the exact saved version a report cited (by its version number), with the cited line highlighted. */
function showRefVersion(ref, line) {
  notes.viewRevision = ref.revision;
  el("note-version-title").textContent = `${ref.referenceLabel} · ${ref.recordedTime} · ${ref.sourceLabel}`;
  renderVersionLines(ref, line ?? null);
  // A version of an archived thesis can only be read here; restore and compare are for the current thesis.
  el("note-version-restore-btn").disabled = ref.archivedNow || !ref.isHistorical;
  el("note-version-diff-btn").disabled = ref.archivedNow || !ref.isHistorical;
  setHidden("note-diff", true);
  setHidden("note-history", false);
  setHidden("note-version-view", false);
}

/** Opens what a report cited: the thesis version recorded in the report, not whatever is current now. */
async function openNoteRef(instrument, revision, line) {
  if (!revision) {
    await openNote(instrument, false);
    return;
  }
  if (!isTabActive("notes")) switchTab("notes");
  const epoch = currentEpoch();
  const ref = await api.notes.ref({ instrument, revision });
  if (!stillCurrent(epoch)) return;
  if (ref.archivedNow) {
    notes.instrument = instrument;
    notes.archived = true;
    notes.latestRevision = ref.latestRevision;
    setHidden("note-form", true);
    setHidden("note-proposals", true);
    setHidden("note-empty", true);
    clear(el("note-history-list"));
  } else {
    await openNote(instrument, false);
    if (!stillCurrent(epoch)) return;
  }
  showRefVersion(ref, line);
}

function bindNoteEvents() {
  el("notes-search").addEventListener("input", () => {
    clearTimeout(notes.searchTimer);
    notes.searchTimer = setTimeout(() => void loadNotesList().catch((err) => showErrorBanner(extractFriendlyError(err))), 250);
  });
  el("notes-status-filter").addEventListener("change", () => void loadNotesList().catch(() => {}));
  el("notes-include-archived").addEventListener("change", () => void loadNotesList().catch(() => {}));
  el("notes-new-btn").addEventListener("click", () => {
    notes.instrument = null;
    notes.archived = false;
    notes.latestRevision = 0;
    fillNoteForm({ found: false, instrument: "" });
    setHidden("note-history", true);
    setHidden("note-proposals", true);
    setHidden("note-version-view", true);
  });
  el("note-add-falsifier").addEventListener("click", () => addFalsifierInput(""));
  el("note-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const guard = noteGuardOrRefuse();
    if (!guard) return;
    const values = noteFormValues();
    if (!values.instrument) {
      showErrorBanner("请填写标的代码");
      return;
    }
    const result = await runAction(el("note-save-btn"), () =>
      api.notes.save({ ...guard, ...values, expectedBaseRevision: notes.latestRevision }),
    );
    if (!result) return;
    el("note-feedback").textContent = result.message;
    showToast(result.message);
    await openNote(result.instrument, false);
  });
  el("note-suggest-btn").addEventListener("click", async () => {
    if (!notes.instrument) return;
    const guard = noteGuardOrRefuse();
    if (!guard) return;
    const result = await runAction(el("note-suggest-btn"), () => api.notes.suggest({ ...guard, instrument: notes.instrument }));
    if (result && formGuardCurrent(guard)) renderNoteProposals(result);
  });
  el("note-archive-btn").addEventListener("click", async () => {
    if (!notes.instrument) return;
    const guard = noteGuardOrRefuse();
    if (!guard) return;
    const result = await runAction(el("note-archive-btn"), () => api.notes.archive({ ...guard, instrument: notes.instrument }));
    if (!result) return;
    showToast(result.message);
    notes.instrument = null;
    setHidden("note-form", true);
    setHidden("note-history", true);
    setHidden("note-proposals", true);
    setHidden("note-empty", false);
    await loadNotesList();
  });
  el("note-version-diff-btn").addEventListener("click", async () => {
    if (!notes.viewRevision) return;
    const diff = await runAction(el("note-version-diff-btn"), () =>
      api.notes.diff({
        instrument: notes.instrument,
        archived: notes.archived,
        fromRevision: notes.viewRevision,
        toRevision: notes.latestRevision,
      }),
    );
    if (!diff) return;
    const box = el("note-diff");
    renderDiffLines(box, diff.lines);
    box.prepend(
      create(
        "p",
        "hint-text",
        `第 ${diff.fromRevision} 版 → 第 ${diff.toRevision} 版：新增 ${diff.added} 行，删除 ${diff.removed} 行`,
      ),
    );
    box.hidden = false;
  });
  el("note-version-restore-btn").addEventListener("click", async () => {
    if (!notes.viewRevision) return;
    const guard = noteGuardOrRefuse();
    if (!guard) return;
    const result = await runAction(el("note-version-restore-btn"), () =>
      api.notes.restore({
        ...guard,
        instrument: notes.instrument,
        revision: notes.viewRevision,
        expectedBaseRevision: notes.latestRevision,
      }),
    );
    if (!result) return;
    showToast(result.message);
    await openNote(notes.instrument, false);
  });

  el("holdings-groups").addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("button[data-note-symbol]") : null;
    if (!(target instanceof HTMLElement) || !target.dataset.noteSymbol) return;
    void openNote(target.dataset.noteSymbol, false).catch((err) => showErrorBanner(extractFriendlyError(err)));
  });
}

bindNoteEvents();
features.noteOpeners.push((instrument, revision, line) => {
  void openNoteRef(instrument, revision, line).catch((err) => showErrorBanner(extractFriendlyError(err)));
});

document.addEventListener("chaosland:tab", (event) => {
  if (event.detail?.tab !== "notes") return;
  void loadNotesHealth();
  void loadNotesList().catch((err) => showErrorBanner(extractFriendlyError(err)));
});
document.addEventListener("chaosland:mode-changed", () => {
  // Nothing from the previous ledger stays on screen.
  wipeNoteDraft();
  const list = el("notes-list");
  if (list) clear(list);
  if (isTabActive("notes")) {
    void loadNotesHealth();
    void loadNotesList().catch(() => {});
  }
});
