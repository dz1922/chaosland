import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  auditKeyPermissions,
  type Clock,
  type ConnectorCapability,
  type ConnectorKind,
  type ConnectorProbeResult,
  createBinanceConnector,
  createFutuOpenApiConnector,
  createFutuOpenDConnector,
  createOkxConnector,
  createSnapTradeConnector,
  createTwelveDataConnector,
  describeConnectorError,
  FUTU_OPENAPI_DEFAULT_ORIGIN,
  FUTU_OPENAPI_READONLY_SCOPE,
  type FutuOAuthFlowHandle,
  type FutuOAuthTokens,
  InMemorySecretStore,
  MacKeychainSecretStore,
  OutboundNetworkGuard,
  type ReadOnlyConnector,
  type SecretStore,
  SyncEngine,
  type SyncRunResult,
  type SyncSourceRegistration,
  serializeFutuTokenMeta,
  startFutuOAuthFlow,
} from "@chaosland/connectors";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Instant, instantFromDate } from "@chaosland/kernel";
import type { LedgerRepository } from "@chaosland/ledger";
import { formatLocalTime } from "./cognition-service.js";
import { readStructuredFileState, writeStructuredFileAtomic } from "./data-layout.js";
import type { LedgerMode } from "./desktop-protocol.js";
import type { SyncExecutionOutcome, SyncExecutor } from "./portfolio-view.js";

// 数据来源管理. Only `chaosland-host` touches secrets: they go straight into the macOS keychain (live) or process
// memory (demo); the source list file keeps non-secret settings only, and nothing secret is ever returned.
// Every source is read-only: chaosland has no order / transfer capability anywhere.

export const CONNECTOR_KINDS: readonly ConnectorKind[] = [
  "futu-openapi",
  "futu-opend",
  "okx",
  "binance",
  "twelvedata",
  "snaptrade",
];

export type CredentialField = { readonly key: string; readonly label: string; readonly optional: boolean };

export type ConnectorKindInfo = {
  readonly kind: ConnectorKind;
  readonly label: string;
  readonly description: string;
  readonly fields: readonly CredentialField[];
  readonly needsHost: boolean;
  readonly needsOAuth?: boolean;
};

export const CONNECTOR_KIND_INFO: Readonly<Record<ConnectorKind, ConnectorKindInfo>> = {
  "futu-openapi": {
    kind: "futu-openapi",
    label: "富途 / moomoo（在线只读授权，推荐）",
    description: "港股、美股、A 股持仓与行情。点击后在浏览器登录富途并确认只读权限，无需安装本机行情程序。",
    fields: [],
    needsHost: false,
    needsOAuth: true,
  },
  "futu-opend": {
    kind: "futu-opend",
    label: "富途 / moomoo 牛牛（本机行情程序）",
    description: "港股、美股、A 股持仓。需先打开本机富途牛牛或 moomoo 行情程序并登录。",
    fields: [],
    needsHost: true,
  },
  okx: {
    kind: "okx",
    label: "欧易 OKX",
    description: "数字资产余额。请创建只读密钥。",
    fields: [
      { key: "apiKey", label: "只读密钥", optional: false },
      { key: "secretKey", label: "签名密钥", optional: false },
      { key: "passphrase", label: "密钥口令", optional: false },
    ],
    needsHost: false,
  },
  binance: {
    kind: "binance",
    label: "币安 Binance",
    description: "数字资产余额。请创建只勾选「读取」的密钥。",
    fields: [
      { key: "apiKey", label: "只读密钥", optional: false },
      { key: "secretKey", label: "签名密钥", optional: false },
    ],
    needsHost: false,
  },
  twelvedata: {
    kind: "twelvedata",
    label: "Twelve Data 行情",
    description: "补充股票行情与财报指标。",
    fields: [{ key: "apiKey", label: "只读密钥", optional: false }],
    needsHost: false,
  },
  snaptrade: {
    kind: "snaptrade",
    label: "SnapTrade（美国券商汇总）",
    description: "经官方授权读取美国券商持仓。",
    fields: [
      { key: "clientId", label: "客户编号", optional: false },
      { key: "consumerKey", label: "只读密钥", optional: false },
      { key: "userSecret", label: "用户凭证", optional: false },
    ],
    needsHost: false,
  },
};

const CAPABILITY_LABELS: Readonly<Record<ConnectorCapability, string>> = {
  holdings: "持仓",
  prices: "行情",
  "corporate-actions": "拆股与分红",
  fundamentals: "财报指标",
};

export const READ_ONLY_NOTICE = "只需只读权限，不支持下单或转账";

export type StoredSource = {
  readonly id: number;
  readonly kind: ConnectorKind;
  readonly name: string;
  readonly host: string | null;
  readonly port: number | null;
  /** Keychain item names (not secrets). */
  readonly secretRefs: Readonly<Record<string, string>>;
  readonly capabilities: readonly ConnectorCapability[];
  readonly auditStatus: "verified_readonly" | "unverified" | "dangerous";
  readonly addedAt: string;
  readonly lastCheckAt: string | null;
  readonly lastCheckOk: boolean | null;
  readonly lastMessage: string | null;
  /** `false` once a re-check found trading / withdrawal rights: never synced again until replaced. */
  readonly enabled?: boolean;
  readonly disabledReason?: string | null;
};

/**
 * On-disk source list (version 2). `nextSourceId` only ever grows: an id is never handed out twice, even after the
 * source with the largest id (or every source) was removed. Version 1 files were a bare array.
 */
export type SourcesFile = {
  readonly version: 2;
  readonly nextSourceId: number;
  readonly sources: readonly StoredSource[];
};

export type SourceView = {
  readonly id: number;
  readonly kind: ConnectorKind;
  readonly kindLabel: string;
  readonly name: string;
  readonly capabilitiesLabel: string;
  readonly statusLabel: string;
  readonly statusTone: "ok" | "warn" | "error" | "idle";
  readonly secretLabel: string;
  readonly permissionLabel: string;
  readonly addedTime: string;
  readonly lastCheckTime: string | null;
  readonly enabled: boolean;
  readonly dangerWarning: string | null;
  readonly canReauth?: boolean;
};

export type SourcesListResult = {
  readonly ledgerMode: LedgerMode;
  readonly sources: readonly SourceView[];
  readonly kinds: readonly ConnectorKindInfo[];
  readonly readOnlyNotice: string;
  readonly isDemo: boolean;
};

export type ProbeView = {
  readonly ok: boolean;
  readonly capabilitiesLabel: string;
  readonly auditStatus: "verified_readonly" | "unverified" | "dangerous";
  readonly permissionLabel: string;
  readonly dangerous: boolean;
  readonly warnings: readonly string[];
  readonly reason: string | null;
  readonly remediation: string | null;
};

export type AddSourceResult = {
  readonly ledgerMode: LedgerMode;
  readonly saved: boolean;
  readonly message: string;
  readonly probe: ProbeView;
  readonly sources: SourcesListResult;
};

const FIRST_SOURCE_ID = 100;

