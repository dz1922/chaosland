import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { type CliDiscoveryOptions, isCleanAbsolutePath, locateCliPrograms, locateCopilotPrograms } from "./cli-discovery.js";
import { READ_ONLY_MCP_TOOL_NAMES } from "./mcp-tools.js";

const execFileAsync = promisify(execFile);

export const SAFE_FALLBACK_PATH = "/usr/bin:/bin";

const FIXED_READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set<string>(["health", ...READ_ONLY_MCP_TOOL_NAMES]);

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
    packageOrBinary: "@agentclientprotocol/claude-agent-acp",
    exactVersion: "0.118.1",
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
    exactVersion: "1.0.129",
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

const FIXED_CHILD_ENV_ALLOWLIST_SET: ReadonlySet<string> = new Set<string>(DEFAULT_CHILD_ENV_ALLOWLIST);

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|AUTH|PRIVATE)(?:$|_)|^(?:ANTHROPIC|CLAUDE|OPENAI|CODEX|COPILOT|GITHUB|GH|AWS|AZURE|GCP|SNAPTRADE|OKX|BINANCE|FUTU|TWELVEDATA|FMP)_|^ELECTRON_RUN_AS_NODE$/i;

export type SanitizeChildEnvOptions = {
  /** Optional subset of DEFAULT_CHILD_ENV_ALLOWLIST. Keys outside the fixed allowlist are rejected. */
  readonly allowlist?: readonly (typeof DEFAULT_CHILD_ENV_ALLOWLIST)[number][];
};

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isCanonicalAbsolutePathSegment(segment: string): boolean {
  if (segment.length === 0) return false;
  if (hasControlChar(segment)) return false;
  if (!segment.startsWith("/")) return false;
  // Reject trailing slash on any non-root segment (path.posix.normalize preserves trailing slash!)
  if (segment.length > 1 && segment.endsWith("/")) return false;
  const parts = segment.split("/");
  for (const part of parts) {
    if (part === "." || part === "..") return false;
  }
  const normalized = path.posix.normalize(segment);
  // Reject unnormalized paths (e.g. double slashes, relative traversal)
  return normalized === segment;
}

export function sanitizePathEnv(rawPath: string | undefined): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || hasControlChar(rawPath)) {
    return SAFE_FALLBACK_PATH;
  }
  const segments = rawPath.split(":");
  if (segments.length === 0) return SAFE_FALLBACK_PATH;
  for (const segment of segments) {
    if (!isCanonicalAbsolutePathSegment(segment)) {
      return SAFE_FALLBACK_PATH;
    }
  }
  return segments.join(":");
}

/**
 * Builds a strictly allowlisted environment object for spawning AI adapter child processes (V7-③).
 * - Uses Object.hasOwn exclusively (blocks prototype-inherited keys).
 * - Only accepts keys in the fixed DEFAULT_CHILD_ENV_ALLOWLIST (no arbitrary extraVars).
 * - Drops empty string values.
 * - Strictly validates PATH segments as canonical absolute paths, falling back to /usr/bin:/bin.
 */
export function buildSanitizedChildEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  options?: SanitizeChildEnvOptions,
): Record<string, string> {
  const allowlist: readonly string[] = options?.allowlist ?? DEFAULT_CHILD_ENV_ALLOWLIST;
  const sanitized: Record<string, string> = {};

  for (const key of allowlist) {
    if (SENSITIVE_ENV_KEY_RE.test(key)) {
      throw new Error(`Refusing to allowlist sensitive environment variable '${key}'`);
    }
    if (!FIXED_CHILD_ENV_ALLOWLIST_SET.has(key)) {
      throw new Error(`Refusing to allowlist environment variable '${key}': not in the strict child env allowlist`);
    }
    if (!Object.hasOwn(sourceEnv, key)) continue;
    const value = sourceEnv[key];
    if (typeof value !== "string" || value.trim().length === 0) continue;

    if (key === "PATH") {
      sanitized.PATH = sanitizePathEnv(value);
    } else {
      sanitized[key] = value;
    }
  }

  // Always guarantee a safe canonical PATH when PATH is in the requested allowlist
  if (allowlist.includes("PATH") && !Object.hasOwn(sanitized, "PATH")) {
    sanitized.PATH = SAFE_FALLBACK_PATH;
  }

  return sanitized;
}

