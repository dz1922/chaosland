import type { DatabaseSync } from "node:sqlite";
import {
  auditKeyPermissions,
  type ConnectorCapability,
  type ConnectorKind,
  type ConnectorProbeResult,
  createBinanceConnector,
  createFutuOpenDConnector,
  createOkxConnector,
  createSnapTradeConnector,
  createTwelveDataConnector,
  describeConnectorError,
  InMemorySecretStore,
  MacKeychainSecretStore,
  OutboundNetworkGuard,
  type ReadOnlyConnector,
  type SecretStore,
  SyncEngine,
} from "@chaosland/connectors";
import { HostCommandError } from "@chaosland/host/protocol";
import { type Instant, instantFromDate } from "@chaosland/kernel";
import type { LedgerRepository } from "@chaosland/ledger";
import { formatLocalTime } from "./cognition-service.js";
import { readStructuredFile, writeStructuredFileAtomic } from "./data-layout.js";
import type { LedgerMode } from "./desktop-protocol.js";
import type { SyncExecutionOutcome, SyncExecutor } from "./portfolio-view.js";

// 数据来源管理. Only `chaosland-host` touches secrets: they go straight into the macOS keychain (live) or process
// memory (demo); the source list file keeps non-secret settings only, and nothing secret is ever returned.
// Every source is read-only: chaosland has no order / transfer capability anywhere.

export const CONNECTOR_KINDS: readonly ConnectorKind[] = ["futu-opend", "okx", "binance", "twelvedata", "snaptrade"];

export type CredentialField = { readonly key: string; readonly label: string; readonly optional: boolean };

export type ConnectorKindInfo = {
  readonly kind: ConnectorKind;
  readonly label: string;
  readonly description: string;
  readonly fields: readonly CredentialField[];
  readonly needsHost: boolean;
};

export const CONNECTOR_KIND_INFO: Readonly<Record<ConnectorKind, ConnectorKindInfo>> = {
  "futu-opend": {
    kind: "futu-opend",
    label: "富途 / moomoo 牛牛（本机行情程序）",
    description: "读取港股、美股、A 股持仓与行情。需要在本机先打开官方行情程序。",
    fields: [{ key: "token", label: "连接凭证（没有设置可以留空）", optional: true }],
    needsHost: true,
  },
  okx: {
    kind: "okx",
    label: "欧易 OKX",
    description: "读取数字资产余额。请在交易所后台创建「只读」权限的密钥。",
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
    description: "读取数字资产余额。请在交易所后台创建只勾选「读取」的密钥。",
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
    description: "通过官方授权读取美国券商账户持仓。",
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

export const READ_ONLY_NOTICE = "仅需只读权限，本应用不支持任何下单或转账。";

export type StoredSource = {
  readonly id: number;
  readonly kind: ConnectorKind;
  readonly name: string;
  readonly host: string | null;
  readonly port: number | null;
  /** Keychain item names (not secrets). */
  readonly secretRefs: Readonly<Record<string, string>>;
  readonly capabilities: readonly ConnectorCapability[];
  readonly auditStatus: "verified_readonly" | "unverified";
  readonly addedAt: string;
  readonly lastCheckAt: string | null;
  readonly lastCheckOk: boolean | null;
  readonly lastMessage: string | null;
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

function isSourceList(value: unknown): value is StoredSource[] {
  return (
    Array.isArray(value) &&
    value.every(
      (s) =>
        typeof s === "object" &&
        s !== null &&
        typeof (s as StoredSource).id === "number" &&
        CONNECTOR_KINDS.includes((s as StoredSource).kind) &&
        typeof (s as StoredSource).name === "string" &&
        typeof (s as StoredSource).secretRefs === "object",
    )
  );
}

export function readSources(connectorsFile: string): StoredSource[] {
  return readStructuredFile<StoredSource[]>(connectorsFile, [], isSourceList);
}

function permissionLabel(status: string): string {
  return status === "verified_readonly"
    ? "已确认只有只读权限"
    : status === "dangerous"
      ? "检测到交易或转账权限"
      : "无法自动确认权限，请自行确认只开了只读";
}

function toSourceView(s: StoredSource, mode: LedgerMode, timeZone: string): SourceView {
  return {
    id: s.id,
    kind: s.kind,
    kindLabel: CONNECTOR_KIND_INFO[s.kind].label,
    name: s.name,
    capabilitiesLabel: s.capabilities.map((c) => CAPABILITY_LABELS[c]).join("、") || "—",
    statusLabel:
      s.lastCheckOk === null ? "尚未检查" : s.lastCheckOk ? "连接正常" : `连接失败${s.lastMessage ? `：${s.lastMessage}` : ""}`,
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
          "危险：这把密钥带有交易或转账权限。为保护你的资产，本应用拒绝保存它。请回到券商或交易所后台，重新创建一把只读密钥。",
          ...audit.warnings.map((w) => w.message),
        ]
      : audit.warnings.map((w) => w.message),
    reason: described?.reason ?? null,
    remediation: probe.remediation ?? described?.remediation ?? null,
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
}): ReadOnlyConnector {
  const ref = (key: string) => input.refs[key] as string;
  switch (input.kind) {
    case "okx":
      return createOkxConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { apiKeyRef: ref("apiKey"), secretKeyRef: ref("secretKey"), passphraseRef: ref("passphrase") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://www.okx.com"] }),
      });
    case "binance":
      return createBinanceConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { apiKeyRef: ref("apiKey"), secretKeyRef: ref("secretKey") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://api.binance.com"] }),
      });
    case "twelvedata":
      return createTwelveDataConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { apiKeyRef: ref("apiKey") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://api.twelvedata.com"] }),
      });
    case "snaptrade":
      return createSnapTradeConnector({
        id: input.id,
        name: input.name,
        secretStore: input.store,
        secretRefs: { clientIdRef: ref("clientId"), consumerKeyRef: ref("consumerKey"), userSecretRef: ref("userSecret") },
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: ["https://api.snaptrade.com"] }),
      });
    case "futu-opend": {
      const host = input.host ?? "127.0.0.1";
      const port = input.port ?? 11111;
      return createFutuOpenDConnector({
        id: input.id,
        name: input.name,
        host,
        port,
        protocol: "http",
        ...(input.refs.token ? { secretStore: input.store, tokenRef: input.refs.token } : {}),
        networkGuard: new OutboundNetworkGuard({ allowedOrigins: [`http://${host}:${port}`], allowLoopback: true }),
      });
    }
  }
}

