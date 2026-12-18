import { spawn } from "node:child_process";
import { type SafeError, sanitizeError } from "@chaosland/kernel";
import type { ConnectorKind, PermissionAuditResult, PermissionAuditWarning } from "./types.js";

const REDACTED = "[redacted]";
const MIN_SECRET_LENGTH_TO_REDACT = 4;

/**
 * Redacts all registered secret values (raw, URL-encoded, Base64, Base64URL)
 * across text, logs, SafeErrors, and arbitrary structured payloads (V11 / N2).
 */
export class SecretRedactor {
  readonly #secrets = new Set<string>();
  #variants: string[] = [];

  register(secret: string | null | undefined): void {
    if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH_TO_REDACT) {
      return;
    }
    if (this.#secrets.has(secret)) return;
    this.#secrets.add(secret);
    this.#rebuildVariants();
  }

  registerMany(secrets: Iterable<string | null | undefined>): void {
    let changed = false;
    for (const secret of secrets) {
      if (typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH_TO_REDACT && !this.#secrets.has(secret)) {
        this.#secrets.add(secret);
        changed = true;
      }
    }
    if (changed) {
      this.#rebuildVariants();
    }
  }

  unregister(secret: string): void {
    if (this.#secrets.delete(secret)) {
      this.#rebuildVariants();
    }
  }

  clear(): void {
    this.#secrets.clear();
    this.#variants = [];
  }

  get registeredCount(): number {
    return this.#secrets.size;
  }

  #rebuildVariants(): void {
    const all = new Set<string>();
    for (const raw of this.#secrets) {
      all.add(raw);

      const urlEncoded = encodeURIComponent(raw);
      if (urlEncoded.length >= MIN_SECRET_LENGTH_TO_REDACT) {
        all.add(urlEncoded);
      }

      const formEncoded = urlEncoded.replaceAll("%20", "+");
      if (formEncoded.length >= MIN_SECRET_LENGTH_TO_REDACT) {
        all.add(formEncoded);
      }

      const utf8Buf = Buffer.from(raw, "utf8");
      const base64 = utf8Buf.toString("base64");
      if (base64.length >= MIN_SECRET_LENGTH_TO_REDACT) {
        all.add(base64);
      }

      const base64Url = utf8Buf.toString("base64url");
      if (base64Url.length >= MIN_SECRET_LENGTH_TO_REDACT) {
        all.add(base64Url);
      }
    }

    // Longest first prevents partial matches from obscuring a longer encoded needle.
    this.#variants = [...all].sort((a, b) => b.length - a.length);
  }

  redactText(input: string): string {
    if (typeof input !== "string" || input.length === 0 || this.#variants.length === 0) {
      return input;
    }
    let output = input;
    for (const needle of this.#variants) {
      if (output.includes(needle)) {
        output = output.replaceAll(needle, REDACTED);
      }
    }
    return output;
  }

  redactSafeError(error: SafeError): SafeError {
    const redactedMessage = this.redactText(error.message);
    const redactedCause = error.cause ? this.redactSafeError(error.cause) : undefined;
    return sanitizeError(error.code, redactedMessage, redactedCause);
  }

  redactValue<T>(value: T): T {
    return this.#redactInternal(value, new WeakSet<object>()) as T;
  }

  #redactInternal(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === "string") {
      return this.redactText(value);
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (seen.has(value)) {
      return value;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this.#redactInternal(item, seen));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = this.#redactInternal(v, seen);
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
    return `SecretRedactor(registered=${this.#secrets.size})`;
  }

  toJSON(): Record<string, unknown> {
    return { type: "SecretRedactor", registered: this.#secrets.size };
  }
}

export interface SecretStore {
  get(ref: string): Promise<string | null>;
  set(ref: string, secret: string): Promise<void>;
  delete(ref: string): Promise<boolean>;
  listRefs(prefix?: string): Promise<readonly string[]>;
}

function assertValidSecretRef(ref: string): string {
  if (typeof ref !== "string" || ref.trim().length === 0 || /[\r\n\0]/.test(ref)) {
    throw new Error("secret ref must be a non-empty single-line string");
  }
  return ref.trim();
}

/**
 * In-memory SecretStore intended for CI and deterministic local tests.
 * Never persists to disk; hides contents from JSON.stringify and util.inspect.
 */
export class InMemorySecretStore implements SecretStore {
  readonly #secrets = new Map<string, string>();
  readonly #redactor: SecretRedactor | undefined;

  constructor(options?: { readonly redactor?: SecretRedactor }) {
    this.#redactor = options?.redactor;
  }

  async get(ref: string): Promise<string | null> {
    const key = assertValidSecretRef(ref);
    const val = this.#secrets.get(key) ?? null;
    if (val !== null) {
      this.#redactor?.register(val);
    }
    return val;
  }

