// 数据来源 management (inside the 同步 page). Credentials are typed here once, sent to the writer process, and never
// shown again: the list only says where they are kept.

const sources = {
  kinds: [],
  /** `{ expectedMode, modeEpoch }` captured when the add form was opened; the form only ever saves to that ledger. */
  formGuard: null,
};

/** Empties and closes the add form (typed names and credentials never survive a ledger switch). */
function wipeSourceForm() {
  sources.formGuard = null;
  const form = el("sources-form");
  if (form) {
    form.reset();
    form.hidden = true;
  }
  for (const input of document.querySelectorAll("#sources-fields input")) input.value = "";
  const name = el("sources-name");
  if (name) name.value = "";
  const feedback = el("sources-feedback");
  if (feedback) feedback.textContent = "";
  if (sources.kinds.length > 0) renderKindFields();
}

registerDraftWiper(wipeSourceForm);

function renderKindFields() {
  const kind = sources.kinds.find((k) => k.kind === el("sources-kind").value);
  const box = el("sources-fields");
  clear(box);
  if (!kind) return;
  el("sources-kind-desc").textContent = kind.description;
  if (kind.needsHost) {
    const host = create("label", "control-field");
    host.appendChild(create("span", "control-label", "本机地址"));
    const hostInput = create("input", "form-control");
    hostInput.name = "host";
    hostInput.value = "127.0.0.1";
    hostInput.maxLength = 64;
    host.appendChild(hostInput);
    const port = create("label", "control-field");
    port.appendChild(create("span", "control-label", "端口"));
    const portInput = create("input", "form-control");
    portInput.name = "port";
    portInput.value = "11111";
    portInput.inputMode = "numeric";
    port.appendChild(portInput);
    box.append(host, port);
  }
  for (const field of kind.fields) {
    const label = create("label", "control-field");
    label.appendChild(create("span", "control-label", field.label));
    const input = create("input", "form-control");
    input.type = "password";
    input.autocomplete = "off";
    input.dataset.credential = field.key;
    input.maxLength = 512;
    input.required = !field.optional;
    label.appendChild(input);
    box.appendChild(label);
  }
}

function renderProbe(probe, message, saved) {
  const box = el("sources-probe");
  clear(box);
  box.appendChild(create("strong", "", message));
  box.appendChild(create("p", "", `可读取：${probe.capabilitiesLabel} · 权限检查：${probe.permissionLabel}`));
  if (probe.reason) box.appendChild(create("p", "hint-text", probe.reason));
  if (probe.remediation) box.appendChild(create("p", "hint-text", probe.remediation));
  const warn = el("sources-warning");
  clear(warn);
  if (probe.warnings.length > 0) {
    for (const w of probe.warnings) warn.appendChild(create("p", "", w));
    warn.hidden = false;
    warn.classList.toggle("is-danger", probe.dangerous);
  } else {
    warn.hidden = true;
  }
  box.dataset.saved = saved ? "true" : "false";
  box.hidden = false;
}