export const realProbeFactory: ProbeFactory = (input) => buildConnector(input).probe();

/** Demo probe: no network at all. A credential containing a trade / withdraw word simulates a dangerous key. */
export const demoProbeFactory: ProbeFactory = async (input) => {
  const secrets = await Promise.all(Object.values(input.refs).map((r) => input.store.get(r)));
  const lowered = secrets.map((s) => (s ?? "").toLowerCase());
  const granted = lowered.some((s) => /trade|withdraw|transfer/.test(s)) ? ["read", "trade", "withdraw"] : ["read"];
  const capabilities: ConnectorCapability[] =
    input.kind === "twelvedata"
      ? ["prices", "fundamentals"]
      : input.kind === "futu-opend"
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
  readonly secretStore: SecretStore;
  readonly probeFactory: ProbeFactory;
  readonly timeZone: string;
  readonly now?: () => Date;
};

const HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;
const FIRST_SOURCE_ID = 100;

export function createSecretStoreForMode(mode: LedgerMode, env: Readonly<Record<string, string | undefined>>): SecretStore {
  if (mode === "demo") return new InMemorySecretStore();
  // Test-only switch: honoured only inside the smoke / unit test harness.
  if (env.CHAOSLAND_SMOKE_TEST === "1" && env.CHAOSLAND_TEST_SECRET_STORE === "memory") return new InMemorySecretStore();
  return new MacKeychainSecretStore({ service: "com.chaosland.app.sources" });
}

export class ConnectorHostService {
  readonly #o: ConnectorHostOptions;
  readonly #now: () => Date;

