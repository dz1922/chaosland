import { randomBytes } from "node:crypto";
import { lstatSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { type AiProviderId, isAppBinary, isCleanAbsolutePath, resolveProgramFile } from "@chaosland/ai";
import { aiProvidersPath, readStructuredFileInside, verifiedFolderInside, writeStructuredFileInside } from "./data-layout.js";
import { findP7ForbiddenTerms } from "./ui-terms.js";

// Which of the user's own assistants may be used, in what order, and with which model and thinking effort. This is a
// device setting (not part of either ledger), kept in `ai-providers.json`.
//
// - It never holds a key, a password or any sign-in data: every assistant keeps its own official sign-in (decision 7).
// - A file that is damaged, a link or a pipe is never used and never silently overwritten. Which assistants the user had
//   switched off is unknown then, so none of them is started until the settings are restored.

export const AI_PROVIDER_IDS: readonly AiProviderId[] = ["claude", "copilot", "codex"];
export const API_PROVIDER_IDS = ["deepseek", "openai", "anthropic", "qwen", "kimi", "zhipu", "custom"] as const;
export type ApiProviderId = (typeof API_PROVIDER_IDS)[number];
export type ApiProviderProtocol = "openai" | "anthropic";
export type AnyAiProviderId = AiProviderId | ApiProviderId;
export const ALL_AI_PROVIDER_IDS: readonly AnyAiProviderId[] = Object.freeze([...AI_PROVIDER_IDS, ...API_PROVIDER_IDS]);
export type AiEffort = "default" | "low" | "medium" | "high";
export const AI_EFFORTS: readonly AiEffort[] = ["default", "low", "medium", "high"];
export type AiProviderChoice = "auto" | AnyAiProviderId;

export type AiProviderSettings = {
  readonly enabled: boolean;
  /** Empty: whatever the service uses by default. */
  readonly model: string;
  readonly effort: AiEffort;
  /** Empty: found automatically. */
  readonly binaryPath: string;
};

export type ApiProviderSettings = {
  readonly enabled: boolean;
  /** Empty for built-in presets: uses preset default address. Required when custom is enabled. */
  readonly baseUrl: string;
  /** Empty for built-in presets: uses preset default model. Required when custom is enabled. */
  readonly model: string;
  /** Optional custom label (used by custom compatible service). */
  readonly displayName: string;
};

export type AiProvidersConfig = {
  readonly version: 1;
  readonly defaultProvider: AiProviderChoice;
  readonly autoFallback: boolean;
  /** All configured services, in the order they are tried. */
  readonly priority: readonly AnyAiProviderId[];
  readonly providers: Readonly<Record<AiProviderId, AiProviderSettings>>;
  readonly apiProviders: Readonly<Record<ApiProviderId, ApiProviderSettings>>;
};

export type ApiProviderPreset = {
  readonly id: ApiProviderId;
  readonly name: string;
  readonly protocol: ApiProviderProtocol;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly models: readonly ModelOption[];
  readonly supportsVision: boolean;
  readonly requiresBaseUrl: boolean;
  readonly editableName: boolean;
};

/** Plain names shown to the user for local assistants. */
export const AI_PROVIDER_NAMES: Readonly<Record<AiProviderId, string>> = { claude: "Claude", copilot: "Copilot", codex: "Codex" };

/** Built-in online model service presets. Keys are stored only in macOS Keychain, never here. */
export const API_PROVIDER_PRESETS: Readonly<Record<ApiProviderId, ApiProviderPreset>> = Object.freeze({
  deepseek: Object.freeze({
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: Object.freeze([
      { value: "deepseek-chat", label: "DeepSeek Chat（日常问答）" },
      { value: "deepseek-reasoner", label: "DeepSeek Reasoner（深度思考）" },
    ]),
    supportsVision: false,
    requiresBaseUrl: false,
    editableName: false,
  }),
  openai: Object.freeze({
    id: "openai",
    name: "OpenAI",
    protocol: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o",
    models: Object.freeze([
      { value: "gpt-4o", label: "GPT-4o（支持看图）" },
      { value: "gpt-4.1", label: "GPT-4.1（综合能力强）" },
      { value: "gpt-4.1-mini", label: "GPT-4.1 Mini（更快更省）" },
    ]),
    supportsVision: true,
    requiresBaseUrl: false,
    editableName: false,
  }),
  anthropic: Object.freeze({
    id: "anthropic",
    name: "Anthropic（密钥直连）",
    protocol: "anthropic",
    defaultBaseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-6",
    models: Object.freeze([
      { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6（均衡）" },
      { value: "claude-opus-4-6", label: "Claude Opus 4.6（能力最强）" },
      { value: "claude-haiku-4-5", label: "Claude Haiku 4.5（更快）" },
    ]),
    supportsVision: true,
    requiresBaseUrl: false,
    editableName: false,
  }),
  qwen: Object.freeze({
    id: "qwen",
    name: "通义千问",
    protocol: "openai",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    models: Object.freeze([
      { value: "qwen-max", label: "通义千问 Max（能力最强）" },
      { value: "qwen-plus", label: "通义千问 Plus（均衡）" },
      { value: "qwen-vl-max", label: "通义千问 VL Max（支持看图）" },
    ]),
    supportsVision: true,
    requiresBaseUrl: false,
    editableName: false,
  }),
  kimi: Object.freeze({
    id: "kimi",
    name: "Kimi",
    protocol: "openai",
    defaultBaseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-auto",
    models: Object.freeze([
      { value: "moonshot-v1-auto", label: "Moonshot Auto（自动长文本）" },
      { value: "kimi-k2-0905-preview", label: "Kimi K2（新一代推理）" },
    ]),
    supportsVision: false,
    requiresBaseUrl: false,
    editableName: false,
  }),
  zhipu: Object.freeze({
    id: "zhipu",
    name: "智谱清言",
    protocol: "openai",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-plus",
    models: Object.freeze([
      { value: "glm-4-plus", label: "GLM-4 Plus（综合能力）" },
      { value: "glm-4v-plus", label: "GLM-4V Plus（支持看图）" },
    ]),
    supportsVision: true,
    requiresBaseUrl: false,
    editableName: false,
  }),
  custom: Object.freeze({
    id: "custom",
    name: "自定义兼容服务",
    protocol: "openai",
    defaultBaseUrl: "",
    defaultModel: "",
    models: Object.freeze([]),
    supportsVision: true,
    requiresBaseUrl: true,
    editableName: true,
  }),
});

const MAX_CONFIG_BYTES = 64 * 1024;
export const MAX_PROGRAM_PATH_LENGTH = 512;
const MAX_BASE_URL_LENGTH = 512;
const MAX_DISPLAY_NAME_LENGTH = 40;
const MAX_AUTH_VALUE_LENGTH = 512;
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,80}$/;

export function isModelName(value: string): boolean {
  return MODEL_RE.test(value);
}

export function isApiProviderId(value: unknown): value is ApiProviderId {
  return typeof value === "string" && (API_PROVIDER_IDS as readonly string[]).includes(value);
}

export function isAnyProviderId(value: unknown): value is AnyAiProviderId {
  return isProviderId(value) || isApiProviderId(value);
}

const settings = (enabled: boolean): AiProviderSettings =>
  Object.freeze({ enabled, model: "", effort: "default" as const, binaryPath: "" });

const apiSettings = (): ApiProviderSettings => Object.freeze({ enabled: false, baseUrl: "", model: "", displayName: "" });

export const DEFAULT_API_PROVIDERS: Readonly<Record<ApiProviderId, ApiProviderSettings>> = Object.freeze({
  deepseek: apiSettings(),
  openai: apiSettings(),
  anthropic: apiSettings(),
  qwen: apiSettings(),
  kimi: apiSettings(),
  zhipu: apiSettings(),
  custom: apiSettings(),
});

export const DEFAULT_AI_PROVIDERS_CONFIG: AiProvidersConfig = Object.freeze({
  version: 1,
  defaultProvider: "auto",
  autoFallback: true,
  priority: Object.freeze(["copilot", "claude", "codex", ...API_PROVIDER_IDS] as const),
  // Codex is only looked for in this version; conversations are not open yet.
  providers: Object.freeze({ claude: settings(true), copilot: settings(true), codex: settings(false) }),
  apiProviders: DEFAULT_API_PROVIDERS,
});

/** Used while the saved file is unusable: nothing may be started. */
const NOTHING_ENABLED_CONFIG: AiProvidersConfig = Object.freeze({
  ...DEFAULT_AI_PROVIDERS_CONFIG,
  providers: Object.freeze({ claude: settings(false), copilot: settings(false), codex: settings(false) }),
  apiProviders: DEFAULT_API_PROVIDERS,
});

/** A refusal whose message is written for the user. */
export class AiProvidersConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiProvidersConfigError";
  }
}

