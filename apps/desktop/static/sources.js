// 数据来源 management (inside the 同步 page). Credentials are typed here once, sent to the writer process, and never
// shown again: the list only says where they are kept.

const sources = {
  kinds: [],
  /** `{ expectedMode, modeEpoch }` captured when the add form was opened; the form only ever saves to that ledger. */
  formGuard: null,
};

function setSourceToggleOpen(open) {
  const btn = el("sources-add-toggle");
  if (!btn) return;
  btn.textContent = open ? "收起" : "添加来源";
  btn.setAttribute("aria-expanded", open ? "true" : "false");
}

/** Empties and closes the add form (typed names and credentials never survive a ledger switch). */
function wipeSourceForm() {
  sources.formGuard = null;
  const form = el("sources-form");
  if (form) {
    form.reset();
    form.hidden = true;
  }
  setSourceToggleOpen(false);
  for (const input of document.querySelectorAll("#sources-fields input")) input.value = "";
  const name = el("sources-name");
  if (name) name.value = "";
  if (el("sources-feedback")) setSourceFeedback("");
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

/** Short result right beside the 检查并保存 button. */
function setSourceFeedback(text, failed = false) {
  const feedback = el("sources-feedback");
  feedback.textContent = text;
  feedback.className = failed ? "save-feedback danger-text" : "save-feedback";
}

/** Shows the result box for one check: what happened first, then why and what to do. Always brought into view. */
function showCheckResult(message, details, { failed, saved }) {
  const box = el("sources-probe");
  clear(box);
  box.className = failed ? "card probe-card source-card tone-error is-dangerous" : "card probe-card";
  box.appendChild(create("strong", failed ? "danger-text" : "", message));
  for (const line of details) box.appendChild(create("p", failed ? "" : "hint-text", line));
  box.dataset.saved = saved ? "true" : "false";
  box.dataset.failed = failed ? "true" : "false";
  box.setAttribute("role", failed ? "alert" : "status");
  box.hidden = false;
  box.scrollIntoView?.({ block: "nearest" });
}

function hideCheckResult() {
  clear(el("sources-probe"));
  setHidden("sources-probe", true);
  setHidden("sources-warning", true);
}

function formatFriendlySourceText(text) {
  if (!text) return "";
  return String(text)
    .replace(/富途牛牛\s*\/\s*moomoo\s*OpenD\s*/gi, "本机富途牛牛或 moomoo 行情程序")
    .replace(/\s*OpenD\s*/g, "本机行情程序")
    .replace(/\s*127\.0\.0\.1:(\d+)/g, "本机端口 $1")
    .trim();
}

function renderProbe(probe, message, saved) {
  const failed = !probe.ok || probe.dangerous;
  const cleanMessage = formatFriendlySourceText(message);
  const cleanReason = formatFriendlySourceText(probe.reason);
  const cleanRemediation = formatFriendlySourceText(probe.remediation);
  const details = [];
  if (probe.ok) details.push(`可读取：${probe.capabilitiesLabel} · 权限检查：${probe.permissionLabel}`);
  if (cleanReason && !cleanMessage.includes(cleanReason)) details.push(`原因：${cleanReason}`);
  if (cleanRemediation) details.push(`怎么解决：${cleanRemediation}`);
  const warn = el("sources-warning");
  clear(warn);
  // Without a connection nothing is known about permissions: that reminder would only hide the real reason.
  if (probe.warnings.length > 0 && (probe.ok || probe.dangerous)) {
    for (const w of probe.warnings) warn.appendChild(create("p", "", formatFriendlySourceText(w)));
    warn.hidden = false;
    warn.classList.toggle("is-danger", probe.dangerous);
  } else {
    warn.hidden = true;
  }
  showCheckResult(cleanMessage, details, { failed, saved });
}

/**
 * Runs one connection check. When the request itself breaks (no result at all), the reason is shown in the result box
 * as well, not only in the banner at the top of the window. Resolves to the result, or undefined.
 */
async function runSourceCheck(button, check, onBroken) {
  const epoch = currentEpoch();
  let broken = null;
  hideCheckResult();
  const result = await runAction(
    button,
    async () => {
      try {
        return await check();
      } catch (err) {
        broken = err;
        throw err;
      }
    },
    "正在检查连接…",
  );
  if (broken !== null && stillCurrent(epoch)) {
    const reason = extractFriendlyError(broken);
    onBroken?.(reason);
    showCheckResult(reason, ["怎么解决：请确认对应的程序或服务可以正常使用，核对填写内容后再试一次"], {
      failed: true,
      saved: false,
    });
  }
  return result;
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
    list.appendChild(create("div", "card empty-state", result.isDemo ? "演示账本没有来源" : "还没有来源"));
  }
  for (const s of result.sources) {
    const card = create("article", `card source-card tone-${s.statusTone}`);
    card.dataset.sourceId = String(s.id);
    const head = create("div", "source-head");
    head.appendChild(create("strong", "", s.name));
    if (s.kindLabel && s.kindLabel !== s.name) {
      head.appendChild(create("span", "hint-text", s.kindLabel));
    }
    card.appendChild(head);
    card.appendChild(create("p", "", `可读取：${s.capabilitiesLabel}`));
    card.appendChild(
      create("p", "", `状态：${formatFriendlySourceText(s.statusLabel)}${s.lastCheckTime ? `（${s.lastCheckTime}）` : ""}`),
    );
    card.appendChild(create("p", "hint-text", `${s.secretLabel} · ${s.permissionLabel}`));
    if (s.dangerWarning) {
      // A re-check found trading or withdrawal permission: the source is turned off and never synced.
      const danger = create("p", "source-danger", formatFriendlySourceText(s.dangerWarning));
      danger.setAttribute("role", "alert");
      card.appendChild(danger);
      card.classList.add("is-dangerous");
    }
    const actions = create("div", "form-actions");
    const test = create("button", "secondary-btn small-btn", "检查连接");
    test.type = "button";
    test.addEventListener("click", async () => {
      const r = await runSourceCheck(test, () => api.sources.test({ id: s.id, ...rendered }));
      if (!r) return;
      renderSources(r.sources);
      renderProbe(r.probe, r.message || (r.probe.ok ? "连接正常" : "连接失败"), false);
    });
    const remove = create("button", "secondary-btn small-btn danger-text", "删除");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      const r = await runAction(remove, () => api.sources.remove({ id: s.id, ...rendered }));
      if (!r) return;
      showToast("已删除来源和密钥");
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
    setSourceToggleOpen(true);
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
    let parsedPort;
    if (portInput) {
      const rawPort = portInput.value.trim();
      if (!/^\d+$/.test(rawPort)) {
        setSourceFeedback("端口不正确：请填写 1 到 65535 之间的数字", true);
        return;
      }
      parsedPort = Number(rawPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setSourceFeedback("端口不正确：请填写 1 到 65535 之间的数字", true);
        return;
      }
    }
    const params = {
      ...guard,
      kind: el("sources-kind").value,
      name: el("sources-name").value.trim(),
      credentials,
      ...(hostInput ? { host: hostInput.value.trim() } : {}),
      ...(portInput ? { port: parsedPort } : {}),
    };
    setSourceFeedback("");
    const r = await runSourceCheck(
      el("sources-save-btn"),
      () => api.sources.add(params),
      (reason) => setSourceFeedback(reason, true),
    );
    // Never keep typed credentials around in the page.
    for (const input of document.querySelectorAll("#sources-fields input[data-credential]")) input.value = "";
    if (!r) return;
    renderSources(r.sources);
    if (r.saved) {
      el("sources-name").value = "";
      el("sources-form").hidden = true;
      setSourceToggleOpen(false);
      showToast(r.message);
      setSourceFeedback(r.message, false);
    } else {
      // Short pointer beside the button; full reason and remediation live in #sources-probe without word-for-word duplication.
      setSourceFeedback("未保存，请看下方详情", true);
    }
    renderProbe(r.probe, r.message, r.saved);
  });
}

bindSourceEvents();

document.addEventListener("chaosland:tab", (event) => {
  if (event.detail?.tab === "sync") void loadSources().catch((err) => showErrorBanner(extractFriendlyError(err)));
});
document.addEventListener("chaosland:mode-changed", () => {
  // Nothing from the previous ledger stays on screen.
  clear(el("sources-list"));
  hideCheckResult();
  setSourceFeedback("");
  if (isTabActive("sync")) void loadSources().catch(() => {});
});
