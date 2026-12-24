// This Mac: first-run guide on an empty formal ledger, and the "本机设置" card in Settings.
// Device settings only (never ledger data): every call sends a plain true / false, and every text is set as text.
(() => {
  const system = window.chaosland?.system;
  const sys = { status: null, loading: null, busy: false };

  const BADGE = {
    ready: "ok",
    installed: "offline",
    missing: "offline",
  };

  function setBadge(node, text, status) {
    node.textContent = text;
    node.dataset.status = status;
  }

  function diskBadgeStatus(state) {
    return state === "on" ? "ok" : state === "off" ? "degraded" : "offline";
  }

  function feedback(text) {
    const node = el("system-feedback");
    if (node) node.textContent = text;
  }

  async function loadStatus(refresh = false) {
    if (!system) return null;
    if (sys.loading && !refresh) return sys.loading;
    const run = system
      .getStatus(refresh)
      .then((status) => {
        sys.status = status;
        render();
        return status;
      })
      .catch((err) => {
        feedback(extractFriendlyError(err));
        return null;
      })
      .finally(() => {
        if (sys.loading === run) sys.loading = null;
      });
    sys.loading = run;
    return run;
  }

  function resolveAssistantBadge(item) {
    const live = Array.isArray(state.advisorProviders) ? state.advisorProviders.find((p) => p.provider === item.id) : null;
    if (live) {
      if (live.status === "logged_in") return { label: live.statusLabel || "已登录", tone: "ok" };
      if (live.status === "not_logged_in") return { label: live.statusLabel || "未登录", tone: "degraded" };
      if (live.status === "not_supported") return { label: live.statusLabel || "暂未开放", tone: "offline" };
      if (live.status === "probe_error") return { label: live.statusLabel || "检测失败", tone: "degraded" };
      return { label: live.statusLabel || "未安装", tone: "offline" };
    }
    return {
      label: item.label,
      tone: item.presence === "ready" ? "degraded" : (BADGE[item.presence] ?? "offline"),
    };
  }

  function renderSettingsCard(status) {
    const login = el("system-login-item");
    const note = el("system-login-note");
    login.checked = status.loginItem.enabled;
    login.setAttribute("aria-checked", String(login.checked));
    login.disabled = sys.busy || !status.loginItem.supported;
    note.textContent = status.loginItem.note ?? "";
    note.hidden = !status.loginItem.note;
    const dock = el("system-hide-dock");
    dock.checked = status.hideDockOnClose;
    dock.setAttribute("aria-checked", String(dock.checked));
    dock.disabled = sys.busy || !status.isMac;
    setBadge(el("system-disk"), status.diskEncryptionLabel, diskBadgeStatus(status.diskEncryption));
    const ai = el("system-ai");
    clear(ai);
    for (const item of status.assistants) {
      const resolved = resolveAssistantBadge(item);
      const badge = create("span", "health-badge", `${item.name} · ${resolved.label}`);
      badge.dataset.status = resolved.tone;
      ai.appendChild(badge);
    }
  }

  function guideWanted() {
    // Shown until the user turns it off (also while the status is still being read, so it never flickers in).
    const status = sys.status;
    return Boolean(
      !status?.onboardingDismissed && state.ledgerMode === "live" && !state.modeSwitching && state.overview?.isEmpty,
    );
  }

  function renderGuide() {
    const status = sys.status;
    const show = guideWanted();
    el("first-run-steps").hidden = !show;
    el("first-run-dismiss").hidden = !show;
    el("first-run-plain").hidden = show;
    if (!show || !status) return;
    const copilot = status.assistants.find((a) => a.id === "copilot");
    const copilotBadge = el("first-run-copilot");
    if (copilotBadge) {
      const resolved = copilot ? resolveAssistantBadge(copilot) : { label: "未检测到", tone: "offline" };
      setBadge(copilotBadge, resolved.label, resolved.tone);
    }
    const claude = status.assistants.find((a) => a.id === "claude");
    const claudeResolved = claude ? resolveAssistantBadge(claude) : { label: "未检测到", tone: "offline" };
    setBadge(el("first-run-claude"), claudeResolved.label, claudeResolved.tone);
    setBadge(
      el("first-run-disk"),
      status.diskEncryption === "on" ? "已开启" : status.diskEncryption === "off" ? "未开启" : "未知",
      diskBadgeStatus(status.diskEncryption),
    );
    el("first-run-disk-hint").hidden = status.diskEncryption !== "off";
  }

  function render() {
    if (sys.status) renderSettingsCard(sys.status);
    renderGuide();
  }

  /** Shown after a switch change: "已保存" only when the new value really took effect. */
  function toggleFeedback(id, wanted, result) {
    if (id !== "system-login-item") return "已保存";
    if (result && result.enabled === wanted && !result.note) return "已保存";
    return result?.note || "系统未允许";
  }

  async function toggle(id, call, apply) {
    if (!system || sys.busy) return;
    const input = el(id);
    const wanted = input.checked;
    sys.busy = true;
    feedback("");
    render();
    try {
      const result = await call(wanted);
      // The switch always shows what the system reports (a refused change snaps back on the next render).
      apply(result);
      feedback(toggleFeedback(id, wanted, result));
    } catch (err) {
      feedback(extractFriendlyError(err));
    } finally {
      sys.busy = false;
      render();
    }
  }

  async function setDismissed(dismissed) {
    if (!system) return;
    try {
      const prefs = await system.setOnboardingDismissed(dismissed);
      if (sys.status) sys.status = { ...sys.status, onboardingDismissed: prefs.onboardingDismissed };
      render();
    } catch (err) {
      showErrorBanner(extractFriendlyError(err));
    }
  }

  el("system-login-item").addEventListener(
    "change",
    () =>
      void toggle("system-login-item", system.setLoginItem, (loginItem) => {
        if (sys.status) sys.status = { ...sys.status, loginItem };
      }),
  );
  el("system-hide-dock").addEventListener(
    "change",
    () =>
      void toggle("system-hide-dock", system.setHideDockOnClose, (prefs) => {
        if (sys.status) sys.status = { ...sys.status, hideDockOnClose: prefs.hideDockOnClose };
      }),
  );
  el("system-refresh").addEventListener("click", () => {
    feedback("");
    void loadStatus(true);
    document.dispatchEvent(new Event("chaosland:providers-refresh"));
  });
  document.addEventListener("chaosland:providers", () => render());
  el("system-ai-manage").addEventListener("click", () => showAiServices());
  el("system-show-guide").addEventListener("click", async () => {
    await setDismissed(false);
    switchTab("portfolio");
  });
  el("first-run-dismiss").addEventListener("click", () => void setDismissed(true));
  for (const id of ["first-run-sources", "first-run-sources-plain"]) {
    el(id).addEventListener("click", () => {
      switchTab("sync");
      const form = el("sources-form");
      if (form?.hidden) el("sources-add-toggle")?.click();
    });
  }
  el("first-run-screenshot").addEventListener("click", () => switchTab("screenshot"));
  el("enter-demo-btn-plain").addEventListener("click", () => el("enter-demo-btn").click());

  document.addEventListener("chaosland:view", renderGuide);
  document.addEventListener("chaosland:tab", (event) => {
    if (event.detail?.tab === "settings") void loadStatus();
  });
  void loadStatus();
})();