export const AI_CONFIG_DAMAGED_MESSAGE = "AI 服务的设置文件已损坏，为避免启动您已停用的服务，已全部暂停。";
export const AI_CONFIG_NOT_SAVED_MESSAGE = "AI 服务的设置文件已损坏，未保存。请先恢复默认设置。";

export class AiProvidersConfigDamagedError extends AiProvidersConfigError {
  constructor(message: string = AI_CONFIG_DAMAGED_MESSAGE) {
    super(message);
    this.name = "AiProvidersConfigDamagedError";
  }
}

/** The message shown when reading or saving failed (never a raw system message). */
export function aiConfigErrorMessage(error: unknown): string {
  return error instanceof AiProvidersConfigError ? error.message : "保存失败，请稍后再试。";
}

// ---------------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------------

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AiProvidersConfigError("AI 服务设置格式不正确");
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new AiProvidersConfigError("AI 服务设置格式不正确");
  const found = Reflect.ownKeys(value);
  if (found.some((key) => typeof key !== "string" || !keys.includes(key))) {
    throw new AiProvidersConfigError("AI 服务设置包含不支持的内容");
  }
  if (keys.some((key) => !Object.hasOwn(value, key))) throw new AiProvidersConfigError("AI 服务设置不完整");
  return value as Record<string, unknown>;
}

