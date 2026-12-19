import { timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { type Health, HostCommandError, type HostResponse, MAX_FRAME_BYTES } from "./protocol.js";

/**
 * Per-request context. `signal` fires when the caller goes away (the connection closes) before the answer was sent,
 * so long-running work (e.g. a local assistant process) can be stopped instead of finishing for nobody.
 */
export type SocketCommandContext = {
  readonly signal: AbortSignal;
};

export type SocketCommandHandler = (
  params: Record<string, unknown> | undefined,
  context?: SocketCommandContext,
) => unknown | Promise<unknown>;

export type HostHandlers = {
  readonly health: (params?: Record<string, unknown>) => Health | Promise<Health>;
  readonly [cmd: string]: SocketCommandHandler | undefined;
};

export type SocketHandlers = Readonly<Record<string, SocketCommandHandler | undefined>>;

export type HostServerOptions = {
  readonly maxFrameBytes?: number;
  readonly readTimeoutMs?: number;
  readonly authToken?: string;
  readonly publicCommands?: ReadonlySet<string>;
  /**
   * Read-only callers (e.g. the reader process): only verify that the socket's folder already exists, is a real
   * folder owned by this user and not writable by anyone else. Nothing is created and no permission is changed.
   */
  readonly verifyDirOnly?: boolean;
};

const ALLOWED_REQUEST_KEYS = new Set(["id", "cmd", "params", "auth"]);
const DEFAULT_PUBLIC_COMMANDS: ReadonlySet<string> = new Set(["health"]);

type AuthConfig = {
  readonly authToken: string | undefined;
  readonly publicCommands: ReadonlySet<string>;
};

function tokensMatch(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string") return false;
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

/** Ensures a private runtime directory exists, is not a symlink, belongs to the current user, and is 0700. */
export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`refusing to use non-directory or symlink path: ${dirPath}`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`refusing to use directory not owned by current user: ${dirPath}`);
  }
  chmodSync(dirPath, 0o700);
}

/**
 * Verifies, without changing anything, that a runtime directory already exists, is a real directory (not a symlink),
 * belongs to the current user and cannot be written by group or others. Never creates it and never changes its mode.
 */
