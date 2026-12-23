// 截图导入 page. Every step goes to the sole writer process; nothing reaches the ledger until 「确认写入账本」.

const shot = {
  draftId: null,
  view: null,
  previewId: null,
  loadedMode: null,
  /** `{ expectedMode, modeEpoch }` of the ledger the open draft belongs to (every draft action sends exactly this). */
  guard: null,
  /** `{ expectedMode, modeEpoch }` the start form (account choice / new account name) was loaded for. */
  formGuard: null,
  /** imageId -> picture shown as a small preview (only data the writer process returned for this draft). */
  previews: new Map(),
};

const MAX_DROPPED_BYTES = 20 * 1024 * 1024;

/** Parameters of an action on the open draft: always bound to the draft's own ledger and number. */
function shotParams(extra) {
  return { ...(shot.guard || {}), draftId: shot.draftId, ...(extra || {}) };
}

/** Snapshot of "which draft of which ledger" a multi-step action started for. */
function shotContext() {
  return { guard: shot.guard, draftId: shot.draftId };
}

/** True while the action's draft is still the one shown, in the same ledger (checked after every wait). */
function shotStillOwns(ctx) {
  return Boolean(ctx.draftId) && shot.draftId === ctx.draftId && formGuardCurrent(ctx.guard);
}

async function loadShotAccounts() {
  const epoch = currentEpoch();
  const result = await api.screenshot.accounts();
  if (!stillCurrent(epoch)) return;
  const select = el("shot-account-select");
  clear(select);
  const placeholder = create("option", "", "请选择手动账户");
  placeholder.value = "";
  select.appendChild(placeholder);
  for (const acc of result.accounts) {
    const opt = create("option", "", acc.manual ? acc.label : `${acc.label}（自动同步）`);
    opt.value = String(acc.accountId);
    opt.disabled = !acc.manual;
    select.appendChild(opt);
  }
  el("shot-sample-btn").hidden = features.mode !== "demo";
  shot.loadedMode = features.mode;
  shot.formGuard = captureFormGuard();
}

function resetShotWorkspace() {
  shot.draftId = null;
  shot.view = null;
  shot.previewId = null;
  shot.guard = null;
  shot.previews.clear();
  for (const id of [
    "shot-pages",
    "shot-rows",
    "shot-pending-list",
    "shot-blockers",
    "shot-merge-notices",
    "shot-draft-findings",
  ]) {
    clear(el(id));
  }
  clear(el("shot-manual-image"));
  setHidden("shot-manual-image-field", true);
  setHidden("shot-pending", true);
  setHidden("shot-workspace", true);
  setHidden("shot-correction-preview", true);
}

/** Ledger switch: the open draft, every typed row / correction / account name and the start form are wiped. */
function wipeShotDrafts() {
  resetShotWorkspace();
  shot.formGuard = null;
  const manual = el("shot-manual-form");
  if (manual) manual.reset();
  for (const id of ["shot-correction-input", "shot-new-account"]) {
    const input = el(id);
    if (input) input.value = "";
  }
  setHidden("shot-result", true);
}

registerDraftWiper(wipeShotDrafts);

function previewNode(imageId) {
  const box = create("div", "shot-thumb");
  const cached = shot.previews.get(imageId);
  const show = (dataUrl) => {
    const img = document.createElement("img");
    img.alt = "截图预览";
    img.src = dataUrl;
    box.replaceChildren(img);
  };
  if (cached) {
    show(cached);
  } else {
    box.textContent = "正在载入预览…";
    const ctx = shotContext();
    void api.screenshot
      .imagePreview(shotParams({ imageId }))
      .then((r) => {
        // Only data: pictures returned for this draft are shown (the page allows no other picture source).
        if (!shotStillOwns(ctx) || !/^data:image\/(png|jpeg);base64,/.test(r.dataUrl)) return;
        shot.previews.set(imageId, r.dataUrl);
        show(r.dataUrl);
      })
      .catch(() => {
        box.textContent = "无法预览";
      });
  }
  return box;
}

