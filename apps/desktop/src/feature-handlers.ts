import type { DatabaseSync } from "node:sqlite";
import type { AiProviderId } from "@chaosland/ai";
import type { SecretStore } from "@chaosland/connectors";
import { HostCommandError } from "@chaosland/host/protocol";
import type { SocketCommandContext, SocketHandlers } from "@chaosland/host/server";
import { type Currency, instantFromDate } from "@chaosland/kernel";
import { LYNCH_CATEGORIES, type LynchCategory } from "@chaosland/lynch";
import { SCREEN_MARKETS, type ScreenMarket } from "@chaosland/screenshot";
import {
  CATEGORY_OPTIONS,
  detectProviders,
  evaluateLynchView,
  listLynchCandidates,
  type ProviderDetection,
  type ProvidersResult,
  type QaAnswer,
  toProviderViews,
} from "./advisor-engine.js";
import { type AdvisorHostService, getLatestScheduledReport, getReport, listReports, listTasks } from "./advisor-service.js";
import {
  type AssistantBridge,
  type AssistantHistoryTurn,
  AssistantUserError,
  type ThesisConversationHistoryEntry,
} from "./ai-bridge.js";
import {
  AI_PROVIDER_IDS,
  AiProvidersConfigError,
  type AiProvidersConfigState,
  API_PROVIDER_IDS,
  type ApiProviderId,
  type AssistantChoice,
  chosenProgramPaths,
  DEFAULT_AI_PROVIDERS_CONFIG,
  isApiProviderReady,
  parseSaveApiKeyArgs,
  parseTestApiProviderArgs,
  providerDisplayName,
  resolveProviderOrder,
  validateAssistantChoice,
} from "./ai-providers-config.js";
import {
  type AiProvidersState,
  type ApiProviderKeyMeta,
  type ApiProviderTestSnapshot,
  buildAiProvidersState,
} from "./ai-providers-state.js";
import { type ChatProgressMessage, createProgressReporter } from "./chat-progress.js";
import {
  type CognitionHostService,
  formatLocalTime,
  getNote,
  getNoteRef,
  listHoldingChanges,
  listNotes,
  noteDiff,
  noteHistory,
  THESIS_STATUS_VALUES,
} from "./cognition-service.js";
import { CONNECTOR_KIND_INFO, CONNECTOR_KINDS, type ConnectorHostService, listSources } from "./connector-service.js";
import type { LedgerLayout } from "./data-layout.js";
import type { LedgerMode } from "./desktop-protocol.js";
import { hostTimeout, MAX_CHAT_QUESTION_LENGTH } from "./feature-protocol.js";
import {
  bool,
  hhmm,
  instantParam,
  instrumentCode,
  int,
  modeOf,
  type Obj,
  oneOf,
  opaqueId,
  optDate,
  optInt,
  optOneOf,
  optStr,
  paramsObject,
  str,
  strList,
} from "./feature-validation.js";
import {
  clearApiKeySecret,
  readAllApiKeyMeta,
  saveApiKeySecret,
  type TestApiProviderResult,
  testApiProviderConnection,
} from "./http-llm-client.js";
import {
  listMasterSummaries,
  MASTER_IDS,
  type MasterId,
  NON_LYNCH_MASTER_IDS,
  type NonLynchMasterId,
} from "./master-personas.js";
import { localDateTimeToInstant } from "./portfolio-view.js";
import {
  EDITABLE_FIELDS,
  type EditableField,
  listImportAccounts,
  type PictureReader,
  type ScreenshotHostService,
  type TextReader,
} from "./screenshot-service.js";

// Socket handlers for the P7 features. Every handler validates its params against a fixed allow-list first.

const MAX_NOTE_FIELD = 3000;

// ---------------------------------------------------------------------------------------------------------------
// Reader (read-only)
// ---------------------------------------------------------------------------------------------------------------

export type ReaderModeContext = {
  readonly mode: LedgerMode;
  readonly db: DatabaseSync;
  readonly layout: LedgerLayout;
  readonly timeZone: string;
  readonly displayCurrency: () => Currency;
};

/**
 * The reader only reads: it never starts other programs and never writes files. Checking the local assistants and
 * asking questions are host commands.
 */
export type ReaderFeatureOptions = {
  readonly getContext: (mode: LedgerMode) => ReaderModeContext;
  readonly now?: () => Date;
};

