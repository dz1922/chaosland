// "AI 服务" card in Settings, and the small picker next to the chat's send button. Both show the same state from main:
// the saved settings plus what the last check found. Nothing here asks for or shows a key, a password or sign-in data.
const AI_EFFORT_CHOICES = [
  ["default", "默认"],
  ["low", "轻度"],
  ["medium", "标准"],
  ["high", "深度"],
];
const AI_CUSTOM_MODEL = "__custom__";

/** A row of four buttons for the thinking effort. */
function aiEffortButtons(current, disabled, onPick, idPrefix) {
  const group = create("fieldset", "segmented-control ai-efforts");
  group.setAttribute("aria-label", "思考深度");
  for (const [value, label] of AI_EFFORT_CHOICES) {
    const btn = create("button", "seg-btn", label);
    btn.type = "button";
    btn.id = `${idPrefix}-effort-${value}`;
    btn.dataset.effort = value;
    btn.disabled = disabled;
    btn.setAttribute("aria-pressed", String(value === current));
    btn.addEventListener("click", () => onPick(value));
    group.append(btn);
  }
  return group;
}

function aiOption(value, label) {
  const option = create("option", "", label);
  option.value = value;
  return option;
}

/** Rebuilds `box` with `fill`, keeping the keyboard where it was. */
function aiRebuild(box, fill) {
  const focused = box.contains(document.activeElement) ? document.activeElement.id : "";
  clear(box);
  fill(box);
  if (focused) document.getElementById(focused)?.focus();
}

const aiServices = {
  api: window.chaosland?.aiProviders,
  /** The latest state from main, or null before the first answer. */
  state: null,
  busy: false,
};

/** Opens Settings right at the 「AI 服务」 card. */
function showAiServices() {
  switchTab("settings");
  const card = el("ai-providers-card");
  card.scrollIntoView({ block: "start", behavior: "smooth" });
  card.focus({ preventScroll: true });
}