function renderPendingImages(view) {
  const list = el("shot-pending-list");
  clear(list);
  const select = el("shot-manual-image");
  const prev = select.value;
  clear(select);
  const none = create("option", "", "不对应截图");
  none.value = "";
  select.appendChild(none);
  for (const img of view.pendingImages) {
    const li = create("li", "shot-pending-item");
    li.dataset.imageId = img.imageId;
    li.appendChild(previewNode(img.imageId));
    const info = create("div", "shot-pending-info");
    info.appendChild(create("strong", "", img.label));
    info.appendChild(create("p", "hint-text", img.fingerprintLabel));
    const rows = create("ul", "shot-pending-rows");
    if (img.rows.length === 0) rows.appendChild(create("li", "hint-text", "还没录入"));
    for (const r of img.rows) rows.appendChild(create("li", "", `${r.name} · ${r.detail}`));
    info.appendChild(rows);
    const actions = create("div", "form-actions");
    const finish = create("button", "primary-btn small-btn", "完成这张");
    finish.type = "button";
    finish.disabled = !img.canFinish;
    finish.title = img.canFinish ? "" : "先录入至少一行";
    finish.addEventListener("click", async () => {
      const ctx = shotContext();
      const next = await runAction(finish, () => api.screenshot.finishImage(shotParams({ imageId: img.imageId })));
      if (next && shotStillOwns(ctx)) renderShotView(next);
    });
    const remove = create("button", "secondary-btn small-btn danger-text", "移除");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      const ctx = shotContext();
      const next = await runAction(remove, () => api.screenshot.removeImage(shotParams({ imageId: img.imageId })));
      if (next && shotStillOwns(ctx)) {
        shot.previews.delete(img.imageId);
        renderShotView(next);
      }
    });
    actions.append(finish, remove);
    info.appendChild(actions);
    li.appendChild(info);
    list.appendChild(li);
    const opt = create("option", "", img.label);
    opt.value = img.imageId;
    select.appendChild(opt);
  }
  if (prev && Array.from(select.options).some((o) => o.value === prev)) select.value = prev;
  else if (view.pendingImages.length > 0) select.value = view.pendingImages[0].imageId;
  setHidden("shot-pending", view.pendingImages.length === 0);
  setHidden("shot-manual-image-field", view.pendingImages.length === 0);
  if (view.pendingImages.length > 0) {
    const manual = document.querySelector("details.shot-manual");
    if (manual) manual.open = true;
  }
}

function cellNode(row, cell) {
  const td = create("td", "align-right");
  const btn = create("button", `num-btn tabular shot-cell${cell.needsReview ? " needs-review" : ""}`, cell.display);
  btn.type = "button";
  btn.title = "点击修改";
  btn.dataset.lineNo = String(row.lineNo);
  btn.dataset.field = cell.field;
  btn.addEventListener("click", () => {
    const input = create("input", "form-control cell-input");
    input.value = cell.value ?? "";
    input.setAttribute("aria-label", `修改${cell.label}`);
    td.replaceChildren(input);
    input.focus();
    let done = false;
    const commit = async (save) => {
      if (done) return;
      done = true;
      if (!save || input.value.trim() === "" || input.value.trim() === (cell.value ?? "")) {
        renderShotView(shot.view);
        return;
      }
      const ctx = shotContext();
      const view = await runAction(null, () =>
        api.screenshot.edit(
          shotParams({
            lineNo: row.lineNo,
            field: cell.field,
            expectedOldValue: cell.value,
            value: input.value.trim(),
          }),
        ),
      );
      if (!shotStillOwns(ctx)) return;
      renderShotView(view ?? shot.view);
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") void commit(true);
      if (event.key === "Escape") void commit(false);
    });
    input.addEventListener("blur", () => void commit(true));
  });
  td.appendChild(btn);
  return td;
}

