import { spawn } from "node:child_process";
import { type SafeError, sanitizeError } from "@chaosland/kernel";
import type { ConnectorKind, PermissionAuditResult, PermissionAuditStatus, PermissionAuditWarning } from "./types.js";

const REDACTED = "[redacted]";
const ALREADY_REDACTED_CODE = /^(?:[a-z0-9-]|\[redacted\]){1,64}$/;
const MAX_EPHEMERAL_SECRETS = 512;
const MAX_ERROR_CAUSE_DEPTH = 4;
const MAX_SECURITY_INTERACTIVE_LINE_BYTES = 4096;
const SAFE_SERVICE_PATTERN = /^[A-Za-z0-9._:@/-]{1,128}$/;
const SAFE_ACCOUNT_REF_PATTERN = /^[A-Za-z0-9._:@/-]{1,256}$/;
const HEX_SECRET_PATTERN = /^[0-9a-fA-F]{8,}$/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export type SecretStoreErrorCode = "invalid-input" | "line-too-long" | "unsupported-platform" | "cli-failed";

export class SecretStoreError extends Error {
  readonly code: SecretStoreErrorCode;

  constructor(code: SecretStoreErrorCode, message: string) {
    super(message);
    this.name = "SecretStoreError";
    this.code = code;
  }
}

function addPercentCaseVariants(target: Set<string>, encoded: string): void {
  if (encoded.length === 0) return;
  target.add(encoded);
  const lowerPct = encoded.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
  if (lowerPct.length > 0) {
    target.add(lowerPct);
  }
  const upperPct = encoded.replace(/%[0-9a-f]{2}/g, (m) => m.toUpperCase());
  if (upperPct.length > 0) {
    target.add(upperPct);
  }
}

function collectSecretVariants(target: Set<string>, raw: string): void {
  if (raw.length === 0) return;
  target.add(raw);

  if (HEX_SECRET_PATTERN.test(raw)) {
    target.add(raw.toLowerCase());
    target.add(raw.toUpperCase());
  }

  const urlEncoded = encodeURIComponent(raw);
  addPercentCaseVariants(target, urlEncoded);

  const formEncoded = urlEncoded.replaceAll("%20", "+");
  addPercentCaseVariants(target, formEncoded);

  const searchParamEncoded = new URLSearchParams({ k: raw }).toString().slice(2);
  addPercentCaseVariants(target, searchParamEncoded);

  const uriEncoded = encodeURI(raw);
  addPercentCaseVariants(target, uriEncoded);

  const utf8Buf = Buffer.from(raw, "utf8");
  const base64 = utf8Buf.toString("base64");
  if (base64.length > 0) {
    target.add(base64);
    addPercentCaseVariants(target, encodeURIComponent(base64));
    const base64NoPad = base64.replace(/=+$/, "");
    if (base64NoPad.length > 0) {
      target.add(base64NoPad);
    }
  }

  const base64Url = utf8Buf.toString("base64url");
  if (base64Url.length > 0) {
    target.add(base64Url);
  }
}

/**
 * Redacts all registered secret values (raw, URL-encoded upper/lower case, Base64, Base64URL,
 * and ephemeral derived signatures) across text, logs, SafeErrors, and arbitrary structured payloads (V11 / N2).
 */
export class SecretRedactor {
  readonly #secrets = new Set<string>();
  readonly #ephemeralSecrets = new Set<string>();
  #variants: string[] = [];
  #variantRegex: RegExp | null = null;

