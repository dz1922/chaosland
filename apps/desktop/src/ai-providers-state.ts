import { type AiProviderId, LOCKED_ADAPTER_VERSIONS } from "@chaosland/ai";
import type { ProviderDetection } from "./advisor-engine.js";
import {
  AI_CONFIG_DAMAGED_MESSAGE,
  AI_PROVIDER_IDS,
  AI_PROVIDER_NAMES,
  type AiProvidersConfig,
  type AiProvidersConfigState,
  type ModelOption,
  modelOptions,
  resolveSafeProgramPath,
} from "./ai-providers-config.js";
import { formatLocalTime } from "./cognition-service.js";
import { findForbiddenTechnicalTerms } from "./portfolio-view.js";
import { findP7ForbiddenTerms } from "./ui-terms.js";

// What the 「AI 服务」 card shows: the saved settings together with what the last check found. Pure: nothing is started
// and nothing is saved here, and the only facts used are where a program is, its version and "signed in or not".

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

export type AiProvidersState = {
  readonly config: AiProvidersConfig;
  /** A plain message while the settings file is unusable (everything is paused then), else null. */
  readonly damagedMessage: string | null;
  readonly providers: readonly AiProviderCard[];
  /** Model choices per service. */
  readonly catalog: Readonly<Record<AiProviderId, readonly ModelOption[]>>;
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
  const models = (id: AiProviderId) => modelOptions(id, input.reportedModels(id), config.providers[id].model);
  return {
    config,
    damagedMessage: damaged ? AI_CONFIG_DAMAGED_MESSAGE : null,
    providers,
    catalog: { claude: models("claude"), copilot: models("copilot"), codex: models("codex") },
    checkedTime: formatLocalTime(input.checkedAt.toISOString(), input.timeZone),
    anyReady: providers.some((p) => p.status === "ready"),
  };
}