export function verifyPrivateDir(dirPath: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dirPath);
  } catch {
    throw new Error(`refusing to use missing runtime directory: ${dirPath}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`refusing to use non-directory or symlink path: ${dirPath}`);
  }
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
    throw new Error(`refusing to use directory not owned by current user: ${dirPath}`);
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`refusing to use directory writable by group or others: ${dirPath}`);
  }
}

function removeStaleSocket(socketPath: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`refusing to remove non-socket path: ${socketPath}`);
  }
  unlinkSync(socketPath);
}

/** Listens on a Unix socket inside a verified private directory that only this user can open. */
export async function startHostServer(socketPath: string, handlers: HostHandlers, options?: HostServerOptions): Promise<Server> {
  return startSocketServer(socketPath, handlers, options);
}

/** Generic private Unix socket server used by host and dedicated read-only reader processes. */
export async function startSocketServer(
  socketPath: string,
  handlers: SocketHandlers,
  options?: HostServerOptions,
): Promise<Server> {
  const maxFrameBytes = options?.maxFrameBytes ?? MAX_FRAME_BYTES;
  const readTimeoutMs = options?.readTimeoutMs ?? 5000;
  const authConfig: AuthConfig = {
    authToken: options?.authToken,
    publicCommands: options?.publicCommands ?? DEFAULT_PUBLIC_COMMANDS,
  };

  if (options?.verifyDirOnly) verifyPrivateDir(dirname(socketPath));
  else ensurePrivateDir(dirname(socketPath));
  removeStaleSocket(socketPath);

  const server = createServer((socket) => serve(socket, handlers, maxFrameBytes, readTimeoutMs, authConfig));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  chmodSync(socketPath, 0o600);
  return server;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

function serve(
  socket: Socket,
  handlers: SocketHandlers,
  maxFrameBytes: number,
  readTimeoutMs: number,
  authConfig: AuthConfig,
): void {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let handled = false;
  let responded = false;
  const disconnected = new AbortController();

  const respondAndClose = (response: HostResponse) => {
    responded = true;
    if (socket.destroyed) return;
    socket.end(`${JSON.stringify(response)}\n`, () => {
      if (!socket.destroyed) socket.destroy();
    });
  };

  // Total whole-frame deadline so slow trickle data without a newline still times out.
  const deadlineTimer = setTimeout(() => {
    if (handled) return;
    handled = true;
    socket.pause();
    respondAndClose({ id: -1, ok: false, error: { code: "timeout", message: "request timed out" } });
  }, readTimeoutMs);

  const clearDeadline = () => {
    clearTimeout(deadlineTimer);
  };

  socket.on("error", () => {
    handled = true;
    clearDeadline();
    socket.destroy();
  });

  socket.on("close", () => {
    clearDeadline();
    if (!responded) disconnected.abort();
  });

  socket.on("data", (chunk: Buffer) => {
    if (handled) return;
    const newlineIndex = chunk.indexOf(0x0a);
    if (newlineIndex < 0) {
      totalBytes += chunk.length;
      if (totalBytes > maxFrameBytes) {
        handled = true;
        clearDeadline();
        socket.pause();
        respondAndClose({
          id: -1,
          ok: false,
          error: { code: "frame-too-large", message: `request exceeded ${maxFrameBytes} bytes` },
        });
        return;
      }
      chunks.push(chunk);
      return;
    }

    const frameSlice = chunk.subarray(0, newlineIndex);
    const frameBytes = totalBytes + frameSlice.length;
    handled = true;
    clearDeadline();
    socket.pause();

    if (frameBytes > maxFrameBytes) {
      respondAndClose({
        id: -1,
        ok: false,
        error: { code: "frame-too-large", message: `request exceeded ${maxFrameBytes} bytes` },
      });
      return;
    }

    chunks.push(frameSlice);
    let raw = Buffer.concat(chunks, frameBytes);
    if (raw.length > 0 && raw[raw.length - 1] === 0x0d) {
      raw = raw.subarray(0, raw.length - 1);
    }

    void handle(raw.toString("utf8"), handlers, authConfig, { signal: disconnected.signal })
      .catch(
        (error: unknown): HostResponse => ({
          id: -1,
          ok: false,
          error: { code: "failed", message: error instanceof Error ? error.message : String(error) },
        }),
      )
      .then(respondAndClose);
  });

  socket.on("end", () => {
    if (handled) return;
    handled = true;
    clearDeadline();
    if (totalBytes > 0) {
      respondAndClose({ id: -1, ok: false, error: { code: "bad-request", message: "incomplete request frame" } });
    } else if (!socket.destroyed) {
      socket.end();
    }
  });
}

async function handle(
  line: string,
  handlers: SocketHandlers,
  authConfig: AuthConfig,
  context: SocketCommandContext,
): Promise<HostResponse> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { id: -1, ok: false, error: { code: "bad-request", message: "not JSON" } };
  }
  if (!isPlainObject(parsed)) {
    return { id: -1, ok: false, error: { code: "bad-request", message: "request must be a JSON object" } };
  }
  if (typeof parsed.id !== "number" || !Number.isSafeInteger(parsed.id)) {
    return { id: -1, ok: false, error: { code: "bad-request", message: "request id must be a finite integer" } };
  }
  const id = parsed.id;
  if (typeof parsed.cmd !== "string") {
    return { id, ok: false, error: { code: "bad-request", message: "request cmd must be a string" } };
  }
  for (const key of Object.keys(parsed)) {
    if (!ALLOWED_REQUEST_KEYS.has(key)) {
      return { id, ok: false, error: { code: "bad-request", message: `unexpected request field: ${key}` } };
    }
  }
  if ("auth" in parsed && parsed.auth !== undefined && typeof parsed.auth !== "string") {
    return { id, ok: false, error: { code: "bad-request", message: "request auth must be a string" } };
  }
  let params: Record<string, unknown> | undefined;
  if ("params" in parsed && parsed.params !== undefined) {
    if (!isPlainObject(parsed.params)) {
      return { id, ok: false, error: { code: "bad-request", message: "request params must be a JSON object" } };
    }
    params = parsed.params;
  }
  if (!Object.hasOwn(handlers, parsed.cmd)) {
    return { id, ok: false, error: { code: "unknown-command", message: parsed.cmd } };
  }
  const handler = handlers[parsed.cmd];
  if (!handler) {
    return { id, ok: false, error: { code: "unknown-command", message: parsed.cmd } };
  }
  if (authConfig.authToken !== undefined && !authConfig.publicCommands.has(parsed.cmd)) {
    if (!tokensMatch(parsed.auth, authConfig.authToken)) {
      return { id, ok: false, error: { code: "unauthorized", message: "未经授权的访问" } };
    }
  }
  if (parsed.cmd === "health" && params !== undefined && Object.keys(params).length > 0) {
    return { id, ok: false, error: { code: "bad-request", message: "health does not accept parameters" } };
  }
  try {
    return { id, ok: true, result: await handler(params, context) };
  } catch (error) {
    if (error instanceof HostCommandError) {
      return { id, ok: false, error: { code: error.code, message: error.message } };
    }
    return { id, ok: false, error: { code: "failed", message: error instanceof Error ? error.message : String(error) } };
  }
}
