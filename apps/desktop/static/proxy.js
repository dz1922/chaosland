// "网络代理" card in Settings (Telegram-style: follow system / HTTP / SOCKS5 / direct, with live connection test).
(() => {
  const proxyApi = window.chaosland?.proxy;
  const form = el("proxy-card");
  if (!form) return;

  const ui = {
    saved: null,
    mode: "system",
    clearPassword: false,
    busy: false,
  };

  const MODE_BADGE = {
    system: { label: "跟随系统", status: "ok" },
    http: { label: "HTTP", status: "ok" },
    socks5: { label: "SOCKS5", status: "ok" },
    direct: { label: "直接连接", status: "offline" },
  };

  function setFeedback(text, tone = "") {
    const node = el("proxy-feedback");
    if (!node) return;
    node.textContent = text;
    if (tone) node.dataset.tone = tone;
    else delete node.dataset.tone;
  }

  function updateModeNote() {
    const note = el("proxy-mode-note");
    if (!note) return;
    if (ui.mode === "system") {
      const detected = ui.saved?.detectedSystemProxy;
      note.textContent = detected
        ? `已检测到系统代理：${detected.protocol === "socks5" ? "SOCKS5" : "HTTP"} ${detected.host}:${detected.port}`
        : "当前未检测到系统代理，将直接连接";
      return;
    }
    if (ui.mode === "direct") {
      note.textContent = "忽略系统代理设置，所有外部请求直接连接";
      return;
    }
    note.textContent =
      ui.mode === "socks5" ? "常见本地 SOCKS5 端口如 1080、7890、7891、10808" : "常见本地 HTTP 端口如 7890、8080、10809";
  }

  function render() {
    const badge = el("proxy-status-badge");
    const savedMode = ui.saved?.mode ?? "system";
    const meta = MODE_BADGE[savedMode] ?? MODE_BADGE.system;
    badge.textContent = meta.label;
    badge.dataset.status = meta.status;

    for (const btn of form.querySelectorAll("[data-proxy-mode]")) {
      const active = btn.dataset.proxyMode === ui.mode;
      btn.setAttribute("aria-pressed", String(active));
      btn.disabled = ui.busy;
    }

    const custom = ui.mode === "http" || ui.mode === "socks5";
    el("proxy-custom-fields").hidden = !custom;
    el("proxy-port").placeholder = ui.mode === "socks5" ? "1080" : "7890";

    const hasSavedPassword = Boolean(ui.saved?.hasPassword) && !ui.clearPassword;
    el("proxy-password").placeholder = hasSavedPassword ? "已保存，留空则保持不变" : "无需认证请留空";
    el("proxy-clear-password").hidden = !hasSavedPassword;

    el("proxy-host").disabled = ui.busy;
    el("proxy-port").disabled = ui.busy;
    el("proxy-username").disabled = ui.busy;
    el("proxy-password").disabled = ui.busy;
    el("proxy-clear-password").disabled = ui.busy;
    el("proxy-save-btn").disabled = ui.busy;
    el("proxy-test-btn").disabled = ui.busy;
    updateModeNote();
  }

  function applySavedState(state) {
    ui.saved = state;
    ui.mode = state.mode || "system";
    ui.clearPassword = false;
    el("proxy-host").value = state.host || "";
    el("proxy-port").value = state.port ? String(state.port) : "";
    el("proxy-username").value = state.username || "";
    el("proxy-password").value = "";
    render();
  }

  function collectDraft() {
    const rawPort = el("proxy-port").value.trim();
    const port = rawPort ? Number(rawPort) : null;
    const passwordInput = el("proxy-password").value;
    const draft = {
      mode: ui.mode,
      host: el("proxy-host").value.trim(),
      port: Number.isFinite(port) ? port : null,
      username: el("proxy-username").value.trim(),
    };
    if (ui.clearPassword) {
      draft.clearPassword = true;
    } else if (passwordInput !== "") {
      draft.password = passwordInput;
    }
    return draft;
  }

  async function load(refresh = false) {
    if (!proxyApi) return;
    try {
      const state = await proxyApi.get(refresh);
      applySavedState(state);
    } catch (err) {
      setFeedback(extractFriendlyError(err), "error");
    }
  }

  for (const btn of form.querySelectorAll("[data-proxy-mode]")) {
    btn.addEventListener("click", () => {
      if (ui.busy) return;
      ui.mode = btn.dataset.proxyMode || "system";
      setFeedback("");
      render();
    });
  }

  el("proxy-clear-password").addEventListener("click", () => {
    if (ui.busy) return;
    ui.clearPassword = true;
    el("proxy-password").value = "";
    setFeedback("将在点击保存后清除已存密码");
    render();
  });

  el("proxy-password").addEventListener("input", () => {
    if (el("proxy-password").value !== "") ui.clearPassword = false;
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!proxyApi || ui.busy) return;
    ui.busy = true;
    setFeedback("正在保存…");
    render();
    try {
      const next = await proxyApi.save(collectDraft());
      applySavedState(next);
      setFeedback("已保存并立即生效", "ok");
      document.dispatchEvent(new Event("chaosland:proxy-saved"));
    } catch (err) {
      setFeedback(extractFriendlyError(err), "error");
    } finally {
      ui.busy = false;
      render();
    }
  });

  el("proxy-test-btn").addEventListener("click", async () => {
    if (!proxyApi || ui.busy) return;
    ui.busy = true;
    setFeedback("正在测试连接…");
    render();
    try {
      const result = await proxyApi.test(collectDraft());
      setFeedback(result.message, result.ok ? "ok" : "error");
    } catch (err) {
      setFeedback(extractFriendlyError(err), "error");
    } finally {
      ui.busy = false;
      render();
    }
  });

  document.addEventListener("chaosland:tab", (event) => {
    if (event.detail?.tab === "settings" && !ui.busy) void load(true);
  });
  void load(false);
})();
