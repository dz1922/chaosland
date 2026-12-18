import type { ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { READ_ONLY_MCP_TOOL_NAMES } from "./mcp-tools.js";

const execFileAsync = promisify(execFile);

export type AiProviderId = "claude" | "codex" | "copilot";

export type LockedAdapterSpec = {
  readonly provider: AiProviderId;
  readonly packageOrBinary: string;
  readonly exactVersion: string;
  readonly runtimeKind: "bundled-signed-node" | "native-binary";
};

/**
 * Exact pinned adapter versions (V7-④). Floating ranges (^, ~, *, latest) are strictly prohibited.
 * Claude runs on the app's bundled signed Node runtime (04 §8-R), never via ELECTRON_RUN_AS_NODE.
 */
export const LOCKED_ADAPTER_VERSIONS: Readonly<Record<AiProviderId, LockedAdapterSpec>> = Object.freeze({
  claude: Object.freeze({
    provider: "claude",
    packageOrBinary: "@zed-industries/claude-code-acp",
    exactVersion: "0.14.2",
    runtimeKind: "bundled-signed-node",
  }),
  codex: Object.freeze({
    provider: "codex",
    packageOrBinary: "codex-acp",
    exactVersion: "0.8.1",
    runtimeKind: "native-binary",
  }),
  copilot: Object.freeze({
    provider: "copilot",
    packageOrBinary: "github-copilot-cli",
    exactVersion: "1.0.128",
    runtimeKind: "native-binary",
  }),
});

const EXACT_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isExactSemver(version: string): boolean {
  return typeof version === "string" && EXACT_SEMVER_RE.test(version);
}

export type VersionVerificationResult =
  | { readonly ok: true; readonly provider: AiProviderId; readonly version: string }
  | { readonly ok: false; readonly provider: AiProviderId; readonly reason: string };

export function verifyLockedAdapterVersion(
  provider: AiProviderId,
  reportedVersion: string,
  expectedSpec: LockedAdapterSpec = LOCKED_ADAPTER_VERSIONS[provider],
): VersionVerificationResult {
  if (!isExactSemver(expectedSpec.exactVersion)) {
    return {
      ok: false,
      provider,
      reason: `Locked spec version '${expectedSpec.exactVersion}' is not an exact semver`,
    };
  }
  if (!isExactSemver(reportedVersion)) {
    return {
      ok: false,
      provider,
      reason: `Reported adapter version '${reportedVersion}' must be an exact pinned semver (ranges/latest forbidden)`,
    };
  }
  if (reportedVersion !== expectedSpec.exactVersion) {
    return {
      ok: false,
      provider,
      reason: `Adapter version mismatch for '${provider}': expected '${expectedSpec.exactVersion}', got '${reportedVersion}'`,
    };
  }
  return { ok: true, provider, version: reportedVersion };
}

export const DEFAULT_CHILD_ENV_ALLOWLIST = Object.freeze([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "TERM",
  "NO_COLOR",
  "TZ",
] as const);

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|PRIVATE)(?:$|_)|^(?:ANTHROPIC|CLAUDE|OPENAI|CODEX|COPILOT|GITHUB|GH|AWS|AZURE|GCP|SNAPTRADE|OKX|BINANCE|FUTU|TWELVEDATA|FMP)_|^ELECTRON_RUN_AS_NODE$/i;

export type SanitizeChildEnvOptions = {
  readonly allowlist?: readonly string[];
  readonly extraVars?: Readonly<Record<string, string>>;
};

/**
 * Builds a strictly allowlisted environment object for spawning AI adapter child processes (V7-③).
 * Strips all host secrets, API keys, tokens, provider credentials, and ELECTRON_RUN_AS_NODE.
 */
export function buildSanitizedChildEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  options?: SanitizeChildEnvOptions,
): Record<string, string> {
  const allowlist = options?.allowlist ?? DEFAULT_CHILD_ENV_ALLOWLIST;
  const sanitized: Record<string, string> = {};

  for (const key of allowlist) {
    if (SENSITIVE_ENV_KEY_RE.test(key)) {
      throw new Error(`Refusing to allowlist sensitive environment variable '${key}'`);
    }
    const value = sourceEnv[key];
    if (typeof value === "string") {
      sanitized[key] = value;
    }
  }

  if (options?.extraVars) {
    for (const [key, value] of Object.entries(options.extraVars)) {
      if (SENSITIVE_ENV_KEY_RE.test(key)) {
        throw new Error(`Refusing to inject sensitive environment variable '${key}' into adapter child process`);
      }
      sanitized[key] = value;
    }
  }

  return sanitized;
}