export function createReaderFeatureHandlers(options: ReaderFeatureOptions): SocketHandlers {
  const now = options.now ?? (() => new Date());
  const ctxFor = (obj: Obj) => options.getContext(modeOf(obj));
  const notesCtx = (c: ReaderModeContext) => ({ mode: c.mode, db: c.db, notesDir: c.layout.notesDir, timeZone: c.timeZone, now });

  return {
    "notes.list": (params) => {
      const p = paramsObject(params, ["query", "status", "includeArchived"]);
      const c = ctxFor(p);
      return listNotes(notesCtx(c), {
        query: optStr(p, "query", { max: 100, label: "搜索词" }) ?? "",
        status: optOneOf(p, "status", THESIS_STATUS_VALUES, "状态") ?? null,
        includeArchived: bool(p, "includeArchived", false),
      });
    },
    "notes.get": (params) => {
      const p = paramsObject(params, ["instrument", "archived", "revision"]);
      const c = ctxFor(p);
      return getNote(notesCtx(c), {
        instrument: instrumentCode(p, "instrument"),
        archived: bool(p, "archived", false),
        revision: optInt(p, "revision", { min: 1, label: "版本号" }) ?? null,
      });
    },
    "notes.ref": (params) => {
      const p = paramsObject(params, ["instrument", "revision"]);
      return getNoteRef(notesCtx(ctxFor(p)), {
        instrument: instrumentCode(p, "instrument"),
        revision: int(p, "revision", { min: 1, label: "版本号" }),
      });
    },
    "notes.history": (params) => {
      const p = paramsObject(params, ["instrument", "archived"]);
      return noteHistory(notesCtx(ctxFor(p)), {
        instrument: instrumentCode(p, "instrument"),
        archived: bool(p, "archived", false),
      });
    },
    "notes.diff": (params) => {
      const p = paramsObject(params, ["instrument", "archived", "fromRevision", "toRevision"]);
      return noteDiff(notesCtx(ctxFor(p)), {
        instrument: instrumentCode(p, "instrument"),
        archived: bool(p, "archived", false),
        fromRevision: int(p, "fromRevision", { min: 1, label: "版本号" }),
        toRevision: int(p, "toRevision", { min: 1, label: "版本号" }),
      });
    },
    "notes.changes": (params) => {
      const p = paramsObject(params, []);
      return listHoldingChanges(notesCtx(ctxFor(p)));
    },
    "screenshot.accounts": (params) => {
      const p = paramsObject(params, []);
      const c = ctxFor(p);
      return { ledgerMode: c.mode, ...listImportAccounts(c.db) };
    },
    "advisor.candidates": (params) => {
      const p = paramsObject(params, []);
      const c = ctxFor(p);
      return { ledgerMode: c.mode, candidates: listLynchCandidates(c.db), categories: CATEGORY_OPTIONS };
    },
    "advisor.masters": (params) => {
      const p = paramsObject(params, []);
      const c = ctxFor(p);
      return { ledgerMode: c.mode, masters: listMasterSummaries() };
    },
    "advisor.lynch": (params) => {
      const p = paramsObject(params, ["instrumentId", "category"]);
      const c = ctxFor(p);
      return evaluateLynchView(c.db, {
        mode: c.mode,
        instrumentId: int(p, "instrumentId", { min: 1, label: "标的" }),
        knownAt: instantFromDate(now()),
        category: (optOneOf(p, "category", LYNCH_CATEGORIES, "企业分类") ?? null) as LynchCategory | null,
        timeZone: c.timeZone,
      });
    },
    "advisor.reports": (params) => {
      const p = paramsObject(params, []);
      const c = ctxFor(p);
      return listReports(c.mode, c.layout.reportsDir, c.timeZone);
    },
    "advisor.report": (params) => {
      const p = paramsObject(params, ["id"]);
      const c = ctxFor(p);
      return { ledgerMode: c.mode, report: getReport(c.layout.reportsDir, opaqueId(p, "id", "报告编号")) };
    },
    "advisor.latestScheduledReport": (params) => {
      const p = paramsObject(params, []);
      const c = ctxFor(p);
      return getLatestScheduledReport(c.mode, c.layout.reportsDir, c.timeZone);
    },
    "advisor.tasks": (params) => {
      const p = paramsObject(params, []);
      const c = ctxFor(p);
      return listTasks(c.mode, c.layout.tasksFile, c.timeZone, c.layout.taskRunsFile);
    },
    "sources.list": (params) => {
      const p = paramsObject(params, []);
      const c = ctxFor(p);
      return listSources(c.mode, c.layout.connectorsFile, c.timeZone);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Host (sole writer)
// ---------------------------------------------------------------------------------------------------------------

export type HostModeServices = {
  readonly mode: LedgerMode;
  readonly screenshot: ScreenshotHostService;
  readonly cognition: CognitionHostService;
  readonly advisor: AdvisorHostService;
  readonly connectors: ConnectorHostService;
  /** The locked local assistant (formal ledger only); null in the demo ledger. */
  readonly assistant: AssistantBridge | null;
};

export type HostFeatureOptions = {
  readonly getServices: (mode: LedgerMode) => Promise<HostModeServices>;
  readonly onSourcesChanged: (mode: LedgerMode) => void;
  /** Automated runs never start the real assistants. */
  readonly stubProviders: boolean;
  readonly timeZone: string;
  readonly now?: () => Date;
  /** Test seam for the local assistant check. */
  readonly detect?: typeof detectProviders;
  /** The latest assistant settings of this device; the defaults when left out. */
  readonly getAiConfig?: () => AiProvidersConfigState;
  /** Test seam: shorten the request-level wait before cancelling the local assistant. */
  readonly requestTimeoutMs?: (cmd: string) => number;
  /** Hears what is happening while a question is being answered (shown live, never saved). */
  readonly onChatProgress?: (message: ChatProgressMessage) => void;
  /** Hands host-entry the answer to main's internal question about the state of the assistants. */
  readonly onRegisterAiState?: (state: (params: unknown) => Promise<AiProvidersState>) => void;
  /** Hands host-entry the internal handler for saving or clearing an online model key in Keychain. */
  readonly onRegisterAiSaveKey?: (saveKey: (params: unknown) => Promise<AiProvidersState>) => void;
  /** Hands host-entry the internal handler for testing an online model service connection. */
  readonly onRegisterAiTestApi?: (
    testApi: (params: unknown) => Promise<TestApiProviderResult & { readonly state: AiProvidersState }>,
  ) => void;
  /** Keychain-backed store for online model service keys (host-internal). */
  readonly aiSecretStore?: SecretStore;
  /** Proxy-aware fetch for online model service probes. */
  readonly aiFetchImpl?: typeof fetch;
  /** Registers a hook so host-entry can cancel in-flight questions for one ledger when switching ledgers. */
  readonly onRegisterCancelAsking?: (cancelForMode: (mode: LedgerMode) => void) => void;
};

/** Largest dropped picture accepted over the socket (base64 text of a 20 MB picture). */
const MAX_IMAGE_BASE64 = Math.ceil((20 * 1024 * 1024) / 3) * 4;
const BASE64_TEXT = /^[A-Za-z0-9+/]*={0,2}$/;

function imageBytesParam(p: Obj): Uint8Array {
  const raw = p.imageBase64;
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_IMAGE_BASE64 || !BASE64_TEXT.test(raw)) {
    throw new HostCommandError("bad-request", "图片内容不正确");
  }
  return new Uint8Array(Buffer.from(raw, "base64"));
}

const ASSISTANT_NOT_READY_PICTURE = "本机 AI 不可用（需安装并登录 Copilot 或 Claude），未自动识别。";
const ASSISTANT_NOT_READY_SUGGEST = "本机 AI 不可用（需安装并登录 Copilot 或 Claude）。";
const ASSISTANT_FALLBACK_NOTE = "本机 AI 未响应，已改用本地问答";

/**
 * Optional earlier exchanges of the same conversation, oldest first: `[{ question, answer }]`. They only give the
 * assistant context; the bridge keeps the last few and shortens them. Left out by older callers.
 */
function historyParam(p: Obj): AssistantHistoryTurn[] {
  const raw = p.history;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 50) throw new HostCommandError("bad-request", "对话记录格式不正确");
  return raw.map((item: unknown) => {
    if (item === undefined || item === null) throw new HostCommandError("bad-request", "对话记录格式不正确");
    const turn = paramsObject(item, ["question", "answer"]);
    return {
      question: str(turn, "question", { max: MAX_CHAT_QUESTION_LENGTH, multiline: true, label: "对话记录" }),
      answer: optStr(turn, "answer", { max: 20_000, multiline: true, label: "对话记录" }) ?? "",
    };
  });
}

/** Optional choice of service, model and thinking effort for one question. */
function choiceParam(p: Obj): AssistantChoice | undefined {
  try {
    return validateAssistantChoice({ provider: p.provider, model: p.model, effort: p.effort });
  } catch (error) {
    throw new HostCommandError("notice", error instanceof AiProvidersConfigError ? error.message : "AI 服务选项不正确");
  }
}

const NOTE_CHAT_ROLES = ["user", "assistant"] as const;

function noteConversationHistoryParam(p: Obj): ThesisConversationHistoryEntry[] {
  const raw = p.history;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 30) throw new HostCommandError("bad-request", "对话记录格式不正确");
  return raw.map((item: unknown) => {
    if (item === undefined || item === null) throw new HostCommandError("bad-request", "对话记录格式不正确");
    const entry = paramsObject(item, ["role", "text"]);
    const role = oneOf(entry, "role", NOTE_CHAT_ROLES, "发言角色");
    const text = str(entry, "text", { max: 4000, multiline: true, label: "对话内容" });
    return { role, text };
  });
}

