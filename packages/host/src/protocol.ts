import { connect } from "node:net";

export const MAX_FRAME_BYTES = 64 * 1024;
export const MAX_RESPONSE_FRAME_BYTES = 1024 * 1024;

export type Health = {
  readonly status: "ok";
  readonly pid: number;
  readonly db: { readonly journalMode: string; readonly sqliteVersion: string };
  readonly mcp: "attached" | "detached";
};

export type McpSession = {
  readonly sessionId: string;
  readonly url: string;
  readonly token: string;
  readonly expiresAt: number;
};

/** Base commands guaranteed on the public host socket. Session issuance is restricted to parentPort. */
export type HostCommands = { readonly health: Health };
export type HostCommand = keyof HostCommands;

export type HostRequest = {
  readonly id: number;
  readonly cmd: string;
  readonly params?: Record<string, unknown>;
  readonly auth?: string;
};
export type HostError = { readonly code: string; readonly message: string };
export type HostResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: HostError };

export class HostCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HostCommandError";
    this.code = code;
  }
}

export const HOST_COMMANDS: readonly HostCommand[] = ["health"];

export function isHostCommand(value: unknown): value is HostCommand {
  return typeof value === "string" && HOST_COMMANDS.includes(value as HostCommand);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isHealth(value: unknown): value is Health {
  if (!isPlainObject(value)) return false;
  if (value.status !== "ok") return false;
  if (typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) return false;
  if (!isPlainObject(value.db)) return false;
  if (!isNonEmptyString(value.db.journalMode) || !isNonEmptyString(value.db.sqliteVersion)) return false;
  if (value.mcp !== "attached" && value.mcp !== "detached") return false;
  return true;
}

function validateCommandResult<C extends HostCommand>(cmd: C, result: unknown): HostCommands[C] {
  if (cmd === "health") {
    if (!isHealth(result)) {
      throw new Error("host returned malformed health result");
    }
    return result;
  }
  throw new Error(`unsupported host command: ${String(cmd)}`);
}

function parseHostResponse(line: string, expectedId: number): HostResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new Error("host returned malformed JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new Error("host response must be a JSON object");
  }
  if (typeof parsed.id !== "number" || !Number.isSafeInteger(parsed.id) || parsed.id !== expectedId) {
    throw new Error("host response id mismatch");
  }
  if (typeof parsed.ok !== "boolean") {
    throw new Error("host response missing boolean ok field");
  }
  if (parsed.ok) {
    if (!("result" in parsed) || parsed.result === undefined) {
      throw new Error("host response missing result");
    }
    return { id: parsed.id, ok: true, result: parsed.result };
  }
  if (!isPlainObject(parsed.error) || typeof parsed.error.code !== "string" || typeof parsed.error.message !== "string") {
    throw new Error("host error response malformed");
  }
  return { id: parsed.id, ok: false, error: { code: parsed.error.code, message: parsed.error.message } };
}

export type RequestSocketOptions<TResult> = {
  readonly params?: Record<string, unknown>;
  readonly authToken?: string;
  readonly timeoutMs?: number;
  readonly maxFrameBytes?: number;
  readonly validate?: (result: unknown) => TResult;
};

/** One request per connection over newline-delimited JSON on a private Unix socket. */
export function requestSocket<TResult = unknown>(
  socketPath: string,
  cmd: string,
  options: RequestSocketOptions<TResult> = {},
): Promise<TResult> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
  const requestId = 1;
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      socket.destroy();
      reject(error);
    };

    const succeed = (result: TResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      socket.destroy();
      resolve(result);
    };

    // Total whole-frame deadline rather than an idle timer so slow trickle responses cannot stall indefinitely.
    const deadlineTimer = setTimeout(() => fail(new Error(`host did not answer ${cmd} within ${timeoutMs} ms`)), timeoutMs);
    socket.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
    socket.on("connect", () => {
      const payload: HostRequest = {
        id: requestId,
        cmd,
        ...(options.params !== undefined ? { params: options.params } : {}),
        ...(options.authToken !== undefined ? { auth: options.authToken } : {}),
      };
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex < 0) {
        totalBytes += chunk.length;
        if (totalBytes > maxFrameBytes) {
          fail(new Error(`host response exceeded ${maxFrameBytes} bytes`));
          return;
        }
        chunks.push(chunk);
        return;
      }

      const frameSlice = chunk.subarray(0, newlineIndex);
      const frameBytes = totalBytes + frameSlice.length;
      if (frameBytes > maxFrameBytes) {
        fail(new Error(`host response exceeded ${maxFrameBytes} bytes`));
        return;
      }
      chunks.push(frameSlice);
      let raw = Buffer.concat(chunks, frameBytes);
      if (raw.length > 0 && raw[raw.length - 1] === 0x0d) {
        raw = raw.subarray(0, raw.length - 1);
      }

      let response: HostResponse;
      try {
        response = parseHostResponse(raw.toString("utf8"), requestId);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }

      if (response.ok) {
        try {
          const validated = options.validate ? options.validate(response.result) : (response.result as TResult);
          succeed(validated);
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        }
      } else {
        fail(new HostCommandError(response.error.code, response.error.message));
      }
    });
    socket.on("end", () => {
      if (!settled) fail(new Error("host closed connection before responding"));
    });
    socket.on("close", () => {
      if (!settled) fail(new Error("host closed connection before responding"));
    });
  });
}

/** One request per connection over newline-delimited JSON for built-in host commands. */
export function requestHost<C extends HostCommand>(
  socketPath: string,
  cmd: C,
  timeoutMs = 5000,
  maxFrameBytes = MAX_FRAME_BYTES,
): Promise<HostCommands[C]> {
  return requestSocket(socketPath, cmd, {
    timeoutMs,
    maxFrameBytes,
    validate: (result) => validateCommandResult(cmd, result),
  });
}