  register(secret: string | null | undefined): void {
    if (typeof secret !== "string" || secret.length === 0) {
      return;
    }
    if (this.#secrets.has(secret)) return;
    this.#secrets.add(secret);
    this.#ephemeralSecrets.delete(secret);
    this.#rebuildVariants();
  }

  /**
   * Registers short-lived derived cryptographic values (e.g. HMAC hex/base64 signatures)
   * with a bounded FIFO ring so derived request signatures are never leaked in logs/errors/DB.
   */
  registerEphemeral(secret: string | null | undefined): void {
    if (typeof secret !== "string" || secret.length === 0) {
      return;
    }
    if (this.#secrets.has(secret) || this.#ephemeralSecrets.has(secret)) return;
    if (this.#ephemeralSecrets.size >= MAX_EPHEMERAL_SECRETS) {
      const oldest = this.#ephemeralSecrets.values().next().value;
      if (oldest !== undefined) {
        this.#ephemeralSecrets.delete(oldest);
      }
    }
    this.#ephemeralSecrets.add(secret);
    this.#rebuildVariants();
  }

  registerMany(secrets: Iterable<string | null | undefined>): void {
    let changed = false;
    for (const secret of secrets) {
      if (typeof secret === "string" && secret.length > 0 && !this.#secrets.has(secret)) {
        this.#secrets.add(secret);
        this.#ephemeralSecrets.delete(secret);
        changed = true;
      }
    }
    if (changed) {
      this.#rebuildVariants();
    }
  }

  unregister(secret: string): void {
    const removedPerm = this.#secrets.delete(secret);
    const removedEph = this.#ephemeralSecrets.delete(secret);
    if (removedPerm || removedEph) {
      this.#rebuildVariants();
    }
  }

  clear(): void {
    this.#secrets.clear();
    this.#ephemeralSecrets.clear();
    this.#variants = [];
    this.#variantRegex = null;
  }

  get registeredCount(): number {
    return this.#secrets.size + this.#ephemeralSecrets.size;
  }

  #rebuildVariants(): void {
    const all = new Set<string>();
    for (const raw of this.#secrets) {
      collectSecretVariants(all, raw);
    }
    for (const raw of this.#ephemeralSecrets) {
      collectSecretVariants(all, raw);
    }

    // Longest first prevents partial matches from obscuring a longer encoded needle.
    this.#variants = [...all].sort((a, b) => b.length - a.length);
    this.#variantRegex = this.#variants.length === 0 ? null : new RegExp(this.#variants.map(escapeRegExp).join("|"), "g");
  }

  redactText(input: string): string {
    if (typeof input !== "string" || input.length === 0 || this.#variantRegex === null) {
      return input;
    }
    return input.replace(this.#variantRegex, () => REDACTED);
  }

  redactSafeError(error: SafeError, depth = 0): SafeError {
    const redactedInputMessage = this.redactText(error.message);
    const sanitized = sanitizeError(error.code, redactedInputMessage);
    let redactedCode: string;
    if (error.code.includes(REDACTED)) {
      const lowered = error.code.trim().toLowerCase();
      redactedCode = ALREADY_REDACTED_CODE.test(lowered) ? this.redactText(lowered) : this.redactText(sanitized.code);
    } else {
      redactedCode = this.redactText(sanitized.code);
    }
    const redactedMessage = this.redactText(sanitized.message);
    const redactedCause = depth < MAX_ERROR_CAUSE_DEPTH && error.cause ? this.redactSafeError(error.cause, depth + 1) : undefined;
    return redactedCause !== undefined
      ? { code: redactedCode, message: redactedMessage, cause: redactedCause }
      : { code: redactedCode, message: redactedMessage };
  }

  /**
   * Recursively redacts an unknown error (including nested `Error.cause` chains) into a SafeError
   * while unconditionally discarding raw stack traces.
   */
  redactError(error: unknown, fallbackCode = "internal-error", depth = 0): SafeError {
    if (error instanceof Error) {
      const code =
        "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : fallbackCode;
      const redactedMsg = this.redactText(error.message);
      let redactedCause: SafeError | undefined;
      if (depth < MAX_ERROR_CAUSE_DEPTH && "cause" in error && (error as { cause?: unknown }).cause !== undefined) {
        redactedCause = this.redactError((error as { cause?: unknown }).cause, "internal-error", depth + 1);
      }
      const base = this.redactSafeError(sanitizeError(code, redactedMsg), depth);
      return redactedCause !== undefined ? { ...base, cause: redactedCause } : base;
    }
    if (typeof error === "object" && error !== null && "code" in error && "message" in error) {
      const rec = error as { code?: unknown; message?: unknown; cause?: unknown };
      const code = typeof rec.code === "string" ? rec.code : fallbackCode;
      const msg = typeof rec.message === "string" ? this.redactText(rec.message) : this.redactText(String(rec.message));
      const cause =
        depth < MAX_ERROR_CAUSE_DEPTH && rec.cause !== undefined
          ? this.redactError(rec.cause, "internal-error", depth + 1)
          : undefined;
      const base = this.redactSafeError(sanitizeError(code, msg), depth);
      return cause !== undefined ? { ...base, cause } : base;
    }
    return this.redactSafeError(sanitizeError(fallbackCode, this.redactText(String(error))), depth);
  }

  redactValue<T>(value: T): T {
    return this.#redactInternal(value, new WeakMap<object, unknown>(), 0) as T;
  }

  #redactInternal(value: unknown, seen: WeakMap<object, unknown>, depth: number): unknown {
    if (typeof value === "string") {
      return this.redactText(value);
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    const cached = seen.get(value);
    if (cached !== undefined) {
      return cached;
    }

    if (value instanceof Error) {
      // Discard stack completely and recursively redact message, code, cause, and enumerable fields.
      const out: Record<string, unknown> = {
        name: this.redactText(value.name),
        message: this.redactText(value.message),
      };
      seen.set(value, out);
      if ("code" in value && (value as { code?: unknown }).code !== undefined) {
        out.code = this.#redactInternal((value as { code?: unknown }).code, seen, depth + 1);
      }
      if (depth < MAX_ERROR_CAUSE_DEPTH && "cause" in value && (value as { cause?: unknown }).cause !== undefined) {
        out.cause = this.#redactInternal((value as { cause?: unknown }).cause, seen, depth + 1);
      }
      for (const [k, v] of Object.entries(value)) {
        if (k === "stack" || k === "name" || k === "message" || k === "code" || k === "cause") continue;
        out[this.redactText(k)] = this.#redactInternal(v, seen, depth + 1);
      }
      return out;
    }

    if (Array.isArray(value)) {
      const out: unknown[] = [];
      seen.set(value, out);
      for (const item of value) {
        out.push(this.#redactInternal(item, seen, depth + 1));
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [k, v] of Object.entries(value)) {
      if (k === "stack" && typeof v === "string") continue;
      out[this.redactText(k)] = this.#redactInternal(v, seen, depth + 1);
    }
    return out;
  }

  containsAnySecret(data: string | Uint8Array): boolean {
    if (this.#variants.length === 0) return false;
    if (typeof data === "string") {
      return this.#variants.some((needle) => data.includes(needle));
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    for (const needle of this.#variants) {
      if (buf.includes(Buffer.from(needle, "utf8"))) return true;
      if (buf.includes(Buffer.from(needle, "utf16le"))) return true;
    }
    return false;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `SecretRedactor(registered=${this.registeredCount})`;
  }

  toJSON(): Record<string, unknown> {
    return { type: "SecretRedactor", registered: this.registeredCount };
  }
}

export interface SecretStore {
  get(ref: string): Promise<string | null>;
  set(ref: string, secret: string): Promise<void>;
  delete(ref: string): Promise<boolean>;
  listRefs(prefix?: string): Promise<readonly string[]>;
}

function assertValidSecretRef(ref: string): string {
  if (typeof ref !== "string" || ref.length === 0 || ref.trim() !== ref) {
    throw new SecretStoreError("invalid-input", "secret ref must be a non-empty trimmed single-line string");
  }
  if (hasAsciiControlChar(ref) || !SAFE_ACCOUNT_REF_PATTERN.test(ref)) {
    throw new SecretStoreError(
      "invalid-input",
      "secret ref contains disallowed characters (only [A-Za-z0-9._:@/-] up to 256 chars allowed)",
    );
  }
  return ref;
}

function assertValidKeychainService(service: string): string {
  if (typeof service !== "string" || service.length === 0 || service.trim() !== service) {
    throw new SecretStoreError("invalid-input", "keychain service must be a non-empty trimmed single-line string");
  }
  if (hasAsciiControlChar(service) || !SAFE_SERVICE_PATTERN.test(service)) {
    throw new SecretStoreError(
      "invalid-input",
      "keychain service contains disallowed characters (only [A-Za-z0-9._:@/-] up to 128 chars allowed)",
    );
  }
  return service;
}

function assertValidSecretValue(secret: string): string {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new SecretStoreError("invalid-input", "secret value must be a non-empty string");
  }
  if (hasAsciiControlChar(secret)) {
    throw new SecretStoreError("invalid-input", "secret value must not contain newline, NUL, or ASCII control characters");
  }
  return secret;
}

/**
 * In-memory SecretStore intended for CI and deterministic local tests.
 * Never persists to disk; hides contents from JSON.stringify and util.inspect.
 */
export class InMemorySecretStore implements SecretStore {
  readonly #secrets = new Map<string, string>();
  readonly #redactor: SecretRedactor;

  constructor(options?: { readonly redactor?: SecretRedactor }) {
    this.#redactor = options?.redactor ?? new SecretRedactor();
  }

  async get(ref: string): Promise<string | null> {
    const key = assertValidSecretRef(ref);
    const val = this.#secrets.get(key) ?? null;
    if (val !== null) {
      this.#redactor.register(val);
    }
    return val;
  }

  async set(ref: string, secret: string): Promise<void> {
    const key = assertValidSecretRef(ref);
    assertValidSecretValue(secret);
    this.#secrets.set(key, secret);
    this.#redactor.register(secret);
  }

  async delete(ref: string): Promise<boolean> {
    const key = assertValidSecretRef(ref);
    return this.#secrets.delete(key);
  }

  async listRefs(prefix?: string): Promise<readonly string[]> {
    const keys = [...this.#secrets.keys()];
    const filtered = prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
    return filtered.sort();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `InMemorySecretStore(refs=${this.#secrets.size})`;
  }

  toJSON(): Record<string, unknown> {
    return { type: "InMemorySecretStore", refs: [...this.#secrets.keys()].sort() };
  }
}

export type SecurityCliExecResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type SecurityCliRunner = (args: readonly string[], stdin?: string) => Promise<SecurityCliExecResult>;

export type MacKeychainSecretStoreOptions = {
  readonly service?: string;
  readonly platform?: NodeJS.Platform;
  readonly redactor?: SecretRedactor;
  readonly runner?: SecurityCliRunner;
};

function defaultSecurityCliRunner(args: readonly string[], stdin?: string): Promise<SecurityCliExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/security", [...args], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });

    if (stdin !== undefined) {
      child.stdin.write(stdin, "utf8");
    }
    child.stdin.end();
  });
}

function escapeSecurityInteractiveArg(arg: string): string {
  // Interactive mode parses double-quoted arguments with backslash escapes.
  return `"${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * macOS Keychain-backed SecretStore (V11 / C2 / N2).
 * - Only runs on darwin.
 * - Strictly validates service, account, secret, and interactive line byte length (< 4096 bytes).
 * - Uses `/usr/bin/security -i` over stdin when writing secrets so plaintext NEVER enters argv or disk.
 * - Never logs secrets, redacts any CLI stderr output, and surfaces CLI failures explicitly.
 */
export class MacKeychainSecretStore implements SecretStore {
  readonly #service: string;
  readonly #platform: NodeJS.Platform;
  readonly #redactor: SecretRedactor;
  readonly #runner: SecurityCliRunner;
  readonly #knownRefs = new Set<string>();

  constructor(options?: MacKeychainSecretStoreOptions) {
    this.#service = assertValidKeychainService(options?.service ?? "com.chaosland.app");
    this.#platform = options?.platform ?? process.platform;
    this.#redactor = options?.redactor ?? new SecretRedactor();
    this.#runner = options?.runner ?? defaultSecurityCliRunner;
  }

  #assertDarwin(): void {
    if (this.#platform !== "darwin") {
      throw new SecretStoreError(
        "unsupported-platform",
        `MacKeychainSecretStore is only supported on macOS (darwin), got '${this.#platform}'`,
      );
    }
  }

  async get(ref: string): Promise<string | null> {
    this.#assertDarwin();
    const account = assertValidSecretRef(ref);
    let result: SecurityCliExecResult;
    try {
      result = await this.#runner(["find-generic-password", "-s", this.#service, "-a", account, "-w"]);
    } catch (error) {
      const safe = this.#redactor.redactError(error, "internal-error");
      throw new SecretStoreError("cli-failed", `Keychain get failed: ${safe.message}`);
    }
    if (result.exitCode === 44) {
      return null;
    }
    if (result.exitCode !== 0) {
      const msg = this.#redactor.redactText(result.stderr).trim() || "keychain lookup failed";
      throw new SecretStoreError("cli-failed", `Keychain get failed (code=${result.exitCode}): ${msg}`);
    }
    const secret = result.stdout.replace(/\r?\n$/, "");
    this.#knownRefs.add(account);
    this.#redactor.register(secret);
    return secret;
  }

  async set(ref: string, secret: string): Promise<void> {
    this.#assertDarwin();
    const account = assertValidSecretRef(ref);
    assertValidSecretValue(secret);
    this.#redactor.register(secret);
    const commandLine = [
      "add-generic-password",
      "-U",
      "-s",
      escapeSecurityInteractiveArg(this.#service),
      "-a",
      escapeSecurityInteractiveArg(account),
      "-w",
      escapeSecurityInteractiveArg(secret),
    ].join(" ");
    const payload = `${commandLine}\n`;
    const byteLength = Buffer.byteLength(payload, "utf8");
    if (byteLength >= MAX_SECURITY_INTERACTIVE_LINE_BYTES) {
      throw new SecretStoreError(
        "line-too-long",
        `Keychain interactive command exceeds ${MAX_SECURITY_INTERACTIVE_LINE_BYTES - 1}-byte limit (got ${byteLength} bytes)`,
      );
    }
    let result: SecurityCliExecResult;
    try {
      result = await this.#runner(["-i"], payload);
    } catch (error) {
      const safe = this.#redactor.redactError(error, "internal-error");
      throw new SecretStoreError("cli-failed", `Keychain set failed: ${safe.message}`);
    }
    if (result.exitCode !== 0) {
      const msg = this.#redactor.redactText(result.stderr).trim() || "keychain write failed";
      throw new SecretStoreError("cli-failed", `Keychain set failed (code=${result.exitCode}): ${msg}`);
    }
    this.#knownRefs.add(account);
  }

  async delete(ref: string): Promise<boolean> {
    this.#assertDarwin();
    const account = assertValidSecretRef(ref);
    let result: SecurityCliExecResult;
    try {
      result = await this.#runner(["delete-generic-password", "-s", this.#service, "-a", account]);
    } catch (error) {
      const safe = this.#redactor.redactError(error, "internal-error");
      throw new SecretStoreError("cli-failed", `Keychain delete failed: ${safe.message}`);
    }
    this.#knownRefs.delete(account);
    if (result.exitCode === 44) {
      return false;
    }
    if (result.exitCode !== 0) {
      const msg = this.#redactor.redactText(result.stderr).trim() || "keychain delete failed";
      throw new SecretStoreError("cli-failed", `Keychain delete failed (code=${result.exitCode}): ${msg}`);
    }
    return true;
  }

  async listRefs(prefix?: string): Promise<readonly string[]> {
    this.#assertDarwin();
    let result: SecurityCliExecResult;
    try {
      result = await this.#runner(["dump-keychain"]);
    } catch (error) {
      const safe = this.#redactor.redactError(error, "internal-error");
      throw new SecretStoreError("cli-failed", `Keychain listRefs failed: ${safe.message}`);
    }
    if (result.exitCode !== 0) {
      const msg = this.#redactor.redactText(result.stderr).trim() || "keychain dump failed";
      throw new SecretStoreError("cli-failed", `Keychain listRefs failed (code=${result.exitCode}): ${msg}`);
    }
    const refs = new Set<string>(this.#knownRefs);
    if (result.stdout.length > 0) {
      // Parse generic password blocks matching our service name without ever requesting secret values (-d is NOT passed).
      const blocks = result.stdout.split(/^keychain:/m);
      for (const block of blocks) {
        const svcMatch = /"svce"<blob>="([^"]+)"/.exec(block);
        if (svcMatch?.[1] !== this.#service) continue;
        const acctMatch = /"acct"<blob>="([^"]+)"/.exec(block);
        if (acctMatch?.[1]) {
          refs.add(acctMatch[1]);
        }
      }
    }
    const list = [...refs];
    const filtered = prefix ? list.filter((item) => item.startsWith(prefix)) : list;
    return filtered.sort();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `MacKeychainSecretStore(service=${this.#service})`;
  }

  toJSON(): Record<string, unknown> {
    return { type: "MacKeychainSecretStore", service: this.#service };
  }
}

const DANGEROUS_PERMISSION_RULES: Readonly<Record<ConnectorKind, ReadonlySet<string>>> = {
  okx: new Set(["trade", "withdraw", "transfer", "futures", "margin"]),
  binance: new Set([
    "enablespotandmargintrading",
    "enablewithdrawals",
    "enableinternaltransfer",
    "enablefutures",
    "enablemargin",
    "enablevanillaoptions",
    "permitsuniversaltransfer",
    "trade",
    "withdraw",
    "transfer",
  ]),
  snaptrade: new Set(["trade", "write", "order", "execute", "withdraw", "transfer"]),
  "futu-openapi": new Set(["trade:write", "quote:write", "trade", "write", "order", "withdraw", "transfer"]),
  "futu-opend": new Set(["trade", "unlock_trade", "order", "withdraw", "transfer"]),
  twelvedata: new Set(["trade", "write", "withdraw", "transfer"]),
};

const READONLY_EVIDENCE_PERMISSIONS = new Set([
  "read",
  "read_only",
  "readonly",
  "read-only",
  "enablereading",
  "quote:read",
  "trade:read",
]);
const FUTU_ACCOUNT_SCOPE_RE = /^accid:(?:\*|\d{1,24})$/;
const GENERIC_DANGEROUS_PATTERN = /(?:trade|trading|withdraw|transfer|order|write|execute|margin|futures)/i;

/**
 * Audits connector key permissions with explicit 3-state semantics (C2 / V11 / N2):
 * - `"verified_readonly"`: explicit read-only evidence present and zero dangerous permissions (`safe === true`).
 * - `"unverified"`: permission set is empty or lacks read-only evidence (`safe === false`, emits Chinese reminder).
 * - `"dangerous"`: trading, withdrawal, or transfer permissions detected (`safe === false`, emits Chinese warning).
 */
export function auditKeyPermissions(kind: ConnectorKind, grantedPermissions: readonly string[]): PermissionAuditResult {
  const normalizedGranted = [...new Set(grantedPermissions.map((p) => p.trim()).filter((p) => p.length > 0))];
  const dangerousSet = DANGEROUS_PERMISSION_RULES[kind];

  const dangerous: string[] = [];
  let hasReadOnlyEvidence = false;

  for (const perm of normalizedGranted) {
    const lower = perm.toLowerCase();
    if (READONLY_EVIDENCE_PERMISSIONS.has(lower)) {
      hasReadOnlyEvidence = true;
      continue;
    }
    if (kind === "futu-openapi" && FUTU_ACCOUNT_SCOPE_RE.test(lower)) {
      continue;
    }
    if (dangerousSet.has(lower) || GENERIC_DANGEROUS_PATTERN.test(lower)) {
      dangerous.push(perm);
    }
  }

  const warnings: PermissionAuditWarning[] = [];
  let status: PermissionAuditStatus;

  if (dangerous.length > 0) {
    status = "dangerous";
    warnings.push({
      level: "warning",
      code: "DANGEROUS_KEY_PERMISSIONS",
      dangerousPermissions: dangerous,
      message: `安全警告：检测到该密钥包含高风险权限（${dangerous.join("、")}）。chaosland 本身没有任何下单、交易或资金划转能力，为降低密钥泄露风险，强烈建议更换为仅含只读权限的密钥。`,
    });
  } else if (normalizedGranted.length === 0 || !hasReadOnlyEvidence) {
    status = "unverified";
    warnings.push({
      level: "warning",
      code: "UNVERIFIED_KEY_PERMISSIONS",
      dangerousPermissions: [],
      message:
        "安全提醒：当前数据源接口未返回明确的密钥权限信息，无法自动核验其是否为只读权限。请人工核对并确认该密钥未开启交易、提币或资金划转权限。",
    });
  } else {
    status = "verified_readonly";
  }

  return {
    status,
    safe: status === "verified_readonly",
    grantedPermissions: normalizedGranted,
    dangerousPermissions: dangerous,
    warnings,
  };
}