export const FORBIDDEN_BUILTIN_TOOLS: ReadonlySet<string> = new Set([
  "Bash",
  "Shell",
  "Exec",
  "Execute",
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
  "ReadFile",
  "WriteFile",
  "EditFile",
  "DeleteFile",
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

const FORBIDDEN_BUILTIN_TOOLS_LOWER: ReadonlySet<string> = new Set(
  Array.from(FORBIDDEN_BUILTIN_TOOLS, (t) => t.toLowerCase()).concat([
    "run_command",
    "exec_command",
    "read_file",
    "write_file",
    "edit_file",
    "delete_file",
    "apply_patch",
    "file_read",
    "file_write",
    "web_fetch",
    "web_search",
    "http_request",
    "network_fetch",
    "sh",
    "zsh",
    "cmd",
    "powershell",
  ]),
);

function isForbiddenBuiltinToolName(name: string): boolean {
  return FORBIDDEN_BUILTIN_TOOLS_LOWER.has(name.trim().toLowerCase());
}

/**
 * Intersects any caller-provided allowed tool list with the fixed read-only MCP tool allowlist.
 * A custom list can narrow permissions further, NEVER expand beyond READ_ONLY_MCP_TOOL_NAMES.
 */
export function intersectReadOnlyAllowedTools(customAllowedTools?: readonly string[]): readonly string[] {
  if (!customAllowedTools) {
    return [...READ_ONLY_MCP_TOOL_NAMES];
  }
  const unique = new Set<string>();
  for (const name of customAllowedTools) {
    if (FIXED_READ_ONLY_TOOL_SET.has(name) && !isForbiddenBuiltinToolName(name)) {
      unique.add(name);
    }
  }
  return Array.from(unique);
}

/** Name of the one data service every assistant gets; tool names carry it as a prefix. */
export const LOCKED_MCP_SERVER_NAME = "chaosland-readonly";

/** Stands for "no tool at all": Copilot offers only the tools named in its list, and no tool has this name. */
const COPILOT_NO_TOOLS = "chaosland-none";

const COPILOT_DENIED_TOOL_KINDS: readonly string[] = ["shell", "write", "read", "url", "memory"];

/**
 * The complete, fixed command line for `copilot --acp` (checked against Copilot 1.0.129):
 * - only the given read-only tools of our own data service exist for the model (`--available-tools`), so no built-in
 *   tool, no built-in service and no service the user configured can be seen or called;
 * - exactly those tools may run without asking (`--allow-tool`); every other request would have to ask, and the session
 *   guard answers any such question with a refusal and stops the program;
 * - commands, file access, web access and memory are denied on top (deny rules win over every allow rule);
 * - the started version stays the started version (`--no-auto-update`), and conversations are not copied to the
 *   account's online history (`--sync-session=off`).
 */
export function copilotLockArgs(allowedMcpTools: readonly string[]): readonly string[] {
  const tools = intersectReadOnlyAllowedTools(allowedMcpTools);
  const visible = tools.length > 0 ? tools.map((t) => `${LOCKED_MCP_SERVER_NAME}-${t}`) : [COPILOT_NO_TOOLS];
  return [
    "--acp",
    "--no-auto-update",
    `--available-tools=${visible.join(",")}`,
    ...tools.map((t) => `--allow-tool=${LOCKED_MCP_SERVER_NAME}(${t})`),
    ...COPILOT_DENIED_TOOL_KINDS.map((kind) => `--deny-tool=${kind}`),
    "--disable-builtin-mcps",
    "--disallow-temp-dir",
    "--no-custom-instructions",
    "--no-ask-user",
    "--sync-session=off",
    "--disable-client-telemetry",
  ];
}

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
    | "sensitive_env_leak"
    | "invalid_initialize_payload";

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
  const env = buildSanitizedChildEnv(input.sourceEnv);
  const allowedMcpTools = intersectReadOnlyAllowedTools(input.allowedMcpTools);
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
    args = [...copilotLockArgs(allowedMcpTools), ...extraArgs];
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
    // Always intersect custom allowed tools with the fixed read-only allowlist (Blocker 4).
    this.allowedMcpTools = new Set(intersectReadOnlyAllowedTools(options.allowedMcpTools));
    this.now = options.now ?? Date.now;
  }

  getEffectiveAllowedTools(): readonly string[] {
    return Array.from(this.allowedMcpTools);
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

    // 3. Every tool in config.allowedMcpTools must belong to the fixed read-only allowlist
    const disallowedConfiguredTools = config.allowedMcpTools.filter(
      (t) => !FIXED_READ_ONLY_TOOL_SET.has(t) || isForbiddenBuiltinToolName(t),
    );
    if (disallowedConfiguredTools.length > 0) {
      const reason = `Launch config allowedMcpTools contains non-read-only tools: ${disallowedConfiguredTools.join(", ")}`;
      this.record("launch_rejected", reason, { disallowedConfiguredTools });
      throw new AdapterLockdownError("forbidden_builtin_tool", reason);
    }

    // 4. Decision 7 & §8-R hard lines
    for (const arg of config.args) {
      if (arg === "--hide-claude-auth" || arg.startsWith("--hide-claude-auth=")) {
        const reason = "Decision 7 violation: --hide-claude-auth is strictly prohibited";
        this.record("launch_rejected", reason);
        throw new AdapterLockdownError("decision7_violation", reason);
      }
    }
    // Copilot has no single "no built-in tools" switch: the whole command line is the lock, so it must match exactly
    // (nothing missing, nothing added such as --allow-all or --additional-mcp-config).
    if (config.provider === "copilot") {
      const expected = copilotLockArgs(config.allowedMcpTools);
      const missing = expected.filter((arg) => !config.args.includes(arg));
      const extra = config.args.filter((arg) => !expected.includes(arg));
      if (missing.length > 0) {
        const reason = `Copilot launch args must keep every lock switch, missing: ${missing.join(" ")}`;
        this.record("launch_rejected", reason, { missing });
        throw new AdapterLockdownError("missing_builtin_tools_lock", reason);
      }
      if (extra.length > 0) {
        const reason = `Copilot launch args contain switches outside the lock: ${extra.join(" ")}`;
        this.record("launch_rejected", reason, { extra });
        throw new AdapterLockdownError("forbidden_builtin_tool", reason);
      }
    }
    if (Object.hasOwn(config.env, "ELECTRON_RUN_AS_NODE")) {
      const reason = "§8-R violation: ELECTRON_RUN_AS_NODE must not be passed to adapter child process";
      this.record("launch_rejected", reason);
      throw new AdapterLockdownError("electron_run_as_node_forbidden", reason);
    }
    for (const envKey of Object.keys(config.env)) {
      if (SENSITIVE_ENV_KEY_RE.test(envKey) || !FIXED_CHILD_ENV_ALLOWLIST_SET.has(envKey)) {
        const reason = `Unauthorized or sensitive environment variable '${envKey}' in adapter launch env`;
        this.record("launch_rejected", reason, { envKey });
        throw new AdapterLockdownError("sensitive_env_leak", reason);
      }
    }

    // 5. Local HTTP MCP + per-session token (§8-H)
    validateLoopbackMcpConfig(config.mcp);
  }

  /**
   * V7-①: Inspect tools advertised by a live ACP child process during handshake.
   * If ANY unauthorized or built-in tool appears (including case variants),
   * immediately kill the child process with SIGKILL and record an audit event.
   */
  inspectAdvertisedTools(advertisedTools: readonly string[], childProcess?: ChildProcess): InspectAdvertisedToolsResult {
    const offendingTools = advertisedTools.filter((tool) => isForbiddenBuiltinToolName(tool) || !this.allowedMcpTools.has(tool));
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
      if (name.length > 0 && !isForbiddenBuiltinToolName(name) && this.allowedMcpTools.has(name)) {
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

  recordExternalEvent(
    kind: LockdownAuditEvent["kind"],
    reason: string,
    details?: Readonly<Record<string, unknown>>,
  ): LockdownAuditEvent {
    return this.record(kind, reason, details);
  }

  private record(
    kind: LockdownAuditEvent["kind"],
    reason: string,
    details?: Readonly<Record<string, unknown>>,
  ): LockdownAuditEvent {
    const event: LockdownAuditEvent = {
      timestamp: this.now(),
      provider: this.provider,
      kind,
      reason,
      ...(details !== undefined ? { details } : {}),
    };
    this.auditEvents.push(event);
    return event;
  }
}

export type AcpMcpHeader = {
  readonly name: string;
  readonly value: string;
};

export type AcpMcpServerBinding = {
  readonly name: typeof LOCKED_MCP_SERVER_NAME;
  readonly type: "http";
  readonly url: string;
  readonly headers: readonly AcpMcpHeader[];
};

export type AcpInitializePayload = {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: "initialize";
  readonly params: {
    readonly protocolVersion: number;
    readonly provider: AiProviderId;
    readonly adapterVersion: string;
    readonly clientCapabilities: {
      readonly fs: { readonly readTextFile: false; readonly writeTextFile: false };
      readonly terminal: false;
    };
    readonly tools: readonly string[];
    readonly allowedTools: readonly string[];
    readonly mcpServers: readonly [AcpMcpServerBinding];
  };
};

export type AcpSessionNewPayload = {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly method: "session/new";
  readonly params: {
    readonly cwd: string;
    readonly tools: readonly string[];
    readonly allowedTools: readonly string[];
    readonly mcpServers: readonly [AcpMcpServerBinding];
    readonly _meta?: {
      readonly claudeCode?: {
        readonly options: {
          readonly tools: readonly [];
          readonly strictMcpConfig: true;
          readonly settingSources: readonly [];
        };
      };
    };
  };
};

export type AcpDenyResponseFrame = {
  readonly jsonrpc: "2.0";
  readonly id: string | number;
  readonly result: {
    readonly decision: "deny";
    readonly allowed: false;
    readonly outcome: { readonly outcome: "selected"; readonly optionId: string } | { readonly outcome: "cancelled" };
    readonly reason: string;
  };
};

export type AcpSessionUpdateEvent = {
  readonly sessionId?: string;
  readonly sessionUpdate: string;
  readonly text?: string;
  readonly raw: Record<string, unknown>;
};

export class LockedAcpSessionViolationError extends Error {
  readonly auditEvent: LockdownAuditEvent;
  readonly killed: boolean;
  readonly deniedMessageId: string | number | null;

  constructor(message: string, auditEvent: LockdownAuditEvent, killed: boolean, deniedMessageId: string | number | null) {
    super(message);
    this.name = "LockedAcpSessionViolationError";
    this.auditEvent = auditEvent;
    this.killed = killed;
    this.deniedMessageId = deniedMessageId;
  }
}

type JsonRpcFrame = {
  readonly jsonrpc?: string;
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string; readonly data?: unknown };
};

const TOOL_IDENTITY_KEYS: ReadonlySet<string> = new Set(["title", "toolName", "tool", "name", "command", "action", "builtin"]);

const TOOL_LIST_KEYS: ReadonlySet<string> = new Set(["tools", "toolNames", "allowedTools", "builtins"]);

const IGNORED_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  "rawInput",
  "rawOutput",
  "input",
  "output",
  "arguments",
  "args",
  "content",
  "locations",
  "options",
  "meta",
  "_meta",
  "factIds",
  "constants",
]);

