import type { ConnectorCapability, ReadOnlyConnector } from "./types.js";

export const ALLOWED_READONLY_METHODS: ReadonlySet<string> = new Set([
  "probe",
  "fetchHoldings",
  "fetchPrices",
  "fetchHistoricalPrices",
  "fetchCorporateActions",
  "fetchFundamentals",
]);

const SUSPICIOUS_WRITE_METHOD_PATTERN =
  /(?:^|[_-])(?:place|submit|create|cancel|modify|amend|edit|execute|send|post|put|patch|delete|remove|drop|trade|buy|sell|order|transfer|withdraw|deposit|borrow|repay|stake|unstake|swap|convert|write|mutate|unlock|set|update)|(?:order|trade|withdraw|transfer|deposit|buy|sell|cancel|submit|execute|mutate|write|delete|patch|put|post)/i;

const CAPABILITY_METHOD_MAP: Readonly<Record<ConnectorCapability, keyof ReadOnlyConnector>> = {
  holdings: "fetchHoldings",
  prices: "fetchPrices",
  "corporate-actions": "fetchCorporateActions",
  fundamentals: "fetchFundamentals",
};

export type ReadOnlyAuditViolation = {
  readonly code:
    | "not-object"
    | "readonly-flag-missing"
    | "missing-probe"
    | "forbidden-method"
    | "unexpected-method"
    | "symbol-method"
    | "missing-capability-method";
  readonly member?: string;
  readonly message: string;
};

export type ReadOnlyAuditResult = {
  readonly ok: boolean;
  readonly inspectedMethods: readonly string[];
  readonly violations: readonly ReadOnlyAuditViolation[];
};

/**
 * Runtime + structural read-only compliance audit for any connector instance (V12).
 * Walks own properties and the entire prototype chain (excluding Object.prototype)
 * to ensure zero trading, ordering, transfer, withdrawal, or unexpected methods exist.
 */
export function auditConnectorReadOnly(connector: unknown): ReadOnlyAuditResult {
  const violations: ReadOnlyAuditViolation[] = [];
  const inspectedMethods = new Set<string>();

  if (typeof connector !== "object" || connector === null) {
    return {
      ok: false,
      inspectedMethods: [],
      violations: [{ code: "not-object", message: "连接器实例必须为非空对象" }],
    };
  }

  const record = connector as Record<PropertyKey, unknown>;

  if (record.readOnly !== true) {
    violations.push({
      code: "readonly-flag-missing",
      member: "readOnly",
      message: "连接器必须显式声明 readOnly === true",
    });
  }

  if (typeof record.probe !== "function") {
    violations.push({
      code: "missing-probe",
      member: "probe",
      message: "连接器必须实现只读探测方法 probe()",
    });
  }

  const seenNames = new Set<string>();
  const seenSymbols = new Set<symbol>();

  let current: object | null = connector;
  while (current !== null && current !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(current)) {
      if (name === "constructor" || seenNames.has(name)) continue;
      seenNames.add(name);

      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (!descriptor) continue;

      const isMethod =
        typeof descriptor.value === "function" || typeof descriptor.get === "function" || typeof descriptor.set === "function";

      if (typeof descriptor.set === "function") {
        violations.push({
          code: "forbidden-method",
          member: name,
          message: `连接器不允许暴露可写 setter 属性：${name}`,
        });
        continue;
      }

      if (!isMethod) continue;

      inspectedMethods.add(name);

      if (ALLOWED_READONLY_METHODS.has(name)) {
        continue;
      }

      if (SUSPICIOUS_WRITE_METHOD_PATTERN.test(name)) {
        violations.push({
          code: "forbidden-method",
          member: name,
          message: `检测到禁止的写入/交易/划转方法：${name}`,
        });
      } else {
        violations.push({
          code: "unexpected-method",
          member: name,
          message: `检测到不在只读白名单中的方法：${name}`,
        });
      }
    }

    for (const sym of Object.getOwnPropertySymbols(current)) {
      if (seenSymbols.has(sym)) continue;
      seenSymbols.add(sym);
      // Allow Node inspect / toStringTag symbols as non-mutating display hooks
      if (sym === Symbol.toStringTag || sym === Symbol.for("nodejs.util.inspect.custom")) {
        continue;
      }
      const descriptor = Object.getOwnPropertyDescriptor(current, sym);
      if (
        descriptor &&
        (typeof descriptor.value === "function" || typeof descriptor.get === "function" || typeof descriptor.set === "function")
      ) {
        violations.push({
          code: "symbol-method",
          member: String(sym),
          message: `检测到未授权的 Symbol 方法：${String(sym)}`,
        });
      }
    }

    current = Object.getPrototypeOf(current);
  }

  if (Array.isArray(record.capabilities)) {
    for (const cap of record.capabilities as ConnectorCapability[]) {
      const methodName = CAPABILITY_METHOD_MAP[cap];
      if (methodName && typeof record[methodName] !== "function") {
        violations.push({
          code: "missing-capability-method",
          member: String(methodName),
          message: `连接器声明了能力 '${cap}' 但未实现对应的只读方法 ${String(methodName)}()`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    inspectedMethods: [...inspectedMethods].sort(),
    violations,
  };
}

export type StaticSourceAuditViolation = {
  readonly file: string;
  readonly match: string;
  readonly reason: string;
};

const FORBIDDEN_ADAPTER_SOURCE_PATTERNS: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  {
    pattern: /method\s*:\s*["'`](?:POST|PUT|PATCH|DELETE)["'`]/gi,
    reason: "适配器源码中禁止使用非只读 HTTP 方法（POST/PUT/PATCH/DELETE）",
  },
  {
    pattern:
      /\b(?:placeOrder|submitOrder|cancelOrder|createOrder|modifyOrder|withdraw|transferFunds|executeTrade|buyAsset|sellAsset)\s*\(/g,
    reason: "适配器源码中禁止定义或调用交易/提现/划转方法",
  },
];

/**
 * Static check over adapter TypeScript source text to verify no write HTTP verbs
 * or trading/withdrawal methods exist in connector implementations (V12).
 */
export function auditAdapterSourceReadOnly(
  sourceText: string,
  file = "<inline>",
): { readonly ok: boolean; readonly violations: readonly StaticSourceAuditViolation[] } {
  const violations: StaticSourceAuditViolation[] = [];
  for (const rule of FORBIDDEN_ADAPTER_SOURCE_PATTERNS) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let m: RegExpExecArray | null = regex.exec(sourceText);
    while (m !== null) {
      violations.push({
        file,
        match: m[0],
        reason: rule.reason,
      });
      m = regex.exec(sourceText);
    }
  }
  return { ok: violations.length === 0, violations };
}