  async set(ref: string, secret: string): Promise<void> {
    const key = assertValidSecretRef(ref);
    if (typeof secret !== "string" || secret.length === 0) {
      throw new Error("secret value must be a non-empty string");
    }
    this.#secrets.set(key, secret);
    this.#redactor?.register(secret);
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
 * - Uses `/usr/bin/security -i` over stdin when writing secrets so plaintext NEVER enters argv or disk.
 * - Never logs secrets and redacts any CLI stderr output.
 */
export class MacKeychainSecretStore implements SecretStore {
  readonly #service: string;
  readonly #platform: NodeJS.Platform;
  readonly #redactor: SecretRedactor | undefined;
  readonly #runner: SecurityCliRunner;
  readonly #knownRefs = new Set<string>();

  constructor(options?: MacKeychainSecretStoreOptions) {
    this.#service = options?.service ?? "com.chaosland.app";
    this.#platform = options?.platform ?? process.platform;
    this.#redactor = options?.redactor;
    this.#runner = options?.runner ?? defaultSecurityCliRunner;
  }

  #assertDarwin(): void {
    if (this.#platform !== "darwin") {
      throw new Error(`MacKeychainSecretStore is only supported on macOS (darwin), got '${this.#platform}'`);
    }
  }

  async get(ref: string): Promise<string | null> {
    this.#assertDarwin();
    const account = assertValidSecretRef(ref);
    const result = await this.#runner(["find-generic-password", "-s", this.#service, "-a", account, "-w"]);
    if (result.exitCode === 44) {
      return null;
    }
    if (result.exitCode !== 0) {
      const msg = this.#redactor?.redactText(result.stderr) ?? "keychain lookup failed";
      throw new Error(`Keychain get failed (code=${result.exitCode}): ${msg.trim()}`);
    }
    const secret = result.stdout.replace(/\r?\n$/, "");
    this.#knownRefs.add(account);
    this.#redactor?.register(secret);
    return secret;
  }

  async set(ref: string, secret: string): Promise<void> {
    this.#assertDarwin();
    const account = assertValidSecretRef(ref);
    if (typeof secret !== "string" || secret.length === 0) {
      throw new Error("secret value must be a non-empty string");
    }
    if (/[\r\n\0]/.test(secret)) {
      throw new Error("secret value must not contain newline or NUL characters");
    }
    this.#redactor?.register(secret);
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
    const result = await this.#runner(["-i"], `${commandLine}\n`);
    if (result.exitCode !== 0) {
      const msg = this.#redactor?.redactText(result.stderr) ?? "keychain write failed";
      throw new Error(`Keychain set failed (code=${result.exitCode}): ${msg.trim()}`);
    }
    this.#knownRefs.add(account);
  }

  async delete(ref: string): Promise<boolean> {
    this.#assertDarwin();
    const account = assertValidSecretRef(ref);
    const result = await this.#runner(["delete-generic-password", "-s", this.#service, "-a", account]);
    this.#knownRefs.delete(account);
    if (result.exitCode === 44) {
      return false;
    }
    if (result.exitCode !== 0) {
      const msg = this.#redactor?.redactText(result.stderr) ?? "keychain delete failed";
      throw new Error(`Keychain delete failed (code=${result.exitCode}): ${msg.trim()}`);
    }
    return true;
  }

  async listRefs(prefix?: string): Promise<readonly string[]> {
    this.#assertDarwin();
    const refs = new Set<string>(this.#knownRefs);
    const result = await this.#runner(["dump-keychain"]);
    if (result.exitCode === 0 && result.stdout.length > 0) {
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
  "futu-opend": new Set(["trade", "unlock_trade", "order", "withdraw", "transfer"]),
  twelvedata: new Set(["trade", "write", "withdraw", "transfer"]),
};

const GENERIC_DANGEROUS_PATTERN = /(?:trade|trading|withdraw|transfer|order|write|execute|margin|futures)/i;

/**
 * Audits connector key permissions and raises an explicit Chinese security warning
 * when trading, withdrawal, or transfer permissions are present (C2 / V11 / N2).
 */
export function auditKeyPermissions(kind: ConnectorKind, grantedPermissions: readonly string[]): PermissionAuditResult {
  const normalizedGranted = [...new Set(grantedPermissions.map((p) => p.trim()).filter((p) => p.length > 0))];
  const dangerousSet = DANGEROUS_PERMISSION_RULES[kind];

  const dangerous: string[] = [];
  for (const perm of normalizedGranted) {
    const lower = perm.toLowerCase();
    if (lower === "read" || lower === "read_only" || lower === "readonly" || lower === "enablereading") {
      continue;
    }
    if (dangerousSet.has(lower) || GENERIC_DANGEROUS_PATTERN.test(lower)) {
      dangerous.push(perm);
    }
  }

  const warnings: PermissionAuditWarning[] = [];
  if (dangerous.length > 0) {
    warnings.push({
      level: "warning",
      code: "DANGEROUS_KEY_PERMISSIONS",
      dangerousPermissions: dangerous,
      message: `安全警告：检测到该密钥包含高风险权限（${dangerous.join("、")}）。chaosland 本身没有任何下单、交易或资金划转能力，为降低密钥泄露风险，强烈建议更换为仅含只读权限的密钥。`,
    });
  }

  return {
    safe: dangerous.length === 0,
    grantedPermissions: normalizedGranted,
    dangerousPermissions: dangerous,
    warnings,
  };
}