function renderSources(result) {
  // Each card's 检查 / 删除 buttons stay bound to the ledger this list was loaded from (P1-1).
  const rendered = renderedModeGuard();
  sources.kinds = result.kinds;
  el("sources-readonly-note").textContent = result.readOnlyNotice;
  const kindSelect = el("sources-kind");
  if (kindSelect.options.length === 0) {
    for (const k of result.kinds) {
      const opt = create("option", "", k.label);
      opt.value = k.kind;
      kindSelect.appendChild(opt);
    }
    renderKindFields();
  }
  const list = el("sources-list");
  clear(list);
  if (result.sources.length === 0) {
    list.appendChild(
      create(
        "div",
        "card empty-state",
        result.isDemo ? "演示账本里还没有数据来源。" : "还没有添加数据来源。点击「添加数据来源」开始。",
      ),
    );
  }
  for (const s of result.sources) {
    const card = create("article", `card source-card tone-${s.statusTone}`);
    card.dataset.sourceId = String(s.id);
    const head = create("div", "source-head");
    head.appendChild(create("strong", "", s.name));
    head.appendChild(create("span", "hint-text", s.kindLabel));
    card.appendChild(head);
    card.appendChild(create("p", "", `可读取：${s.capabilitiesLabel}`));
    card.appendChild(create("p", "", `状态：${s.statusLabel}${s.lastCheckTime ? `（${s.lastCheckTime}）` : ""}`));
    card.appendChild(create("p", "hint-text", `${s.secretLabel} · ${s.permissionLabel}`));
    if (s.dangerWarning) {
      // A re-check found trading or withdrawal permission: the source is turned off and never synced.
      const danger = create("p", "source-danger", s.dangerWarning);
      danger.setAttribute("role", "alert");
      card.appendChild(danger);
      card.classList.add("is-dangerous");
    }
    const actions = create("div", "form-actions");
    const test = create("button", "secondary-btn small-btn", "检查连接");
    test.type = "button";
    test.addEventListener("click", async () => {
      const r = await runAction(test, () => api.sources.test({ id: s.id, ...rendered }), "正在检查…");
      if (!r) return;
      renderProbe(r.probe, r.message || (r.probe.ok ? "连接正常" : "连接没有成功"), false);
      renderSources(r.sources);
    });
    const remove = create("button", "secondary-btn small-btn danger-text", "删除");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      const r = await runAction(remove, () => api.sources.remove({ id: s.id, ...rendered }));
      if (!r) return;
      showToast("已删除这个数据来源，保存的凭证也已一并删除");
      renderSources(r);
    });
    actions.append(test, remove);
    card.appendChild(actions);
    list.appendChild(card);
  }
}

async function loadSources() {
  const epoch = currentEpoch();
  const result = await api.sources.list();
  if (stillCurrent(epoch)) renderSources(result);
}

function bindSourceEvents() {
  el("sources-add-toggle").addEventListener("click", () => {
    const form = el("sources-form");
    if (!form.hidden) {
      wipeSourceForm();
      return;
    }
    const guard = captureFormGuard();
    if (!guard) {
      showErrorBanner("账本模式刚刚切换，请刷新后再操作");
      return;
    }
    // The form belongs to the ledger shown now; it is wiped and closed if the ledger is switched.
    sources.formGuard = guard;
    form.dataset.modeEpoch = String(guard.modeEpoch);
    form.hidden = false;
  });
  el("sources-kind").addEventListener("change", renderKindFields);
  el("sources-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const credentials = {};
    for (const input of document.querySelectorAll("#sources-fields input[data-credential]")) {
      if (input.value.trim()) credentials[input.dataset.credential] = input.value.trim();
    }
    const hostInput = document.querySelector("#sources-fields input[name=host]");
    const portInput = document.querySelector("#sources-fields input[name=port]");
    const guard = sources.formGuard;
    if (!formGuardCurrent(guard)) {
      // Opened for another ledger (or never opened properly): never sent anywhere.
      wipeSourceForm();
      showErrorBanner("账本模式刚刚切换，请刷新后再操作");
      return;
    }
    const params = {
      ...guard,
      kind: el("sources-kind").value,
      name: el("sources-name").value.trim(),
      credentials,
      ...(hostInput ? { host: hostInput.value.trim() } : {}),
      ...(portInput ? { port: Number(portInput.value) } : {}),
    };
    const r = await runAction(el("sources-save-btn"), () => api.sources.add(params), "正在检查连接与权限…");
    // Never keep typed credentials around in the page.
    for (const input of document.querySelectorAll("#sources-fields input[data-credential]")) input.value = "";
    if (!r) return;
    el("sources-feedback").textContent = r.message;
    renderProbe(r.probe, r.message, r.saved);
    renderSources(r.sources);
    if (r.saved) {
      el("sources-name").value = "";
      el("sources-form").hidden = true;
      showToast(r.message);
    }
  });
}

bindSourceEvents();

document.addEventListener("chaosland:tab", (event) => {
  if (event.detail?.tab === "sync") void loadSources().catch((err) => showErrorBanner(extractFriendlyError(err)));
});
document.addEventListener("chaosland:mode-changed", () => {
  // Nothing from the previous ledger stays on screen.
  clear(el("sources-list"));
  clear(el("sources-probe"));
  el("sources-feedback").textContent = "";
  setHidden("sources-probe", true);
  setHidden("sources-warning", true);
  if (isTabActive("sync")) void loadSources().catch(() => {});
});