function noteForm(p: Obj) {
  return {
    instrument: instrumentCode(p, "instrument"),
    status: oneOf(p, "status", THESIS_STATUS_VALUES, "状态"),
    since: optDate(p, "since"),
    reviewBy: optDate(p, "reviewBy"),
    falsifiers: strList(p, "falsifiers", { maxItems: 20, maxLength: 200, label: "证伪条件" }),
    buyThesis: optStr(p, "buyThesis", { max: MAX_NOTE_FIELD, multiline: true, label: "核心买入逻辑" }) ?? "",
    assumptions: optStr(p, "assumptions", { max: MAX_NOTE_FIELD, multiline: true, label: "关键假设" }) ?? "",
    sellCriteria: optStr(p, "sellCriteria", { max: MAX_NOTE_FIELD, multiline: true, label: "卖出条件" }) ?? "",
  };
}

const DECIMAL_TEXT = /^-?[0-9][0-9,]*(?:\.[0-9]+)?$/;

function decimalText(p: Obj, key: string, label: string, optional: boolean): string | null {
  const v = optStr(p, key, { max: 40, label });
  if (v === undefined || v === "") {
    if (optional) return null;
    throw new HostCommandError("notice", `请填写${label}`);
  }
  if (!DECIMAL_TEXT.test(v.trim())) throw new HostCommandError("notice", `${label}只能填写数字`);
  return v.trim();
}

/**
 * Runs one request that may start the local assistant with a cancel signal that fires when the window's wait for
 * this request runs out (same limit as the window uses) or when the window's connection goes away — whichever comes
 * first. The assistant bridge then stops its process right away instead of finishing for nobody (P1-5).
 */
export async function withAssistantCancel<T>(
  cmd: string,
  context: SocketCommandContext | undefined,
  options: Pick<HostFeatureOptions, "requestTimeoutMs">,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const limit = options.requestTimeoutMs?.(cmd) ?? hostTimeout(cmd);
  const timer = setTimeout(() => controller.abort(), limit);
  const onDisconnect = () => controller.abort();
  if (context?.signal.aborted) controller.abort();
  else context?.signal.addEventListener("abort", onDisconnect, { once: true });
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    context?.signal.removeEventListener("abort", onDisconnect);
  }
}