function codeCell(row) {
  const td = create("td", "shot-code-cell");
  if (row.confirmedSymbol) {
    td.appendChild(create("span", "code-confirmed", row.confirmedSymbol));
    return td;
  }
  if (row.candidates.length > 0) {
    const wrap = create("div", "candidate-list");
    for (const c of row.candidates) {
      const btn = create("button", "candidate-btn", `${c.symbol} · ${c.name}`);
      btn.type = "button";
      btn.title = `${c.marketLabel}，${c.confidenceLabel}，点击确认`;
      btn.dataset.candidateKey = c.key;
      btn.addEventListener("click", async () => {
        const ctx = shotContext();
        const view = await runAction(btn, () => api.screenshot.confirmInstrument(shotParams({ lineNo: row.lineNo, key: c.key })));
        if (view && shotStillOwns(ctx)) renderShotView(view);
      });
      wrap.appendChild(btn);
    }
    td.appendChild(wrap);
    return td;
  }
  const input = create("input", "form-control code-input");
  input.placeholder = "填写代码";
  input.maxLength = 32;
  const btn = create("button", "secondary-btn small-btn", "确认代码");
  btn.type = "button";
  btn.addEventListener("click", async () => {
    if (!input.value.trim()) return;
    const ctx = shotContext();
    const view = await runAction(btn, () =>
      api.screenshot.confirmInstrument(shotParams({ lineNo: row.lineNo, code: input.value.trim() })),
    );
    if (view && shotStillOwns(ctx)) renderShotView(view);
  });
  td.append(input, btn);
  return td;
}

function renderShotView(view) {
  if (!view) return;
  shot.view = view;
  shot.draftId = view.draftId;
  setHidden("shot-workspace", false);
  el("shot-account-label").textContent = `导入到：${view.accountLabel} · ${view.statusLabel}`;

  const pages = el("shot-pages");
  clear(pages);
  for (const p of view.pages) {
    const li = create("li", p.unreadable ? "is-warning" : "", p.label);
    if (p.imageId) li.prepend(previewNode(p.imageId));
    pages.appendChild(li);
  }
  renderPendingImages(view);

  const notice = el("shot-notice");
  notice.textContent = view.notice ?? "";
  notice.hidden = !view.notice;

  const merges = el("shot-merge-notices");
  clear(merges);
  for (const m of view.mergeNotices) merges.appendChild(create("p", "hint-text", m));

  const draftFindings = el("shot-draft-findings");
  clear(draftFindings);
  for (const f of view.draftFindings) {
    const item = create("div", `finding finding-${f.severity}${f.accepted ? " is-accepted" : ""}`);
    item.appendChild(create("span", "", f.message));
    if (f.waivable && !f.accepted) {
      const btn = create("button", "secondary-btn small-btn", "已核对");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        const ctx = shotContext();
        const next = await runAction(btn, () => api.screenshot.acceptChecks(shotParams({ checkIds: [f.checkId] })));
        if (next && shotStillOwns(ctx)) renderShotView(next);
      });
      item.appendChild(btn);
    } else if (f.accepted) {
      item.appendChild(create("span", "accepted-tag", "已接受"));
    }
    draftFindings.appendChild(item);
  }

  const tbody = el("shot-rows");
  clear(tbody);
  for (const row of view.rows) {
    const tr = create("tr", `shot-row status-${row.status}`);
    tr.dataset.lineNo = String(row.lineNo);
    const nameTd = create("td");
    nameTd.appendChild(create("div", "cell-primary", row.name));
    if (row.nameReview) nameTd.appendChild(create("span", "pending-pill", "名称待确认"));
    nameTd.appendChild(create("div", "cell-sub", `来自${row.sourcesLabel}`));
    tr.appendChild(nameTd);
    tr.appendChild(codeCell(row));
    tr.appendChild(create("td", "", row.marketLabel));
    for (const cell of row.cells) tr.appendChild(cellNode(row, cell));
    tr.appendChild(create("td", "", row.currency ?? "待确认"));
    const statusTd = create("td");
    statusTd.appendChild(create("span", `status-pill status-${row.status}`, row.statusLabel));
    tr.appendChild(statusTd);
    const actionTd = create("td");
    if (row.status !== "confirmed" && view.status === "editing") {
      const waivable = row.findings.filter((f) => f.waivable).map((f) => f.checkId);
      const btn = create("button", "secondary-btn small-btn shot-confirm-row", waivable.length > 0 ? "核对无误" : "确认");
      btn.type = "button";
      btn.disabled = row.hardErrors > 0 || !row.confirmedSymbol;
      btn.title = !row.confirmedSymbol ? "先确认代码" : row.hardErrors > 0 ? "先修正标红项" : "";
      btn.addEventListener("click", async () => {
        const ctx = shotContext();
        const next = await runAction(btn, () =>
          api.screenshot.confirmRow(shotParams({ lineNo: row.lineNo, acceptChecks: waivable })),
        );
        if (next && shotStillOwns(ctx)) renderShotView(next);
      });
      actionTd.appendChild(btn);
    }
    tr.appendChild(actionTd);
    tbody.appendChild(tr);
    if (row.findings.length > 0) {
      const ftr = create("tr", "shot-finding-row");
      const ftd = create("td");
      ftd.colSpan = 9;
      for (const f of row.findings) {
        ftd.appendChild(create("div", `finding finding-${f.severity}${f.accepted ? " is-accepted" : ""}`, f.message));
      }
      ftr.appendChild(ftd);
      tbody.appendChild(ftr);
    }
  }
  el("shot-empty").hidden = view.rows.length > 0;

  const blockers = el("shot-blockers");
  clear(blockers);
  if (view.commitBlockers.length === 0) {
    blockers.appendChild(create("li", "is-ok", "检查通过"));
  } else {
    for (const b of view.commitBlockers) blockers.appendChild(create("li", "", b));
  }
  el("shot-commit-btn").disabled = !view.canCommit;
  tellShotDraft("view", { draftId: view.draftId, view });
}

