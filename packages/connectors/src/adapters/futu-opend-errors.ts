import type { SafeError } from "@chaosland/kernel";
import type { SecretRedactor } from "../secrets.js";

// Plain-language diagnosis of every way the local OpenD program can fail to answer. A failure travels (and is stored)
// as a `SafeError`, whose code list is fixed and has no room for a hint, so the hint is found again from the wording:
// building the sentence and recognising it live side by side in this one table.

export type OpenDFailureKind =
  | "refused"
  | "timeout"
  | "silent"
  | "closed"
  | "bad-data"
  | "rejected"
  | "no-account"
  | "simulated-only"
  | "quotes-rejected"
  | "aborted"
  | "unknown";

type OpenDFailureContext = { readonly endpoint: string; readonly timeoutMs: number; readonly detail: string };

type OpenDFailureRule = {
  readonly code: string;
  readonly message: (ctx: OpenDFailureContext) => string;
  readonly pattern: RegExp;
  readonly remediation: string;
};

const CHECK_RUNNING = "请检查 OpenD 是否运行及地址端口是否正确";

const RULES: Readonly<Record<OpenDFailureKind, OpenDFailureRule>> = {
  refused: {
    code: "network-error",
    message: (c) => `连不上 ${c.endpoint}`,
    pattern: /^连不上 \S+$/,
    remediation: "请确认已打开富途牛牛 / moomoo OpenD 并在软件里完成登录，再核对地址和端口",
  },
  timeout: {
    code: "connector-timeout",
    message: (c) => `连接 ${c.endpoint} 超时（${c.timeoutMs / 1000}秒）`,
    pattern: /^连接 \S+ 超时（/,
    remediation: `${CHECK_RUNNING}；如果在 OpenD 里开启了加密，请先关闭`,
  },
  silent: {
    code: "connector-timeout",
    message: (c) => `OpenD 超过 ${c.timeoutMs / 1000} 秒没有返回数据`,
    pattern: /^OpenD 超过 /,
    remediation: "请在 OpenD 里确认登录和网络正常，然后重试",
  },
  closed: {
    code: "network-error",
    message: (c) => `${c.endpoint} 中途断开了连接`,
    pattern: /^\S+ 中途断开了连接$/,
    remediation: "请确认 OpenD 已完成登录；如果在 OpenD 里开启了加密，请先关闭",
  },
  "bad-data": {
    code: "parse-error",
    message: (c) => `读不懂 ${c.endpoint} 返回的内容`,
    pattern: /^读不懂 \S+ 返回的内容$/,
    remediation: "请核对端口是否和 OpenD 里显示的一致（默认 11111），并把 OpenD 更新到最新版",
  },
  rejected: {
    code: "connector-error",
    message: (c) => `OpenD 没有接受请求：${c.detail}`,
    pattern: /^OpenD 没有接受请求：/,
    remediation: "请按提示在 OpenD 里处理（通常是重新登录或更新版本），然后重试",
  },
  "no-account": {
    code: "not-found",
    message: () => "已连上 OpenD，但没有找到任何账户",
    pattern: /^已连上 OpenD，但没有找到任何账户$/,
    remediation: "请确认 OpenD 登录的是已开户的富途 / moomoo 账号",
  },
  "simulated-only": {
    code: "not-found",
    message: () => "已连上 OpenD，但只有模拟账户，没有可用的实盘账户",
    pattern: /^已连上 OpenD，但只有模拟账户/,
    remediation: "这里只读取实盘账户。请确认 OpenD 登录的账号已开通实盘账户",
  },
  "quotes-rejected": {
    code: "price-fetch-failed",
    message: (c) => `OpenD 没有返回行情：${c.detail}`,
    pattern: /^OpenD 没有返回行情：/,
    remediation: "持仓不受影响。可以再添加一个行情来源（如 Twelve Data）来补充价格",
  },
  aborted: {
    code: "connector-error",
    message: () => "已停止读取 OpenD",
    pattern: /^已停止读取 OpenD$/,
    remediation: "需要时请重新检查或同步",
  },
  unknown: {
    code: "connector-error",
    message: () => "读取 OpenD 时出错",
    pattern: /^读取 OpenD 时出错$/,
    remediation: "请重新打开 OpenD 后再试",
  },
};

const MAX_DETAIL_LENGTH = 120;

/** An OpenD failure that already carries its safe, plain-language form. */
export class OpenDError extends Error {
  readonly kind: OpenDFailureKind;
  readonly safeError: SafeError;

  constructor(kind: OpenDFailureKind, safeError: SafeError) {
    super(safeError.message);
    this.name = "OpenDError";
    this.kind = kind;
    this.safeError = safeError;
  }
}

export type OpenDErrorFactory = (kind: OpenDFailureKind, detail?: string) => OpenDError;

/** `detail` is text sent by OpenD: secrets, long numbers (accounts) and control characters never get through. */
export function createOpenDErrorFactory(endpoint: string, timeoutMs: number, redactor: SecretRedactor): OpenDErrorFactory {
  return (kind, detail = "") => {
    const rule = RULES[kind];
    // Redact before cutting, so half a secret can never survive at the cut.
    const cleaned = redactor.redactSafeError({ code: rule.code, message: detail }).message;
    const short = cleaned.length > MAX_DETAIL_LENGTH ? `${cleaned.slice(0, MAX_DETAIL_LENGTH)}…` : cleaned;
    const message = rule.message({ endpoint, timeoutMs, detail: short || "没有说明原因" });
    return new OpenDError(kind, redactor.redactSafeError({ code: rule.code, message }));
  };
}

/** Reason and next step for a failure built above (also after it was stored and read back); null for any other error. */
export function describeOpenDFailure(error: SafeError): { readonly reason: string; readonly remediation: string } | null {
  for (const rule of Object.values(RULES)) {
    if (rule.code === error.code && rule.pattern.test(error.message)) {
      return { reason: error.message, remediation: rule.remediation };
    }
  }
  return null;
}
