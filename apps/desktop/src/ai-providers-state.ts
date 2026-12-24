import { type AiProviderId, LOCKED_ADAPTER_VERSIONS } from "@chaosland/ai";
import type { ProviderDetection } from "./advisor-engine.js";
import {
  AI_CONFIG_DAMAGED_MESSAGE,
  AI_PROVIDER_IDS,
  AI_PROVIDER_NAMES,
  type AiProvidersConfig,
  type AiProvidersConfigState,
  type AnyAiProviderId,
  API_PROVIDER_IDS,
  API_PROVIDER_PRESETS,
  type ApiProviderId,
  type ApiProviderProtocol,
  apiModelOptions,
  apiProviderRequiresKey,
  effectiveApiBaseUrl,
  effectiveApiModel,
  isApiProviderConfigComplete,
  type ModelOption,
  modelOptions,
  providerDisplayName,
  resolveSafeProgramPath,
} from "./ai-providers-config.js";
import { formatLocalTime } from "./cognition-service.js";
import { findForbiddenTechnicalTerms } from "./portfolio-view.js";
import { findP7ForbiddenTerms } from "./ui-terms.js";

// What the 「AI 服务」 card shows: the saved settings together with what the last check found. Pure: nothing is started
// and nothing is saved here. For local assistants, only where a program is, its version and "signed in or not" are used.
// For online services, only whether a Keychain key exists and its masked tail are surfaced (never plaintext).

export type AiProviderCardStatus =
  | "ready"
  | "not_logged_in"
  | "not_installed"
  | "disabled"
  | "not_supported"
  | "path_invalid"
  | "version_mismatch"
  | "not_ready"
  | "probe_error";

export type AiProviderCard = {
  readonly provider: AiProviderId;
  readonly name: string;
  readonly enabled: boolean;
  /** Whether conversations are open for this one in this version. */
  readonly conversation: boolean;
  readonly status: AiProviderCardStatus;
  readonly statusLabel: string;
  readonly tone: "ok" | "degraded" | "offline";
  readonly guidance: string;
  /** Where the program was found; null when it was not. */
  readonly path: string | null;
  readonly version: string | null;
  readonly capabilities: readonly string[];
};

export type ApiProviderCardStatus = "ready" | "missing_key" | "missing_config" | "disabled" | "test_failed";

export type ApiProviderTestSnapshot = {
  readonly ok: boolean;
  readonly message: string;
  readonly testedTime: string;
};

export type ApiProviderKeyMeta = {
  readonly hasKey: boolean;
  /** Masked last 4 chars (or null when unset/too short). Never plaintext. */
  readonly keyTail: string | null;
  readonly lastTest?: ApiProviderTestSnapshot | null;
};

export type ApiProviderCard = {
  readonly provider: ApiProviderId;
  readonly name: string;
  readonly defaultName: string;
  readonly protocol: ApiProviderProtocol;
  readonly enabled: boolean;
  readonly status: ApiProviderCardStatus;
  readonly statusLabel: string;
  readonly tone: "ok" | "degraded" | "offline";
  readonly guidance: string;
  readonly hasKey: boolean;
  readonly keyTail: string | null;
  readonly keyStatusLabel: string;
  readonly baseUrl: string;
  readonly defaultBaseUrl: string;
  readonly effectiveBaseUrl: string;
  readonly model: string;
  readonly defaultModel: string;
  readonly effectiveModel: string;
  readonly supportsVision: boolean;
  readonly requiresBaseUrl: boolean;
  readonly editableName: boolean;
  readonly capabilities: readonly string[];
  readonly lastTest: ApiProviderTestSnapshot | null;
};

export type AiProvidersState = {
  readonly config: AiProvidersConfig;
  /** A plain message while the settings file is unusable (everything is paused then), else null. */
  readonly damagedMessage: string | null;
  readonly providers: readonly AiProviderCard[];
  readonly apiProviders: readonly ApiProviderCard[];
  /** Model choices per service (both local assistants and online model services). */
  readonly catalog: Readonly<Record<AnyAiProviderId, readonly ModelOption[]>>;
  readonly checkedTime: string;
  readonly anyReady: boolean;
};

const CAPABILITIES: Readonly<Record<AiProviderId, readonly string[]>> = {
  claude: ["支持对话", "支持看图识持仓", "只读账本查询"],
  copilot: ["支持对话", "支持看图识持仓", "只读账本查询"],
  codex: ["仅检测安装"],
};