async function startShotDraft() {
  // The start form belongs to the ledger its account list was loaded for.
  const guard = shot.formGuard;
  if (!formGuardCurrent(guard)) {
    wipeShotDrafts();
    showErrorBanner("账本模式刚刚切换，请刷新后再操作");
    return;
  }
  const accountId = el("shot-account-select").value;
  const newLabel = el("shot-new-account").value.trim();
  const params = newLabel ? { newAccountLabel: newLabel } : accountId ? { accountId: Number(accountId) } : null;
  if (!params) {
    showErrorBanner("请选择手动账户或填写新账户名");
    return;
  }
  const view = await runAction(el("shot-start-btn"), () => api.screenshot.create({ ...guard, ...params }), "准备中…");
  if (view && formGuardCurrent(guard)) {
    el("shot-new-account").value = "";
    setHidden("shot-result", true);
    shot.guard = guard;
    renderShotView(view);
    await loadShotAccounts().catch(() => {});
  }
}

/**
 * Imports pictures one by one into the draft the action started for. After every wait the draft and its ledger are
 * checked again: once the ledger was switched (or the draft closed), the remaining pictures are not sent, and no
 * result or message of the previous draft is shown.
 */
async function addShotFiles(tokens, ctx) {
  for (const t of tokens) {
    if (!shotStillOwns(ctx)) return;
    const view = await runAction(null, () => api.screenshot.addFile({ ...ctx.guard, draftId: ctx.draftId, fileToken: t.token }));
    if (!shotStillOwns(ctx)) return;
    if (view) renderShotView(view);
  }
}

/** Reads a dropped picture's bytes in the page (never its location) and hands only the bytes over. */
async function dropShotFile(file, ctx) {
  if (!/\.(png|jpe?g)$/i.test(file.name) && !/^image\/(png|jpeg)$/.test(file.type)) {
    throw new Error("只能导入 PNG 或 JPG 格式的截图。");
  }
  if (file.size === 0 || file.size > MAX_DROPPED_BYTES) throw new Error("截图不能超过 20MB");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!shotStillOwns(ctx)) return undefined;
  return api.screenshot.dropImage({ ...ctx.guard, name: file.name, bytes });
}