export function createHostFeatureHandlers(options: HostFeatureOptions): SocketHandlers {
  const svc = (p: Obj) => options.getServices(modeOf(p));
  const draftId = (p: Obj) => opaqueId(p, "draftId", "草稿编号");
  const now = options.now ?? (() => new Date());
  const DEFAULT_AI_STATE: AiProvidersConfigState = { config: DEFAULT_AI_PROVIDERS_CONFIG, damaged: false };
  const aiSettings = () => options.getAiConfig?.() ?? DEFAULT_AI_STATE;
  /** What the last check found, per assistant, and the settings it was made with. */
  const checks = new Map<AiProviderId, { at: number; key: string; found: ProviderDetection | null }>();
  /** In-memory connection test status per online model service (never persisted to disk). */
  const apiTestResults = new Map<ApiProviderId, ApiProviderTestSnapshot>();
  let checking: Promise<unknown> | null = null;
  /** Questions being answered right now, keyed by `${mode}:${clientId}` (or `${mode}:anon:${attemptId}`). */
  const asking = new Map<string, AbortController>();
  options.onRegisterCancelAsking?.((mode) => {
    const prefix = `${mode}:`;
    for (const [key, controller] of asking) {
      if (key.startsWith(prefix)) {
        controller.abort();
        asking.delete(key);
      }
    }
  });
  const loadApiKeyMetas = async (): Promise<Partial<Record<ApiProviderId, ApiProviderKeyMeta>>> => {
    if (!options.aiSecretStore) return {};
    const raw = await readAllApiKeyMeta(options.aiSecretStore);
    const out: Partial<Record<ApiProviderId, ApiProviderKeyMeta>> = {};
    for (const id of API_PROVIDER_IDS) {
      const base = raw[id];
      out[id] = {
        hasKey: base.hasKey,
        keyTail: base.keyTail,
        lastTest: apiTestResults.get(id) ?? null,
      };
    }
    return out;
  };
  const readyApiProviders = async (): Promise<ApiProviderId[]> => {
    if (!options.aiSecretStore) return [];
    const { config, damaged } = aiSettings();
    if (damaged) return [];
    const metas = await loadApiKeyMetas();
    return API_PROVIDER_IDS.filter((id) => isApiProviderReady(config, id, metas[id]?.hasKey ?? false));
  };
  /**
   * Looks at the assistants whose last check is older than five minutes, was made with other settings, or is asked for
   * again (`refresh`, for all or for `only` one). One that is switched off is never started, only looked for.
   */
  const loadDetections = async (refresh: boolean, only?: AiProviderId): Promise<readonly ProviderDetection[]> => {
    // Someone else is checking right now: their result will do.
    if (!refresh && checking) await checking.catch(() => undefined);
    const { config } = aiSettings();
    const keyOf = (id: AiProviderId) => `${config.providers[id].enabled}:${config.providers[id].binaryPath}`;
    const due = AI_PROVIDER_IDS.filter((id) => {
      if (refresh && (only === undefined || only === id)) return true;
      const last = checks.get(id);
      return !last || last.key !== keyOf(id) || Date.now() - last.at >= 5 * 60_000;
    });
    if (due.length > 0) {
      const run = (options.detect ?? detectProviders)({
        stub: options.stubProviders,
        providers: due,
        disabled: due.filter((id) => !config.providers[id].enabled),
        programPaths: chosenProgramPaths(config),
      });
      checking = run;
      try {
        const found = await run;
        for (const id of due) {
          checks.set(id, { at: Date.now(), key: keyOf(id), found: found.find((d) => d.provider === id) ?? null });
        }
      } finally {
        if (checking === run) checking = null;
      }
    }
    return (["claude", "codex", "copilot"] as const).flatMap((id) => checks.get(id)?.found ?? []);
  };
  const checkedAt = () => new Date(Math.max(0, ...[...checks.values()].map((c) => c.at)));
  const loadProviders = async (refresh: boolean): Promise<ProvidersResult> => {
    const detections = await loadDetections(refresh);
    const { config } = aiSettings();
    const disabled = AI_PROVIDER_IDS.filter((id) => !config.providers[id].enabled);
    return toProviderViews(detections, options.now ? now() : checkedAt(), options.timeZone, disabled);
  };
  const readyAssistant = async (s: HostModeServices, choice?: AssistantChoice): Promise<AssistantBridge | null> => {
    if (!s.assistant || options.stubProviders) return null;
    const [result, onlineReady] = await Promise.all([loadProviders(false).catch(() => null), readyApiProviders()]);
    const localReady = (result?.providers ?? []).filter((v) => v.status === "logged_in").map((v) => v.provider);
    return s.assistant.available([...localReady, ...onlineReady], choice?.provider) ? s.assistant : null;
  };
  const buildCurrentAiState = async (refresh: boolean, only?: AiProviderId): Promise<AiProvidersState> => {
    const [detections, apiKeys, { assistant }] = await Promise.all([
      loadDetections(refresh, only),
      loadApiKeyMetas(),
      options.getServices("live"),
    ]);
    return buildAiProvidersState({
      settings: aiSettings(),
      detections,
      installed: assistant && !options.stubProviders ? (id) => assistant.installed(id) : null,
      reportedModels: (id) => assistant?.reportedModels(id) ?? [],
      apiKeys,
      checkedAt: checkedAt(),
      timeZone: options.timeZone,
    });
  };
  /**
   * The whole state of the 「AI 服务」 card. Not a feature command (no window channel leads here): host-entry offers it to
   * main alone. It always describes this device, whichever ledger is open.
   */
  options.onRegisterAiState?.(async (params) => {
    const p = paramsObject(params, ["provider", "refresh"]);
    const only = optOneOf(p, "provider", AI_PROVIDER_IDS, "AI 服务");
    return buildCurrentAiState(bool(p, "refresh", false), only);
  });
  options.onRegisterAiSaveKey?.(async (params) => {
    if (!options.aiSecretStore) throw new HostCommandError("failed", "系统钥匙串暂不可用");
    let req: ReturnType<typeof parseSaveApiKeyArgs>;
    try {
      req = parseSaveApiKeyArgs([params]);
    } catch (error) {
      throw new HostCommandError("notice", error instanceof AiProvidersConfigError ? error.message : "参数格式不正确");
    }
    if (req.clear) await clearApiKeySecret(options.aiSecretStore, req.provider);
    else await saveApiKeySecret(options.aiSecretStore, req.provider, req.value);
    apiTestResults.delete(req.provider);
    return buildCurrentAiState(false);
  });
  options.onRegisterAiTestApi?.(async (params) => {
    if (!options.aiSecretStore) throw new HostCommandError("failed", "系统钥匙串暂不可用");
    let req: ReturnType<typeof parseTestApiProviderArgs>;
    try {
      req = parseTestApiProviderArgs([params]);
    } catch (error) {
      throw new HostCommandError("notice", error instanceof AiProvidersConfigError ? error.message : "参数格式不正确");
    }
    const result = await testApiProviderConnection({
      config: aiSettings().config,
      provider: req.provider,
      secretStore: options.aiSecretStore,
      ...(req.baseUrl !== undefined ? { baseUrlOverride: req.baseUrl } : {}),
      ...(req.model !== undefined ? { modelOverride: req.model } : {}),
      ...(req.value !== undefined ? { keyOverride: req.value } : {}),
      ...(options.aiFetchImpl ? { fetchImpl: options.aiFetchImpl } : {}),
    });
    apiTestResults.set(req.provider, {
      ok: result.ok,
      message: result.message,
      testedTime: formatLocalTime(now().toISOString(), options.timeZone),
    });
    const state = await buildCurrentAiState(false);
    return { ...result, state };
  });
  /** Formal ledger: the locked local assistant reads pictures when it is ready; otherwise the honest reason. */
  const pictureReader = async (s: HostModeServices, signal: AbortSignal): Promise<PictureReader | undefined> => {
    if (s.mode !== "live") return undefined;
    const assistant = await readyAssistant(s);
    if (!assistant) return { kind: "unavailable", reason: ASSISTANT_NOT_READY_PICTURE };
    return { kind: "ready", label: "本机 AI 助手", transcribe: (input) => assistant.transcribe({ ...input, signal }) };
  };
  /** Formal ledger with a ready assistant only; otherwise the built-in rules read the text. */
  const textReader = async (s: HostModeServices, signal: AbortSignal): Promise<TextReader | undefined> => {
    if (s.mode !== "live") return undefined;
    const assistant = await readyAssistant(s);
    if (!assistant) return undefined;
    return { label: "本机 AI 助手", transcribe: (input) => assistant.transcribeText({ ...input, signal }) };
  };
  const answerQuestion = async (
    p: Obj,
    s: HostModeServices,
    context: SocketCommandContext | undefined,
    progress: ReturnType<typeof createProgressReporter>,
  ): Promise<QaAnswer> => {
    progress.stage("thinking");
    const question = str(p, "question", { max: MAX_CHAT_QUESTION_LENGTH, label: "问题", multiline: true }).trim();
    const history = historyParam(p);
    const view = paramsObject(p.view, ["page", "symbol", "date"]);
    const page = optOneOf(view, "page", ["持仓与变化", "截图导入", "持仓逻辑", "投资顾问", "同步", "设置"] as const, "当前页面");
    const symbol = optStr(view, "symbol", { max: 60, label: "当前标的" });
    const date = optDate(view, "date");
    const cutoff = date ? localDateTimeToInstant(date, "23:59", options.timeZone) : undefined;
    const hint = page
      ? `当前页面：${page}${symbol ? `；当前选中标的：${symbol}` : ""}${date ? `；正在查看历史记录 ${date}（当地时间截止 ${cutoff}）` : ""}。`
      : undefined;
    const choice = choiceParam(p);
    const picked = choice?.provider;
    if (s.assistant && picked !== undefined && picked !== "auto") {
      // A service picked for this very question is used or refused plainly, never quietly swapped for local rules.
      if (picked === "codex") throw new HostCommandError("notice", "Codex 暂未开放对话，请换一个 AI 服务。");
      const currentSettings = aiSettings();
      if (currentSettings.damaged) {
        throw new HostCommandError("notice", "AI 服务设置文件已损坏，请先到「设置」中恢复默认设置。");
      }
      const { error } = resolveProviderOrder(currentSettings.config, picked);
      if (error !== null) throw new HostCommandError("notice", error);
    }
    const offlineQuestion = symbol ? question.replace(/当前选中(?:的标的|标的)?|这只(?:股票|标的)?|这个标的/g, symbol) : question;
    const assistant = await readyAssistant(s, choice);
    if (!assistant && s.assistant && !options.stubProviders && picked !== undefined && picked !== "auto") {
      const name = providerDisplayName(aiSettings().config, picked);
      throw new HostCommandError("notice", `${name} 现在不可用，请在设置的「AI 服务」里检测或核对配置，或换一个服务。`);
    }
    if (assistant) {
      try {
        return await withAssistantCancel("advisor.ask", context, options, (signal) =>
          assistant.ask(question, signal, hint, history, progress, choice),
        );
      } catch (err) {
        if (err instanceof HostCommandError) throw err;
        if (context?.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
          throw new HostCommandError("notice", "已取消本次提问");
        }
        // Invalidate cached provider probe so logout/auth failures refresh on the next check.
        checks.clear();
        const offline = await s.advisor.answerOffline(offlineQuestion, cutoff, progress);
        if (offline.answered) {
          return { ...offline, usage: `${offline.usage}（${ASSISTANT_FALLBACK_NOTE}）` };
        }
        const msg = err instanceof Error ? err.message : String(err ?? "");
        const isTimeout = /timeout|timed?\s*out|deadline|超时/i.test(msg);
        const isAuth = /auth|login|unauthenticated|not\s+logged\s+in|401|登录/i.test(msg);
        const failureReason =
          err instanceof AssistantUserError
            ? err.userMessage
            : isTimeout
              ? "AI 服务响应超时，本次未能完成回答，请稍后再试。"
              : isAuth
                ? "AI 服务认证状态已失效，请检查登录状态或访问密钥后重试。"
                : "AI 服务暂时无法完成这次回答，请检查设置后重试。";
        return {
          ...offline,
          answered: false,
          failed: true,
          verified: true,
          toolTraces: [],
          paragraphs: [[{ type: "text", text: failureReason }]],
          factDetails: {},
          footer: "AI 服务未能完成回答",
          modeLabel: s.mode === "demo" ? "演示账本" : "正式账本",
          usage: "本地状态提示",
        };
      }
    }
    return s.advisor.answerOffline(offlineQuestion, cutoff, progress);
  };
  return {
    "advisor.providers": async (params) => {
      const p = paramsObject(params, ["refresh"]);
      const s = await svc(p);
      const [result, onlineReady] = await Promise.all([loadProviders(bool(p, "refresh", false)), readyApiProviders()]);
      const localReady = result.providers.filter((v) => v.status === "logged_in").map((v) => v.provider);
      const ready = [...localReady, ...onlineReady];
      const config = aiSettings().config;
      // Who answers first with the saved settings, among the ones signed in or key-ready.
      const preferred = resolveProviderOrder(config).order.find((id) => ready.includes(id)) ?? null;
      const preferredName = preferred ? providerDisplayName(config, preferred) : null;
      return {
        ledgerMode: s.mode,
        ...result,
        anyReady: result.anyReady || onlineReady.length > 0,
        preferred,
        preferredName,
        assistantReady: s.assistant?.available(ready) ?? false,
      };
    },
    "advisor.ask": async (params, context): Promise<QaAnswer> => {
      const p = paramsObject(params, ["question", "view", "history", "clientId", "attemptId", "provider", "model", "effort"]);
      const s = await svc(p);
      const clientId = p.clientId === undefined ? null : opaqueId(p, "clientId", "提问编号");
      const attemptId = p.attemptId === undefined ? clientId : opaqueId(p, "attemptId", "尝试编号");
      const progress = createProgressReporter((update) => {
        if (attemptId) options.onChatProgress?.({ type: "chat.progress", attemptId, ledgerMode: s.mode, progress: update });
      });
      // Asking again under the same clientId replaces the earlier attempt; every attempt has its own progress key.
      const key = clientId ? `${s.mode}:${clientId}` : `${s.mode}:anon:${attemptId ?? Math.random().toString(36).slice(2)}`;
      const attempt = new AbortController();
      if (clientId) asking.get(key)?.abort();
      asking.set(key, attempt);
      const signal = context ? AbortSignal.any([context.signal, attempt.signal]) : attempt.signal;
      try {
        return await answerQuestion(p, s, { signal }, progress);
      } finally {
        progress.stage("idle");
        progress.close();
        if (asking.get(key) === attempt) asking.delete(key);
      }
    },
    "notes.health": async (params) => (await svc(paramsObject(params, []))).cognition.health(),
    "notes.save": async (params) => {
      const p = paramsObject(params, [
        "instrument",
        "status",
        "since",
        "reviewBy",
        "falsifiers",
        "buyThesis",
        "assumptions",
        "sellCriteria",
        "expectedBaseRevision",
      ]);
      const s = await svc(p);
      return s.cognition.save(noteForm(p), optInt(p, "expectedBaseRevision", { min: 0, label: "版本号" }) ?? null);
    },
    "notes.restore": async (params) => {
      const p = paramsObject(params, ["instrument", "revision", "expectedBaseRevision"]);
      const s = await svc(p);
      return s.cognition.restore(
        instrumentCode(p, "instrument"),
        int(p, "revision", { min: 1, label: "版本号" }),
        optInt(p, "expectedBaseRevision", { min: 0, label: "版本号" }) ?? null,
      );
    },
    "notes.archive": async (params) => {
      const p = paramsObject(params, ["instrument"]);
      return (await svc(p)).cognition.archive(instrumentCode(p, "instrument"));
    },
    "notes.unarchive": async (params) => {
      const p = paramsObject(params, ["instrument"]);
      return (await svc(p)).cognition.unarchive(instrumentCode(p, "instrument"));
    },
    "notes.converse": async (params, context) => {
      const p = paramsObject(params, [
        "instrument",
        "message",
        "history",
        "changeHint",
        "sourceContext",
        "provider",
        "model",
        "effort",
      ]);
      const s = await svc(p);
      const instrument = instrumentCode(p, "instrument");
      const message = str(p, "message", { max: MAX_CHAT_QUESTION_LENGTH, multiline: true, label: "对话内容" });
      const history = noteConversationHistoryParam(p);
      const changeHint = optStr(p, "changeHint", { max: 300, label: "持仓变动说明" }) ?? null;
      const sourceContext = optStr(p, "sourceContext", { max: 8000, multiline: true, label: "参考对话" }) ?? null;
      const choice = choiceParam(p);
      const assistant = await readyAssistant(s);
      const fallbackReason = s.mode === "live" && !assistant ? "本机 AI 未就绪，已改用本地提炼（登录本机 AI 后效果更好）" : null;
      return s.cognition.converse({
        instrument,
        message,
        history,
        changeHint,
        sourceContext,
        fallbackReason,
        ...(assistant
          ? {
              runAssistant: (promptInput) =>
                withAssistantCancel("notes.converse", context, options, (signal) =>
                  assistant.converseThesis(promptInput, signal, choice),
                ),
            }
          : {}),
      });
    },
    "notes.applyDraft": async (params) => {
      const p = paramsObject(params, [
        "instrument",
        "status",
        "reviewBy",
        "falsifiers",
        "buyThesis",
        "assumptions",
        "sellCriteria",
        "expectedBaseRevision",
        "summary",
      ]);
      const s = await svc(p);
      const draft = {
        instrument: instrumentCode(p, "instrument"),
        status: oneOf(p, "status", THESIS_STATUS_VALUES, "状态"),
        reviewBy: optDate(p, "reviewBy"),
        falsifiers: strList(p, "falsifiers", { maxItems: 20, maxLength: 200, label: "证伪条件" }),
        buyThesis: optStr(p, "buyThesis", { max: 20_000, multiline: true, label: "为什么买" }) ?? "",
        assumptions: optStr(p, "assumptions", { max: 20_000, multiline: true, label: "关键假设" }) ?? "",
        sellCriteria: optStr(p, "sellCriteria", { max: 20_000, multiline: true, label: "什么时候卖" }) ?? "",
      };
      const expectedBaseRevision = optInt(p, "expectedBaseRevision", { min: 0, label: "版本号" }) ?? null;
      const summary = optStr(p, "summary", { max: 120, label: "修改说明" }) ?? null;
      return s.cognition.applyDraft(draft, { expectedBaseRevision, summary });
    },
    "notes.suggest": async (params, context) => {
      const p = paramsObject(params, ["instrument"]);
      const s = await svc(p);
      const instrument = instrumentCode(p, "instrument");
      const assistant = await readyAssistant(s);
      let fallback: string | null = s.mode === "live" && !assistant ? ASSISTANT_NOT_READY_SUGGEST : null;
      if (assistant) {
        try {
          const result = await withAssistantCancel("notes.suggest", context, options, (signal) =>
            s.cognition.assistantSuggest(instrument, (thesis, tool) => assistant.suggest(thesis, tool, signal)),
          );
          if (result) return result;
          fallback = "本机 AI 没有可用建议。";
        } catch (error) {
          if (error instanceof HostCommandError && error.code === "notice") throw error;
          fallback = "本机 AI 未响应。";
        }
      }
      const local = s.cognition.suggest(instrument);
      // Said plainly: these come from the local fixed rules, not from the assistant.
      if (fallback === null) return local;
      return { ...local, message: `${fallback}以下是本地规则的建议${local.message ? `：${local.message}` : "。"}` };
    },
    "notes.proposals": async (params) => {
      const p = paramsObject(params, ["instrument"]);
      const instrument = p.instrument === undefined || p.instrument === null ? null : instrumentCode(p, "instrument");
      return (await svc(p)).cognition.pendingProposals(instrument);
    },
    "notes.proposal.accept": async (params) => {
      const p = paramsObject(params, ["proposalId"]);
      return (await svc(p)).cognition.acceptProposal(opaqueId(p, "proposalId", "建议编号"));
    },
    "notes.proposal.reject": async (params) => {
      const p = paramsObject(params, ["proposalId"]);
      return (await svc(p)).cognition.rejectProposal(opaqueId(p, "proposalId", "建议编号"));
    },
    "screenshot.create": async (params) => {
      const p = paramsObject(params, ["accountId", "newAccountLabel"]);
      const s = await svc(p);
      const accountId = optInt(p, "accountId", { min: 1, label: "账户" });
      const newAccountLabel = optStr(p, "newAccountLabel", { max: 40, label: "账户名称" });
      return s.screenshot.createDraft({
        ...(accountId !== undefined ? { accountId } : {}),
        ...(newAccountLabel ? { newAccountLabel } : {}),
      });
    },
    "screenshot.setAccount": async (params) => {
      const p = paramsObject(params, ["draftId", "accountId", "newAccountLabel"]);
      const s = await svc(p);
      const accountId = optInt(p, "accountId", { min: 1, label: "账户" });
      const newAccountLabel = optStr(p, "newAccountLabel", { max: 40, label: "账户名称" });
      if (accountId !== undefined && newAccountLabel) throw new HostCommandError("notice", "请只选一个账户，或只填一个新账户名");
      return s.screenshot.setAccount(draftId(p), {
        ...(accountId !== undefined ? { accountId } : {}),
        ...(newAccountLabel ? { newAccountLabel } : {}),
      });
    },
    "screenshot.text": async (params, context) => {
      // Only the words the user typed or pasted travel here, never a file location.
      const p = paramsObject(params, ["draftId", "text"]);
      const s = await svc(p);
      const text = str(p, "text", { max: MAX_CHAT_QUESTION_LENGTH, multiline: true, label: "持仓文字" });
      return withAssistantCancel("screenshot.text", context, options, async (signal) =>
        s.screenshot.addText(draftId(p), text, await textReader(s, signal)),
      );
    },
    "screenshot.view": async (params) => {
      const p = paramsObject(params, ["draftId"]);
      return (await svc(p)).screenshot.view(draftId(p));
    },
    "screenshot.sample": async (params) => {
      const p = paramsObject(params, ["draftId", "page"]);
      const s = await svc(p);
      return s.screenshot.addSamplePage(draftId(p), int(p, "page", { min: 1, max: 2, label: "示例页" }) as 1 | 2);
    },
    "screenshot.file": async (params, context) => {
      // Only the bytes of a picture travel here (read by the main process from the file the user picked in the
      // system dialog, or dropped onto the window); a file location is never accepted.
      const p = paramsObject(params, ["draftId", "imageBase64", "name"]);
      const s = await svc(p);
      const name = optStr(p, "name", { max: 200, label: "图片名称" });
      const bytes = imageBytesParam(p);
      return withAssistantCancel("screenshot.file", context, options, async (signal) =>
        s.screenshot.addImage(draftId(p), bytes, name ?? "截图", await pictureReader(s, signal)),
      );
    },
    "screenshot.reanalyze": async (params, context) => {
      const p = paramsObject(params, ["draftId", "imageId"]);
      const s = await svc(p);
      const id = opaqueId(p, "imageId", "截图编号");
      return withAssistantCancel("screenshot.reanalyze", context, options, async (signal) =>
        s.screenshot.reanalyzeImage(draftId(p), id, await pictureReader(s, signal)),
      );
    },
    "screenshot.imagePreview": async (params) => {
      const p = paramsObject(params, ["draftId", "imageId"]);
      return (await svc(p)).screenshot.imagePreview(draftId(p), opaqueId(p, "imageId", "截图编号"));
    },
    "screenshot.finishImage": async (params) => {
      const p = paramsObject(params, ["draftId", "imageId"]);
      return (await svc(p)).screenshot.finishImage(draftId(p), opaqueId(p, "imageId", "截图编号"));
    },
    "screenshot.removeImage": async (params) => {
      const p = paramsObject(params, ["draftId", "imageId"]);
      return (await svc(p)).screenshot.removeImage(draftId(p), opaqueId(p, "imageId", "截图编号"));
    },
    "screenshot.manual": async (params) => {
      const p = paramsObject(params, ["draftId", "imageId", "name", "code", "market", "qty", "price", "marketValue", "currency"]);
      const s = await svc(p);
      const code = p.code === undefined || p.code === null || p.code === "" ? null : instrumentCode(p, "code");
      const imageId =
        p.imageId === undefined || p.imageId === null || p.imageId === "" ? null : opaqueId(p, "imageId", "截图编号");
      return s.screenshot.addManualRow(
        draftId(p),
        {
          name: str(p, "name", { max: 60, label: "名称" }).trim(),
          code,
          market: oneOf(p, "market", SCREEN_MARKETS as readonly ScreenMarket[], "市场"),
          qty: decimalText(p, "qty", "数量", false) as string,
          price: decimalText(p, "price", "现价", true),
          marketValue: decimalText(p, "marketValue", "市值", false) as string,
          currency: oneOf(p, "currency", ["USD", "HKD", "CNY", "EUR", "JPY", "GBP", "SGD", "CAD", "AUD", "USDT", "USDC"], "币种"),
        },
        imageId,
      );
    },
    "screenshot.confirmInstrument": async (params) => {
      const p = paramsObject(params, ["draftId", "lineNo", "key", "code"]);
      const s = await svc(p);
      const lineNo = int(p, "lineNo", { min: 1, max: 10_000, label: "行号" });
      if (typeof p.key === "string")
        return s.screenshot.confirmInstrument(draftId(p), lineNo, str(p, "key", { max: 200, label: "候选" }));
      return s.screenshot.confirmInstrumentByCode(draftId(p), lineNo, instrumentCode(p, "code"));
    },
    "screenshot.confirmRow": async (params) => {
      const p = paramsObject(params, ["draftId", "lineNo", "acceptChecks"]);
      const s = await svc(p);
      return s.screenshot.confirmRow(
        draftId(p),
        int(p, "lineNo", { min: 1, max: 10_000, label: "行号" }),
        strList(p, "acceptChecks", { maxItems: 20, maxLength: 40, label: "提醒项" }),
      );
    },
    "screenshot.acceptChecks": async (params) => {
      const p = paramsObject(params, ["draftId", "checkIds"]);
      const s = await svc(p);
      return s.screenshot.acceptDraftChecks(draftId(p), strList(p, "checkIds", { maxItems: 20, maxLength: 40, label: "提醒项" }));
    },
    "screenshot.edit": async (params) => {
      const p = paramsObject(params, ["draftId", "lineNo", "field", "expectedOldValue", "value"]);
      const s = await svc(p);
      const expected =
        p.expectedOldValue === null || p.expectedOldValue === undefined
          ? null
          : str(p, "expectedOldValue", { max: 80, min: 0, label: "原值" });
      return s.screenshot.editCell(
        draftId(p),
        int(p, "lineNo", { min: 1, max: 10_000, label: "行号" }),
        oneOf(p, "field", EDITABLE_FIELDS as readonly EditableField[], "修改项"),
        expected,
        str(p, "value", { max: 80, label: "新值" }).trim(),
      );
    },
    "screenshot.previewCorrection": async (params) => {
      const p = paramsObject(params, ["draftId", "text"]);
      const s = await svc(p);
      return s.screenshot.previewCorrection(draftId(p), str(p, "text", { max: 200, label: "修正说明" }));
    },
    "screenshot.applyCorrection": async (params) => {
      const p = paramsObject(params, ["draftId", "previewId"]);
      const s = await svc(p);
      return s.screenshot.applyCorrection(draftId(p), opaqueId(p, "previewId", "修正预览"));
    },
    "screenshot.discard": async (params) => {
      const p = paramsObject(params, ["draftId"]);
      return (await svc(p)).screenshot.discard(draftId(p));
    },
    "screenshot.commit": async (params) => {
      const p = paramsObject(params, ["draftId"]);
      return (await svc(p)).screenshot.commit(draftId(p));
    },
    "advisor.evaluateMaster": async (params, context) => {
      const p = paramsObject(params, ["masterId", "instrumentId", "category", "provider", "model", "effort"]);
      const s = await svc(p);
      const masterId = oneOf(p, "masterId", MASTER_IDS as readonly MasterId[], "投资大师");
      const instrumentId = int(p, "instrumentId", { min: 1, label: "标的" });
      if (masterId === "lynch") {
        const category = (optOneOf(p, "category", LYNCH_CATEGORIES, "企业分类") ?? null) as LynchCategory | null;
        const view = s.advisor.evaluateLynch(instrumentId, category);
        return { ledgerMode: s.mode, kind: "lynch" as const, view };
      }
      const choice = choiceParam(p);
      const picked = choice?.provider;
      if (s.assistant && picked !== undefined && picked !== "auto") {
        if (picked === "codex") throw new HostCommandError("notice", "Codex 暂未开放评估，请换一个 AI 服务。");
        const currentSettings = aiSettings();
        if (currentSettings.damaged) {
          throw new HostCommandError("notice", "AI 服务设置文件已损坏，请先到「设置」中恢复默认设置。");
        }
        const { error } = resolveProviderOrder(currentSettings.config, picked);
        if (error !== null) throw new HostCommandError("notice", error);
      }
      const assistant = await readyAssistant(s, choice);
      if (assistant) {
        try {
          const view = await withAssistantCancel("advisor.evaluateMaster", context, options, (signal) =>
            assistant.evaluateMaster({
              masterId,
              instrumentId,
              signal,
              ...(choice ? { choice } : {}),
            }),
          );
          if (view.verified && !view.blocked) s.advisor.rememberVerifiedMaster(view);
          return { ledgerMode: s.mode, kind: "master" as const, view };
        } catch (err) {
          if (err instanceof HostCommandError) throw err;
          if (context?.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
            throw new HostCommandError("notice", "已取消本次评估");
          }
          checks.clear();
          const msg = err instanceof Error ? err.message : String(err ?? "");
          const isTimeout = /timeout|timed?\s*out|deadline|超时/i.test(msg);
          const isAuth = /auth|login|unauthenticated|not\s+logged\s+in|401|登录/i.test(msg);
          const fallbackNotice = isTimeout
            ? "本机 AI 响应超时，已改用本地框架评估，请稍后重试。"
            : isAuth
              ? "本机 AI 登录状态已失效，已改用本地框架评估。请在官方应用中重新登录后再试。"
              : "本机 AI 暂未完成响应，已改用本地框架评估。";
          const view = s.advisor.evaluateMasterOffline({
            masterId,
            instrumentId,
            fallbackNotice,
            usage: "本地框架评估（本机 AI 未响应时自动降级）",
          });
          return { ledgerMode: s.mode, kind: "master" as const, view };
        }
      }
      const view = s.advisor.evaluateMasterOffline({ masterId, instrumentId });
      return { ledgerMode: s.mode, kind: "master" as const, view };
    },
    "advisor.saveLynch": async (params) => {
      const p = paramsObject(params, ["instrumentId", "category", "knownAt"]);
      const s = await svc(p);
      const report = s.advisor.saveLynchReport({
        instrumentId: int(p, "instrumentId", { min: 1, label: "标的" }),
        category: (optOneOf(p, "category", LYNCH_CATEGORIES, "企业分类") ?? null) as LynchCategory | null,
        knownAt: p.knownAt === undefined || p.knownAt === null ? null : instantParam(p, "knownAt"),
      });
      return { ledgerMode: s.mode, report, message: "报告已保存到历史列表" };
    },
    "advisor.saveMaster": async (params) => {
      const p = paramsObject(params, ["evaluationId", "masterId", "instrumentId", "knownAt"]);
      const s = await svc(p);
      const evaluationId =
        p.evaluationId === undefined || p.evaluationId === null || p.evaluationId === ""
          ? null
          : opaqueId(p, "evaluationId", "评估编号");
      const report = s.advisor.saveMasterReport({
        evaluationId,
        masterId: oneOf(p, "masterId", NON_LYNCH_MASTER_IDS as readonly NonLynchMasterId[], "投资大师"),
        instrumentId: int(p, "instrumentId", { min: 1, label: "标的" }),
        knownAt: p.knownAt === undefined || p.knownAt === null ? null : instantParam(p, "knownAt"),
      });
      return { ledgerMode: s.mode, report, message: "报告已保存到历史列表" };
    },
    "advisor.tasks.add": async (params) => {
      const p = paramsObject(params, ["kind", "instrumentId", "category", "question", "focus", "time"]);
      const s = await svc(p);
      const kind = p.kind === undefined ? "portfolio" : oneOf(p, "kind", ["portfolio", "lynch", "question"] as const, "任务类型");
      return s.advisor.addTask({
        kind,
        instrumentId: kind === "lynch" ? int(p, "instrumentId", { min: 1, label: "标的" }) : null,
        category:
          kind === "lynch" ? ((optOneOf(p, "category", LYNCH_CATEGORIES, "企业分类") ?? null) as LynchCategory | null) : null,
        question: kind === "question" ? str(p, "question", { max: 200, label: "问题" }) : null,
        focus: kind === "portfolio" ? (optStr(p, "focus", { max: 120, label: "关注重点" }) ?? null) : null,
        time: hhmm(p, "time"),
      });
    },
    "advisor.tasks.toggle": async (params) => {
      const p = paramsObject(params, ["id", "enabled"]);
      const s = await svc(p);
      if (typeof p.enabled !== "boolean") throw new HostCommandError("bad-request", "开关选项格式不正确");
      return s.advisor.setTaskEnabled(opaqueId(p, "id", "任务编号"), p.enabled);
    },
    "advisor.tasks.delete": async (params) => {
      const p = paramsObject(params, ["id"]);
      return (await svc(p)).advisor.deleteTask(opaqueId(p, "id", "任务编号"));
    },
    "advisor.tasks.run": async (params) => {
      const p = paramsObject(params, ["id"]);
      return (await svc(p)).advisor.runTask(opaqueId(p, "id", "任务编号"));
    },
    "sources.add": async (params) => {
      const p = paramsObject(params, ["kind", "name", "host", "port", "credentials"]);
      const s = await svc(p);
      const kind = oneOf(p, "kind", CONNECTOR_KINDS, "数据来源类型");
      const info = CONNECTOR_KIND_INFO[kind];
      const rawCreds = p.credentials;
      if (rawCreds !== undefined && (typeof rawCreds !== "object" || rawCreds === null || Array.isArray(rawCreds))) {
        throw new HostCommandError("bad-request", "凭证格式不正确");
      }
      const credObj = paramsObject(
        rawCreds ?? {},
        info.fields.map((f) => f.key),
      );
      const credentials: Record<string, string> = {};
      for (const field of info.fields) {
        const v = optStr(credObj, field.key, { max: 512, label: field.label });
        if (v !== undefined && v.trim().length > 0) credentials[field.key] = v.trim();
      }
      const name = optStr(p, "name", { max: 40, label: "名称" })?.trim() || info.label;
      const host = info.needsHost ? optStr(p, "host", { max: 64, label: "地址" })?.trim() || "127.0.0.1" : null;
      if (info.needsHost && Object.hasOwn(p, "port") && p.port === null) {
        throw new HostCommandError("notice", "端口不正确：请填写 1 到 65535 之间的数字");
      }
      const port = info.needsHost ? (optInt(p, "port", { min: 1, max: 65535, label: "端口" }) ?? 11111) : null;
      const result = await s.connectors.add({ kind, name, host, port, credentials });
      if (result.saved) options.onSourcesChanged(s.mode);
      return result;
    },
    "sources.futuAuthStart": async (params) => {
      const p = paramsObject(params, []);
      const s = await svc(p);
      return s.connectors.startFutuOAuth();
    },
    "sources.futuAuthComplete": async (params) => {
      const p = paramsObject(params, ["authSessionId", "name", "sourceId"]);
      const s = await svc(p);
      const authSessionId = opaqueId(p, "authSessionId", "授权会话编号");
      const name = optStr(p, "name", { max: 40, label: "名称" })?.trim();
      const sourceId = optInt(p, "sourceId", { min: 1, label: "数据来源" });
      const result = await s.connectors.completeFutuOAuth({
        authSessionId,
        ...(name ? { name } : {}),
        ...(sourceId !== undefined ? { sourceId } : {}),
      });
      if (result.saved) options.onSourcesChanged(s.mode);
      return result;
    },
    "sources.futuAuthCancel": async (params) => {
      const p = paramsObject(params, ["authSessionId"]);
      const s = await svc(p);
      const authSessionId =
        p.authSessionId === undefined || p.authSessionId === null ? undefined : opaqueId(p, "authSessionId", "授权会话编号");
      return s.connectors.cancelFutuOAuth(authSessionId);
    },
    "sources.test": async (params) => {
      const p = paramsObject(params, ["id"]);
      const s = await svc(p);
      const result = await s.connectors.test(int(p, "id", { min: 1, label: "数据来源" }));
      // A re-check may have turned a source off (e.g. it can now trade): rebuild the sync list.
      options.onSourcesChanged(s.mode);
      return result;
    },
    "sources.remove": async (params) => {
      const p = paramsObject(params, ["id"]);
      const s = await svc(p);
      const result = await s.connectors.remove(int(p, "id", { min: 1, label: "数据来源" }));
      options.onSourcesChanged(s.mode);
      return result;
    },
  };
}