function isProviderId(value: unknown): value is AiProviderId {
  return typeof value === "string" && (AI_PROVIDER_IDS as readonly string[]).includes(value);
}

const SENSITIVE_PROGRAM_DIR_RE = /^\.(?:claude|codex|copilot)$/i;

function isSafeResolvedTarget(provider: AiProviderId, realPath: string): boolean {
  const parts = realPath.split("/");
  if (parts.some((part) => SENSITIVE_PROGRAM_DIR_RE.test(part))) return false;
  const lowerParts = parts.map((p) => p.toLowerCase());
  const realBase = lowerParts[lowerParts.length - 1] ?? "";
  if (
    realBase === provider ||
    realBase === `${provider}.js` ||
    realBase === `${provider}.cjs` ||
    realBase === `${provider}.mjs`
  ) {
    return true;
  }
  // Tool-manager shims (volta/mise/asdf) are legitimate targets when named cleanly.
  if (/^(?:volta-shim|mise|asdf)$/.test(realBase)) return true;
  // Official provider install layouts:
  // - Claude native installer: ~/.local/share/claude/versions/<semver>
  // - Claude npm package: .../@anthropic-ai/claude-code/(cli|index|main|claude).js
  // - Copilot Homebrew/npm package: .../@github/copilot/(npm-loader|index|cli|main|copilot).js
  // - Codex npm package: .../@openai/codex/(codex|index|cli|main).js
  if (provider === "claude") {
    const parent = lowerParts[lowerParts.length - 2] ?? "";
    const grand = lowerParts[lowerParts.length - 3] ?? "";
    if (grand === "claude" && parent === "versions" && /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/.test(realBase)) {
      return true;
    }
    if (
      lowerParts.includes("@anthropic-ai") &&
      lowerParts.includes("claude-code") &&
      /^(?:cli|index|main|claude)\.(?:js|cjs|mjs)$/.test(realBase)
    ) {
      return true;
    }
  } else if (provider === "copilot") {
    if (
      lowerParts.includes("@github") &&
      lowerParts.includes("copilot") &&
      /^(?:npm-loader|index|cli|main|copilot)\.(?:js|cjs|mjs)$/.test(realBase)
    ) {
      return true;
    }
  } else if (provider === "codex") {
    if (
      lowerParts.includes("@openai") &&
      lowerParts.includes("codex") &&
      /^(?:codex|index|cli|main)\.(?:js|cjs|mjs)$/.test(realBase)
    ) {
      return true;
    }
  }
  return false;
}

/** Resolves a user-chosen program path and refuses symlinks to unrelated programs or credential directories. */
export function resolveSafeProgramPath(provider: AiProviderId, candidate: string): string | null {
  const real = resolveProgramFile(candidate);
  if (real === null || !isSafeResolvedTarget(provider, real)) return null;
  return real;
}

/**
 * A place chosen by hand must name the assistant's own program (so no other program can ever be started through it),
 * must not be this app, and must not lie in a folder where an assistant keeps its sign-in data. Whether the file exists
 * is checked when saving and again on every use, not here: a program that was removed does not damage the settings.
 */
function validateProgramPath(provider: AiProviderId, value: unknown): string {
  if (typeof value !== "string") throw new AiProvidersConfigError("程序位置格式不正确");
  if (value === "") return "";
  if (value.length > MAX_PROGRAM_PATH_LENGTH) throw new AiProvidersConfigError("程序位置太长了");
  if (!isCleanAbsolutePath(value)) throw new AiProvidersConfigError("程序位置需要填写以 / 开头的完整位置");
  if (isAppBinary(value)) throw new AiProvidersConfigError("程序位置不能指向应用本身，请选择官方程序");
  if (basename(value) !== provider) {
    throw new AiProvidersConfigError(`请选择 ${AI_PROVIDER_NAMES[provider]} 程序本身（文件名为 ${provider}）`);
  }
  if (value.split("/").some((part) => SENSITIVE_PROGRAM_DIR_RE.test(part))) {
    throw new AiProvidersConfigError("这个文件夹保存着登录信息，请选择程序安装的位置");
  }
  return value;
}

