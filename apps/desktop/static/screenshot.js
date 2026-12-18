// 截图导入 page. Every step goes to the sole writer process; nothing reaches the ledger until 「确认写入账本」.

const shot = {
  draftId: null,
  view: null,
  previewId: null,
  loadedMode: null,
};

async function loadShotAccounts() {
  const result = await api.screenshot.accounts();
  const select = el("shot-account-select");
  clear(select);
  const placeholder = create("option", "", "请选择手动账户");
  placeholder.value = "";
  select.appendChild(placeholder);
  for (const acc of result.accounts) {
    const opt = create("option", "", acc.manual ? acc.label : `${acc.label}（自动同步，不能截图补录）`);
    opt.value = String(acc.accountId);
    opt.disabled = !acc.manual;
    select.appendChild(opt);
  }
  el("shot-sample-btn").hidden = features.mode !== "demo";
  shot.loadedMode = features.mode;
}

function resetShotWorkspace() {
  shot.draftId = null;
  shot.view = null;
  shot.previewId = null;
  setHidden("shot-workspace", true);
  setHidden("shot-correction-preview", true);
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
      const view = await runAction(null, () =>
        api.screenshot.edit({
          draftId: shot.draftId,
          lineNo: row.lineNo,
          field: cell.field,
          expectedOldValue: cell.value,
          value: input.value.trim(),
        }),
      );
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
        const view = await runAction(btn, () =>
          api.screenshot.confirmInstrument({ draftId: shot.draftId, lineNo: row.lineNo, key: c.key }),
        );
        if (view) renderShotView(view);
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
    const view = await runAction(btn, () =>
      api.screenshot.confirmInstrument({ draftId: shot.draftId, lineNo: row.lineNo, code: input.value.trim() }),
    );
    if (view) renderShotView(view);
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
  for (const p of view.pages) pages.appendChild(create("li", p.unreadable ? "is-warning" : "", p.label));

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
      const btn = create("button", "secondary-btn small-btn", "我已核对，接受这条提醒");
      btn.type = "button";
      btn.addEventListener("click", async () => {
        const next = await runAction(btn, () => api.screenshot.acceptChecks({ draftId: shot.draftId, checkIds: [f.checkId] }));
        if (next) renderShotView(next);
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
      const btn = create(
        "button",
        "secondary-btn small-btn shot-confirm-row",
        waivable.length > 0 ? "核对无误，确认" : "确认这一行",
      );
      btn.type = "button";
      btn.disabled = row.hardErrors > 0 || !row.confirmedSymbol;
      btn.title = !row.confirmedSymbol ? "请先确认代码" : row.hardErrors > 0 ? "请先修正标红的问题" : "";
      btn.addEventListener("click", async () => {
        const next = await runAction(btn, () =>
          api.screenshot.confirmRow({ draftId: shot.draftId, lineNo: row.lineNo, acceptChecks: waivable }),
        );
        if (next) renderShotView(next);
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
    blockers.appendChild(create("li", "is-ok", "全部检查通过，可以写入账本。"));
  } else {
    for (const b of view.commitBlockers) blockers.appendChild(create("li", "", b));
  }
  el("shot-commit-btn").disabled = !view.canCommit;
}

async function startShotDraft() {
  const accountId = el("shot-account-select").value;
  const newLabel = el("shot-new-account").value.trim();
  const params = newLabel ? { newAccountLabel: newLabel } : accountId ? { accountId: Number(accountId) } : null;
  if (!params) {
    showErrorBanner("请选择已有的手动账户，或填写新账户名称。");
    return;
  }
  const view = await runAction(el("shot-start-btn"), () => api.screenshot.create(params), "正在准备…");
  if (view) {
    el("shot-new-account").value = "";
    setHidden("shot-result", true);
    renderShotView(view);
    await loadShotAccounts().catch(() => {});
  }
}

async function addShotFiles(tokens) {
  for (const t of tokens) {
    const view = await runAction(null, () => api.screenshot.addFile({ draftId: shot.draftId, fileToken: t.token }));
    if (view) renderShotView(view);
  }
}

function bindShotEvents() {
  el("shot-start-btn").addEventListener("click", () => void startShotDraft());
  el("shot-sample-btn").addEventListener("click", async () => {
    const btn = el("shot-sample-btn");
    const first = await runAction(btn, () => api.screenshot.addSample({ draftId: shot.draftId, page: 1 }), "正在载入…");
    if (!first) return;
    renderShotView(first);
    const second = await runAction(btn, () => api.screenshot.addSample({ draftId: shot.draftId, page: 2 }), "正在载入…");
    if (second) renderShotView(second);
  });
  el("shot-pick-btn").addEventListener("click", async () => {
    const picked = await runAction(el("shot-pick-btn"), () => api.screenshot.pickFiles());
    if (picked && picked.files.length > 0) await addShotFiles(picked.files);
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
    if (!shot.draftId) return;
    const tokens = [];
    for (const file of Array.from(event.dataTransfer?.files ?? [])) {
      const registered = await runAction(null, () => api.screenshot.registerDropped(file));
      if (registered) tokens.push(registered);
    }
    await addShotFiles(tokens);
  });
  el("shot-manual-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.target;
    const data = Object.fromEntries(new FormData(form).entries());
    const view = await runAction(form.querySelector("button[type=submit]"), () =>
      api.screenshot.addManual({
        draftId: shot.draftId,
        name: String(data.name ?? ""),
        code: String(data.code ?? ""),
        market: String(data.market ?? "HK"),
        qty: String(data.qty ?? ""),
        price: String(data.price ?? ""),
        marketValue: String(data.marketValue ?? ""),
        currency: String(data.currency ?? "HKD"),
      }),
    );
    if (view) {
      form.reset();
      renderShotView(view);
    }
  });
  el("shot-correction-preview-btn").addEventListener("click", async () => {
    const text = el("shot-correction-input").value.trim();
    if (!text || !shot.draftId) return;
    const preview = await runAction(el("shot-correction-preview-btn"), () =>
      api.screenshot.previewCorrection({ draftId: shot.draftId, text }),
    );
    if (!preview) return;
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
    if (!shot.previewId) return;
    const view = await runAction(el("shot-correction-apply-btn"), () =>
      api.screenshot.applyCorrection({ draftId: shot.draftId, previewId: shot.previewId }),
    );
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
    if (!shot.draftId) return;
    await runAction(el("shot-discard-btn"), () => api.screenshot.discard({ draftId: shot.draftId }));
    resetShotWorkspace();
    showToast("已放弃这次导入，账本没有任何变化");
  });
  el("shot-commit-btn").addEventListener("click", async () => {
    if (!shot.draftId) return;
    const result = await runAction(el("shot-commit-btn"), () => api.screenshot.commit({ draftId: shot.draftId }), "正在写入…");
    if (!result) return;
    resetShotWorkspace();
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
  resetShotWorkspace();
  setHidden("shot-result", true);
  if (isTabActive("screenshot")) void loadShotAccounts().catch(() => {});
});