const LABELS: Readonly<Record<AiProviderCardStatus, readonly [string, AiProviderCard["tone"]]>> = {
  ready: ["已就绪", "ok"],
  not_logged_in: ["未登录", "degraded"],
  not_installed: ["未安装", "offline"],
  disabled: ["已停用", "offline"],
  not_supported: ["暂未开放", "offline"],
  path_invalid: ["位置无效", "degraded"],
  version_mismatch: ["版本不匹配", "degraded"],
  not_ready: ["暂不可用", "degraded"],
  probe_error: ["检测异常", "degraded"],
};

const API_LABELS: Readonly<Record<ApiProviderCardStatus, readonly [string, ApiProviderCard["tone"]]>> = {
  ready: ["已就绪", "ok"],
  missing_key: ["未填写密钥", "degraded"],
  missing_config: ["待完善配置", "degraded"],
  disabled: ["已停用", "offline"],
  test_failed: ["连接异常", "degraded"],
};

/** A detail reported by the check is only shown when it reads as plain Chinese. */
function plainDetail(detail: string | undefined): string | null {
  if (detail === undefined || !/[一-鿿]/.test(detail)) return null;
  return findP7ForbiddenTerms(detail).length === 0 && findForbiddenTechnicalTerms(detail).length === 0 ? detail : null;
}

export type AiProvidersStateInput = {
  readonly settings: AiProvidersConfigState;
  readonly detections: readonly ProviderDetection[];
  /** Program and exact version are usable for a conversation; null when that cannot be told (automated runs). */
  readonly installed: ((provider: AiProviderId) => boolean) | null;
  readonly reportedModels: (provider: AiProviderId) => readonly ModelOption[];
  readonly apiKeys?: Readonly<Partial<Record<ApiProviderId, ApiProviderKeyMeta>>>;
  readonly checkedAt: Date;
  readonly timeZone: string;
};

function statusOf(id: AiProviderId, input: AiProvidersStateInput): readonly [AiProviderCardStatus, string] {
  const name = AI_PROVIDER_NAMES[id];
  const { enabled, binaryPath } = input.settings.config.providers[id];
  const found = input.detections.find((d) => d.provider === id);
  if (id === "codex") {
    return found && found.statusCode !== "not_installed"
      ? ["not_supported", "已检测到安装。这个版本还不能用它对话。"]
      : ["not_supported", "这个版本还不能用它对话，暂时不需要安装。"];
  }
  if (input.settings.damaged) return ["disabled", "设置恢复后才能使用。"];
  if (!enabled) return ["disabled", "打开右上角的开关后才会使用它。"];
  if (binaryPath !== "" && resolveSafeProgramPath(id, binaryPath) === null) {
    return ["path_invalid", "自定义位置找不到可用的程序，请修改，或清空后自动查找。"];
  }
  switch (found?.statusCode) {
    case "logged_in": {
      if (input.installed === null || input.installed(id)) {
        return [
          "ready",
          id === "copilot"
            ? "使用您本机已完成的 Copilot 登录，无需在这里填写任何密钥。"
            : `使用您在 ${name} 官方应用里的登录，无需在这里填写任何密钥。`,
        ];
      }
      if (id === "copilot") {
        const need = LOCKED_ADAPTER_VERSIONS.copilot.exactVersion;
        return ["version_mismatch", `已登录，但这个版本还不受支持（需要 ${need}）。`];
      }
      return ["not_ready", "已登录，但这台电脑还缺少对话需要的运行组件。"];
    }
    case "not_logged_in":
      return [
        "not_logged_in",
        id === "copilot"
          ? "请先在本机完成 Copilot 登录，再回来点「检测」。"
          : `请打开 ${name} 官方应用完成登录，再回来点「检测」。`,
      ];
    case "not_installed":
      return ["not_installed", `请从 ${name} 官网安装并登录，再回来点「检测」。`];
    default: {
      const detail = plainDetail(found?.detail) ?? "没有得到明确的结果，请稍后再点「检测」。";
      const mismatch =
        id === "copilot" && found?.version !== undefined && found.version !== LOCKED_ADAPTER_VERSIONS.copilot.exactVersion;
      return [mismatch ? "version_mismatch" : "probe_error", detail];
    }
  }
}