function validateProviderSettings(provider: AiProviderId, value: unknown): AiProviderSettings {
  const raw = exactObject(value, ["enabled", "model", "effort", "binaryPath"]);
  if (typeof raw.enabled !== "boolean") throw new AiProvidersConfigError("启用开关格式不正确");
  if (provider === "codex" && raw.enabled) {
    throw new AiProvidersConfigError("Codex 暂未开放对话，暂时无法启用");
  }
  if (typeof raw.model !== "string" || (raw.model !== "" && !isModelName(raw.model))) {
    throw new AiProvidersConfigError("模型名称只能包含字母、数字和 . _ : / -，最多 80 个字符");
  }
  if (!(AI_EFFORTS as readonly unknown[]).includes(raw.effort)) throw new AiProvidersConfigError("思考深度不正确");
  return {
    enabled: raw.enabled,
    model: raw.model,
    effort: raw.effort as AiEffort,
    binaryPath: validateProgramPath(provider, raw.binaryPath),
  };
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

/** Returns true when a validated URL points to the local machine over plain http. */
export function isLoopbackApiUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validates an online model service base address.
 * Only allows `https://` addresses or local loopback `http://` (`127.0.0.1`, `localhost`, `[::1]`).
 */
export function validateApiBaseUrl(value: unknown, options: { readonly required?: boolean } = {}): string {
  if (typeof value !== "string") throw new AiProvidersConfigError("服务地址格式不正确");
  const trimmed = value.trim();
  if (trimmed === "") {
    if (options.required) throw new AiProvidersConfigError("请填写服务地址");
    return "";
  }
  if (trimmed.length > MAX_BASE_URL_LENGTH || /\p{Cc}/u.test(trimmed)) {
    throw new AiProvidersConfigError("服务地址格式不正确");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiProvidersConfigError("服务地址格式不正确，请填写完整的网址");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new AiProvidersConfigError("服务地址不能包含账号或密码");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new AiProvidersConfigError("服务地址不能包含查询参数或锚点");
  }
  if (parsed.protocol === "https:") {
    if (!parsed.hostname) throw new AiProvidersConfigError("服务地址格式不正确");
  } else if (parsed.protocol === "http:") {
    if (!isLoopbackHost(parsed.hostname)) {
      throw new AiProvidersConfigError("服务地址仅支持 https:// 加密地址，或本机地址（http://127.0.0.1、http://localhost）");
    }
  } else {
    throw new AiProvidersConfigError("服务地址仅支持 https:// 加密地址，或本机地址（http://127.0.0.1、http://localhost）");
  }
  return trimmed.replace(/\/+$/, "");
}

function validateDisplayName(value: unknown): string {
  if (typeof value !== "string") throw new AiProvidersConfigError("服务名称格式不正确");
  const trimmed = value.trim();
  if (trimmed.length > MAX_DISPLAY_NAME_LENGTH || /\p{Cc}/u.test(trimmed)) {
    throw new AiProvidersConfigError("服务名称最多 40 个字，且不能包含控制字符");
  }
  return trimmed;
}

function validateApiProviderSettings(provider: ApiProviderId, value: unknown): ApiProviderSettings {
  const raw = exactObject(value, ["enabled", "baseUrl", "model", "displayName"]);
  if (typeof raw.enabled !== "boolean") throw new AiProvidersConfigError("启用开关格式不正确");
  const baseUrl = validateApiBaseUrl(raw.baseUrl, { required: provider === "custom" && raw.enabled });
  if (typeof raw.model !== "string" || (raw.model !== "" && !isModelName(raw.model))) {
    throw new AiProvidersConfigError("模型名称只能包含字母、数字和 . _ : / -，最多 80 个字符");
  }
  if (provider === "custom" && raw.enabled && raw.model === "") {
    throw new AiProvidersConfigError("启用自定义兼容服务前，请先填写模型名称");
  }
  return {
    enabled: raw.enabled,
    baseUrl,
    model: raw.model,
    displayName: validateDisplayName(raw.displayName),
  };
}

function normalizePriority(priority: unknown): AnyAiProviderId[] {
  if (!Array.isArray(priority) || new Set(priority).size !== priority.length) {
    throw new AiProvidersConfigError("服务顺序不正确");
  }
  // Backward compatibility: v1 configs saved before online services only listed the 3 local assistants.
  if (priority.length === AI_PROVIDER_IDS.length && priority.every(isProviderId)) {
    return [...priority, ...API_PROVIDER_IDS];
  }
  if (priority.length === ALL_AI_PROVIDER_IDS.length && priority.every(isAnyProviderId)) {
    return [...priority];
  }
  throw new AiProvidersConfigError("服务顺序不正确");
}

function validateApiProvidersMap(value: unknown): Readonly<Record<ApiProviderId, ApiProviderSettings>> {
  if (value === undefined) return DEFAULT_API_PROVIDERS;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AiProvidersConfigError("在线模型服务设置格式不正确");
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new AiProvidersConfigError("在线模型服务设置格式不正确");
  }
  const found = Reflect.ownKeys(value);
  if (found.some((key) => typeof key !== "string" || !isApiProviderId(key))) {
    throw new AiProvidersConfigError("AI 服务设置包含不支持的内容");
  }
  const raw = value as Record<string, unknown>;
  const out = {} as Record<ApiProviderId, ApiProviderSettings>;
  for (const id of API_PROVIDER_IDS) {
    out[id] = Object.hasOwn(raw, id) ? validateApiProviderSettings(id, raw[id]) : DEFAULT_API_PROVIDERS[id];
  }
  return out;
}