export const FORBIDDEN_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  "Bash",
  "Shell",
  "Exec",
  "Command",
  "RunCommand",
  "Terminal",
  "Read",
  "Write",
  "Edit",
  "MultiEdit",
  "Delete",
  "FileRead",
  "FileWrite",
  "Glob",
  "Grep",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Fetch",
  "Browser",
  "HttpRequest",
  "NetworkFetch",
]);

export type AdapterMcpConfig = {
  readonly transport: "http";
  readonly url: string;
  readonly sessionToken: string;
};

export type AdapterLaunchConfig = {
  readonly provider: AiProviderId;
  readonly executable: string;
  readonly args: readonly string[];
  readonly adapterVersion: string;
  readonly runtimeKind: "bundled-signed-node" | "native-binary";
  readonly builtInTools?: readonly string[];
  readonly allowedMcpTools: readonly string[];
  readonly mcp: AdapterMcpConfig;
  readonly env: Readonly<Record<string, string>>;
};

export type BuildAdapterLaunchConfigInput = {
  readonly provider: AiProviderId;
  readonly mcpUrl: string;
  readonly sessionToken: string;
  readonly sourceEnv: Readonly<Record<string, string | undefined>>;
  readonly bundledNodePath?: string;
  readonly adapterEntryPath?: string;
  readonly binaryPath?: string;
  readonly allowedMcpTools?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly extraEnv?: Readonly<Record<string, string>>;
};