const CAPABILITY_VALUES: readonly ConnectorCapability[] = ["holdings", "prices", "corporate-actions", "fundamentals"];
const AUDIT_VALUES: readonly StoredSource["auditStatus"][] = ["verified_readonly", "unverified", "dangerous"];

function isStringOrNull(v: unknown): boolean {
  return v === null || typeof v === "string";
}

/** One stored source with every field present and of the right type (nothing is guessed or filled in). */
function isStoredSource(value: unknown): value is StoredSource {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  const refs = s.secretRefs;
  return (
    Number.isSafeInteger(s.id) &&
    (s.id as number) > 0 &&
    typeof s.kind === "string" &&
    CONNECTOR_KINDS.includes(s.kind as ConnectorKind) &&
    typeof s.name === "string" &&
    isStringOrNull(s.host) &&
    (s.port === null || (Number.isSafeInteger(s.port) && (s.port as number) > 0 && (s.port as number) <= 65535)) &&
    typeof refs === "object" &&
    refs !== null &&
    !Array.isArray(refs) &&
    Object.values(refs).every((r) => typeof r === "string") &&
    Array.isArray(s.capabilities) &&
    s.capabilities.every((c) => CAPABILITY_VALUES.includes(c as ConnectorCapability)) &&
    AUDIT_VALUES.includes(s.auditStatus as StoredSource["auditStatus"]) &&
    typeof s.addedAt === "string" &&
    isStringOrNull(s.lastCheckAt) &&
    (s.lastCheckOk === null || typeof s.lastCheckOk === "boolean") &&
    isStringOrNull(s.lastMessage) &&
    (s.enabled === undefined || typeof s.enabled === "boolean") &&
    (s.disabledReason === undefined || isStringOrNull(s.disabledReason))
  );
}

/** Every record complete and every number used once. */
function isSourceList(value: unknown): value is StoredSource[] {
  if (!Array.isArray(value) || !value.every(isStoredSource)) return false;
  return new Set(value.map((s) => s.id)).size === value.length;
}

/**
 * Strict check of the whole file (P1-2). Version 2: `version === 2`, a complete source list and a counter that is a
 * safe integer, at least the first number and strictly above every number already on the list. Anything else —
 * 0, a negative, a fraction, a string, or a counter at or below an existing number — makes the file damaged; it is
 * never "repaired" by restarting the count. A version 1 file (bare array, no counter) must still be complete.
 */
export function isSourcesFileShape(value: unknown): value is SourcesFile | StoredSource[] {
  if (Array.isArray(value)) return isSourceList(value);
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.version !== 2 || !isSourceList(v.sources)) return false;
  const next = v.nextSourceId;
  if (typeof next !== "number" || !Number.isSafeInteger(next) || next < FIRST_SOURCE_ID) return false;
  return v.sources.every((s) => s.id < next);
}

function maxId(ids: Iterable<number>): number {
  let m = FIRST_SOURCE_ID - 1;
  for (const id of ids) if (Number.isSafeInteger(id) && id > m) m = id;
  return m;
}

export const SOURCES_FILE_DAMAGED_MESSAGE = "来源设置已损坏，暂时不能添加、修改或同步。请联系支持。";

/** The source list file exists but cannot be read safely: nothing may be added (no number is handed out). */
export class SourcesFileDamagedError extends HostCommandError {
  constructor() {
    super("notice", SOURCES_FILE_DAMAGED_MESSAGE);
    this.name = "SourcesFileDamagedError";
  }
}

/**
 * Reads the source list in either format; a version 1 array is upgraded in memory (never re-using any id on it).
 * A missing file is an empty list. A damaged file (unreadable, a link, a second name, or not the expected shape) is
 * refused with `SourcesFileDamagedError`: it is never treated as empty, so numbering never restarts from the first id.
 */
export function readSourcesFile(connectorsFile: string): SourcesFile {
  const state = readStructuredFileState<SourcesFile | StoredSource[]>(connectorsFile, isSourcesFileShape);
  if (state.kind === "missing") return { version: 2, nextSourceId: FIRST_SOURCE_ID, sources: [] };
  if (state.kind === "damaged") throw new SourcesFileDamagedError();
  const raw = state.value;
  if (Array.isArray(raw)) {
    const highest = maxId(raw.map((s) => s.id));
    if (highest >= Number.MAX_SAFE_INTEGER) throw new SourcesFileDamagedError();
    return { version: 2, nextSourceId: highest + 1, sources: raw };
  }
  // Already checked strictly: the counter is used as stored (never lowered, never reset).
  return { version: 2, nextSourceId: raw.nextSourceId, sources: raw.sources };
}

export function readSources(connectorsFile: string): StoredSource[] {
  return [...readSourcesFile(connectorsFile).sources];
}

/** Every data-source number the ledger has ever recorded (accounts, bindings, prices, …): none may be reused. */
export function ledgerUsedSourceIdFloor(db: DatabaseSync | null | undefined): number {
  if (!db) return FIRST_SOURCE_ID - 1;
  let floor = FIRST_SOURCE_ID - 1;
  let tables: { name: string }[] = [];
  try {
    tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  } catch {
    return floor;
  }
  for (const { name } of tables) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    let columns: { name: string }[] = [];
    try {
      columns = db.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[];
    } catch {
      continue;
    }
    for (const col of columns) {
      if (col.name !== "connector_id" && col.name !== "by_connector_id") continue;
      try {
        const row = db.prepare(`SELECT MAX("${col.name}") AS m FROM "${name}"`).get() as { m: number | null } | undefined;
        if (row?.m !== null && row?.m !== undefined && Number(row.m) > floor) floor = Number(row.m);
      } catch {
        // ignore unreadable table
      }
    }
  }
  return floor;
}

function permissionLabel(status: string): string {
  return status === "verified_readonly"
    ? "已确认只有只读权限"
    : status === "dangerous"
      ? "检测到交易或转账权限"
      : "无法自动确认权限，请自行确认只开了只读";
}

export const DANGEROUS_SOURCE_WARNING = "危险：这把密钥有交易或转账权限，已停用。请删除后用只读密钥重新添加。";

/** A source on which trading / withdrawal rights were ever found: permanently dangerous and off. */
export function isLockedDangerous(s: StoredSource): boolean {
  return s.auditStatus === "dangerous";
}

function sanitizeFriendlySourceText(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(/富途牛牛\s*\/\s*moomoo\s*OpenD\s*/gi, "本机富途牛牛或 moomoo 行情程序")
    .replace(/\s*OpenD\s*/g, "本机行情程序")
    .replace(/\s*127\.0\.0\.1:(\d+)/g, "本机端口 $1")
    .trim();
}