  constructor(options: ConnectorHostOptions) {
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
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

  async add(input: AddSourceInput): Promise<AddSourceResult> {
    const info = CONNECTOR_KIND_INFO[input.kind];
    if (input.host !== null && !HOST_RE.test(input.host)) {
      throw new HostCommandError("notice", "本机行情程序只能使用本机地址");
    }
    for (const field of info.fields) {
      const v = input.credentials[field.key] ?? "";
      if (!field.optional && v.length === 0) throw new HostCommandError("notice", `请填写「${field.label}」`);
    }
    for (const key of Object.keys(input.credentials)) {
      if (!info.fields.some((f) => f.key === key)) throw new HostCommandError("notice", "填写的内容和所选数据来源不匹配");
    }
    const existing = this.sources();
    const id = Math.max(FIRST_SOURCE_ID - 1, ...existing.map((s) => s.id)) + 1;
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
      throw new HostCommandError("notice", "检查连接时出错，请确认填写内容后再试");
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
        message: `没有保存：连接没有成功。${view.reason ?? ""}`,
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
      throw new HostCommandError("notice", "无法写入系统钥匙串，请确认已允许本应用访问钥匙串后再试");
    }
    const nowIso = instantFromDate(this.#now());
    const stored: StoredSource = {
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
    };
    writeStructuredFileAtomic(this.#o.connectorsFile, [...existing, stored]);
    return {
      ledgerMode: this.#o.mode,
      saved: true,
      message:
        stored.auditStatus === "verified_readonly"
          ? "已添加，权限检查通过（只读）。"
          : "已添加。没能自动确认只读权限，请自行确认没有开启交易或转账。",
      probe: view,
      sources: this.list(),
    };
  }

  async test(id: number): Promise<{ readonly probe: ProbeView; readonly sources: SourcesListResult }> {
    const all = this.sources();
    const s = all.find((x) => x.id === id);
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
      throw new HostCommandError("notice", "检查连接时出错，请稍后再试");
    }
    const view = toProbeView(probe);
    const updated = all.map((x) =>
      x.id === id
        ? {
            ...x,
            capabilities: probe.ok ? probe.capabilities : x.capabilities,
            lastCheckAt: instantFromDate(this.#now()),
            lastCheckOk: probe.ok && !view.dangerous,
            lastMessage: view.dangerous ? "检测到交易或转账权限" : (view.reason ?? null),
          }
        : x,
    );
    writeStructuredFileAtomic(this.#o.connectorsFile, updated);
    return { probe: view, sources: this.list() };
  }

  async remove(id: number): Promise<SourcesListResult> {
    const all = this.sources();
    const s = all.find((x) => x.id === id);
    if (!s) throw new HostCommandError("notice", "找不到这个数据来源");
    for (const ref of Object.values(s.secretRefs)) {
      try {
        await this.#o.secretStore.delete(ref);
      } catch {
        throw new HostCommandError("notice", "无法从系统钥匙串删除凭证，请稍后再试");
      }
    }
    writeStructuredFileAtomic(
      this.#o.connectorsFile,
      all.filter((x) => x.id !== id),
    );
    return this.list();
  }

  /** Live sync over the configured read-only sources (null when none are configured). */
  syncExecutor(repo: LedgerRepository): SyncExecutor | null {
    if (this.sources().length === 0) return null;
    return async (db: DatabaseSync, started: Instant): Promise<SyncExecutionOutcome> => {
      const sources = this.sources().map((s) => ({
        connector: buildConnector({
          kind: s.kind,
          id: s.id,
          name: s.name,
          host: s.host,
          port: s.port,
          store: this.#o.secretStore,
          refs: s.secretRefs,
        }),
        fetchFundamentals: s.capabilities.includes("fundamentals"),
        fetchCorporateActions: s.capabilities.includes("corporate-actions"),
      }));
      const engine = new SyncEngine({ db, repo, sources });
      const handle = engine.runManualSync();
      const result = await handle.completion;
      const n = result.notification;
      const succeeded = n?.succeeded ?? result.captures.length;
      const failed = n?.failed ?? (result.state === "failed" ? sources.length : 0);
      const state: SyncExecutionOutcome["state"] =
        result.state === "succeeded" ? "ok" : result.state === "partial" ? "partial" : "failed";
      return {
        runId: Number(result.runId),
        state,
        succeededCount: succeeded,
        failedCount: failed,
        startedAt: started,
        endedAt: instantFromDate(this.#now()),
        summary:
          state === "ok"
            ? `同步完成：${succeeded} 个数据来源已更新。`
            : state === "partial"
              ? `部分完成：${succeeded} 个成功，${failed} 个失败，可在数据来源里检查连接。`
              : "同步失败，请在数据来源里检查连接。",
      };
    };
  }
}
