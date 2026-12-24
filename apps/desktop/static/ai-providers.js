// "AI 服务" card in Settings, and the small picker next to the chat's send button. Both show the same state from main:
// local logged-in assistants plus Keychain-backed online model services. Plaintext keys are never returned or echoed.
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
    apiKeys: new Map(),
    apiUrls: new Map(),
    apiModels: new Map(),
    apiCustomModels: new Map(),
    apiNames: new Map(),
    open: new Set(),
    apiOpen: new Set(),
  };
  const list = el("ai-providers-list");
  const apiList = el("ai-api-providers-list");
  const priorityList = el("ai-priority-list");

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
      const result = await request();
      adopt(result);
      const text = typeof done === "function" ? done(result) : done;
      setFeedback(text.message ?? text, text.tone ?? "ok");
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

  async function saveApiKey(provider, value) {
    if (!aiServices.api?.saveKey) return false;
    const clearing = value.trim() === "";
    const payload = clearing ? { provider, clear: true } : { provider, value: value.trim() };
    const ok = await call(
      clearing ? "正在清除密钥…" : "正在保存密钥到系统钥匙串…",
      () => aiServices.api.saveKey(payload),
      clearing ? "已从系统钥匙串清除密钥" : "密钥已安全保存到系统钥匙串",
    );
    if (ok) {
      ui.apiKeys.delete(provider);
      render();
      document.dispatchEvent(new Event("chaosland:ai-saved"));
    }
    return ok;
  }

  async function testApiProvider(provider) {
    if (!aiServices.api?.testApiProvider || aiServices.busy) return false;
    aiServices.busy = true;
    setFeedback("正在测试连接…");
    render();
    try {
      const draftKey = (ui.apiKeys.get(provider) ?? "").trim();
      const draftUrl = (ui.apiUrls.get(provider) ?? "").trim();
      const draftModel = (ui.apiCustomModels.get(provider) ?? "").trim();
      const payload = {
        provider,
        ...(draftKey ? { value: draftKey } : {}),
        ...(draftUrl ? { baseUrl: draftUrl } : {}),
        ...(draftModel ? { model: draftModel } : {}),
      };
      const result = await aiServices.api.testApiProvider(payload);
      if (result?.state) adopt(result.state);
      setFeedback(result?.message || (result?.ok ? "连接成功" : "连接失败"), result?.ok ? "ok" : "error");
      document.dispatchEvent(new Event("chaosland:ai-saved"));
      return Boolean(result?.ok);
    } catch (err) {
      setFeedback(extractFriendlyError(err), "error");
      return false;
    } finally {
      aiServices.busy = false;
      render();
    }
  }

  function isLocalLoopbackUrl(url) {
    try {
      const parsed = new URL(url);
      return (
        parsed.protocol === "http:" &&
        (parsed.hostname === "127.0.0.1" ||
          parsed.hostname === "localhost" ||
          parsed.hostname === "::1" ||
          parsed.hostname === "[::1]")
      );
    } catch {
      return false;
    }
  }

  function modelField(card, settings) {
    const id = card.provider;
    const field = create("div", "ai-service-field");
    const label = create("label", "control-label", "默认模型");
    label.htmlFor = `ai-${id}-model`;
    const select = create("select", "form-control");
    select.id = `ai-${id}-model`;
    for (const item of aiServices.state.catalog[id] ?? []) select.append(aiOption(item.value, item.label));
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

  function apiKeyField(card) {
    const id = card.provider;
    const field = create("div", "ai-service-field");
    const label = create("label", "control-label", "访问密钥");
    label.htmlFor = `ai-api-${id}-key`;
    const row = create("div", "ai-service-key-row");
    const input = create("input", "form-control");
    input.type = "password";
    input.id = `ai-api-${id}-key`;
    input.maxLength = 512;
    input.value = ui.apiKeys.get(id) ?? "";
    input.placeholder = card.hasKey
      ? `${card.keyStatusLabel}，输入新密钥可更新`
      : id === "custom"
        ? "输入访问密钥（本机地址可留空）"
        : "输入访问密钥（仅存系统钥匙串）";
    input.spellcheck = false;
    input.autocomplete = "new-password";
    input.disabled = aiServices.busy;
    input.setAttribute("aria-label", `${card.name} 的访问密钥`);
    input.addEventListener("input", () => ui.apiKeys.set(id, input.value));
    const submitKey = () => {
      const value = (ui.apiKeys.get(id) ?? "").trim();
      if (!value) {
        setFeedback("请先输入访问密钥", "error");
        return;
      }
      void saveApiKey(id, value);
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) submitKey();
    });
    const saveBtn = create("button", "secondary-btn", card.hasKey ? "更新密钥" : "保存密钥");
    saveBtn.type = "button";
    saveBtn.id = `ai-api-${id}-key-save`;
    saveBtn.disabled = aiServices.busy;
    saveBtn.addEventListener("click", submitKey);
    const clearBtn = create("button", "secondary-btn", "清除");
    clearBtn.type = "button";
    clearBtn.id = `ai-api-${id}-key-clear`;
    clearBtn.disabled = aiServices.busy || !card.hasKey;
    clearBtn.addEventListener("click", () => void saveApiKey(id, ""));
    row.append(input, saveBtn, clearBtn);
    field.append(label, row);
    return field;
  }

  function apiCustomNameField(card, settings) {
    const id = card.provider;
    const field = create("div", "ai-service-field");
    const label = create("label", "control-label", "显示名称");
    label.htmlFor = `ai-api-${id}-display-name`;
    const row = create("div", "ai-service-key-row");
    const input = create("input", "form-control");
    input.id = `ai-api-${id}-display-name`;
    input.maxLength = 40;
    input.value = ui.apiNames.get(id) ?? settings.displayName ?? "";
    input.placeholder = "例如 本地模型 或 聚合服务";
    input.spellcheck = false;
    input.autocomplete = "off";
    input.disabled = aiServices.busy;
    input.addEventListener("input", () => ui.apiNames.set(id, input.value));
    const store = async () => {
      const displayName = input.value.trim();
      const ok = await save((config) => {
        config.apiProviders[id].displayName = displayName;
      });
      if (ok) {
        ui.apiNames.delete(id);
        render();
      }
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) void store();
    });
    const btn = create("button", "secondary-btn", "保存");
    btn.type = "button";
    btn.id = `ai-api-${id}-display-name-save`;
    btn.disabled = aiServices.busy;
    btn.addEventListener("click", () => void store());
    row.append(input, btn);
    field.append(label, row);
    return field;
  }

  function apiModelField(card, settings) {
    const id = card.provider;
    const field = create("div", "ai-service-field");
    const label = create("label", "control-label", id === "custom" ? "模型名称" : "默认模型");
    if (id === "custom") {
      label.htmlFor = `ai-api-${id}-model-input`;
      const row = create("div", "ai-service-key-row");
      const input = create("input", "form-control");
      input.id = `ai-api-${id}-model-input`;
      input.maxLength = 80;
      input.value = ui.apiCustomModels.get(id) ?? settings.model;
      input.placeholder = "例如 qwen2.5:14b 或 openai/gpt-4o";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.disabled = aiServices.busy;
      input.addEventListener("input", () => ui.apiCustomModels.set(id, input.value));
      const store = async () => {
        const model = input.value.trim();
        const ok = await save((config) => {
          config.apiProviders[id].model = model;
        });
        if (ok) {
          ui.apiCustomModels.delete(id);
          render();
        }
      };
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing) void store();
      });
      const btn = create("button", "secondary-btn", "保存");
      btn.type = "button";
      btn.id = `ai-api-${id}-model-save`;
      btn.disabled = aiServices.busy;
      btn.addEventListener("click", () => void store());
      row.append(input, btn);
      field.append(label, row);
      return field;
    }

    label.htmlFor = `ai-api-${id}-model`;
    const select = create("select", "form-control");
    select.id = `ai-api-${id}-model`;
    for (const item of aiServices.state.catalog[id] ?? []) select.append(aiOption(item.value, item.label));
    select.append(aiOption(AI_CUSTOM_MODEL, "输入其他模型…"));
    const typing = ui.apiModels.has(id);
    select.value = typing ? AI_CUSTOM_MODEL : settings.model;
    select.disabled = aiServices.busy;
    select.addEventListener("change", () => {
      if (select.value === AI_CUSTOM_MODEL) {
        ui.apiModels.set(id, "");
        render();
        el(`ai-api-${id}-model-name`).focus();
        return;
      }
      ui.apiModels.delete(id);
      const model = select.value;
      void save((config) => {
        config.apiProviders[id].model = model;
      });
    });
    field.append(label, select);
    if (typing) {
      const row = create("div", "ai-service-custom");
      const name = create("input", "form-control");
      name.id = `ai-api-${id}-model-name`;
      name.maxLength = 80;
      name.value = ui.apiModels.get(id);
      name.placeholder = "模型名称";
      name.spellcheck = false;
      name.autocomplete = "off";
      name.disabled = aiServices.busy;
      name.setAttribute("aria-label", `${card.name} 的模型名称`);
      const use = async () => {
        const model = name.value.trim();
        const saved = await save((config) => {
          config.apiProviders[id].model = model;
        });
        if (saved) {
          ui.apiModels.delete(id);
          render();
        }
      };
      name.addEventListener("input", () => ui.apiModels.set(id, name.value));
      name.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing) void use();
      });
      const apply = create("button", "secondary-btn", "使用");
      apply.type = "button";
      apply.id = `ai-api-${id}-model-use`;
      apply.disabled = aiServices.busy;
      apply.addEventListener("click", () => void use());
      row.append(name, apply);
      field.append(row);
    }
    return field;
  }

  function apiBaseUrlField(card, settings) {
    const id = card.provider;
    const storeUrl = async (baseUrl) => {
      const saved = await save((config) => {
        config.apiProviders[id].baseUrl = baseUrl;
      });
      if (saved) {
        ui.apiUrls.delete(id);
        render();
      }
    };

    if (id === "custom") {
      const field = create("div", "ai-service-field");
      const label = create("label", "control-label", "服务地址");
      label.htmlFor = `ai-api-${id}-url`;
      const row = create("div", "ai-service-key-row");
      const input = create("input", "form-control");
      input.id = `ai-api-${id}-url`;
      input.maxLength = 512;
      input.value = ui.apiUrls.get(id) ?? settings.baseUrl;
      input.placeholder = "例如 https://openrouter.ai/api/v1 或 http://127.0.0.1:11434/v1";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.disabled = aiServices.busy;
      input.addEventListener("input", () => ui.apiUrls.set(id, input.value));
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.isComposing) void storeUrl(input.value.trim());
      });
      const apply = create("button", "secondary-btn", "保存");
      apply.type = "button";
      apply.id = `ai-api-${id}-url-save`;
      apply.disabled = aiServices.busy;
      apply.addEventListener("click", () => void storeUrl(input.value.trim()));
      row.append(input, apply);
      field.append(label, row);
      return field;
    }

    const details = create("details");
    details.open = ui.apiOpen.has(id);
    details.addEventListener("toggle", () => {
      if (details.open) ui.apiOpen.add(id);
      else ui.apiOpen.delete(id);
    });
    const summary = create("summary", "", "高级：自定义服务地址");
    summary.id = `ai-api-${id}-advanced`;
    const row = create("div", "ai-service-custom");
    const input = create("input", "form-control");
    input.id = `ai-api-${id}-url`;
    input.maxLength = 512;
    input.value = ui.apiUrls.get(id) ?? settings.baseUrl;
    input.placeholder = card.defaultBaseUrl;
    input.spellcheck = false;
    input.autocomplete = "off";
    input.disabled = aiServices.busy;
    input.setAttribute("aria-label", `${card.name} 的服务地址`);
    input.addEventListener("input", () => ui.apiUrls.set(id, input.value));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) void storeUrl(input.value.trim());
    });
    const apply = create("button", "secondary-btn", "保存地址");
    apply.type = "button";
    apply.id = `ai-api-${id}-url-save`;
    apply.disabled = aiServices.busy;
    apply.addEventListener("click", () => void storeUrl(input.value.trim()));
    const reset = create("button", "secondary-btn", "恢复默认");
    reset.type = "button";
    reset.id = `ai-api-${id}-url-reset`;
    reset.disabled = aiServices.busy || (settings.baseUrl === "" && !ui.apiUrls.get(id));
    reset.addEventListener("click", () => void storeUrl(""));
    row.append(input, apply, reset);
    details.append(
      summary,
      create("p", "form-help ai-service-path", `默认地址：${card.defaultBaseUrl}`),
      row,
      create("p", "form-help", "仅允许 HTTPS 加密地址或本机地址"),
    );
    return details;
  }

  function apiServiceCard(card) {
    const id = card.provider;
    const settings = aiServices.state.config.apiProviders[id];
    const paused = Boolean(aiServices.state.damagedMessage);
    const box = create("article", "ai-service ai-api-service");
    box.dataset.apiProvider = id;
    box.dataset.status = card.status;
    const head = create("div", "ai-service-head");
    const badge = create("span", "health-badge", card.statusLabel);
    badge.dataset.status = card.tone;
    head.append(create("h3", "", card.name), badge);

    const effectiveUrl = (ui.apiUrls.get(id) ?? "").trim() || card.effectiveBaseUrl;
    const effectiveModel = (ui.apiCustomModels.get(id) ?? "").trim() || card.effectiveModel;
    const hasDraftKey = Boolean((ui.apiKeys.get(id) ?? "").trim());
    const canTest =
      !paused &&
      Boolean(effectiveUrl) &&
      Boolean(effectiveModel) &&
      (card.hasKey || hasDraftKey || (id === "custom" && isLocalLoopbackUrl(effectiveUrl)));
    const testBtn = create("button", "secondary-btn", "测试连接");
    testBtn.type = "button";
    testBtn.id = `ai-api-${id}-test`;
    testBtn.disabled = aiServices.busy || !canTest;
    testBtn.setAttribute("aria-label", `测试 ${card.name} 连接`);
    testBtn.addEventListener("click", () => void testApiProvider(id));

    const enabled = create("input", "switch");
    enabled.type = "checkbox";
    enabled.id = `ai-api-${id}-enabled`;
    enabled.setAttribute("role", "switch");
    enabled.setAttribute("aria-label", `启用 ${card.name}`);
    enabled.checked = settings.enabled;
    enabled.setAttribute("aria-checked", String(enabled.checked));
    enabled.disabled = aiServices.busy || paused;
    enabled.addEventListener("change", () => {
      const on = enabled.checked;
      void save((config) => {
        config.apiProviders[id].enabled = on;
        if (!on && config.defaultProvider === id) config.defaultProvider = "auto";
      });
    });
    head.append(testBtn, enabled);

    const tags = create("ul", "ai-service-tags");
    for (const tag of card.capabilities) tags.append(create("li", "", tag));
    box.append(head, tags);
    if (!paused) {
      box.append(apiKeyField(card));
      if (id === "custom") box.append(apiCustomNameField(card, settings));
      box.append(apiModelField(card, settings), apiBaseUrlField(card, settings));
    }
    box.append(create("p", "form-help", card.guidance));
    return box;
  }

  function providerEnabled(now, id) {
    if (now.config.providers?.[id]) {
      const card = now.providers.find((p) => p.provider === id);
      return Boolean(card?.conversation && now.config.providers[id].enabled);
    }
    return Boolean(now.config.apiProviders?.[id]?.enabled);
  }

  function providerName(now, id) {
    return (
      now.providers.find((p) => p.provider === id)?.name ?? (now.apiProviders ?? []).find((p) => p.provider === id)?.name ?? id
    );
  }

  function renderPriority(now, locked) {
    if (!priorityList) return;
    const enabledIds = now.config.priority.filter((id) => providerEnabled(now, id));
    aiRebuild(priorityList, (box) => {
      if (enabledIds.length === 0) {
        box.append(create("li", "hint-text", "当前没有已启用的服务"));
        return;
      }
      enabledIds.forEach((id, index) => {
        const li = create("li", "ai-priority-item");
        const up = create("button", "secondary-btn", "上移");
        up.type = "button";
        up.id = `ai-priority-${id}-up`;
        up.disabled = locked || index === 0;
        up.addEventListener("click", () => {
          const prev = enabledIds[index - 1];
          void save((config) => {
            const a = config.priority.indexOf(id);
            const b = config.priority.indexOf(prev);
            if (a >= 0 && b >= 0) [config.priority[a], config.priority[b]] = [config.priority[b], config.priority[a]];
          });
        });
        const down = create("button", "secondary-btn", "下移");
        down.type = "button";
        down.id = `ai-priority-${id}-down`;
        down.disabled = locked || index === enabledIds.length - 1;
        down.addEventListener("click", () => {
          const next = enabledIds[index + 1];
          void save((config) => {
            const a = config.priority.indexOf(id);
            const b = config.priority.indexOf(next);
            if (a >= 0 && b >= 0) [config.priority[a], config.priority[b]] = [config.priority[b], config.priority[a]];
          });
        });
        li.append(
          create("span", "ai-priority-rank", `${index + 1}.`),
          create("span", "ai-priority-name", providerName(now, id)),
          up,
          down,
        );
        box.append(li);
      });
    });
  }

  function renderDefaultOptions(now) {
    const first = el("ai-default-provider");
    const desired = [
      { value: "auto", label: "自动选择", disabled: false },
      ...now.providers
        .filter((p) => p.conversation)
        .map((p) => ({ value: p.provider, label: p.name, disabled: !now.config.providers[p.provider].enabled })),
      ...(now.apiProviders ?? []).map((p) => ({
        value: p.provider,
        label: p.name,
        disabled: !now.config.apiProviders[p.provider].enabled,
      })),
    ];
    clear(first);
    for (const item of desired) {
      const option = aiOption(item.value, item.label);
      option.disabled = item.disabled;
      first.append(option);
    }
    first.value = now.config.defaultProvider;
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
    renderDefaultOptions(now);
    fallback.checked = now.config.autoFallback;
    fallback.setAttribute("aria-checked", String(fallback.checked));
    renderPriority(now, locked);
    el("ai-providers-checked").textContent = `上次检测 ${now.checkedTime}`;
    aiRebuild(list, (box) => box.append(...now.providers.map(serviceCard)));
    if (apiList) aiRebuild(apiList, (box) => box.append(...(now.apiProviders ?? []).map(apiServiceCard)));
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

  const allCards = () => [...(aiServices.state?.providers ?? []), ...(aiServices.state?.apiProviders ?? [])];
  const ready = () => allCards().filter((p) => p.status === "ready");
  const isApi = (id) => (aiServices.state?.apiProviders ?? []).some((p) => p.provider === id);
  const nameOf = (id) => allCards().find((p) => p.provider === id)?.name ?? "";
  const provider = () => picked.provider ?? aiServices.state.config.defaultProvider;

  /** Who answers first while the choice is left to the app. */
  function firstInLine() {
    const usable = ready().map((p) => p.provider);
    return aiServices.state.config.priority.find((id) => usable.includes(id));
  }

  /** The service whose model and effort are in effect, or undefined when none is ready. */
  const answering = () => (provider() === "auto" ? firstInLine() : provider());
  const modelNow = () => {
    if (picked.model !== null) return picked.model;
    const id = provider();
    if (isApi(id)) return aiServices.state.config.apiProviders?.[id]?.model ?? "";
    return aiServices.state.config.providers?.[id]?.model ?? "";
  };
  const effortNow = () => {
    const active = answering();
    if (!active || isApi(active)) return "default";
    return picked.effort ?? aiServices.state.config.providers?.[active]?.effort ?? "default";
  };

  function summary() {
    if (ready().length === 0) return "AI 未就绪";
    const active = answering();
    const effort =
      active && !isApi(active) && effortNow() !== "default" ? AI_EFFORT_CHOICES.find(([value]) => value === effortNow())[1] : "";
    if (provider() === "auto") return ["自动", nameOf(firstInLine()), effort].filter(Boolean).join(" · ");
    const model = modelNow();
    const options = aiServices.state.catalog[provider()] ?? [];
    const label = model ? (options.find((m) => m.value === model)?.label ?? model) : "";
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
      if (isApi(value)) picked.effort = null;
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
      const options = aiServices.state.catalog[provider()] ?? [];
      if (options.length > 0) {
        const field = create("label", "control-field");
        const select = create("select", "form-control");
        select.id = "chat-ai-model";
        for (const item of options) select.append(aiOption(item.value, item.label));
        select.value = modelNow();
        select.addEventListener("change", () => {
          picked.provider = provider();
          picked.model = select.value;
          render();
        });
        field.append(create("span", "control-label", "模型"), select);
        box.append(field);
      }
    }
    const active = answering();
    if (!active || !isApi(active)) {
      const effort = create("div", "control-field");
      const pick = (value) => {
        picked.effort = value;
        render();
      };
      effort.append(create("span", "control-label", "思考深度"), aiEffortButtons(effortNow(), false, pick, "chat-ai"));
      box.append(effort);
    }
    const manage = create("button", "link-btn", "管理 AI 服务");
    manage.type = "button";
    manage.id = "chat-ai-manage";
    manage.addEventListener("click", () => {
      show(false);
      showAiServices();
    });
    box.append(manage);
  }

  function render() {
    // The demo ledger never uses an assistant, so there is nothing to choose.
    pill.hidden = !aiServices.state || features.mode === "demo";
    if (pill.hidden) {
      picker.hidden = true;
      pill.setAttribute("aria-expanded", "false");
      return;
    }
    // A picked service that was switched off or lost its key meanwhile gives way to the settings.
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