function toSourceView(s: StoredSource, mode: LedgerMode, timeZone: string): SourceView {
  const enabled = s.enabled !== false;
  if (!enabled) {
    return {
      id: s.id,
      kind: s.kind,
      kindLabel: CONNECTOR_KIND_INFO[s.kind].label,
      name: s.name,
      capabilitiesLabel: s.capabilities.map((c) => CAPABILITY_LABELS[c]).join("、") || "—",
      statusLabel: `已停用：${sanitizeFriendlySourceText(s.disabledReason) || "检测到交易或转账权限"}`,
      statusTone: "error",
      secretLabel:
        Object.keys(s.secretRefs).length === 0
          ? "无需保存凭证"
          : mode === "demo"
            ? "演示凭证只保存在本次运行的内存里"
            : "已保存在系统钥匙串",
      permissionLabel: permissionLabel(s.auditStatus),
      addedTime: formatLocalTime(s.addedAt, timeZone),
      lastCheckTime: s.lastCheckAt ? formatLocalTime(s.lastCheckAt, timeZone) : null,
      enabled: false,
      dangerWarning: s.auditStatus === "dangerous" ? DANGEROUS_SOURCE_WARNING : null,
    };
  }
  const friendlyLastMessage = sanitizeFriendlySourceText(s.lastMessage);
  return {
    id: s.id,
    kind: s.kind,
    kindLabel: CONNECTOR_KIND_INFO[s.kind].label,
    name: s.name,
    capabilitiesLabel: s.capabilities.map((c) => CAPABILITY_LABELS[c]).join("、") || "—",
    statusLabel:
      s.lastCheckOk === null
        ? "尚未检查"
        : s.lastCheckOk
          ? "连接正常"
          : `连接失败${friendlyLastMessage ? `：${friendlyLastMessage}` : ""}`,
    statusTone:
      s.lastCheckOk === null ? "idle" : s.lastCheckOk ? (s.auditStatus === "verified_readonly" ? "ok" : "warn") : "error",
    secretLabel:
      Object.keys(s.secretRefs).length === 0
        ? "无需保存凭证"
        : mode === "demo"
          ? "演示凭证只保存在本次运行的内存里"
          : "已保存在系统钥匙串",
    permissionLabel: permissionLabel(s.auditStatus),
    addedTime: formatLocalTime(s.addedAt, timeZone),
    lastCheckTime: s.lastCheckAt ? formatLocalTime(s.lastCheckAt, timeZone) : null,
    enabled: true,
    dangerWarning: null,
    canReauth: s.kind === "futu-openapi",
  };
}

export function listSources(mode: LedgerMode, connectorsFile: string, timeZone: string): SourcesListResult {
  return {
    ledgerMode: mode,
    sources: readSources(connectorsFile).map((s) => toSourceView(s, mode, timeZone)),
    kinds: CONNECTOR_KINDS.map((k) => CONNECTOR_KIND_INFO[k]),
    readOnlyNotice: READ_ONLY_NOTICE,
    isDemo: mode === "demo",
  };
}

export function toProbeView(probe: ConnectorProbeResult): ProbeView {
  const audit = probe.permissionAudit;
  const dangerous = audit.status === "dangerous";
  const described = probe.error ? describeConnectorError(probe.error) : null;
  return {
    ok: probe.ok,
    capabilitiesLabel: probe.capabilities.map((c) => CAPABILITY_LABELS[c]).join("、") || "—",
    auditStatus: audit.status,
    permissionLabel: permissionLabel(audit.status),
    dangerous,
    warnings: dangerous
      ? [
          "危险：这把密钥有交易或转账权限，未保存。请换一把只读密钥。",
          ...audit.warnings.map((w) => sanitizeFriendlySourceText(w.message)),
        ]
      : audit.warnings.map((w) => sanitizeFriendlySourceText(w.message)),
    reason: described?.reason ? sanitizeFriendlySourceText(described.reason) : null,
    remediation: probe.remediation
      ? sanitizeFriendlySourceText(probe.remediation)
      : described?.remediation
        ? sanitizeFriendlySourceText(described.remediation)
        : null,
  };
}

export type AddSourceInput = {
  readonly kind: ConnectorKind;
  readonly name: string;
  readonly host: string | null;
  readonly port: number | null;
  readonly credentials: Readonly<Record<string, string>>;
};

export type ProbeFactory = (input: {
  readonly kind: ConnectorKind;
  readonly id: number;
  readonly name: string;
  readonly host: string | null;
  readonly port: number | null;
  readonly store: SecretStore;
  readonly refs: Readonly<Record<string, string>>;
}) => Promise<ConnectorProbeResult>;

export function buildConnector(input: {
  readonly kind: ConnectorKind;
  readonly id: number;
  readonly name: string;
  readonly host: string | null;
  readonly port: number | null;
  readonly store: SecretStore;
  readonly refs: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
}): ReadOnlyConnector {
  const ref = (key: string) => input.refs[key] as string;
  const fetchOpt = input.fetchImpl ? { fetchImpl: input.fetchImpl } : {};
  switch (input.kind) {
    case "okx":
      return createOkxConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { apiKeyRef: ref("apiKey"), secretKeyRef: ref("secretKey"), passphraseRef: ref("passphrase") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://www.okx.com"], ...fetchOpt }),
      });
    case "binance":
      return createBinanceConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { apiKeyRef: ref("apiKey"), secretKeyRef: ref("secretKey") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://api.binance.com"], ...fetchOpt }),
      });
    case "twelvedata":
      return createTwelveDataConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { apiKeyRef: ref("apiKey") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://api.twelvedata.com"], ...fetchOpt }),
      });
    case "snaptrade":
      return createSnapTradeConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { clientIdRef: ref("clientId"), consumerKeyRef: ref("consumerKey"), userSecretRef: ref("userSecret") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://api.snaptrade.com"], ...fetchOpt }),
      });
    case "futu-openapi":
      return createFutuOpenApiConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: {
          clientIdRef: ref("clientId"),
          accessTokenRef: ref("accessToken"),
          refreshTokenRef: ref("refreshToken"),
          ...(input.refs.meta ? { metaRef: input.refs.meta } : {}),
        },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: [FUTU_OPENAPI_DEFAULT_ORIGIN], ...fetchOpt }),
      });
    case "futu-opend": {
      const host = input.host ?? "127.0.0.1";
      const port = input.port ?? 11111;
      return createFutuOpenDConnector({
        id: input.id,
        name: input.name,
        host,
        port,
        transportMode: "live",
        protocol: "tcp",
        ...(input.refs.token ? { secretStore: input.store, tokenRef: input.refs.token } : {}),
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: [`tcp://${host}:${port}`], allowLoopback: true }),
      });
    }
  }
}

export function createRealProbeFactory(fetchImpl?: typeof fetch): ProbeFactory {
  return (input) => buildConnector({ ...input, ...(fetchImpl ? { fetchImpl } : {}) }).probe();
}

export const realProbeFactory: ProbeFactory = createRealProbeFactory();