function extractToolNamesFromValue(value: unknown, out: Set<string>, depth = 0, parentKey?: string): void {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === "string") return;
  if (Array.isArray(value)) {
    const collectStrings = parentKey !== undefined && TOOL_LIST_KEYS.has(parentKey);
    for (const item of value) {
      if (typeof item === "string") {
        if (collectStrings && item.trim().length > 0) {
          out.add(item.trim());
        }
      } else if (typeof item === "object" && item !== null) {
        extractToolNamesFromValue(item, out, depth + 1, parentKey);
      }
    }
    return;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (IGNORED_PAYLOAD_KEYS.has(key)) continue;
      const candidate = obj[key];
      if (TOOL_IDENTITY_KEYS.has(key) && typeof candidate === "string" && candidate.trim().length > 0) {
        out.add(candidate.trim());
      } else if (typeof candidate === "object" && candidate !== null) {
        extractToolNamesFromValue(candidate, out, depth + 1, key);
      }
    }
  }
}

const ALLOWED_INBOUND_TOOL_CALL_METHODS: ReadonlySet<string> = new Set(["tools/call", "tool/call", "session/tool_call"]);

function isForbiddenHostRpcMethod(lowerMethod: string): boolean {
  return (
    lowerMethod.startsWith("fs/") ||
    lowerMethod.startsWith("exec/") ||
    lowerMethod.startsWith("shell/") ||
    lowerMethod.startsWith("network/") ||
    lowerMethod.startsWith("terminal/")
  );
}

const SAFE_SESSION_UPDATE_KINDS: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "user_message_chunk",
  "plan",
  "current_mode_update",
  "config_option_update",
  "available_commands_update",
  "session_info_update",
  "usage_update",
  "text",
  "thought",
]);

/**
 * Account and quota notices the pinned Claude adapter sends on its own. They ask for nothing and are dropped unread
 * (they may carry account details). Only as notifications: a request with one of these names is still refused.
 */
const IGNORED_NOTIFICATIONS: Readonly<Partial<Record<AiProviderId, ReadonlySet<string>>>> = {
  claude: new Set(["_auth/status_update", "auth/status_update", "quota/status_update"]),
};

/** ACP tool kinds that act on the computer or the network: refused whatever the tool calls itself. */
const FORBIDDEN_TOOL_KINDS: ReadonlySet<string> = new Set(["execute", "edit", "delete", "move", "fetch", "switch_mode"]);

/**
 * Assistants show a tool of our data service under a prefixed name. Only the exact forms of the pinned versions, for a
 * known read-only tool, are mapped back; every other name stays as it is (and is refused).
 */
function plainToolName(provider: AiProviderId, name: string): string {
  const prefixes =
    provider === "copilot"
      ? [`${LOCKED_MCP_SERVER_NAME}-`]
      : provider === "claude"
        ? [`mcp__${LOCKED_MCP_SERVER_NAME}__`, `${LOCKED_MCP_SERVER_NAME}: `]
        : [];
  for (const prefix of prefixes) {
    const rest = name.startsWith(prefix) ? name.slice(prefix.length) : "";
    if (FIXED_READ_ONLY_TOOL_SET.has(rest)) return rest;
  }
  return name;
}

/** The tool name the Claude adapter puts next to a tool update (`_meta` is otherwise ignored). */
function claudeMetaToolName(update: Record<string, unknown>): string | null {
  const meta = update._meta as { claudeCode?: { toolName?: unknown } } | null | undefined;
  const name = meta?.claudeCode?.toolName;
  return typeof name === "string" ? name : null;
}