// "版本与更新" card in Settings. New versions come only from this Mac; every call sends no argument at all.
(() => {
  const update = window.chaosland?.update;
  const ui = { state: null, busy: false, progress: null };

  const BADGE = {
    latest: "ok",
    done: "ok",
    available: "degraded",
    unsupported: "offline",
    error: "degraded",
    busy: "pending",
    restarting: "pending",
    idle: "pending",
  };

  const STAGE_LABEL = {
    connecting: "正在连接…",
    downloading: "正在下载安装包",
    verifying: "正在校验安装包",
    unpacking: "正在解压安装",
    preparing: "正在准备重启",
    restarting: "即将重启完成升级",
  };

  function feedback(text) {
    el("update-feedback").textContent = text;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "";
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    if (seconds < 60) return ["约", Math.ceil(seconds), "秒"].join(" ");
    const mins = Math.floor(seconds / 60);
    const secs = Math.ceil(seconds % 60);
    if (mins < 60) return secs > 0 ? ["约", mins, "分", secs, "秒"].join(" ") : ["约", mins, "分"].join(" ");
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return remMins > 0 ? ["约", hours, "小时", remMins, "分"].join(" ") : ["约", hours, "小时"].join(" ");
  }

  function renderProgress() {
    const box = el("update-progress");
    const p = ui.progress;
    if (!box) return;
    if (!p) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    el("update-progress-stage").textContent = STAGE_LABEL[p.stage] ?? "正在升级";
    const bar = el("update-progress-bar");
    const fill = el("update-progress-fill");
    const indeterminate = p.percent === null || p.stage === "connecting" || p.stage === "unpacking" || p.stage === "preparing";
    if (indeterminate) {
      bar.dataset.indeterminate = "true";
      bar.removeAttribute("aria-valuenow");
      fill.style.width = "";
      el("update-progress-percent").textContent = "";
    } else {
      const pct = Math.min(100, Math.max(0, Math.round(p.percent)));
      delete bar.dataset.indeterminate;
      bar.setAttribute("aria-valuenow", String(pct));
      fill.style.width = `${pct}%`;
      el("update-progress-percent").textContent = `${pct}%`;
    }
    if (p.stage === "downloading" && p.totalBytes > 0) {
      el("update-progress-bytes").textContent = `${formatBytes(p.transferredBytes)} / ${formatBytes(p.totalBytes)}`;
      if (p.bytesPerSecond && p.bytesPerSecond > 0) {
        const speed = `${formatBytes(p.bytesPerSecond)}/s`;
        const eta = p.etaSeconds ? formatEta(p.etaSeconds) : "";
        el("update-progress-eta").textContent = eta ? `${speed} · ${eta}` : speed;
      } else {
        el("update-progress-eta").textContent = "正在计算速度…";
      }
    } else if (p.stage === "verifying" || p.stage === "unpacking" || p.stage === "preparing") {
      el("update-progress-bytes").textContent = "请勿关闭应用";
      el("update-progress-eta").textContent = "";
    } else {
      el("update-progress-bytes").textContent = "";
      el("update-progress-eta").textContent = "";
    }
  }

  function render() {
    const s = ui.state;
    if (!s) return;
    el("update-version").textContent = `v${s.currentVersion}`;
    const status = el("update-status");
    status.textContent = s.label || "—";
    status.dataset.status = BADGE[s.status] ?? "offline";
    const note = el("update-note");
    note.textContent = s.note || "";
    note.hidden = !s.note;
    const waiting = ui.busy || s.status === "busy" || s.status === "restarting";
    const install = el("update-install");
    install.hidden = !(s.status === "available" && s.canInstall);
    install.disabled = waiting;
    el("update-pick").disabled = waiting || !s.canInstall;
    el("update-check").disabled = waiting;
    renderProgress();
  }

  async function call(fn, busyText, initialProgress = null) {
    if (!update || ui.busy) return;
    ui.busy = true;
    ui.progress = initialProgress;
    feedback(busyText);
    render();
    try {
      ui.state = await fn();
      if (ui.state?.progress) ui.progress = ui.state.progress;
      else if (ui.state?.status !== "restarting") ui.progress = null;
      feedback("");
    } catch (err) {
      ui.progress = null;
      feedback(extractFriendlyError(err));
    } finally {
      ui.busy = false;
      render();
    }
  }

  if (update?.onProgress) {
    update.onProgress((progress) => {
      ui.progress = progress;
      if (progress) feedback("");
      renderProgress();
    });
  }

  el("update-check").addEventListener("click", () => void call(() => update.check(), "正在检查"));
  el("update-install").addEventListener(
    "click",
    () =>
      void call(() => update.installFeed(), "", {
        stage: "connecting",
        transferredBytes: 0,
        totalBytes: 0,
        percent: null,
        bytesPerSecond: null,
        etaSeconds: null,
      }),
  );
  el("update-pick").addEventListener("click", () => void call(() => update.pickAndInstall(), ""));

  document.addEventListener("chaosland:tab", (event) => {
    if (event.detail?.tab === "settings" && !ui.busy) void call(() => update.check(), "");
  });
  document.addEventListener("chaosland:proxy-saved", () => {
    if (ui.state?.status === "error" && !ui.busy) void call(() => update.check(), "");
  });
  if (update) {
    update
      .getState()
      .then((state) => {
        ui.state = state;
        if (state?.progress) ui.progress = state.progress;
        render();
      })
      .catch((err) => feedback(extractFriendlyError(err)));
  }
})();