/** Demo probe: no network at all. A credential containing a trade / withdraw word simulates a dangerous key. */
export const demoProbeFactory: ProbeFactory = async (input) => {
  const secrets = await Promise.all(Object.values(input.refs).map((r) => input.store.get(r)));
  const lowered = secrets.map((s) => (s ?? "").toLowerCase());
  const hasDangerous =
    input.kind === "futu-openapi"
      ? lowered.some((s) => /trade:write|quote:write|withdraw|transfer/.test(s))
      : lowered.some((s) => /trade|withdraw|transfer/.test(s));
  const granted = hasDangerous
    ? ["read", "trade", "withdraw"]
    : input.kind === "futu-openapi"
      ? ["quote:read", "trade:read"]
      : ["read"];
  const capabilities: ConnectorCapability[] =
    input.kind === "twelvedata"
      ? ["prices", "fundamentals"]
      : input.kind === "futu-opend" || input.kind === "futu-openapi"
        ? ["holdings", "prices"]
        : ["holdings"];
  return {
    ok: true,
    connectorId: input.id,
    kind: input.kind,
    capabilities,
    permissionAudit: auditKeyPermissions(input.kind, granted),
    checkedAt: instantFromDate(new Date()),
  };
};

export type ConnectorHostOptions = {
  readonly mode: LedgerMode;
  readonly connectorsFile: string;
  /** Ledger of this mode: data-source numbers it already recorded are never handed out again. */
  readonly ledgerDb?: DatabaseSync;
  readonly secretStore: SecretStore;
  readonly probeFactory: ProbeFactory;
  readonly timeZone: string;
  readonly now?: () => Date;
  /** Optional custom fetch (e.g. proxy-aware fetch) injected into every outbound connector request. */
  readonly fetchImpl?: typeof fetch;
  /** Test-only override for Futu OpenAPI OAuth origin (defaults to `https://webapi.futunn.com`). */
  readonly futuOAuthBaseUrl?: string;
};

export type FutuAuthStartResult = {
  readonly authSessionId: string;
  readonly authorizeUrl?: string;
  readonly immediate: boolean;
};

export type FutuAuthCompleteInput = {
  readonly authSessionId: string;
  readonly name?: string;
  readonly sourceId?: number;
};

const HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;

export function createSecretStoreForMode(mode: LedgerMode, env: Readonly<Record<string, string | undefined>>): SecretStore {
  if (mode === "demo") return new InMemorySecretStore();
  // Test-only switch: honoured only inside the smoke / unit test harness.
  if (env.CHAOSLAND_SMOKE_TEST === "1" && env.CHAOSLAND_TEST_SECRET_STORE === "memory") return new InMemorySecretStore();
  return new MacKeychainSecretStore({ service: "com.chaosland.app.sources" });
}

export class ConnectorHostService {
  readonly #o: ConnectorHostOptions;
  readonly #now: () => Date;
  /** Serial write queue: add / remove / re-check / keychain writes never interleave. */
  #queue: Promise<unknown> = Promise.resolve();
  /** Stop signals of every sync step that is currently reading from a source (per source number). */
  readonly #inFlight = new Map<number, Set<AbortController>>();
  /** Sources found dangerous (or removed) while this process runs: refused at once, even before the file is read. */
  readonly #revoked = new Set<number>();
  /** Pending Futu browser OAuth sessions awaiting callback on this host process. */
  readonly #oauthSessions = new Map<string, { readonly flow: FutuOAuthFlowHandle | null; readonly isDemo: boolean }>();