(() => {
  const ui = {
    /** Half-typed values, kept while the card is drawn again. */
    paths: new Map(),
    models: new Map(),
    open: new Set(),
  };
  const list = el("ai-providers-list");

  function setFeedback(text, tone = "") {
    const node = el("ai-providers-feedback");
    node.textContent = text;
    if (tone) node.dataset.tone = tone;
    else delete node.dataset.tone;
  }

  function adopt(next) {
    aiServices.state = next;
    render();
    document.dispatchEvent(new Event("chaosland:ai-state"));
  }

  /** One request at a time; every control waits for it. */
  async function call(words, request, done) {
    if (!aiServices.api || aiServices.busy) return false;
    aiServices.busy = true;
    setFeedback(words);
    render();
    try {
      adopt(await request());
      setFeedback(done, "ok");
      return true;
    } catch (err) {
      setFeedback(extractFriendlyError(err), "error");
      return false;
    } finally {
      aiServices.busy = false;
      render();
    }
  }

  async function load() {
    if (!aiServices.api || aiServices.busy) return;
    try {
      const next = await aiServices.api.get();
      if (!aiServices.busy) adopt(next);
    } catch (err) {
      setFeedback(extractFriendlyError(err), "error");
    }
  }

  /** Saves the settings with one change. The card always shows what main saved, so a refused change snaps back. */
  async function save(change) {
    if (!aiServices.state) return false;
    const config = structuredClone(aiServices.state.config);
    change(config);
    const saved = await call("正在保存…", () => aiServices.api.save(config), "已保存，立即生效");
    if (saved) document.dispatchEvent(new Event("chaosland:ai-saved"));
    return saved;
  }

  async function check(provider) {
    const request = provider ? { provider, refresh: true } : { refresh: true };
    const checked = await call("正在检测…", () => aiServices.api.probe(request), "检测完成");
    if (checked) document.dispatchEvent(new Event("chaosland:ai-saved"));
  }

  function modelField(card, settings) {
    const id = card.provider;
    const field = create("div", "ai-service-field");
    const label = create("label", "control-label", "默认模型");
    label.htmlFor = `ai-${id}-model`;
    const select = create("select", "form-control");
    select.id = `ai-${id}-model`;
    for (const item of aiServices.state.catalog[id]) select.append(aiOption(item.value, item.label));
    select.append(aiOption(AI_CUSTOM_MODEL, "输入其他模型…"));
    const typing = ui.models.has(id);
    select.value = typing ? AI_CUSTOM_MODEL : settings.model;
    select.disabled = aiServices.busy;
    select.addEventListener("change", () => {
      if (select.value === AI_CUSTOM_MODEL) {
        ui.models.set(id, "");
        render();
        el(`ai-${id}-model-name`).focus();
        return;
      }
      ui.models.delete(id);
      const model = select.value;
      void save((config) => {
        config.providers[id].model = model;
      });
    });
    field.append(label, select);
    if (typing) {
      const row = create("div", "ai-service-custom");
      const name = create("input", "form-control");
      name.id = `ai-${id}-model-name`;
      name.maxLength = 80;
      name.value = ui.models.get(id);
      name.placeholder = "模型名称";
      name.spellcheck = false;
      name.autocomplete = "off";
      name.disabled = aiServices.busy;
      name.setAttribute("aria-label", `${card.name} 的模型名称`);
      const use = async () => {
        const model = name.value.trim();
        const saved = await save((config) => {
          config.providers[id].model = model;
        });
        if (saved) {
          ui.models.delete(id);
          render();
        }
      };
      name.addEventListener("input", () => ui.models.set(id, name.value));
      name.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing) void use();
      });
      const apply = create("button", "secondary-btn", "使用");
      apply.type = "button";
      apply.id = `ai-${id}-model-use`;
      apply.disabled = aiServices.busy;
      apply.addEventListener("click", () => void use());
      row.append(name, apply);
      field.append(row);
    }
    return field;
  }

  function effortField(card, settings) {
    const field = create("div", "ai-service-field");
    const pick = (effort) =>
      void save((config) => {
        config.providers[card.provider].effort = effort;
      });
    field.append(
      create("span", "control-label", "思考深度"),
      aiEffortButtons(settings.effort, aiServices.busy, pick, `ai-${card.provider}`),
    );
    return field;
  }

  function placeField(card, settings) {
    const id = card.provider;
    const details = create("details");
    details.open = ui.open.has(id);
    details.addEventListener("toggle", () => {
      if (details.open) ui.open.add(id);
      else ui.open.delete(id);
    });
    const summary = create("summary", "", "高级：自定义程序位置");
    summary.id = `ai-${id}-advanced`;
    const found = card.path ? `当前使用：${card.path}${card.version ? `（版本 ${card.version}）` : ""}` : "当前没有找到程序";
    const row = create("div", "ai-service-custom");
    const input = create("input", "form-control");
    input.id = `ai-${id}-path`;
    input.maxLength = 512;
    input.value = ui.paths.get(id) ?? settings.binaryPath;
    input.placeholder = "留空则自动查找";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.disabled = aiServices.busy;
    input.setAttribute("aria-label", `${card.name} 的程序位置`);
    input.addEventListener("input", () => ui.paths.set(id, input.value));
    const store = async (path) => {
      const saved = await save((config) => {
        config.providers[id].binaryPath = path;
      });
      if (saved) {
        ui.paths.delete(id);
        render();
      }
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) void store(input.value.trim());
    });
    const apply = create("button", "secondary-btn", "保存位置");
    apply.type = "button";
    apply.id = `ai-${id}-path-save`;
    apply.disabled = aiServices.busy;
    apply.addEventListener("click", () => void store(input.value.trim()));
    const reset = create("button", "secondary-btn", "清空");
    reset.type = "button";
    reset.id = `ai-${id}-path-clear`;
    reset.disabled = aiServices.busy || (settings.binaryPath === "" && !ui.paths.get(id));
    reset.addEventListener("click", () => void store(""));
    row.append(input, apply, reset);
    details.append(summary, create("p", "form-help ai-service-path", found), row);
    details.append(
      create(
        "p",
        "form-help",
        id === "claude"
          ? "用于检测安装和登录；对话始终使用应用自带并核对过版本的 Claude 组件"
          : "只接受官方程序和受支持的版本，填写以 / 开头的完整位置",
      ),
    );
    return details;
  }

  function serviceCard(card) {
    const settings = aiServices.state.config.providers[card.provider];
    const paused = Boolean(aiServices.state.damagedMessage);
    const box = create("article", "ai-service");
    box.dataset.provider = card.provider;
    box.dataset.status = card.status;
    const head = create("div", "ai-service-head");
    const badge = create("span", "health-badge", card.statusLabel);
    badge.dataset.status = card.tone;
    head.append(create("h3", "", card.name), badge);
    const again = create("button", "secondary-btn", "检测");
    again.type = "button";
    again.id = `ai-${card.provider}-check`;
    again.disabled = aiServices.busy;
    again.setAttribute("aria-label", `检测 ${card.name}`);
    again.addEventListener("click", () => void check(card.provider));
    const enabled = create("input", "switch");
    enabled.type = "checkbox";
    enabled.id = `ai-${card.provider}-enabled`;
    enabled.setAttribute("role", "switch");
    enabled.setAttribute("aria-label", `启用 ${card.name}`);
    enabled.checked = card.conversation && settings.enabled;
    enabled.setAttribute("aria-checked", String(enabled.checked));
    enabled.disabled = aiServices.busy || paused || !card.conversation;
    enabled.addEventListener("change", () => {
      const on = enabled.checked;
      void save((config) => {
        config.providers[card.provider].enabled = on;
        // A default that was just switched off would leave the choice pointing at nothing.
        if (!on && config.defaultProvider === card.provider) config.defaultProvider = "auto";
      });
    });
    head.append(again, enabled);
    const tags = create("ul", "ai-service-tags");
    for (const tag of card.capabilities) tags.append(create("li", "", tag));
    box.append(head, tags);
    if (card.conversation && !paused) box.append(modelField(card, settings), effortField(card, settings));
    if (card.conversation && !paused) box.append(placeField(card, settings));
    box.append(create("p", "form-help", card.guidance));
    return box;
  }

  function render() {
    const now = aiServices.state;
    const paused = Boolean(now?.damagedMessage);
    const locked = aiServices.busy || !now || paused;
    el("ai-providers-check").disabled = aiServices.busy;
    el("ai-providers-damaged").hidden = !paused;
    el("ai-providers-damaged-text").textContent = now?.damagedMessage ?? "";
    el("ai-providers-restore").disabled = aiServices.busy;
    const first = el("ai-default-provider");
    const fallback = el("ai-auto-fallback");
    first.disabled = locked;
    fallback.disabled = locked;
    if (!now) return;
    for (const option of first.options) {
      option.disabled = option.value !== "auto" && !now.config.providers[option.value].enabled;
    }
    first.value = now.config.defaultProvider;
    fallback.checked = now.config.autoFallback;
    fallback.setAttribute("aria-checked", String(fallback.checked));
    el("ai-providers-checked").textContent = `上次检测 ${now.checkedTime}`;
    aiRebuild(list, (box) => box.append(...now.providers.map(serviceCard)));
  }

  el("ai-default-provider").addEventListener("change", (event) => {
    const provider = event.target.value;
    void save((config) => {
      config.defaultProvider = provider;
    });
  });
  el("ai-auto-fallback").addEventListener("change", (event) => {
    const on = event.target.checked;
    void save((config) => {
      config.autoFallback = on;
    });
  });
  el("ai-providers-check").addEventListener("click", () => void check());
  el("ai-providers-restore").addEventListener("click", async () => {
    const restored = await call("正在恢复…", () => aiServices.api.save(null, { restoreDefaults: true }), "已恢复默认设置");
    if (restored) document.dispatchEvent(new Event("chaosland:ai-saved"));
  });
  document.addEventListener("chaosland:tab", (event) => {
    if (event.detail?.tab === "settings") void load();
  });
  // Another part of the window just checked the services: show the same result here.
  document.addEventListener("chaosland:providers", () => void load());
})();