/** Checks a complete configuration and returns a clean copy; throws `AiProvidersConfigError` with a plain message. */
export function validateAiProvidersConfig(input: unknown): AiProvidersConfig {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new AiProvidersConfigError("AI 服务设置格式不正确");
  }
  const proto: unknown = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) throw new AiProvidersConfigError("AI 服务设置格式不正确");
  const allowedTop = ["version", "defaultProvider", "autoFallback", "priority", "providers", "apiProviders"];
  const requiredTop = ["version", "defaultProvider", "autoFallback", "priority", "providers"];
  const found = Reflect.ownKeys(input);
  if (found.some((key) => typeof key !== "string" || !allowedTop.includes(key))) {
    throw new AiProvidersConfigError("AI 服务设置包含不支持的内容");
  }
  if (requiredTop.some((key) => !Object.hasOwn(input, key))) throw new AiProvidersConfigError("AI 服务设置不完整");
  const raw = input as Record<string, unknown>;
  if (raw.version !== 1) throw new AiProvidersConfigError("AI 服务设置的版本不受支持");
  if (raw.defaultProvider !== "auto" && !isAnyProviderId(raw.defaultProvider)) {
    throw new AiProvidersConfigError("默认服务不正确");
  }
  if (raw.defaultProvider === "codex") {
    throw new AiProvidersConfigError("Codex 暂未开放对话，不能设为默认服务");
  }
  if (typeof raw.autoFallback !== "boolean") throw new AiProvidersConfigError("自动切换开关格式不正确");
  const priority = normalizePriority(raw.priority);
  const providers = exactObject(raw.providers, AI_PROVIDER_IDS);
  const apiProviders = validateApiProvidersMap(raw.apiProviders);
  return {
    version: 1,
    defaultProvider: raw.defaultProvider,
    autoFallback: raw.autoFallback,
    priority,
    providers: {
      claude: validateProviderSettings("claude", providers.claude),
      copilot: validateProviderSettings("copilot", providers.copilot),
      codex: validateProviderSettings("codex", providers.codex),
    },
    apiProviders,
  };
}