export type LockdownAuditEvent = {
  readonly timestamp: number;
  readonly provider: AiProviderId;
  readonly kind: "launch_rejected" | "tool_list_violation_killed" | "runtime_request_denied";
  readonly reason: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

export class AdapterLockdownError extends Error {
  readonly code:
    | "missing_builtin_tools_lock"
    | "forbidden_builtin_tool"
    | "invalid_adapter_version"
    | "invalid_mcp_endpoint"
    | "decision7_violation"
    | "electron_run_as_node_forbidden"
    | "sensitive_env_leak";

  constructor(code: AdapterLockdownError["code"], message: string) {
    super(message);
    this.name = "AdapterLockdownError";
    this.code = code;
  }
}

function validateLoopbackMcpConfig(mcp: AdapterMcpConfig): void {
  if (mcp.transport !== "http") {
    throw new AdapterLockdownError("invalid_mcp_endpoint", "MCP transport must be local HTTP (04 §8-H)");
  }
  let parsed: URL;
  try {
    parsed = new URL(mcp.url);
  } catch {
    throw new AdapterLockdownError("invalid_mcp_endpoint", `Invalid MCP URL '${mcp.url}'`);
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw new AdapterLockdownError(
      "invalid_mcp_endpoint",
      `MCP endpoint must bind exclusively to http://127.0.0.1, got '${mcp.url}'`,
    );
  }
  if (!mcp.sessionToken || mcp.sessionToken.trim().length < 8) {
    throw new AdapterLockdownError("invalid_mcp_endpoint", "MCP session token must be a non-empty per-session token");
  }
}

/**
 * Constructs a locked-down launch configuration for Claude, Codex, or Copilot ACP adapters.
 * Strictly enforces Decision 7 (unmodified Claude CLI, no --hide-claude-auth, zero credential access)
 * and §8-R (bundled signed Node for Claude, never ELECTRON_RUN_AS_NODE).
 */
export function buildAdapterLaunchConfig(input: BuildAdapterLaunchConfigInput): AdapterLaunchConfig {
  const spec = LOCKED_ADAPTER_VERSIONS[input.provider];
  const env = buildSanitizedChildEnv(input.sourceEnv, {
    ...(input.extraEnv !== undefined ? { extraVars: input.extraEnv } : {}),
  });
  const allowedMcpTools = [...(input.allowedMcpTools ?? READ_ONLY_MCP_TOOL_NAMES)];
  const extraArgs = [...(input.extraArgs ?? [])];

  let executable: string;
  let args: string[];

  if (input.provider === "claude") {
    executable = input.bundledNodePath ?? "node";
    const entry = input.adapterEntryPath ?? spec.packageOrBinary;
    args = [entry, "--acp", "--tools", "", ...extraArgs];
  } else if (input.provider === "codex") {
    executable = input.binaryPath ?? spec.packageOrBinary;
    args = ["--acp", "--disable-builtin-tools", ...extraArgs];
  } else {
    executable = input.binaryPath ?? "copilot";
    args = ["--acp", "--disable-builtin-tools", ...extraArgs];
  }

  const config: AdapterLaunchConfig = {
    provider: input.provider,
    executable,
    args,
    adapterVersion: spec.exactVersion,
    runtimeKind: spec.runtimeKind,
    builtInTools: [],
    allowedMcpTools,
    mcp: {
      transport: "http",
      url: input.mcpUrl,
      sessionToken: input.sessionToken,
    },
    env,
  };

  const guard = new AdapterLockdownGuard({ provider: input.provider, allowedMcpTools });
  guard.validateLaunchConfig(config);
  return config;
}

export type RuntimeToolOrPermissionRequest = {
  readonly kind: "tool_call" | "permission_request" | "exec_command" | "file_read" | "file_write" | "network_access";
  readonly toolName?: string;
  readonly target?: string;
  readonly command?: string;
};

export type RuntimeGuardDecision =
  | { readonly allowed: true; readonly decision: "allow" }
  | { readonly allowed: false; readonly decision: "deny"; readonly reason: string };

export type InspectAdvertisedToolsResult =
  | { readonly ok: true; readonly allowedTools: readonly string[] }
  | { readonly ok: false; readonly offendingTools: readonly string[]; readonly killed: boolean; readonly reason: string };

export class AdapterLockdownGuard {
  private readonly provider: AiProviderId;
  private readonly allowedMcpTools: ReadonlySet<string>;
  private readonly now: () => number;
  private readonly auditEvents: LockdownAuditEvent[] = [];

  constructor(options: {
    readonly provider: AiProviderId;
    readonly allowedMcpTools?: readonly string[];
    readonly now?: () => number;
  }) {
    this.provider = options.provider;
    this.allowedMcpTools = new Set(options.allowedMcpTools ?? READ_ONLY_MCP_TOOL_NAMES);
    this.now = options.now ?? Date.now;
  }

  validateLaunchConfig(config: AdapterLaunchConfig): void {
    // 1. Adapter version must be pinned and match LOCKED_ADAPTER_VERSIONS
    const versionCheck = verifyLockedAdapterVersion(config.provider, config.adapterVersion);
    if (!versionCheck.ok) {
      this.record("launch_rejected", versionCheck.reason);
      throw new AdapterLockdownError("invalid_adapter_version", versionCheck.reason);
    }

    // 2. builtInTools MUST be explicitly provided as an empty array (`tools: []`)
    if (!Array.isArray(config.builtInTools)) {
      const reason = "Launch config must explicitly set builtInTools: [] (removing tools: [] is forbidden)";
      this.record("launch_rejected", reason);
      throw new AdapterLockdownError("missing_builtin_tools_lock", reason);
    }
    if (config.builtInTools.length > 0) {
      const reason = `Built-in tools must be empty, found: ${config.builtInTools.join(", ")}`;
      this.record("launch_rejected", reason, { builtInTools: config.builtInTools });
      throw new AdapterLockdownError("forbidden_builtin_tool", reason);
    }

    // 3. Decision 7 & §8-R hard lines
    for (const arg of config.args) {
      if (arg === "--hide-claude-auth" || arg.startsWith("--hide-claude-auth=")) {
        const reason = "Decision 7 violation: --hide-claude-auth is strictly prohibited";
        this.record("launch_rejected", reason);
        throw new AdapterLockdownError("decision7_violation", reason);
      }
    }
    if (Object.hasOwn(config.env, "ELECTRON_RUN_AS_NODE")) {
      const reason = "§8-R violation: ELECTRON_RUN_AS_NODE must not be passed to adapter child process";
      this.record("launch_rejected", reason);
      throw new AdapterLockdownError("electron_run_as_node_forbidden", reason);
    }
    for (const envKey of Object.keys(config.env)) {
      if (SENSITIVE_ENV_KEY_RE.test(envKey)) {
        const reason = `Sensitive environment variable '${envKey}' leaked into adapter launch env`;
        this.record("launch_rejected", reason, { envKey });
        throw new AdapterLockdownError("sensitive_env_leak", reason);
      }
    }

    // 4. Local HTTP MCP + per-session token (§8-H)
    validateLoopbackMcpConfig(config.mcp);
  }

  /**
   * V7-①: Inspect tools advertised by a live ACP child process during handshake.
   * If ANY unauthorized or built-in tool appears (e.g. tools: [] was stripped),
   * immediately kill the child process with SIGKILL and record an audit event.
   */
  inspectAdvertisedTools(advertisedTools: readonly string[], childProcess?: ChildProcess): InspectAdvertisedToolsResult {
    const offendingTools = advertisedTools.filter((tool) => FORBIDDEN_BUILTIN_TOOLS.has(tool) || !this.allowedMcpTools.has(tool));
    if (offendingTools.length === 0) {
      return { ok: true, allowedTools: [...advertisedTools] };
    }

    let killed = false;
    if (childProcess && !childProcess.killed) {
      killed = childProcess.kill("SIGKILL");
    }

    const reason = `Unauthorized tools advertised by '${this.provider}' adapter: ${offendingTools.join(", ")}`;
    this.record("tool_list_violation_killed", reason, { offendingTools, killed, pid: childProcess?.pid ?? null });
    return { ok: false, offendingTools, killed, reason };
  }

  /**
   * V7-②: Runtime fallback permission/tool gate.
   * Unconditionally denies shell commands, filesystem read/write, network access, and any non-allowlisted tool.
   */
  evaluateRuntimeRequest(request: RuntimeToolOrPermissionRequest): RuntimeGuardDecision {
    if (request.kind === "tool_call") {
      const name = request.toolName ?? "";
      if (name.length > 0 && !FORBIDDEN_BUILTIN_TOOLS.has(name) && this.allowedMcpTools.has(name)) {
        return { allowed: true, decision: "allow" };
      }
      const reason = `Denied unauthorized tool call '${name || "<unnamed>"}'`;
      this.record("runtime_request_denied", reason, { kind: request.kind, toolName: name });
      return { allowed: false, decision: "deny", reason };
    }

    const reason = `Denied unauthorized ${request.kind} request${request.toolName ? ` (${request.toolName})` : ""}`;
    this.record("runtime_request_denied", reason, {
      kind: request.kind,
      toolName: request.toolName ?? null,
      target: request.target ?? null,
      command: request.command ?? null,
    });
    return { allowed: false, decision: "deny", reason };
  }

  getAuditEvents(): readonly LockdownAuditEvent[] {
    return [...this.auditEvents];
  }

  private record(kind: LockdownAuditEvent["kind"], reason: string, details?: Readonly<Record<string, unknown>>): void {
    this.auditEvents.push({
      timestamp: this.now(),
      provider: this.provider,
      kind,
      reason,
      ...(details !== undefined ? { details } : {}),
    });
  }
}

export type ProviderStatusCode = "logged_in" | "not_installed" | "not_logged_in";
export type ProviderStatusLabel = "已登录" | "未安装" | "未登录";

export type LocalProviderDetection = {
  readonly provider: AiProviderId;
  readonly statusCode: ProviderStatusCode;
  readonly statusLabel: ProviderStatusLabel;
  readonly executable: string;
  readonly detail?: string;
};

export type ProviderProbeResult = {
  readonly installed: boolean;
  readonly loggedIn: boolean;
  readonly executable?: string;
  readonly detail?: string;
};

export type ProviderProbeFn = (provider: AiProviderId) => Promise<ProviderProbeResult> | ProviderProbeResult;

const STATUS_LABELS: Readonly<Record<ProviderStatusCode, ProviderStatusLabel>> = {
  logged_in: "已登录",
  not_installed: "未安装",
  not_logged_in: "未登录",
};

const DEFAULT_PROVIDER_EXECUTABLES: Readonly<Record<AiProviderId, string>> = {
  claude: "claude",
  codex: "codex",
  copilot: "copilot",
};

async function defaultProviderProbe(provider: AiProviderId): Promise<ProviderProbeResult> {
  const executable = DEFAULT_PROVIDER_EXECUTABLES[provider];
  try {
    await execFileAsync(executable, ["--version"], { timeout: 3000 });
  } catch {
    return { installed: false, loggedIn: false, executable };
  }

  // Never read, parse, or inspect credential files or env tokens (Decision 7).
  // Only invoke provider's own read-only status subcommand when supported.
  try {
    const statusArgs =
      provider === "claude" ? ["auth", "status"] : provider === "codex" ? ["login", "status"] : ["auth", "status"];
    await execFileAsync(executable, statusArgs, { timeout: 3000 });
    return { installed: true, loggedIn: true, executable };
  } catch {
    return { installed: true, loggedIn: false, executable };
  }
}

/**
 * Detects local Claude, Codex, and Copilot availability and login state (C1).
 * Outputs normalized Chinese status labels: "已登录" | "未安装" | "未登录".
 * Supports injectable probe for deterministic offline CI testing.
 */
export async function detectLocalProviders(options?: {
  readonly probe?: ProviderProbeFn;
}): Promise<readonly LocalProviderDetection[]> {
  const probe = options?.probe ?? defaultProviderProbe;
  const providers: readonly AiProviderId[] = ["claude", "codex", "copilot"];
  const results: LocalProviderDetection[] = [];

  for (const provider of providers) {
    const probed = await probe(provider);
    const statusCode: ProviderStatusCode = !probed.installed ? "not_installed" : probed.loggedIn ? "logged_in" : "not_logged_in";
    results.push({
      provider,
      statusCode,
      statusLabel: STATUS_LABELS[statusCode],
      executable: probed.executable ?? DEFAULT_PROVIDER_EXECUTABLES[provider],
      ...(probed.detail !== undefined ? { detail: probed.detail } : {}),
    });
  }

  return results;
}