/** The service, model and effort picked in the chat, for the next question; empty while the settings apply. */
// biome-ignore lint/correctness/noUnusedVariables: used by the chat
const chatAiChoice = (() => {
  /** Only what the user picked here; null follows the settings. */
  const picked = { provider: null, model: null, effort: null };
  const pill = el("chat-ai-pill");
  const picker = el("chat-ai-picker");

  const ready = () => (aiServices.state?.providers ?? []).filter((p) => p.status === "ready");
  const nameOf = (id) => aiServices.state.providers.find((p) => p.provider === id)?.name ?? "";
  const provider = () => picked.provider ?? aiServices.state.config.defaultProvider;

  /** Who answers first while the choice is left to the app. */
  function firstInLine() {
    const usable = ready().map((p) => p.provider);
    return aiServices.state.config.priority.find((id) => usable.includes(id));
  }

  /** The service whose model and effort are in effect, or undefined when none is ready. */
  const answering = () => (provider() === "auto" ? firstInLine() : provider());
  const modelNow = () => picked.model ?? aiServices.state.config.providers[provider()].model;
  const effortNow = () => picked.effort ?? aiServices.state.config.providers[answering()]?.effort ?? "default";

  function summary() {
    if (ready().length === 0) return "AI 未就绪";
    const effort = effortNow() === "default" ? "" : AI_EFFORT_CHOICES.find(([value]) => value === effortNow())[1];
    if (provider() === "auto") return ["自动", nameOf(firstInLine()), effort].filter(Boolean).join(" · ");
    const model = modelNow();
    const label = model ? (aiServices.state.catalog[provider()].find((m) => m.value === model)?.label ?? model) : "";
    const parts = [label.replace(/（.*）$/, ""), effort].filter(Boolean);
    return [nameOf(provider()), ...(parts.length > 0 ? parts : ["默认"])].join(" · ");
  }

  function show(open) {
    picker.hidden = !open;
    pill.setAttribute("aria-expanded", String(open));
    if (open) {
      render();
      picker.querySelector("[aria-pressed=true]")?.focus();
    }
  }

  function serviceButton(value, label, note) {
    const btn = create("button", "ai-picker-service");
    btn.type = "button";
    btn.id = `chat-ai-service-${value}`;
    btn.dataset.provider = value;
    btn.setAttribute("aria-pressed", String(provider() === value));
    btn.append(create("span", "", label), create("small", "", note));
    btn.addEventListener("click", () => {
      Object.assign(picked, { provider: value, model: null });
      render();
    });
    return btn;
  }

  function fill(box) {
    box.append(create("h3", "sub-heading", "这次对话使用"));
    const services = create("div", "ai-picker-services");
    const first = firstInLine();
    services.append(serviceButton("auto", "自动选择", first ? `优先 ${nameOf(first)}` : "没有已就绪的服务"));
    for (const p of ready()) services.append(serviceButton(p.provider, p.name, p.statusLabel));
    box.append(services);
    if (provider() === "auto") {
      box.append(create("p", "hint-text", "自动选择时，使用各服务在设置里的模型"));
    } else {
      const field = create("label", "control-field");
      const select = create("select", "form-control");
      select.id = "chat-ai-model";
      for (const item of aiServices.state.catalog[provider()]) select.append(aiOption(item.value, item.label));
      select.value = modelNow();
      select.addEventListener("change", () => {
        picked.provider = provider();
        picked.model = select.value;
        render();
      });
      field.append(create("span", "control-label", "模型"), select);
      box.append(field);
    }
    const effort = create("div", "control-field");
    const pick = (value) => {
      picked.effort = value;
      render();
    };
    effort.append(create("span", "control-label", "思考深度"), aiEffortButtons(effortNow(), false, pick, "chat-ai"));
    const manage = create("button", "link-btn", "管理 AI 服务");
    manage.type = "button";
    manage.id = "chat-ai-manage";
    manage.addEventListener("click", () => {
      show(false);
      showAiServices();
    });
    box.append(effort, manage);
  }

  function render() {
    // The demo ledger never uses an assistant, so there is nothing to choose.
    pill.hidden = !aiServices.state || features.mode === "demo";
    if (pill.hidden) {
      picker.hidden = true;
      pill.setAttribute("aria-expanded", "false");
      return;
    }
    // A picked service that was switched off or signed out meanwhile gives way to the settings.
    if (picked.provider && picked.provider !== "auto" && !ready().some((p) => p.provider === picked.provider)) {
      Object.assign(picked, { provider: null, model: null });
    }
    el("chat-ai-pill-text").textContent = summary();
    if (!picker.hidden) aiRebuild(picker, fill);
  }

  pill.addEventListener("click", () => show(picker.hidden));
  document.addEventListener("click", (event) => {
    if (picker.hidden || !(event.target instanceof Element)) return;
    // Drawing the choices again takes the clicked button out of the page: that is not a click elsewhere.
    if (event.target.isConnected && !event.target.closest("#chat-ai-picker, #chat-ai-pill")) show(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || picker.hidden) return;
    show(false);
    pill.focus();
  });
  document.addEventListener("chaosland:ai-state", render);
  document.addEventListener("chaosland:mode-changed", render);

  return () => {
    if (pill.hidden) return {};
    return {
      ...(picked.provider ? { provider: picked.provider } : {}),
      ...(picked.model !== null ? { model: picked.model } : {}),
      ...(picked.effort !== null ? { effort: picked.effort } : {}),
    };
  };
})();