function apiStatusOf(
  id: ApiProviderId,
  config: AiProvidersConfig,
  damaged: boolean,
  meta: ApiProviderKeyMeta,
): readonly [ApiProviderCardStatus, string] {
  const saved = config.apiProviders[id];
  if (damaged) return ["disabled", "设置恢复后才能使用。"];
  if (!saved.enabled) {
    return [
      "disabled",
      meta.hasKey ? "访问密钥已保存在系统钥匙串，打开右上角开关后即可启用。" : "填写访问密钥并打开右上角开关后即可使用。",
    ];
  }
  if (!isApiProviderConfigComplete(config, id)) {
    return ["missing_config", "请填写服务地址和模型名称后再使用。"];
  }
  const needsKey = apiProviderRequiresKey(config, id);
  if (needsKey && !meta.hasKey) {
    return ["missing_key", "已开启，但尚未填写访问密钥。密钥仅保存在本机系统钥匙串中。"];
  }
  if (meta.lastTest && !meta.lastTest.ok) {
    const detail = plainDetail(meta.lastTest.message) ?? "最近一次连接测试未通过，请核对密钥、地址或网络设置。";
    return ["test_failed", detail];
  }
  if (meta.lastTest?.ok) {
    const detail = plainDetail(meta.lastTest.message);
    if (detail) return ["ready", detail];
  }
  return [
    "ready",
    needsKey
      ? "访问密钥已保存在系统钥匙串，可直接用于只读账本问答与持仓分析。"
      : "本机兼容服务已就绪，可直接用于只读账本问答与持仓分析。",
  ];
}

export function buildAiProvidersState(input: AiProvidersStateInput): AiProvidersState {
  const { config, damaged } = input.settings;
  const providers = AI_PROVIDER_IDS.map((id): AiProviderCard => {
    const found = input.detections.find((d) => d.provider === id);
    const [status, guidance] = statusOf(id, input);
    const [statusLabel, tone] = LABELS[status];
    return {
      provider: id,
      name: AI_PROVIDER_NAMES[id],
      enabled: config.providers[id].enabled,
      conversation: id !== "codex",
      status,
      statusLabel,
      tone,
      guidance,
      path: found?.executable.startsWith("/") && found.statusCode !== "not_installed" ? found.executable : null,
      version: found?.version ?? null,
      capabilities: CAPABILITIES[id],
    };
  });
  const apiProviders = API_PROVIDER_IDS.map((id): ApiProviderCard => {
    const preset = API_PROVIDER_PRESETS[id];
    const saved = config.apiProviders[id];
    const meta: ApiProviderKeyMeta = input.apiKeys?.[id] ?? { hasKey: false, keyTail: null, lastTest: null };
    const [status, guidance] = apiStatusOf(id, config, damaged, meta);
    const [statusLabel, tone] = API_LABELS[status];
    const needsKey = apiProviderRequiresKey(config, id);
    const keyStatusLabel = meta.hasKey
      ? meta.keyTail
        ? `已保存（尾号 ${meta.keyTail}）`
        : "已保存"
      : needsKey
        ? "未填写密钥"
        : "本机服务可免密钥";
    return {
      provider: id,
      name: providerDisplayName(config, id),
      defaultName: preset.name,
      protocol: preset.protocol,
      enabled: saved.enabled,
      status,
      statusLabel,
      tone,
      guidance,
      hasKey: meta.hasKey,
      keyTail: meta.keyTail,
      keyStatusLabel,
      baseUrl: saved.baseUrl,
      defaultBaseUrl: preset.defaultBaseUrl,
      effectiveBaseUrl: effectiveApiBaseUrl(config, id),
      model: saved.model,
      defaultModel: preset.defaultModel,
      effectiveModel: effectiveApiModel(config, id),
      supportsVision: preset.supportsVision,
      requiresBaseUrl: preset.requiresBaseUrl,
      editableName: preset.editableName,
      capabilities: preset.supportsVision
        ? ["支持对话", "支持看图识持仓", "只读账本查询"]
        : ["支持对话", "仅文本对话", "只读账本查询"],
      lastTest: meta.lastTest ?? null,
    };
  });
  const localModels = (id: AiProviderId) => modelOptions(id, input.reportedModels(id), config.providers[id].model);
  const catalog = {
    claude: localModels("claude"),
    copilot: localModels("copilot"),
    codex: localModels("codex"),
    deepseek: apiModelOptions("deepseek", config.apiProviders.deepseek.model),
    openai: apiModelOptions("openai", config.apiProviders.openai.model),
    anthropic: apiModelOptions("anthropic", config.apiProviders.anthropic.model),
    qwen: apiModelOptions("qwen", config.apiProviders.qwen.model),
    kimi: apiModelOptions("kimi", config.apiProviders.kimi.model),
    zhipu: apiModelOptions("zhipu", config.apiProviders.zhipu.model),
    custom: apiModelOptions("custom", config.apiProviders.custom.model),
  } satisfies Readonly<Record<AnyAiProviderId, readonly ModelOption[]>>;
  return {
    config,
    damagedMessage: damaged ? AI_CONFIG_DAMAGED_MESSAGE : null,
    providers,
    apiProviders,
    catalog,
    checkedTime: formatLocalTime(input.checkedAt.toISOString(), input.timeZone),
    anyReady: providers.some((p) => p.status === "ready") || apiProviders.some((p) => p.status === "ready"),
  };
}