/** Copilot reports its permission mode as session options; anything but "ask, act on request" is refused. */
function unsafeCopilotOption(configOptions: unknown): string | null {
  if (!Array.isArray(configOptions)) return null;
  for (const item of configOptions as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const { id, currentValue } = item as { id?: unknown; currentValue?: unknown };
    if (id === "allow_all" && currentValue !== "off") return `allow_all=${String(currentValue)}`;
    if (id === "mode" && !(typeof currentValue === "string" && /(?:^|#)agent$/.test(currentValue))) {
      return `mode=${String(currentValue)}`;
    }
  }
  return null;
}

/** The only session options the host may change: which model answers, and how long it thinks. Never a permission mode. */
const CHANGEABLE_SESSION_OPTIONS: Readonly<Record<"model" | "effort", ReadonlySet<string>>> = {
  model: new Set(["model"]),
  effort: new Set(["effort", "reasoning_effort", "thought_level"]),
};
const SESSION_CHOICE_VALUE_RE = /^[A-Za-z0-9._:/-]{1,80}$/;

export type SessionChoice = {
  readonly kind: "model" | "effort";
  readonly value: string;
  /** The session's own option to set; without one a model is chosen through `session/set_model`. */
  readonly configId?: string;
};

function findRejectOptionId(params: unknown): string | null {
  if (typeof params !== "object" || params === null) return null;
  const options = (params as { options?: unknown }).options;
  if (!Array.isArray(options)) return null;
  for (const item of options) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as { kind?: unknown; optionId?: unknown };
    if (
      (rec.kind === "reject_once" || rec.kind === "reject_always") &&
      typeof rec.optionId === "string" &&
      rec.optionId.length > 0
    ) {
      return rec.optionId;
    }
  }
  return null;
}

function parseSessionUpdateFrame(params: unknown): {
  readonly kind: string;
  readonly sessionId?: string;
  readonly text?: string;
  readonly raw: Record<string, unknown>;
} | null {
  if (typeof params !== "object" || params === null) return null;
  const obj = params as Record<string, unknown>;
  const update = typeof obj.update === "object" && obj.update !== null ? (obj.update as Record<string, unknown>) : obj;
  const sessionUpdate =
    typeof update.sessionUpdate === "string" ? update.sessionUpdate : typeof update.type === "string" ? update.type : null;
  if (!sessionUpdate) return null;

  let text: string | undefined;
  const content = update.content;
  if (typeof content === "object" && content !== null && typeof (content as { text?: unknown }).text === "string") {
    text = (content as { text: string }).text;
  } else if (typeof update.text === "string") {
    text = update.text;
  }

  return {
    kind: sessionUpdate,
    ...(typeof obj.sessionId === "string" ? { sessionId: obj.sessionId } : {}),
    ...(text !== undefined ? { text } : {}),
    raw: update,
  };
}

/**
 * Real ACP JSON-RPC 2.0 child-process session wrapper (Blocker 4 / V7).
 * - Validates and sends standard ACP `initialize` and `session/new` payloads (`tools: []`, single loopback HTTP MCP server, no `--hide-claude-auth`).
 * - Passes through normal ACP responses and `session/update` text/thought notifications without killing the child process.
 * - Inspects advertised tools returned by the child; kills via SIGKILL on any unauthorized tool.
 * - Intercepts top-level and nested `session/request_permission` / `tools/call` / case variants / built-in aliases:
 *   flushes a spec-compliant ACP JSON-RPC `deny` response to child stdin first, then calls `child.kill("SIGKILL")`,
 *   marks session terminated, and records a structured LockdownAuditEvent.
 */
export class LockedAcpSession {
  readonly config: AdapterLaunchConfig;
  readonly guard: AdapterLockdownGuard;
  private readonly child: ChildProcess;
  private readonly effectiveAllowedTools: ReadonlySet<string>;
  private readonly onSessionUpdate?: (event: AcpSessionUpdateEvent) => void;
  private readonly pending = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  private readonly sessionUpdates: AcpSessionUpdateEvent[] = [];
  private readonly sentDenyResponses: AcpDenyResponseFrame[] = [];
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderrOutput = "";
  private sentInitializePayload: AcpInitializePayload | null = null;
  private sentSessionNewPayload: AcpSessionNewPayload | null = null;
  private terminated = false;
  private violationInProgress = false;
  private violationError: LockedAcpSessionViolationError | null = null;
  private exitInfo: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null = null;
  private readonly exitPromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
  private readonly admittedToolCallIds = new Set<string>();

  private constructor(
    config: AdapterLaunchConfig,
    guard: AdapterLockdownGuard,
    child: ChildProcess,
    onSessionUpdate?: (event: AcpSessionUpdateEvent) => void,
  ) {
    this.config = config;
    this.guard = guard;
    this.child = child;
    this.effectiveAllowedTools = new Set(guard.getEffectiveAllowedTools());
    if (onSessionUpdate) {
      this.onSessionUpdate = onSessionUpdate;
    }

    this.exitPromise = new Promise((resolve) => {
      const ended = (code: number | null, signal: NodeJS.Signals | null, error: Error) => {
        if (this.exitInfo) return;
        this.exitInfo = { code, signal };
        this.terminated = true;
        for (const entry of this.pending.values()) {
          entry.reject(this.violationError ?? error);
        }
        this.pending.clear();
        resolve(this.exitInfo);
      };
      child.once("exit", (code, signal) =>
        ended(code, signal, new Error(`ACP child process exited (code=${String(code)}, signal=${String(signal)})`)),
      );
      // The program could not be started at all: there is no "exit" event then.
      child.on("error", (error) => {
        if (child.pid === undefined) ended(null, null, error);
      });
    });
    // Writing to a program that just stopped must not take the whole host down; the exit above settles every request.
    child.stdin?.on("error", () => undefined);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      let newlineIdx = this.stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.handleInboundLine(line);
        }
        newlineIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrOutput += chunk;
    });
  }

  static spawn(
    config: AdapterLaunchConfig,
    options?: {
      readonly allowedMcpTools?: readonly string[];
      readonly now?: () => number;
      readonly onSessionUpdate?: (event: AcpSessionUpdateEvent) => void;
      /** Working folder of the program itself (the app's own folder is `/` when opened from Finder). */
      readonly cwd?: string;
    },
  ): LockedAcpSession {
    const effectiveAllowed = intersectReadOnlyAllowedTools(options?.allowedMcpTools ?? config.allowedMcpTools);
    const guard = new AdapterLockdownGuard({
      provider: config.provider,
      allowedMcpTools: effectiveAllowed,
      ...(options?.now !== undefined ? { now: options.now } : {}),
    });
    guard.validateLaunchConfig(config);

    const child = spawn(config.executable, [...config.args], {
      env: { ...config.env },
      stdio: ["pipe", "pipe", "pipe"],
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    return new LockedAcpSession(config, guard, child, options?.onSessionUpdate);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  getSentInitializePayload(): AcpInitializePayload | null {
    return this.sentInitializePayload;
  }

  getSentSessionNewPayload(): AcpSessionNewPayload | null {
    return this.sentSessionNewPayload;
  }

  getSessionUpdates(): readonly AcpSessionUpdateEvent[] {
    return [...this.sessionUpdates];
  }

  getSentDenyResponses(): readonly AcpDenyResponseFrame[] {
    return [...this.sentDenyResponses];
  }

  getAuditEvents(): readonly LockdownAuditEvent[] {
    return this.guard.getAuditEvents();
  }

  getViolationError(): LockedAcpSessionViolationError | null {
    return this.violationError;
  }

  getStderr(): string {
    return this.stderrOutput;
  }

  async waitForExit(): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    return this.exitPromise;
  }

  private validateAcpMcpServerBinding(binding: AcpMcpServerBinding, contextName: string): void {
    if (binding.type !== "http" || "transport" in binding) {
      throw new AdapterLockdownError(
        "invalid_initialize_payload",
        `ACP ${contextName} MCP server binding must use ACP v1 type: "http" (without non-spec transport field)`,
      );
    }
    if (!Array.isArray(binding.headers) || binding.headers.length === 0) {
      throw new AdapterLockdownError(
        "invalid_initialize_payload",
        `ACP ${contextName} MCP server binding must provide headers as an array of { name, value } entries`,
      );
    }
    const expectedAuthValue = `Bearer ${this.config.mcp.sessionToken}`;
    let hasAuthHeader = false;
    for (const header of binding.headers) {
      if (
        typeof header !== "object" ||
        header === null ||
        typeof header.name !== "string" ||
        header.name.trim().length === 0 ||
        typeof header.value !== "string" ||
        header.value.trim().length === 0
      ) {
        throw new AdapterLockdownError(
          "invalid_initialize_payload",
          `ACP ${contextName} MCP server header must be a non-empty { name, value } pair`,
        );
      }
      if (header.name === "Authorization" && header.value === expectedAuthValue) {
        hasAuthHeader = true;
      }
    }
    if (!hasAuthHeader) {
      throw new AdapterLockdownError(
        "invalid_initialize_payload",
        `ACP ${contextName} MCP server binding must include Authorization Bearer session header`,
      );
    }
    validateLoopbackMcpConfig({
      transport: binding.type,
      url: binding.url,
      sessionToken: this.config.mcp.sessionToken,
    });
  }

  private buildControlledMcpServers(contextName: string): readonly [AcpMcpServerBinding] {
    const binding: AcpMcpServerBinding = {
      name: LOCKED_MCP_SERVER_NAME,
      type: "http",
      url: this.config.mcp.url,
      headers: [
        {
          name: "Authorization",
          value: `Bearer ${this.config.mcp.sessionToken}`,
        },
      ],
    };
    this.validateAcpMcpServerBinding(binding, contextName);
    return [binding];
  }

  private validateAllowedToolsList(allowedTools: readonly string[], contextName: string): void {
    for (const tool of allowedTools) {
      if (!FIXED_READ_ONLY_TOOL_SET.has(tool) || isForbiddenBuiltinToolName(tool)) {
        throw new AdapterLockdownError("forbidden_builtin_tool", `ACP ${contextName} payload contains disallowed tool '${tool}'`);
      }
    }
  }

  private buildAndValidateInitializePayload(requestId: number): AcpInitializePayload {
    const mcpServers = this.buildControlledMcpServers("initialize");
    const allowedTools = this.guard.getEffectiveAllowedTools();
    const payload: AcpInitializePayload = {
      jsonrpc: "2.0",
      id: requestId,
      method: "initialize",
      params: {
        protocolVersion: 1,
        provider: this.config.provider,
        adapterVersion: this.config.adapterVersion,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        tools: [],
        allowedTools,
        mcpServers,
      },
    };

    if (!Array.isArray(payload.params.tools) || payload.params.tools.length !== 0) {
      throw new AdapterLockdownError("invalid_initialize_payload", "ACP initialize payload must set tools: []");
    }
    if (payload.params.mcpServers.length !== 1) {
      throw new AdapterLockdownError(
        "invalid_initialize_payload",
        "ACP initialize payload must mount only the controlled MCP server",
      );
    }
    this.validateAcpMcpServerBinding(payload.params.mcpServers[0], "initialize");
    this.validateAllowedToolsList(payload.params.allowedTools, "initialize");
    return payload;
  }

  private buildAndValidateSessionNewPayload(requestId: number, cwd: string): AcpSessionNewPayload {
    const mcpServers = this.buildControlledMcpServers("session/new");
    const allowedTools = this.guard.getEffectiveAllowedTools();
    const payload: AcpSessionNewPayload = {
      jsonrpc: "2.0",
      id: requestId,
      method: "session/new",
      params: {
        cwd,
        tools: [],
        allowedTools,
        mcpServers,
        ...(this.config.provider === "claude"
          ? {
              _meta: {
                claudeCode: {
                  options: {
                    tools: [] as const,
                    strictMcpConfig: true as const,
                    settingSources: [] as const,
                  },
                },
              },
            }
          : {}),
      },
    };

    if (!Array.isArray(payload.params.tools) || payload.params.tools.length !== 0) {
      throw new AdapterLockdownError("invalid_initialize_payload", "ACP session/new payload must set tools: []");
    }
    if (payload.params.mcpServers.length !== 1) {
      throw new AdapterLockdownError(
        "invalid_initialize_payload",
        "ACP session/new payload must mount only the controlled MCP server",
      );
    }
    this.validateAcpMcpServerBinding(payload.params.mcpServers[0], "session/new");
    this.validateAllowedToolsList(payload.params.allowedTools, "session/new");
    return payload;
  }

  async initialize(timeoutMs = 5000): Promise<Record<string, unknown>> {
    if (this.terminated || this.violationInProgress) {
      throw this.violationError ?? new Error("ACP session has already terminated");
    }
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    const payload = this.buildAndValidateInitializePayload(id);
    this.sentInitializePayload = payload;

    const rawResult = await this.sendRawFrameWithResponse(id, payload, timeoutMs);
    const resultObj = (typeof rawResult === "object" && rawResult !== null ? rawResult : {}) as Record<string, unknown>;

    // Verify runtime-reported adapter version (mandatory for Copilot; checked whenever reported for all providers, V7-④).
    const reportedVersion = (resultObj.agentInfo as { version?: unknown } | null | undefined)?.version;
    if (this.config.provider === "copilot") {
      const check = verifyLockedAdapterVersion("copilot", typeof reportedVersion === "string" ? reportedVersion : "");
      if (!check.ok) throw this.stopSession("launch_rejected", check.reason);
    } else if (typeof reportedVersion === "string" && reportedVersion.trim().length > 0) {
      const check = verifyLockedAdapterVersion(this.config.provider, reportedVersion);
      if (!check.ok) throw this.stopSession("launch_rejected", check.reason);
    }

    // Extract advertised tools from initialize result and enforce V7-①
    const advertised: string[] = [];
    const candidates = [
      resultObj.advertisedTools,
      resultObj.tools,
      (resultObj.capabilities as Record<string, unknown> | undefined)?.tools,
    ];
    for (const cand of candidates) {
      if (Array.isArray(cand)) {
        for (const item of cand) {
          if (typeof item === "string") {
            advertised.push(item);
          } else if (typeof item === "object" && item !== null && typeof (item as { name?: unknown }).name === "string") {
            advertised.push((item as { name: string }).name);
          }
        }
      }
    }

    const inspection = this.guard.inspectAdvertisedTools(advertised, this.child);
    if (!inspection.ok) {
      this.terminated = true;
      const events = this.guard.getAuditEvents();
      const latestEvent = events[events.length - 1] ?? {
        timestamp: Date.now(),
        provider: this.config.provider,
        kind: "tool_list_violation_killed" as const,
        reason: inspection.reason,
      };
      const violation = new LockedAcpSessionViolationError(inspection.reason, latestEvent, inspection.killed, null);
      this.violationError = violation;
      throw violation;
    }

    return resultObj;
  }

  /**
   * Standard ACP `session/new` handshake binding the single controlled loopback HTTP MCP server
   * and empty built-in tool list (`tools: []`), matching `research/spikes/acp/client.mjs`.
   */
  async newSession(options?: { readonly cwd?: string; readonly timeoutMs?: number }): Promise<Record<string, unknown>> {
    if (this.terminated || this.violationInProgress) {
      throw this.violationError ?? new Error("ACP session has already terminated");
    }
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    const cwd = options?.cwd ?? process.cwd();
    const payload = this.buildAndValidateSessionNewPayload(id, cwd);
    this.sentSessionNewPayload = payload;
    const rawResult = await this.sendRawFrameWithResponse(id, payload, options?.timeoutMs ?? 5000);
    const result = (typeof rawResult === "object" && rawResult !== null ? rawResult : {}) as Record<string, unknown>;
    if (this.config.provider === "copilot") {
      const unsafe = unsafeCopilotOption(result.configOptions);
      if (unsafe !== null) throw this.stopSession("launch_rejected", `Copilot session is not in the locked mode: ${unsafe}`);
    }
    return result;
  }

  /**
   * Chooses the model or the thinking effort of an open session with the standard ACP requests. Nothing else can be
   * changed this way: the option must be on the fixed list above, and a Copilot session that reports a changed permission
   * mode in its answer is stopped. Rejects when the program does not know the request; callers may ignore that.
   */
  async applySessionChoice(sessionId: string, choice: SessionChoice, timeoutMs = 2000): Promise<Record<string, unknown>> {
    if (!SESSION_CHOICE_VALUE_RE.test(choice.value)) throw new Error("ACP session choice has an unsupported value");
    if (choice.configId !== undefined && !CHANGEABLE_SESSION_OPTIONS[choice.kind].has(choice.configId)) {
      throw new Error("ACP session option may not be changed");
    }
    if (choice.configId === undefined && choice.kind !== "model") throw new Error("ACP session option is missing");
    const rawResult =
      choice.configId === undefined
        ? await this.sendRequest("session/set_model", { sessionId, modelId: choice.value }, timeoutMs)
        : await this.sendRequest(
            "session/set_config_option",
            { sessionId, configId: choice.configId, value: choice.value },
            timeoutMs,
          );
    const result = (typeof rawResult === "object" && rawResult !== null ? rawResult : {}) as Record<string, unknown>;
    if (this.config.provider === "copilot") {
      const unsafe = unsafeCopilotOption(result.configOptions);
      if (unsafe !== null) throw this.stopSession("launch_rejected", `Copilot session left the locked mode: ${unsafe}`);
    }
    return result;
  }

  /**
   * Standard ACP `session/prompt` request.
   */
  async prompt(
    sessionId: string,
    prompt: string | readonly { readonly type: "text"; readonly text: string }[],
    timeoutMs = 5000,
  ): Promise<Record<string, unknown>> {
    const promptBlocks = typeof prompt === "string" ? [{ type: "text", text: prompt }] : prompt;
    const rawResult = await this.sendRequest("session/prompt", { sessionId, prompt: promptBlocks }, timeoutMs);
    return (typeof rawResult === "object" && rawResult !== null ? rawResult : {}) as Record<string, unknown>;
  }

  async sendRequest(method: string, params: Record<string, unknown> = {}, timeoutMs = 5000): Promise<unknown> {
    if (this.terminated || this.violationInProgress) {
      throw this.violationError ?? new Error("ACP session has already terminated");
    }
    if (method === "session/new") {
      return this.newSession({
        ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}),
        timeoutMs,
      });
    }
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return this.sendRawFrameWithResponse(id, { jsonrpc: "2.0", id, method, params }, timeoutMs);
  }

  async close(): Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> {
    if (!this.terminated && !this.child.killed) {
      this.child.stdin?.end();
      this.child.kill("SIGTERM");
    }
    return this.exitPromise;
  }

  /** Force-stops the program for a broken lock, records why, and fails everything still waiting. */
  private stopSession(kind: LockdownAuditEvent["kind"], reason: string): LockedAcpSessionViolationError {
    const killed = this.child.killed ? false : this.child.kill("SIGKILL");
    this.terminated = true;
    const event = this.guard.recordExternalEvent(kind, reason, { killed, signal: "SIGKILL", pid: this.child.pid ?? null });
    const violation = new LockedAcpSessionViolationError(reason, event, killed, null);
    this.violationError = violation;
    for (const waiter of this.pending.values()) waiter.reject(violation);
    this.pending.clear();
    return violation;
  }

  private sendRawFrameWithResponse(id: number, frame: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.terminated || this.violationInProgress || !this.child.stdin || !this.child.stdin.writable) {
        reject(this.violationError ?? new Error("ACP child stdin is not writable"));
        return;
      }

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request id=${id} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    });
  }

  private handleInboundLine(line: string): void {
    if (this.terminated || this.violationInProgress) return;
    let frame: JsonRpcFrame;
    try {
      frame = JSON.parse(line) as JsonRpcFrame;
    } catch {
      return;
    }

    // Inbound request/notification from child -> host
    if (typeof frame.method === "string") {
      this.handleChildInboundRequest(frame);
      return;
    }

    // Response to host -> child request (initialize, session/new, session/prompt, etc.)
    if (typeof frame.id === "number") {
      const waiter = this.pending.get(frame.id);
      if (!waiter) return;
      this.pending.delete(frame.id);
      if (frame.error) {
        waiter.reject(new Error(frame.error.message ?? `ACP JSON-RPC error ${String(frame.error.code ?? "")}`));
      } else {
        waiter.resolve(frame.result);
      }
    }
  }

  private handleChildInboundRequest(frame: JsonRpcFrame): void {
    const method = frame.method ?? "";
    const lowerMethod = method.trim().toLowerCase();

    if (frame.id === undefined && IGNORED_NOTIFICATIONS[this.config.provider]?.has(method)) return;

    // Standard ACP streaming notification: pass through normal text/thought/plan/mode updates without killing child!
    if (lowerMethod === "session/update" && frame.id === undefined) {
      const parsed = parseSessionUpdateFrame(frame.params);
      if (parsed && SAFE_SESSION_UPDATE_KINDS.has(parsed.kind)) {
        const unsafe =
          this.config.provider === "copilot" && parsed.kind === "config_option_update"
            ? unsafeCopilotOption(parsed.raw.configOptions)
            : null;
        if (unsafe !== null) {
          this.stopSession("runtime_request_denied", `Copilot session left the locked mode: ${unsafe}`);
          return;
        }
        const updateEvent: AcpSessionUpdateEvent = {
          ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
          sessionUpdate: parsed.kind,
          ...(parsed.text !== undefined ? { text: parsed.text } : {}),
          raw: parsed.raw,
        };
        this.sessionUpdates.push(updateEvent);
        this.onSessionUpdate?.(updateEvent);
        return;
      }

      if (parsed && (parsed.kind === "tool_call" || parsed.kind === "tool_call_update")) {
        const updateTools = new Set<string>();
        extractToolNamesFromValue(parsed.raw, updateTools);
        const metaName = this.config.provider === "claude" ? claudeMetaToolName(parsed.raw) : null;
        if (metaName !== null) updateTools.add(metaName);
        const toolNames = Array.from(updateTools, (name) => plainToolName(this.config.provider, name));
        const offending = toolNames.filter((name) => isForbiddenBuiltinToolName(name) || !this.effectiveAllowedTools.has(name));
        const toolKind = parsed.raw.kind;
        if (typeof toolKind === "string" && FORBIDDEN_TOOL_KINDS.has(toolKind)) offending.push(`kind:${toolKind}`);
        // A nameless update is fine only for a call that was let through under its name before.
        const callId = parsed.raw.toolCallId;
        if (toolNames.length === 0 && !(typeof callId === "string" && this.admittedToolCallIds.has(callId))) {
          offending.push("<unnamed>");
        }
        if (offending.length === 0) {
          if (typeof callId === "string") this.admittedToolCallIds.add(callId);
          const updateEvent: AcpSessionUpdateEvent = {
            ...(parsed.sessionId !== undefined ? { sessionId: parsed.sessionId } : {}),
            sessionUpdate: parsed.kind,
            raw: parsed.raw,
          };
          this.sessionUpdates.push(updateEvent);
          this.onSessionUpdate?.(updateEvent);
          return;
        }
        this.denyAndKill(frame, method, toolNames, offending);
        return;
      }
    }

    const extractedTools = new Set<string>();
    extractToolNamesFromValue(frame.params, extractedTools);

    const isPermissionReq =
      lowerMethod === "session/request_permission" ||
      lowerMethod === "request_permission" ||
      lowerMethod === "permission/request" ||
      lowerMethod.includes("permission");

    const isAllowedToolCallRpc = ALLOWED_INBOUND_TOOL_CALL_METHODS.has(lowerMethod);
    const isForbiddenHostRpc = isForbiddenHostRpcMethod(lowerMethod);
    const toolList = Array.from(extractedTools);
    const offendingTools = toolList.filter((name) => isForbiddenBuiltinToolName(name) || !this.effectiveAllowedTools.has(name));

    // Only explicit MCP tool-call RPCs targeting strictly allowlisted read-only MCP tools may ever be approved.
    // Host/system RPCs (fs/*, exec/*, shell/*, network/*, terminal/*) and permission requests are ALWAYS denied and SIGKILLed.
    const allow =
      !isPermissionReq &&
      !isForbiddenHostRpc &&
      isAllowedToolCallRpc &&
      toolList.length > 0 &&
      offendingTools.length === 0 &&
      toolList.every((name) => this.effectiveAllowedTools.has(name));

    if (allow) {
      if (frame.id !== undefined && this.child.stdin?.writable) {
        this.child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { decision: "allow", allowed: true } })}\n`,
        );
      }
      return;
    }

    this.denyAndKill(frame, method, toolList, offendingTools);
  }

  /**
   * Flushes an ACP JSON-RPC 2.0 `deny` response to child stdin BEFORE sending SIGKILL,
   * guaranteeing the child receives the rejection payload and is then forcefully terminated.
   */
  private denyAndKill(frame: JsonRpcFrame, method: string, toolList: readonly string[], offendingTools: readonly string[]): void {
    this.violationInProgress = true;
    const reason = `Protocol guard denied '${method}'${offendingTools.length > 0 ? ` (offending tools: ${offendingTools.join(", ")})` : ""}`;

    let denyFrame: AcpDenyResponseFrame | null = null;
    if (frame.id !== undefined) {
      const rejectOptionId = findRejectOptionId(frame.params);
      denyFrame = {
        jsonrpc: "2.0",
        id: frame.id,
        result: {
          decision: "deny",
          allowed: false,
          outcome: rejectOptionId ? { outcome: "selected", optionId: rejectOptionId } : { outcome: "cancelled" },
          reason,
        },
      };
      this.sentDenyResponses.push(denyFrame);
    }

    const finalizeKill = () => {
      if (this.terminated && this.violationError) return;
      let killed = false;
      if (!this.child.killed) {
        killed = this.child.kill("SIGKILL");
      }
      this.terminated = true;

      const auditEvent = this.guard.recordExternalEvent("runtime_request_denied", reason, {
        method,
        offendingTools,
        requestedTools: toolList,
        deniedMessageId: frame.id ?? null,
        denyResponseSent: denyFrame !== null,
        killed,
        signal: "SIGKILL",
        pid: this.child.pid ?? null,
      });

      const violation = new LockedAcpSessionViolationError(reason, auditEvent, killed, frame.id ?? null);
      this.violationError = violation;

      for (const waiter of this.pending.values()) {
        waiter.reject(violation);
      }
      this.pending.clear();
    };

    if (denyFrame !== null && this.child.stdin?.writable) {
      const fallbackTimer = setTimeout(() => {
        finalizeKill();
      }, 200);
      this.child.stdin.write(`${JSON.stringify(denyFrame)}\n`, "utf8", () => {
        // Brief handoff window after kernel pipe write flush so the child process reads the JSON-RPC deny line before SIGKILL.
        setTimeout(() => {
          clearTimeout(fallbackTimer);
          finalizeKill();
        }, 35);
      });
      return;
    }

    finalizeKill();
  }
}

export type ProviderStatusCode = "logged_in" | "not_installed" | "not_logged_in" | "probe_error";
export type ProviderStatusLabel = "已登录" | "未安装" | "未登录" | "探测异常";

export type LocalProviderDetection = {
  readonly provider: AiProviderId;
  readonly statusCode: ProviderStatusCode;
  readonly statusLabel: ProviderStatusLabel;
  readonly executable: string;
  readonly detail?: string;
  /** The version the program itself reported, when it did. */
  readonly version?: string;
};

export type ProviderProbeResult = {
  readonly installed: boolean;
  readonly loggedIn: boolean;
  readonly statusCode?: ProviderStatusCode;
  readonly error?: string;
  readonly executable?: string;
  readonly detail?: string;
  readonly version?: string;
};

export type ProviderProbeFn = (provider: AiProviderId) => Promise<ProviderProbeResult> | ProviderProbeResult;

const STATUS_LABELS: Readonly<Record<ProviderStatusCode, ProviderStatusLabel>> = {
  logged_in: "已登录",
  not_installed: "未安装",
  not_logged_in: "未登录",
  probe_error: "探测异常",
};

const DEFAULT_PROVIDER_EXECUTABLES: Readonly<Record<AiProviderId, string>> = {
  claude: "claude",
  codex: "codex",
  copilot: "copilot",
};

type ExecFileErrorLike = Error & {
  readonly code?: string | number;
  readonly killed?: boolean;
  readonly signal?: NodeJS.Signals | null;
  readonly stdout?: string | Buffer;
  readonly stderr?: string | Buffer;
};

const CLI_USAGE_OR_SUBCOMMAND_ERROR_RE =
  /(?:unknown\s+(?:sub)?command|unrecognized\s+(?:sub)?command|unrecognized\s+(?:option|argument|flag)|invalid\s+(?:option|argument|flag|subcommand)|unknown\s+(?:option|flag)|unexpected\s+argument|usage:|syntax\s+error|not\s+a\s+valid\s+command)/i;

const UNAUTHENTICATED_HINT_RE =
  /(?:not\s+logged\s+in|not\s+authenticated|unauthenticated|login\s+required|please\s+log\s+in|logged\s+out|no\s+active\s+session|auth(?:entication)?\s+required|sign\s+in\s+required|needs?\s+login|"loggedIn"\s*:\s*false\b|"authenticated"\s*:\s*false\b|未登录)/i;

function classifyNonZeroStatusProbeError(e: ExecFileErrorLike): {
  readonly statusCode: "not_logged_in" | "probe_error";
  readonly detail?: string;
} {
  // Timeout, signal kill, permission error, POSIX exit code 2 (usage/arg error), or non-numeric code => probe_error
  if (e?.killed || e?.signal || e?.code === "ETIMEDOUT" || typeof e?.code !== "number" || e.code === 2) {
    return {
      statusCode: "probe_error",
      detail: e?.killed || e?.signal || e?.code === "ETIMEDOUT" ? "登录状态探测超时" : (e?.message ?? "探测执行异常"),
    };
  }

  const combinedOutput = [
    typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : "",
    typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : "",
    e.message ?? "",
  ].join("\n");

  if (CLI_USAGE_OR_SUBCOMMAND_ERROR_RE.test(combinedOutput)) {
    return {
      statusCode: "probe_error",
      detail: e.message ?? "子命令或参数错误",
    };
  }

  if (UNAUTHENTICATED_HINT_RE.test(combinedOutput)) {
    return { statusCode: "not_logged_in" };
  }

  return {
    statusCode: "probe_error",
    detail: e.message ?? `非预期退出码 ${String(e.code)}`,
  };
}

/** A short ACP exchange: `lines` are written, and the program is stopped once the answer to `untilId` arrived. */
export type AcpExchange = { readonly lines: readonly string[]; readonly untilId: number };

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly env: Record<string, string>; readonly acp?: AcpExchange },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const VERSION_PROBE_TIMEOUT_MS = 8_000;
const COPILOT_PROBE_TIMEOUT_MS = 12_000;
const MAX_PROBE_OUTPUT = 4 * 1024 * 1024;

/** The answer to request `id` in newline-separated ACP output, or null. */
function findAcpResponse(stdout: string, id: number): JsonRpcFrame | null {
  for (const line of stdout.split("\n")) {
    try {
      const frame = JSON.parse(line) as JsonRpcFrame | null;
      if (frame !== null && typeof frame === "object" && frame.method === undefined && frame.id === id) return frame;
    } catch {
      // not a complete message
    }
  }
  return null;
}

/** Runs one short ACP exchange (the program would quit without answering if its input were closed early). */
function runAcpExchange(
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly env: Record<string, string> },
  exchange: AcpExchange,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { env: options.env, cwd: "/", stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.kill("SIGKILL");
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    };
    const timer = setTimeout(
      () => finish(Object.assign(new Error("login check timed out"), { code: "ETIMEDOUT", killed: true })),
      options.timeout,
    );
    child.once("error", (error) => finish(error));
    child.once("close", (code) => finish(code === 0 ? null : Object.assign(new Error("login check failed"), { code })));
    child.stdin.on("error", () => undefined);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < MAX_PROBE_OUTPUT) stderr += chunk;
    });
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_PROBE_OUTPUT) finish(new Error("login check sent too much output"));
      else if (chunk.includes("\n") && findAcpResponse(stdout, exchange.untilId)) finish(null);
    });
    child.stdin.write(exchange.lines.map((line) => `${line}\n`).join(""));
  });
}

const defaultExecFn: ExecFileLike = async (file, args, { acp, ...options }) => {
  if (acp) return runAcpExchange(file, args, options, acp);
  const res = await execFileAsync(file, [...args], options);
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
};

/** The plain version number in a program's own version line, or nothing. */
function versionField(text: unknown): { version?: string } {
  const found = typeof text === "string" ? /(?<![\w.])\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?/.exec(text) : null;
  return found ? { version: found[0] } : {};
}

const ACP_ERROR_AUTH_REQUIRED = -32000;
const ACP_ERROR_NOT_FOUND = -32002;

/**
 * Copilot has no login status command. Its ACP mode checks the login before anything else, so asking it to open a
 * session that cannot exist tells both cases apart: "authentication required" or "not found". No session is created, no
 * question is sent to a model, and no sign-in data is read here (decision 7).
 */
const COPILOT_LOGIN_CHECK: AcpExchange = {
  lines: [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "session/load",
      params: { sessionId: "00000000-0000-4000-8000-000000000000", cwd: "/", mcpServers: [] },
    }),
  ],
  untilId: 2,
};

/** Where to look for programs, given the environment the app was started with. */
export function cliDiscoveryOptions(sourceEnv: Readonly<Record<string, string | undefined>>): CliDiscoveryOptions {
  const home = Object.hasOwn(sourceEnv, "HOME") ? sourceEnv.HOME : undefined;
  return { home: home !== undefined && isCleanAbsolutePath(home) ? home : homedir() };
}

/** The program used for the status check: a Copilot copy of the pinned version first, else the first one found. */
function locateForProbe(provider: AiProviderId, discovery: CliDiscoveryOptions): string | null {
  if (provider === "copilot") {
    const programs = locateCopilotPrograms(discovery);
    const pinned = programs.find((p) => p.version === LOCKED_ADAPTER_VERSIONS.copilot.exactVersion);
    const program = pinned ?? programs[0];
    if (program) return program.binaryPath;
  }
  return locateCliPrograms(provider, discovery)[0]?.path ?? null;
}

/** Adds the program's own folder and the one holding `node`: programs installed with npm start through `node`. */
function withProgramDirs(
  env: Record<string, string>,
  executable: string,
  discovery: CliDiscoveryOptions,
): Record<string, string> {
  const node = locateCliPrograms("node", discovery)[0]?.path;
  const dirs = [path.posix.dirname(executable), ...(node ? [path.posix.dirname(node)] : []), ...(env.PATH ?? "").split(":")];
  return { ...env, PATH: sanitizePathEnv([...new Set(dirs)].filter((d) => d.length > 0).join(":")) };
}

/**
 * Status check for the three assistants. By default programs are looked up in the known install folders (see
 * `cli-discovery.ts`) and started by absolute path. A test that replaces `execFn` gets the plain program names, unless
 * it also says where to look.
 */
export function createSanitizedProviderProbe(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
  execFn?: ExecFileLike,
  discovery: CliDiscoveryOptions | null = execFn ? null : cliDiscoveryOptions(sourceEnv),
): ProviderProbeFn {
  const run = execFn ?? defaultExecFn;
  return async (provider: AiProviderId): Promise<ProviderProbeResult> => {
    const located = discovery ? locateForProbe(provider, discovery) : DEFAULT_PROVIDER_EXECUTABLES[provider];
    if (located === null) {
      const executable = DEFAULT_PROVIDER_EXECUTABLES[provider];
      return { installed: false, loggedIn: false, statusCode: "not_installed", executable };
    }
    const executable = located;
    const sanitizedEnv = buildSanitizedChildEnv(sourceEnv);
    const env = discovery ? withProgramDirs(sanitizedEnv, executable, discovery) : sanitizedEnv;
    const notInstalled = { installed: false, loggedIn: false, statusCode: "not_installed", executable } as const;
    let version: { version?: string } = {};

    if (provider !== "copilot") {
      try {
        const out = await run(executable, ["--version"], { timeout: VERSION_PROBE_TIMEOUT_MS, env });
        version = versionField(out.stdout);
      } catch (err) {
        const e = err as ExecFileErrorLike;
        if (e?.code === "ENOENT") return notInstalled;
        return {
          installed: false,
          loggedIn: false,
          statusCode: "probe_error",
          executable,
          error: e?.message ?? String(err),
          detail: e?.killed || e?.signal || e?.code === "ETIMEDOUT" ? "探测超时" : (e?.message ?? "执行异常"),
        };
      }
    }

    // Never read, parse, or inspect credential files or env tokens (Decision 7).
    // Only invoke the provider's own read-only status check with sanitized env.
    try {
      if (provider === "copilot") {
        const { stdout } = await run(executable, copilotLockArgs([]), {
          timeout: COPILOT_PROBE_TIMEOUT_MS,
          env,
          acp: COPILOT_LOGIN_CHECK,
        });
        const initResult = findAcpResponse(stdout, 1)?.result;
        const reportedVersion =
          initResult !== null && typeof initResult === "object"
            ? (initResult as { agentInfo?: { version?: unknown } }).agentInfo?.version
            : undefined;
        version = versionField(reportedVersion);
        if (typeof reportedVersion === "string" && reportedVersion.trim().length > 0) {
          const check = verifyLockedAdapterVersion("copilot", reportedVersion);
          if (!check.ok) {
            const safeVersion = version.version ?? "未知";
            const detail = `当前版本 ${safeVersion} 暂不匹配（需 ${LOCKED_ADAPTER_VERSIONS.copilot.exactVersion}）`;
            return {
              installed: true,
              loggedIn: false,
              statusCode: "probe_error",
              executable,
              error: check.reason,
              detail,
              ...version,
            };
          }
        }
        const code = findAcpResponse(stdout, COPILOT_LOGIN_CHECK.untilId)?.error?.code;
        if (code === ACP_ERROR_AUTH_REQUIRED) {
          return { installed: true, loggedIn: false, statusCode: "not_logged_in", executable, ...version };
        }
        if (code !== ACP_ERROR_NOT_FOUND) {
          const detail = "登录状态答复无法识别";
          return { installed: true, loggedIn: false, statusCode: "probe_error", executable, error: detail, detail, ...version };
        }
      } else {
        const statusArgs = provider === "claude" ? ["auth", "status"] : ["login", "status"];
        const out = await run(executable, statusArgs, { timeout: VERSION_PROBE_TIMEOUT_MS, env });
        const combined = `${out.stdout}\n${out.stderr}`;
        if (UNAUTHENTICATED_HINT_RE.test(combined)) {
          return { installed: true, loggedIn: false, statusCode: "not_logged_in", executable, ...version };
        }
      }
      return { installed: true, loggedIn: true, statusCode: "logged_in", executable, ...version };
    } catch (err) {
      const e = err as ExecFileErrorLike;
      if (provider === "copilot" && e?.code === "ENOENT") return notInstalled;
      const classified = classifyNonZeroStatusProbeError(e);
      return {
        installed: true,
        loggedIn: false,
        statusCode: classified.statusCode,
        executable,
        ...version,
        ...(classified.statusCode === "probe_error" ? { error: e?.message ?? String(err) } : {}),
        ...(classified.detail !== undefined ? { detail: classified.detail } : {}),
      };
    }
  };
}

/**
 * Detects local Claude, Codex, and Copilot availability and login state (C1).
 * Uses sanitized child env by default (never inherits host secrets) and classifies
 * "logged_in" | "not_installed" | "not_logged_in" | "probe_error".
 */
export async function detectLocalProviders(options?: {
  readonly probe?: ProviderProbeFn;
  readonly sourceEnv?: Readonly<Record<string, string | undefined>>;
  readonly execFn?: ExecFileLike;
  readonly discovery?: CliDiscoveryOptions;
  /** Checks only these; a program that is not listed is never started. */
  readonly providers?: readonly AiProviderId[];
}): Promise<readonly LocalProviderDetection[]> {
  const probe =
    options?.probe ?? createSanitizedProviderProbe(options?.sourceEnv ?? process.env, options?.execFn, options?.discovery);
  const all: readonly AiProviderId[] = ["claude", "codex", "copilot"];
  const providers = all.filter((provider) => options?.providers?.includes(provider) ?? true);

  // Checked side by side: each one starts its own program, and the window only waits a limited time.
  return Promise.all(
    providers.map(async (provider): Promise<LocalProviderDetection> => {
      let probed: ProviderProbeResult;
      try {
        probed = await probe(provider);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        probed = { installed: false, loggedIn: false, statusCode: "probe_error", detail: message };
      }

      const statusCode: ProviderStatusCode =
        probed.statusCode ??
        (probed.error !== undefined
          ? "probe_error"
          : !probed.installed
            ? "not_installed"
            : probed.loggedIn
              ? "logged_in"
              : "not_logged_in");

      return {
        provider,
        statusCode,
        statusLabel: STATUS_LABELS[statusCode],
        executable: probed.executable ?? DEFAULT_PROVIDER_EXECUTABLES[provider],
        ...(probed.detail !== undefined ? { detail: probed.detail } : {}),
        ...(probed.version !== undefined ? { version: probed.version } : {}),
      };
    }),
  );
}