function isAiProvidersConfig(value: unknown): value is AiProvidersConfig {
  try {
    validateAiProvidersConfig(value);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading and saving
// ---------------------------------------------------------------------------------------------------------------

/** The saved settings, or the defaults when nothing was saved yet. Throws when the file is there but unusable. */
export function readAiProvidersConfig(dataDir: string): AiProvidersConfig {
  try {
    const loaded = readStructuredFileInside(dataDir, aiProvidersPath(dataDir), DEFAULT_AI_PROVIDERS_CONFIG, isAiProvidersConfig, {
      strict: true,
      maxBytes: MAX_CONFIG_BYTES,
    });
    return validateAiProvidersConfig(loaded);
  } catch {
    throw new AiProvidersConfigDamagedError();
  }
}

/**
 * Checks and saves the settings. A damaged file is never overwritten, and a newly chosen program place must lead to a
 * usable program right now.
 */
export function writeAiProvidersConfig(dataDir: string, config: unknown): AiProvidersConfig {
  const next = validateAiProvidersConfig(config);
  let previous: AiProvidersConfig;
  try {
    previous = readAiProvidersConfig(dataDir);
  } catch {
    throw new AiProvidersConfigDamagedError(AI_CONFIG_NOT_SAVED_MESSAGE);
  }
  for (const id of AI_PROVIDER_IDS) {
    const path = next.providers[id].binaryPath;
    if (path !== "" && path !== previous.providers[id].binaryPath && resolveSafeProgramPath(id, path) === null) {
      throw new AiProvidersConfigError(`在这个位置找不到可用的 ${AI_PROVIDER_NAMES[id]} 程序，请检查后再保存`);
    }
  }
  writeStructuredFileInside(dataDir, aiProvidersPath(dataDir), next);
  return next;
}

/**
 * Starts over with the default settings after the user asked for it. An unusable file is kept next to the new one under
 * another name; a usable one is left alone. If writing defaults fails after moving the damaged file aside, roll back so
 * the damaged file is not silently replaced by a missing-file default state.
 */
export function restoreDefaultAiProvidersConfig(dataDir: string, now: Date = new Date()): AiProvidersConfig {
  try {
    return readAiProvidersConfig(dataDir);
  } catch {
    const folder = verifiedFolderInside(dataDir, dataDir, false);
    if (folder === null) throw new AiProvidersConfigError("找不到应用的数据文件夹");
    const target = aiProvidersPath(folder);
    const backup = join(folder, `ai-providers.damaged-${now.getTime()}-${randomBytes(4).toString("hex")}.json`);
    // Renaming moves a link itself, never what it points to.
    renameSync(target, backup);
    try {
      writeStructuredFileInside(dataDir, target, DEFAULT_AI_PROVIDERS_CONFIG);
      return DEFAULT_AI_PROVIDERS_CONFIG;
    } catch (error) {
      try {
        renameSync(backup, target);
      } catch {
        // Best-effort rollback if the filesystem itself is failing.
      }
      throw error;
    }
  }
}

export type AiProvidersConfigState = { readonly config: AiProvidersConfig; readonly damaged: boolean };

/**
 * Reads the latest settings on every call, but only opens the file again when it changed: the same settings come back
 * as the very same object, so callers can tell a change by identity.
 */
export function createAiProvidersConfigReader(dataDir: string): () => AiProvidersConfigState {
  let last: { readonly stamp: string; readonly state: AiProvidersConfigState } | null = null;
  return () => {
    let stamp = "missing";
    try {
      const st = lstatSync(aiProvidersPath(dataDir), { bigint: true });
      stamp = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.mode].join(":");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") stamp = "unreadable";
    }
    if (last?.stamp === stamp) return last.state;
    let state: AiProvidersConfigState;
    try {
      state = { config: readAiProvidersConfig(dataDir), damaged: false };
    } catch {
      state = { config: NOTHING_ENABLED_CONFIG, damaged: true };
    }
    last = { stamp, state };
    return state;
  };
}

/** The program places chosen by hand, for the program lookup (symlink targets re-verified at use time). */
export function chosenProgramPaths(config: AiProvidersConfig): Partial<Record<AiProviderId, string>> {
  return Object.fromEntries(
    AI_PROVIDER_IDS.filter(
      (id) => config.providers[id].binaryPath !== "" && resolveSafeProgramPath(id, config.providers[id].binaryPath) !== null,
    ).map((id) => [id, config.providers[id].binaryPath]),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Which assistant answers
// ---------------------------------------------------------------------------------------------------------------

export function isProviderEnabled(config: AiProvidersConfig, id: AnyAiProviderId): boolean {
  return isApiProviderId(id) ? config.apiProviders[id].enabled : config.providers[id].enabled;
}

export function effectiveApiBaseUrl(config: AiProvidersConfig, id: ApiProviderId): string {
  const custom = config.apiProviders[id].baseUrl.trim();
  return custom !== "" ? custom : API_PROVIDER_PRESETS[id].defaultBaseUrl;
}

export function effectiveApiModel(config: AiProvidersConfig, id: ApiProviderId): string {
  const custom = config.apiProviders[id].model.trim();
  return custom !== "" ? custom : API_PROVIDER_PRESETS[id].defaultModel;
}

export function providerDisplayName(config: AiProvidersConfig, id: AnyAiProviderId): string {
  if (!isApiProviderId(id)) return AI_PROVIDER_NAMES[id];
  const preset = API_PROVIDER_PRESETS[id];
  if (preset.editableName) {
    const custom = config.apiProviders[id].displayName.trim();
    if (custom !== "") return custom;
  }
  return preset.name;
}

/** Whether an online model service has valid address and model configuration (ignoring key presence). */
export function isApiProviderConfigComplete(config: AiProvidersConfig, id: ApiProviderId): boolean {
  return effectiveApiBaseUrl(config, id) !== "" && effectiveApiModel(config, id) !== "";
}

/** Whether an online model service requires a Keychain key to operate (loopback custom services may run keyless). */
export function apiProviderRequiresKey(config: AiProvidersConfig, id: ApiProviderId): boolean {
  if (id !== "custom") return true;
  const url = effectiveApiBaseUrl(config, id);
  return url === "" || !isLoopbackApiUrl(url);
}

/** Whether an online model service is enabled, completely configured, and has a key when required. */
export function isApiProviderReady(config: AiProvidersConfig, id: ApiProviderId, hasKey: boolean): boolean {
  if (!config.apiProviders[id].enabled) return false;
  if (!isApiProviderConfigComplete(config, id)) return false;
  return hasKey || !apiProviderRequiresKey(config, id);
}

export type ProviderOrder = {
  /** Enabled assistants in the order they may be tried; one that is switched off is never in here. */
  readonly order: readonly AnyAiProviderId[];
  /** Why nothing may be used, in plain words; null when `order` has at least one entry. */
  readonly error: string | null;
};

export function resolveProviderOrder(config: AiProvidersConfig, overrideProvider?: AiProviderChoice): ProviderOrder {
  const enabled = config.priority.filter((id) => isProviderEnabled(config, id));
  const first = overrideProvider ?? config.defaultProvider;
  if (first !== "auto") {
    const usable = isProviderEnabled(config, first);
    if (!usable && (overrideProvider !== undefined || !config.autoFallback)) {
      return {
        order: [],
        error: `${providerDisplayName(config, first)} 已停用，请在设置的「AI 服务」里开启，或换一个服务。`,
      };
    }
    if (usable) {
      return { order: config.autoFallback ? [first, ...enabled.filter((id) => id !== first)] : [first], error: null };
    }
  }
  return enabled.length > 0
    ? { order: enabled, error: null }
    : { order: [], error: "所有 AI 服务都已停用，请在设置的「AI 服务」里开启。" };
}

/** What the user picked for one question; anything left out follows the saved settings. */
export type AssistantChoice = {
  readonly provider?: AiProviderChoice;
  /** Only together with one named provider; empty means that service's own default. */
  readonly model?: string;
  readonly effort?: AiEffort;
};

/** Checks the optional choice of one question; returns undefined when nothing was chosen. */
export function validateAssistantChoice(input: {
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly effort?: unknown;
}): AssistantChoice | undefined {
  const { provider, model, effort } = input;
  if (provider !== undefined && provider !== "auto" && !isAnyProviderId(provider)) {
    throw new AiProvidersConfigError("AI 服务不正确");
  }
  if (model !== undefined && (typeof model !== "string" || (model !== "" && !isModelName(model)))) {
    throw new AiProvidersConfigError("模型名称不正确");
  }
  if (effort !== undefined && !(AI_EFFORTS as readonly unknown[]).includes(effort)) {
    throw new AiProvidersConfigError("思考深度不正确");
  }
  if (model !== undefined && model !== "" && (provider === undefined || provider === "auto")) {
    throw new AiProvidersConfigError("请先选择 AI 服务，再选择模型");
  }
  if (provider === undefined && model === undefined && effort === undefined) return undefined;
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort: effort as AiEffort } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Model choices offered in the window
// ---------------------------------------------------------------------------------------------------------------

export type ModelOption = { readonly value: string; readonly label: string };

export const FOLLOW_SERVICE_DEFAULT: ModelOption = Object.freeze({ value: "", label: "跟随服务默认" });

/** A short list of well-known names. What the service itself reports is added as soon as a conversation has run. */
const PRESET_MODELS: Readonly<Record<AiProviderId, readonly ModelOption[]>> = {
  claude: [
    { value: "opus", label: "Opus（能力最强）" },
    { value: "sonnet", label: "Sonnet（均衡）" },
    { value: "haiku", label: "Haiku（更快）" },
  ],
  copilot: [
    { value: "claude-sonnet-5.5", label: "Claude Sonnet 5.5" },
    { value: "claude-opus-5.5", label: "Claude Opus 5.5" },
    { value: "gpt-5.4", label: "GPT-5.4" },
  ],
  codex: [],
};

const MAX_MODEL_OPTIONS = 60;

/** Keeps only names that can be saved and labels that read as plain text. */
export function cleanModelOptions(options: readonly { readonly value: unknown; readonly label?: unknown }[]): ModelOption[] {
  const out: ModelOption[] = [];
  for (const { value, label } of options) {
    if (typeof value !== "string" || !isModelName(value) || value === "default" || out.some((o) => o.value === value)) continue;
    const text = typeof label === "string" ? label.replace(/\s+/g, " ").trim() : "";
    const plain = text.length > 0 && text.length <= 60 && !/\p{Cc}/u.test(text) && findP7ForbiddenTerms(text).length === 0;
    out.push({ value, label: plain ? text : value });
    if (out.length >= MAX_MODEL_OPTIONS) break;
  }
  return out;
}

/** 「跟随服务默认」, then what the service reported, then the well-known names, then the saved one; each name once. */
export function modelOptions(provider: AiProviderId, reported: readonly ModelOption[] = [], saved = ""): ModelOption[] {
  const known = cleanModelOptions([...reported, ...PRESET_MODELS[provider], ...(saved ? [{ value: saved }] : [])]);
  return [FOLLOW_SERVICE_DEFAULT, ...known];
}

/** Preset models for an online model service, plus the user's saved custom model when not already listed. */
export function apiModelOptions(provider: ApiProviderId, saved = ""): ModelOption[] {
  const preset = API_PROVIDER_PRESETS[provider];
  return cleanModelOptions([...preset.models, ...(saved ? [{ value: saved }] : [])]);
}

// ---------------------------------------------------------------------------------------------------------------
// Arguments of the window's channels
// ---------------------------------------------------------------------------------------------------------------

export type AiProvidersProbeRequest = { readonly provider?: AiProviderId; readonly refresh: boolean };

/** `probe(options?)`: a real check unless `refresh: false`; for one service, or for all of them. */
export function parseProbeArgs(args: readonly unknown[]): AiProvidersProbeRequest {
  const refuse = (): never => {
    throw new AiProvidersConfigError("参数格式不正确");
  };
  if (args.length > 1) return refuse();
  const raw = args[0];
  if (raw === undefined) return { refresh: true };
  if (typeof raw !== "object" || raw === null || Object.getPrototypeOf(raw) !== Object.prototype) return refuse();
  const { provider, refresh, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return refuse();
  if (provider !== undefined && !isProviderId(provider)) return refuse();
  if (refresh !== undefined && typeof refresh !== "boolean") return refuse();
  return { ...(provider !== undefined ? { provider } : {}), refresh: refresh ?? true };
}

/** `save(config)`, or `save(null, { restoreDefaults: true })` after the settings file was damaged. */
export function saveAiProvidersFromArgs(dataDir: string, args: readonly unknown[]): AiProvidersConfig {
  if (args.length === 2) {
    const options = args[1];
    const asked =
      args[0] === null &&
      typeof options === "object" &&
      options !== null &&
      Object.keys(options).join() === "restoreDefaults" &&
      (options as { restoreDefaults: unknown }).restoreDefaults === true;
    if (!asked) throw new AiProvidersConfigError("参数格式不正确");
    return restoreDefaultAiProvidersConfig(dataDir);
  }
  if (args.length !== 1) throw new AiProvidersConfigError("参数格式不正确");
  return writeAiProvidersConfig(dataDir, args[0]);
}

function validateAuthInput(value: unknown): string {
  if (typeof value !== "string") throw new AiProvidersConfigError("访问密钥格式不正确");
  const trimmed = value.trim();
  if (trimmed === "") throw new AiProvidersConfigError("请先填写访问密钥");
  if (trimmed.length > MAX_AUTH_VALUE_LENGTH || /[\s\p{Cc}]/u.test(trimmed)) {
    throw new AiProvidersConfigError("访问密钥格式不正确，请粘贴完整的密钥且不要包含空格或换行");
  }
  return trimmed;
}

export type SaveApiKeyRequest =
  | { readonly provider: ApiProviderId; readonly clear: true }
  | { readonly provider: ApiProviderId; readonly clear: false; readonly value: string };

/** `saveApiKey({ provider, value })` or `saveApiKey({ provider, clear: true })`. */
export function parseSaveApiKeyArgs(args: readonly unknown[]): SaveApiKeyRequest {
  if (args.length !== 1) throw new AiProvidersConfigError("参数格式不正确");
  const raw = args[0];
  if (typeof raw !== "object" || raw === null || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new AiProvidersConfigError("参数格式不正确");
  }
  const { provider, value, clear, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new AiProvidersConfigError("参数格式不正确");
  if (!isApiProviderId(provider)) throw new AiProvidersConfigError("在线模型服务不正确");
  if (clear === true) {
    if (value !== undefined) throw new AiProvidersConfigError("参数格式不正确");
    return { provider, clear: true };
  }
  if (clear !== undefined && clear !== false) throw new AiProvidersConfigError("参数格式不正确");
  return { provider, clear: false, value: validateAuthInput(value) };
}

export type TestApiProviderRequest = {
  readonly provider: ApiProviderId;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly value?: string;
};

/** `testApiProvider({ provider, baseUrl?, model?, value? })`. */
export function parseTestApiProviderArgs(args: readonly unknown[]): TestApiProviderRequest {
  if (args.length !== 1) throw new AiProvidersConfigError("参数格式不正确");
  const raw = args[0];
  if (typeof raw !== "object" || raw === null || Object.getPrototypeOf(raw) !== Object.prototype) {
    throw new AiProvidersConfigError("参数格式不正确");
  }
  const { provider, baseUrl, model, value, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw new AiProvidersConfigError("参数格式不正确");
  if (!isApiProviderId(provider)) throw new AiProvidersConfigError("在线模型服务不正确");
  const cleanedBaseUrl = baseUrl !== undefined ? validateApiBaseUrl(baseUrl, { required: false }) : undefined;
  if (model !== undefined && (typeof model !== "string" || (model !== "" && !isModelName(model)))) {
    throw new AiProvidersConfigError("模型名称只能包含字母、数字和 . _ : / -，最多 80 个字符");
  }
  const cleanedValue =
    value !== undefined && typeof value === "string" && value.trim() === ""
      ? undefined
      : value !== undefined
        ? validateAuthInput(value)
        : undefined;
  return {
    provider,
    ...(cleanedBaseUrl !== undefined && cleanedBaseUrl !== "" ? { baseUrl: cleanedBaseUrl } : {}),
    ...(model !== undefined && model !== "" ? { model } : {}),
    ...(cleanedValue !== undefined ? { value: cleanedValue } : {}),
  };
}