  constructor(options: ConnectorHostOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #file(): SourcesFile {
    return readSourcesFile(this.#o.connectorsFile);
  }

  #writeFile(file: SourcesFile): void {
    if (!isSourcesFileShape(file)) throw new SourcesFileDamagedError();
    writeStructuredFileAtomic(this.#o.connectorsFile, file);
  }

  /** Next never-used data-source number (config history + everything the ledger recorded). */
  #allocateId(file: SourcesFile): number {
    const usedMax = maxId(file.sources.map((s) => s.id));
    const ledgerFloor = ledgerUsedSourceIdFloor(this.#o.ledgerDb);
    if (usedMax >= Number.MAX_SAFE_INTEGER || ledgerFloor >= Number.MAX_SAFE_INTEGER) {
      throw new HostCommandError("notice", "来源数量已达上限");
    }
    const id = Math.max(file.nextSourceId, usedMax + 1, ledgerFloor + 1, FIRST_SOURCE_ID);
    if (!Number.isSafeInteger(id) || id >= Number.MAX_SAFE_INTEGER) {
      throw new HostCommandError("notice", "来源数量已达上限");
    }
    return id;
  }

  get mode(): LedgerMode {
    return this.#o.mode;
  }

  list(): SourcesListResult {
    return listSources(this.#o.mode, this.#o.connectorsFile, this.#o.timeZone);
  }

  sources(): StoredSource[] {
    return readSources(this.#o.connectorsFile);
  }

  add(input: AddSourceInput): Promise<AddSourceResult> {
    return this.#serial(() => this.#add(input));
  }

  async #add(input: AddSourceInput): Promise<AddSourceResult> {
    const info = CONNECTOR_KIND_INFO[input.kind];
    if (info.needsOAuth) {
      throw new HostCommandError("notice", "请点击「前往浏览器授权并保存」完成富途只读连接");
    }
    if (input.host !== null && !HOST_RE.test(input.host)) {
      throw new HostCommandError("notice", "本机行情程序只能使用本机地址");
    }
    for (const field of info.fields) {
      const v = input.credentials[field.key] ?? "";
      if (!field.optional && v.length === 0) throw new HostCommandError("notice", `请填写「${field.label}」`);
    }
    for (const key of Object.keys(input.credentials)) {
      if (!info.fields.some((f) => f.key === key)) throw new HostCommandError("notice", "填写内容与来源类型不符");
    }
    const id = this.#allocateId(this.#file());
    const refs: Record<string, string> = {};
    const probeStore = new InMemorySecretStore();
    for (const field of info.fields) {
      const v = input.credentials[field.key] ?? "";
      if (v.length === 0) continue;
      refs[field.key] = `chaosland/${this.#o.mode}/${input.kind}/${id}/${field.key}`;
      await probeStore.set(refs[field.key] as string, v);
    }
    let probe: ConnectorProbeResult;
    try {
      probe = await this.#o.probeFactory({
        kind: input.kind,
        id,
        name: input.name,
        host: input.host,
        port: input.port,
        store: probeStore,
        refs,
      });
    } catch {
      throw new HostCommandError("notice", "连接检查出错，请核对后重试");
    }
    const view = toProbeView(probe);
    if (view.dangerous) {
      return {
        ledgerMode: this.#o.mode,
        saved: false,
        message: "没有保存：这把密钥权限过大。",
        probe: view,
        sources: this.list(),
      };
    }
    if (!probe.ok) {
      return {
        ledgerMode: this.#o.mode,
        saved: false,
        message: `没有保存：${view.reason ?? "连接没有成功"}`,
        probe: view,
        sources: this.list(),
      };
    }
    // Secrets only now leave the throw-away probe store, straight into the keychain (live) / memory (demo).
    const written: string[] = [];
    try {
      for (const [key, ref] of Object.entries(refs)) {
        await this.#o.secretStore.set(ref, input.credentials[key] as string);
        written.push(ref);
      }
    } catch {
      for (const ref of written) await this.#o.secretStore.delete(ref).catch(() => false);
      throw new HostCommandError("notice", "无法写入系统钥匙串，请允许访问后重试");
    }
    // Roll back newly written Keychain refs only if re-reading or persisting fails; once saved to disk, keep them.
    let stored: StoredSource;
    try {
      const nowIso = instantFromDate(this.#now());
      stored = {
        id,
        kind: input.kind,
        name: input.name,
        host: input.kind === "futu-opend" ? (input.host ?? "127.0.0.1") : null,
        port: input.kind === "futu-opend" ? (input.port ?? 11111) : null,
        secretRefs: refs,
        capabilities: probe.capabilities,
        auditStatus: probe.permissionAudit.status === "verified_readonly" ? "verified_readonly" : "unverified",
        addedAt: nowIso,
        lastCheckAt: nowIso,
        lastCheckOk: true,
        lastMessage: null,
        enabled: true,
        disabledReason: null,
      };
      // Re-read inside the queue: the id counter moves past this source for good.
      const latest = this.#file();
      this.#writeFile({ version: 2, nextSourceId: Math.max(latest.nextSourceId, id + 1), sources: [...latest.sources, stored] });
    } catch (error) {
      for (const ref of written) await this.#o.secretStore.delete(ref).catch(() => false);
      throw error;
    }
    return {
      ledgerMode: this.#o.mode,
      saved: true,
      message: stored.auditStatus === "verified_readonly" ? "已添加，只读权限已确认。" : "已添加。未能确认只读，请自行检查。",
      probe: view,
      sources: this.list(),
    };
  }

  async startFutuOAuth(): Promise<FutuAuthStartResult> {
    // Cancel any abandoned prior session so ephemeral callback ports are never leaked.
    for (const [oldId, session] of this.#oauthSessions) {
      session.flow?.cancel("已发起新的富途授权");
      this.#oauthSessions.delete(oldId);
    }

    const authSessionId = randomUUID();
    if (this.#o.mode === "demo") {
      this.#oauthSessions.set(authSessionId, { flow: null, isDemo: true });
      return { authSessionId, immediate: true };
    }

    const baseUrl = this.#o.futuOAuthBaseUrl ?? FUTU_OPENAPI_DEFAULT_ORIGIN;
    const origin = new URL(baseUrl).origin;
    const guard = new OutboundNetworkGuard({
      allowedOrigins: [origin],
      allowLoopback: Boolean(this.#o.futuOAuthBaseUrl),
      ...(this.#o.fetchImpl ? { fetchImpl: this.#o.fetchImpl } : {}),
    });

    let flow: FutuOAuthFlowHandle;
    try {
      flow = await startFutuOAuthFlow({
        baseUrl,
        networkGuard: guard,
        clientName: "chaosland",
      });
    } catch (error) {
      const msg = error instanceof Error && error.message ? error.message : "无法向富途发起在线授权，请检查网络后重试";
      throw new HostCommandError("notice", msg);
    }

    this.#oauthSessions.set(authSessionId, { flow, isDemo: false });
    return {
      authSessionId,
      authorizeUrl: flow.authorizeUrl,
      immediate: false,
    };
  }

  cancelFutuOAuth(authSessionId?: string): { readonly cancelled: boolean } {
    if (authSessionId) {
      const session = this.#oauthSessions.get(authSessionId);
      if (!session) return { cancelled: false };
      session.flow?.cancel("已取消富途授权");
      this.#oauthSessions.delete(authSessionId);
      return { cancelled: true };
    }
    let cancelled = false;
    for (const [id, session] of this.#oauthSessions) {
      session.flow?.cancel("已取消富途授权");
      this.#oauthSessions.delete(id);
      cancelled = true;
    }
    return { cancelled };
  }

  async completeFutuOAuth(input: FutuAuthCompleteInput): Promise<AddSourceResult> {
    const session = this.#oauthSessions.get(input.authSessionId);
    if (!session) {
      throw new HostCommandError("notice", "本次富途授权已失效或已取消，请重新点击授权");
    }
    this.#oauthSessions.delete(input.authSessionId);

    // Wait for the browser callback OUTSIDE `#serial` so other host commands stay responsive while the user logs in.
    let tokens: FutuOAuthTokens;
    if (session.isDemo || !session.flow) {
      const scopes = ["quote:read", "trade:read"];
      tokens = {
        clientId: "demo-futu-client",
        accessToken: "demo-futu-access",
        refreshToken: "demo-futu-refresh",
        expiresAtMs: Date.now() + 7200_000,
        scope: FUTU_OPENAPI_READONLY_SCOPE,
        scopes,
        permissionAudit: auditKeyPermissions("futu-openapi", scopes),
      };
    } else {
      try {
        tokens = await session.flow.waitForTokens();
      } catch (error) {
        const msg = error instanceof Error && error.message ? error.message : "富途授权未完成，请重试";
        throw new HostCommandError("notice", msg);
      }
    }

    return this.#serial(() => this.#persistFutuOAuthTokens(tokens, input));
  }

  async #persistFutuOAuthTokens(tokens: FutuOAuthTokens, input: FutuAuthCompleteInput): Promise<AddSourceResult> {
    const info = CONNECTOR_KIND_INFO["futu-openapi"];
    if (tokens.permissionAudit.status === "dangerous") {
      const probeView = toProbeView({
        ok: false,
        connectorId: input.sourceId ?? 0,
        kind: "futu-openapi",
        capabilities: ["holdings", "prices"],
        permissionAudit: tokens.permissionAudit,
        checkedAt: instantFromDate(this.#now()),
        remediation: "请重新发起授权，且仅保留只读权限",
      });
      return {
        ledgerMode: this.#o.mode,
        saved: false,
        message: "没有保存：本次授权包含写权限或交易权限，已拒绝连接。",
        probe: probeView,
        sources: this.list(),
      };
    }

    const latestBefore = this.#file();
    const existing = input.sourceId !== undefined ? latestBefore.sources.find((x) => x.id === input.sourceId) : undefined;
    if (input.sourceId !== undefined) {
      if (!existing || existing.kind !== "futu-openapi") {
        throw new HostCommandError("notice", "找不到要重新授权的富途数据来源");
      }
      if (isLockedDangerous(existing)) {
        throw new HostCommandError("notice", "此来源曾检测到交易或转账权限，已永久停用。请删除后重新添加。");
      }
    }

    const id = existing ? existing.id : this.#allocateId(latestBefore);
    const name = existing ? existing.name : input.name?.trim() || info.label;
    const refs: Record<string, string> = {
      clientId: `chaosland/${this.#o.mode}/futu-openapi/${id}/clientId`,
      accessToken: `chaosland/${this.#o.mode}/futu-openapi/${id}/accessToken`,
      refreshToken: `chaosland/${this.#o.mode}/futu-openapi/${id}/refreshToken`,
      meta: `chaosland/${this.#o.mode}/futu-openapi/${id}/meta`,
    };
    const secretValues: Record<string, string> = {
      clientId: tokens.clientId,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      meta: serializeFutuTokenMeta({ expiresAtMs: tokens.expiresAtMs, scope: tokens.scope }),
    };

    const probeStore = new InMemorySecretStore();
    for (const [k, ref] of Object.entries(refs)) {
      await probeStore.set(ref, secretValues[k] as string);
    }

    let probe: ConnectorProbeResult;
    try {
      probe = await this.#o.probeFactory({
        kind: "futu-openapi",
        id,
        name,
        host: null,
        port: null,
        store: probeStore,
        refs,
      });
    } catch {
      throw new HostCommandError("notice", "授权后检查富途连接出错，请稍后重试");
    }

    const view = toProbeView(probe);
    if (view.dangerous) {
      return {
        ledgerMode: this.#o.mode,
        saved: false,
        message: "没有保存：本次授权包含交易或转账权限。",
        probe: view,
        sources: this.list(),
      };
    }
    if (!probe.ok) {
      return {
        ledgerMode: this.#o.mode,
        saved: false,
        message: `没有保存：${view.reason ?? "连接没有成功"}`,
        probe: view,
        sources: this.list(),
      };
    }

    // Write refreshed tokens from probeStore (in case probe itself refreshed them) to Keychain/memory.
    const previousValues: Record<string, string | null> = {};
    const written: string[] = [];
    try {
      for (const [k, ref] of Object.entries(refs)) {
        if (existing) previousValues[ref] = await this.#o.secretStore.get(ref);
        const latestVal = (await probeStore.get(ref)) ?? (secretValues[k] as string);
        await this.#o.secretStore.set(ref, latestVal);
        written.push(ref);
      }
    } catch {
      for (const ref of written) {
        const prev = previousValues[ref];
        if (prev) await this.#o.secretStore.set(ref, prev).catch(() => {});
        else await this.#o.secretStore.delete(ref).catch(() => false);
      }
      throw new HostCommandError("notice", "无法写入系统钥匙串，请允许访问后重试");
    }

    let savedAuditStatus: "verified_readonly" | "unverified";
    try {
      const nowIso = instantFromDate(this.#now());
      savedAuditStatus = probe.permissionAudit.status === "verified_readonly" ? "verified_readonly" : "unverified";
      const latest = this.#file();
      if (existing) {
        const updated = latest.sources.map(
          (x): StoredSource =>
            x.id !== id
              ? x
              : {
                  ...x,
                  secretRefs: refs,
                  capabilities: probe.capabilities,
                  auditStatus: savedAuditStatus,
                  lastCheckAt: nowIso,
                  lastCheckOk: true,
                  lastMessage: null,
                  enabled: true,
                  disabledReason: null,
                },
        );
        this.#writeFile({ version: 2, nextSourceId: latest.nextSourceId, sources: updated });
      } else {
        const stored: StoredSource = {
          id,
          kind: "futu-openapi",
          name,
          host: null,
          port: null,
          secretRefs: refs,
          capabilities: probe.capabilities,
          auditStatus: savedAuditStatus,
          addedAt: nowIso,
          lastCheckAt: nowIso,
          lastCheckOk: true,
          lastMessage: null,
          enabled: true,
          disabledReason: null,
        };
        this.#writeFile({
          version: 2,
          nextSourceId: Math.max(latest.nextSourceId, id + 1),
          sources: [...latest.sources, stored],
        });
      }
    } catch (error) {
      for (const ref of written) {
        const prev = previousValues[ref];
        if (prev) await this.#o.secretStore.set(ref, prev).catch(() => {});
        else await this.#o.secretStore.delete(ref).catch(() => false);
      }
      throw error;
    }

    return {
      ledgerMode: this.#o.mode,
      saved: true,
      message: existing
        ? savedAuditStatus === "verified_readonly"
          ? "已重新授权，只读权限已确认。"
          : "已重新授权。"
        : savedAuditStatus === "verified_readonly"
          ? "已授权并添加，只读权限已确认。"
          : "已授权并添加。未能确认只读，请自行检查。",
      probe: view,
      sources: this.list(),
    };
  }