/** Imports pictures into the draft the action started for (dropped on this page). */
async function importShotPictures(files, ctx) {
  const tokens = [];
  for (const file of files) {
    const registered = await runAction(null, () => dropShotFile(file, ctx));
    // Switched ledger (or another draft) meanwhile: stop at once, nothing more is read or sent.
    if (!shotStillOwns(ctx)) return;
    if (registered) tokens.push(registered);
  }
  await addShotFiles(tokens, ctx);
}

/** Tells the AI panel what happened to a draft here (it may show the same one as a card). */
function tellShotDraft(kind, detail) {
  document.dispatchEvent(new CustomEvent("chaosland:shot-draft", { detail: { from: "page", kind, ...detail } }));
}

/**
 * Opens a draft started in the AI panel here, with every detail. A different draft that already holds something on
 * this page is never pushed aside. Returns whether the draft is now open.
 */
// biome-ignore lint/correctness/noUnusedVariables: called by chat-holdings.js
async function openShotDraftInPage(draftId, guard) {
  if (!formGuardCurrent(guard)) return false;
  const open = shotStillOwns(shotContext()) ? shot.view : null;
  if (open && open.draftId !== draftId && open.pages.length + open.pendingImages.length > 0) {
    switchTab("screenshot");
    showErrorBanner("这里还有一份没处理完的草稿，请先写入或放弃，再展开对话里的那份");
    return false;
  }
  if (open && open.draftId !== draftId && open.status === "editing") {
    void api.screenshot.discard({ ...shot.guard, draftId: open.draftId }).catch(() => {});
  }
  const view = await api.screenshot.view({ ...guard, draftId });
  if (!formGuardCurrent(guard)) return false;
  if (shot.draftId !== draftId) resetShotWorkspace();
  setHidden("shot-result", true);
  shot.guard = guard;
  switchTab("screenshot");
  renderShotView(view);
  return true;
}

document.addEventListener("chaosland:shot-draft", (event) => {
  const { from, kind, draftId, view } = event.detail;
  if (from !== "chat" || shot.draftId !== draftId || !shotStillOwns(shotContext())) return;
  if (kind === "view") renderShotView(view);
  else resetShotWorkspace();
});