  test(id: number): Promise<{ readonly probe: ProbeView; readonly sources: SourcesListResult; readonly message: string }> {
    return this.#serial(() => this.#test(id));
  }

  async #test(id: number): Promise<{ readonly probe: ProbeView; readonly sources: SourcesListResult; readonly message: string }> {
    const s = this.#file().sources.find((x) => x.id === id);
    if (!s) throw new HostCommandError("notice", "找不到这个数据来源");
    let probe: ConnectorProbeResult;
    try {
      probe = await this.#o.probeFactory({
        kind: s.kind,
        id: s.id,
        name: s.name,
        host: s.host,
        port: s.port,
        store: this.#o.secretStore,
        refs: s.secretRefs,
      });
    } catch {
      throw new HostCommandError("notice", "连接检查出错，请重试");
    }
    const view = toProbeView(probe);
    const checkedAt = instantFromDate(this.#now());
    const latest = this.#file();
    const updated = latest.sources.map((x): StoredSource => {
      if (x.id !== id) return x;
      if (view.dangerous) {
        // Trading / withdrawal rights found: stop using it at once and drop the old "read-only confirmed" mark.
        return {
          ...x,
          auditStatus: "dangerous",
          lastCheckAt: checkedAt,
          lastCheckOk: false,
          lastMessage: "检测到交易或转账权限",
          enabled: false,
          disabledReason: "检测到交易或转账权限，请换一把只读密钥",
        };
      }
      if (isLockedDangerous(x)) {
        // Once trading / withdrawal rights were found, the mark is permanent: a later check that looks read-only
        // never turns it back into "read-only confirmed" and never turns the source back on. Only removing it and
        // adding a new read-only key replaces it.
        return {
          ...x,
          auditStatus: "dangerous",
          enabled: false,
          disabledReason: x.disabledReason ?? "检测到交易或转账权限，请换一把只读密钥",
          lastCheckAt: checkedAt,
          lastCheckOk: false,
          lastMessage: "之前检测到交易或转账权限，已永久停用",
        };
      }
      return {
        ...x,
        capabilities: probe.ok ? probe.capabilities : x.capabilities,
        // The permission mark always follows the newest check (never keeps an older "read-only confirmed").
        auditStatus: probe.ok && probe.permissionAudit.status === "verified_readonly" ? "verified_readonly" : "unverified",
        lastCheckAt: checkedAt,
        lastCheckOk: probe.ok,
        lastMessage: view.reason ?? null,
      };
    });
    const lockedBefore = isLockedDangerous(s);
    if (view.dangerous || lockedBefore) {
      // Stop any sync of this source that is still on its way, before anything else is saved.
      this.#revoke(id);
    }
    this.#writeFile({ version: 2, nextSourceId: latest.nextSourceId, sources: updated });
    if (lockedBefore && !view.dangerous) {
      // The new check looked fine, but the source stays marked dangerous and turned off.
      return {
        probe: {
          ...view,
          auditStatus: "dangerous",
          permissionLabel: permissionLabel("dangerous"),
          dangerous: true,
          warnings: [DANGEROUS_SOURCE_WARNING],
        },
        sources: this.list(),
        message: "此来源曾检测到交易或转账权限，已永久停用。请删除后用只读密钥重新添加。",
      };
    }
    const message = view.dangerous
      ? DANGEROUS_SOURCE_WARNING
      : updated.find((x) => x.id === id)?.enabled === false
        ? "连接正常，但已停用。请删除后用只读密钥重新添加。"
        : probe.ok
          ? "连接正常"
          : "连接没有成功";
    if (view.dangerous) {
      return {
        probe: { ...view, warnings: [DANGEROUS_SOURCE_WARNING, ...view.warnings.slice(1)] },
        sources: this.list(),
        message,
      };
    }
    return { probe: view, sources: this.list(), message };
  }

  remove(id: number): Promise<SourcesListResult> {
    return this.#serial(() => this.#remove(id));
  }

  /** Cancels every in-flight sync step of a source and refuses its later steps. */
  #revoke(id: number): void {
    this.#revoked.add(id);
    for (const controller of this.#inFlight.get(id) ?? []) controller.abort();
  }

  /** Whether a source may still be read by a sync step (checked again before and after every step). */
  #usable(id: number): boolean {
    if (this.#revoked.has(id)) return false;
    try {
      const s = this.#file().sources.find((x) => x.id === id);
      return s !== undefined && s.enabled !== false && !isLockedDangerous(s);
    } catch {
      return false;
    }
  }

  /**
   * Wraps a connector for one sync run: before each step (holdings, prices, splits, financials) the source must still
   * be usable, the step gets its own stop signal (fired at once when a re-check finds trading / withdrawal rights or
   * the source is removed), and a step that finishes after the source was revoked returns nothing to the sync.
   */
  guardConnector(connector: ReadOnlyConnector): ReadOnlyConnector {
    const id = connector.id;
    const revokedError = () => new Error("这个数据来源已停用（检测到交易或转账权限或已被删除），本次同步不再使用它");
    // `signalAt`: position of the stop-signal argument of that read step (0 for holdings, 1 for the others).
    const wrap = <A extends unknown[], R>(fn: ((...args: A) => Promise<R>) | undefined, signalAt: number) => {
      if (!fn) return undefined;
      return async (...args: A): Promise<R> => {
        if (!this.#usable(id)) throw revokedError();
        const controller = new AbortController();
        // Link the sync's own stop signal (if any) to ours, then always pass ours in the signal position.
        const outer = args[signalAt];
        const outerSignal = outer instanceof AbortSignal ? outer : undefined;
        const onOuterAbort = () => controller.abort();
        if (outerSignal?.aborted) controller.abort();
        outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
        const set = this.#inFlight.get(id) ?? new Set<AbortController>();
        set.add(controller);
        this.#inFlight.set(id, set);
        try {
          const callArgs = [...args.slice(0, signalAt)] as unknown[];
          while (callArgs.length < signalAt) callArgs.push(undefined);
          callArgs.push(controller.signal);
          const result = await fn.apply(connector, callArgs as A);
          if (controller.signal.aborted || !this.#usable(id)) throw revokedError();
          return result;
        } finally {
          outerSignal?.removeEventListener("abort", onOuterAbort);
          set.delete(controller);
          if (set.size === 0) this.#inFlight.delete(id);
        }
      };
    };
    const guarded: ReadOnlyConnector = {
      id: connector.id,
      kind: connector.kind,
      name: connector.name,
      readOnly: true,
      transportMode: connector.transportMode,
      allowedOrigins: connector.allowedOrigins,
      capabilities: connector.capabilities,
      probe: (signal?: AbortSignal) => connector.probe(signal),
    };
    const out = guarded as { -readonly [K in keyof ReadOnlyConnector]: ReadOnlyConnector[K] };
    const holdings = wrap(connector.fetchHoldings?.bind(connector), 0);
    const prices = wrap(connector.fetchPrices?.bind(connector), 1);
    const history = wrap(connector.fetchHistoricalPrices?.bind(connector), 1);
    const actions = wrap(connector.fetchCorporateActions?.bind(connector), 1);
    const fundamentals = wrap(connector.fetchFundamentals?.bind(connector), 1);
    if (holdings) out.fetchHoldings = holdings;
    if (prices) out.fetchPrices = prices;
    if (history) out.fetchHistoricalPrices = history;
    if (actions) out.fetchCorporateActions = actions;
    if (fundamentals) out.fetchFundamentals = fundamentals;
    return out;
  }

  async #remove(id: number): Promise<SourcesListResult> {
    const s = this.#file().sources.find((x) => x.id === id);
    if (!s) throw new HostCommandError("notice", "找不到这个数据来源");
    this.#revoke(id);
    for (const ref of Object.values(s.secretRefs)) {
      try {
        await this.#o.secretStore.delete(ref);
      } catch {
        throw new HostCommandError("notice", "无法从系统钥匙串删除，请重试");
      }
    }
    const latest = this.#file();
    // The counter keeps its value: the removed number is never handed out again.
    this.#writeFile({
      version: 2,
      nextSourceId: Math.max(latest.nextSourceId, maxId(latest.sources.map((x) => x.id)) + 1),
      sources: latest.sources.filter((x) => x.id !== id),
    });
    return this.list();
  }

  /** Sources the sync may use: disabled ones (trading / withdrawal rights found) are always skipped. */
  syncableSources(): StoredSource[] {
    let all: StoredSource[];
    try {
      all = this.sources();
    } catch {
      // A damaged source list is never synced (the list page says why).
      return [];
    }
    return all.filter((s) => s.enabled !== false && !isLockedDangerous(s) && !this.#revoked.has(s.id));
  }

  /** Engine registrations for every syncable source, each wrapped by `guardConnector`. */
  #syncSources(): SyncSourceRegistration[] {
    return this.syncableSources().map((s) => ({
      connector: this.guardConnector(
        buildConnector({
          kind: s.kind,
          id: s.id,
          name: s.name,
          host: s.host,
          port: s.port,
          store: this.#o.secretStore,
          refs: s.secretRefs,
          ...(this.#o.fetchImpl ? { fetchImpl: this.#o.fetchImpl } : {}),
        }),
      ),
      fetchFundamentals: s.capabilities.includes("fundamentals"),
      fetchCorporateActions: s.capabilities.includes("corporate-actions"),
    }));
  }

  /** Live sync over the configured read-only sources (null when none are configured). */
  syncExecutor(repo: LedgerRepository): SyncExecutor | null {
    if (this.syncableSources().length === 0) return null;
    return async (db: DatabaseSync, started: Instant): Promise<SyncExecutionOutcome> => {
      const sources = this.#syncSources();
      const engine = new SyncEngine({ db, repo, sources });
      const handle = engine.runManualSync();
      const result = await handle.completion;
      return syncOutcomeFromRun(result, sources.length, started, instantFromDate(this.#now()), db);
    };
  }

  /**
   * After the Mac wakes: catches up the missed daily snapshot through the ledger's own per-day records (see
   * `reconcileMissedSnapshotSlot`). Never runs without a configured read-only source.
   */
  reconcileMissedSnapshot(input: {
    readonly db: DatabaseSync;
    readonly repo: LedgerRepository;
    readonly snapshotTime: string;
    readonly timeZone?: string;
  }): Promise<MissedSnapshotResult> {
    const sources = this.syncableSources().length === 0 ? [] : this.#syncSources();
    return reconcileMissedSnapshotSlot({
      db: input.db,
      repo: input.repo,
      sources,
      snapshotTime: input.snapshotTime,
      timeZone: input.timeZone ?? this.#o.timeZone,
      now: this.#now,
    });
  }
}

function resolveMissingFxCurrenciesFromFailedIds(
  db: DatabaseSync | undefined,
  failedInstrumentIds: readonly number[],
): { readonly fxCurrencies: readonly string[]; readonly hasNonFxMissing: boolean } {
  if (!db || failedInstrumentIds.length === 0) {
    return { fxCurrencies: [], hasNonFxMissing: failedInstrumentIds.length > 0 };
  }
  const stmt = db.prepare("SELECT class, currency FROM instrument WHERE id = ?");
  const fxSet = new Set<string>();
  let hasNonFxMissing = false;
  for (const id of failedInstrumentIds) {
    const row = stmt.get(id) as { class?: string; currency?: string } | undefined;
    if (row?.class === "cash" && typeof row.currency === "string" && row.currency !== "USD") {
      fxSet.add(row.currency);
    } else {
      hasNonFxMissing = true;
    }
  }
  return { fxCurrencies: [...fxSet].sort(), hasNonFxMissing };
}

/** Maps one finished engine run onto the outcome shown in the sync screen and the system notification. */
export function syncOutcomeFromRun(
  result: SyncRunResult,
  sourceCount: number,
  startedAt: Instant,
  endedAt: Instant,
  db?: DatabaseSync,
): SyncExecutionOutcome {
  const n = result.notification;
  const succeeded = n?.succeeded ?? result.captures.length;
  const partial = n?.partial ?? 0;
  const failed = n?.failed ?? (result.state === "failed" ? sourceCount : 0);
  const state: SyncExecutionOutcome["state"] =
    result.state === "succeeded" ? "ok" : result.state === "partial" ? "partial" : "failed";

  let summary: string;
  if (state === "ok") {
    summary = `同步完成：${succeeded} 个来源已更新。`;
  } else if (state === "partial") {
    const captureCount = result.captures.length;
    const okCaptureCount = result.captures.filter((c) => c.status === "ok").length;
    const failedIds = result.priceResult?.failedInstrumentIds ?? [];
    const allCapturesSucceededWithMissingQuotes =
      captureCount > 0 && okCaptureCount === captureCount && failed === 0 && failedIds.length > 0;

    if (allCapturesSucceededWithMissingQuotes || (failed === 0 && partial === 0 && succeeded > 0)) {
      const okCount = okCaptureCount > 0 ? okCaptureCount : succeeded;
      const { fxCurrencies, hasNonFxMissing } = resolveMissingFxCurrenciesFromFailedIds(db, failedIds);
      if (fxCurrencies.length > 0 && !hasNonFxMissing) {
        summary = `账户已同步（${okCount} 项成功），但缺少 ${fxCurrencies.join("、")} 汇率，部分持仓暂按原币种展示。`;
      } else if (fxCurrencies.length > 0) {
        summary = `账户已同步（${okCount} 项成功），但缺少 ${fxCurrencies.join("、")} 汇率及部分行情，未折算持仓暂按原币种展示。`;
      } else {
        summary = `账户已同步（${okCount} 项成功），但缺少部分汇率或行情，未折算持仓暂按原币种展示。`;
      }
    } else if (failed === 0 && partial > 0) {
      summary = `部分完成：${succeeded} 个成功，${partial} 个部分成功。`;
    } else {
      summary = `部分完成：${succeeded} 个成功，${failed} 个失败。`;
    }
  } else {
    summary = "同步失败，请检查来源连接。";
  }

  return {
    runId: Number(result.runId),
    state,
    succeededCount: succeeded,
    failedCount: failed,
    startedAt,
    endedAt,
    summary,
  };
}

/** Schedule id of the daily formal snapshot; one durable slot per local calendar day in the ledger's `run` table. */
export const DAILY_SNAPSHOT_SCHEDULE_ID = "daily-snapshot";
const SNAPSHOT_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export type MissedSnapshotSkipReason = "no-sources" | "bad-time" | "nothing-due" | "already-done" | "in-flight";

export type MissedSnapshotResult =
  | { readonly ran: false; readonly reason: MissedSnapshotSkipReason }
  | { readonly ran: true; readonly slot: string; readonly outcome: SyncExecutionOutcome };

export type ReconcileMissedSnapshotInput = {
  readonly db: DatabaseSync;
  readonly repo: LedgerRepository;
  readonly sources: readonly SyncSourceRegistration[];
  /** Daily snapshot time (HH:MM, local to `timeZone`). */
  readonly snapshotTime: string;
  readonly timeZone: string;
  readonly now?: () => Date;
  /** Test seams: the engine clock and owner tag (a new boot id stands for a restarted app). */
  readonly clock?: Clock;
  readonly bootId?: string;
};

/**
 * Catches up the daily snapshot after a wake, using only the ledger's durable per-day slot records
 * (`SyncEngine.reconcileMissedSlots` → `runScheduledSlot`), never an in-memory list and never a manual sync:
 * - a day whose slot already succeeded is never run again (also after the app restarts);
 * - a partly successful slot is retried for the failed sources only (sources that already succeeded are skipped);
 * - each slot is its own calendar day, so a late success for yesterday never counts as today's snapshot;
 * - older unfinished days inside the catch-up window are recorded as missed and only the latest due day runs.
 */
export async function reconcileMissedSnapshotSlot(input: ReconcileMissedSnapshotInput): Promise<MissedSnapshotResult> {
  if (input.sources.length === 0) return { ran: false, reason: "no-sources" };
  if (!SNAPSHOT_TIME_RE.test(input.snapshotTime)) return { ran: false, reason: "bad-time" };
  const now = input.now ?? (() => new Date());
  const startedAt = input.clock ? input.clock.now() : instantFromDate(now());
  const engine = new SyncEngine({
    db: input.db,
    repo: input.repo,
    sources: input.sources,
    ...(input.clock ? { clock: input.clock } : {}),
    ...(input.bootId ? { bootId: input.bootId } : {}),
  });
  try {
    const reconciled = await engine.reconcileMissedSlots({
      scheduleId: DAILY_SNAPSHOT_SCHEDULE_ID,
      time: input.snapshotTime,
      timeZone: input.timeZone,
    });
    const run = reconciled.executedRuns.at(-1);
    if (!run) return { ran: false, reason: "nothing-due" };
    if (run.skipped) return { ran: false, reason: "already-done" };
    if (run.reused || run.state === "running") return { ran: false, reason: "in-flight" };
    const endedAt = input.clock ? input.clock.now() : instantFromDate(now());
    return {
      ran: true,
      slot: run.slot ?? "",
      outcome: syncOutcomeFromRun(run, input.sources.length, startedAt, endedAt, input.db),
    };
  } finally {
    engine.dispose();
  }
}