function bindShotEvents() {
  el("shot-start-btn").addEventListener("click", () => void startShotDraft());
  el("shot-sample-btn").addEventListener("click", async () => {
    const btn = el("shot-sample-btn");
    const ctx = shotContext();
    if (!shotStillOwns(ctx)) return;
    const first = await runAction(
      btn,
      () => api.screenshot.addSample({ ...ctx.guard, draftId: ctx.draftId, page: 1 }),
      "正在载入…",
    );
    if (!first || !shotStillOwns(ctx)) return;
    renderShotView(first);
    const second = await runAction(
      btn,
      () => api.screenshot.addSample({ ...ctx.guard, draftId: ctx.draftId, page: 2 }),
      "正在载入…",
    );
    if (second && shotStillOwns(ctx)) renderShotView(second);
  });
  el("shot-pick-btn").addEventListener("click", async () => {
    const ctx = shotContext();
    if (!shotStillOwns(ctx)) return;
    const picked = await runAction(el("shot-pick-btn"), () => api.screenshot.pickFiles({ ...ctx.guard }));
    if (!shotStillOwns(ctx)) return;
    if (picked && picked.files.length > 0) await addShotFiles(picked.files, ctx);
  });
  const zone = el("shot-dropzone");
  zone.addEventListener("dragover", (event) => {
    event.preventDefault();
    zone.classList.add("is-dragging");
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("is-dragging"));
  zone.addEventListener("drop", async (event) => {
    event.preventDefault();
    zone.classList.remove("is-dragging");
    const ctx = shotContext();
    if (!shotStillOwns(ctx)) return;
    await importShotPictures(Array.from(event.dataTransfer?.files ?? []), ctx);
  });
  el("shot-manual-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    const data = Object.fromEntries(new FormData(form).entries());
    const ctx = shotContext();
    if (!shotStillOwns(ctx)) {
      form.reset();
      return;
    }
    const view = await runAction(form.querySelector("button[type=submit]"), () =>
      api.screenshot.addManual({
        ...ctx.guard,
        draftId: ctx.draftId,
        ...(data.imageId ? { imageId: String(data.imageId) } : {}),
        name: String(data.name ?? ""),
        code: String(data.code ?? ""),
        market: String(data.market ?? "HK"),
        qty: String(data.qty ?? ""),
        price: String(data.price ?? ""),
        marketValue: String(data.marketValue ?? ""),
        currency: String(data.currency ?? "HKD"),
      }),
    );
    if (view && shotStillOwns(ctx)) {
      const keepImage = el("shot-manual-image").value;
      form.reset();
      renderShotView(view);
      // Keep typing rows for the same picture.
      if (keepImage && Array.from(el("shot-manual-image").options).some((o) => o.value === keepImage)) {
        el("shot-manual-image").value = keepImage;
      }
    }
  });
  el("shot-correction-preview-btn").addEventListener("click", async () => {
    const text = el("shot-correction-input").value.trim();
    const ctx = shotContext();
    if (!text || !shotStillOwns(ctx)) return;
    const preview = await runAction(el("shot-correction-preview-btn"), () =>
      api.screenshot.previewCorrection(shotParams({ text })),
    );
    if (!preview || !shotStillOwns(ctx)) return;
    const box = el("shot-correction-preview");
    if (preview.kind === "question") {
      shot.previewId = null;
      el("shot-correction-text").textContent = preview.message;
      el("shot-correction-apply-btn").hidden = true;
    } else {
      shot.previewId = preview.previewId;
      el("shot-correction-text").textContent =
        `第 ${preview.lineNo} 行「${preview.rowName}」的${preview.fieldLabel}：${preview.before} → ${preview.after}`;
      el("shot-correction-apply-btn").hidden = false;
    }
    box.hidden = false;
  });
  el("shot-correction-apply-btn").addEventListener("click", async () => {
    const ctx = shotContext();
    if (!shot.previewId || !shotStillOwns(ctx)) return;
    const previewId = shot.previewId;
    const view = await runAction(el("shot-correction-apply-btn"), () =>
      api.screenshot.applyCorrection(shotParams({ previewId })),
    );
    if (!shotStillOwns(ctx)) return;
    shot.previewId = null;
    setHidden("shot-correction-preview", true);
    if (view) {
      el("shot-correction-input").value = "";
      renderShotView(view);
    }
  });
  el("shot-correction-cancel-btn").addEventListener("click", () => {
    shot.previewId = null;
    setHidden("shot-correction-preview", true);
  });
  el("shot-discard-btn").addEventListener("click", async () => {
    const ctx = shotContext();
    if (!shotStillOwns(ctx)) return;
    const result = await runAction(el("shot-discard-btn"), () => api.screenshot.discard(shotParams()));
    if (!result || !shotStillOwns(ctx)) return;
    resetShotWorkspace();
    tellShotDraft("discarded", { draftId: ctx.draftId });
    showToast("已放弃，账本未变");
  });
  el("shot-commit-btn").addEventListener("click", async () => {
    const ctx = shotContext();
    if (!shotStillOwns(ctx)) return;
    const result = await runAction(el("shot-commit-btn"), () => api.screenshot.commit(shotParams()), "写入中…");
    if (!result || !shotStillOwns(ctx)) return;
    resetShotWorkspace();
    tellShotDraft("committed", { draftId: ctx.draftId, result });
    const box = el("shot-result");
    box.textContent = result.message;
    box.hidden = false;
    showToast("截图持仓已写入账本");
    state.selectedDate = null;
    void refreshPortfolio({ date: null });
  });
}

bindShotEvents();

document.addEventListener("chaosland:tab", (event) => {
  if (event.detail?.tab === "screenshot") void loadShotAccounts().catch((err) => showErrorBanner(extractFriendlyError(err)));
});
document.addEventListener("chaosland:mode-changed", () => {
  wipeShotDrafts();
  if (isTabActive("screenshot")) void loadShotAccounts().catch(() => {});
});
