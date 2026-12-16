import { connect } from "node:net";

export type Health = {
  readonly status: "ok";
  readonly pid: number;
  readonly db: { readonly journalMode: string; readonly sqliteVersion: string };
  readonly mcp: "attached" | "detached";
};

export type McpSession = { readonly sessionId: string; readonly url: string; readonly token: string };

/** Commands on the host socket and what each returns. */
export type HostCommands = { health: Health; "session.open": McpSession };
export type HostCommand = keyof HostCommands;

export type HostRequest = { readonly id: number; readonly cmd: HostCommand };
export type HostError = { readonly code: string; readonly message: string };
export type HostResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | { readonly id: number; readonly ok: false; readonly error: HostError };

export const HOST_COMMANDS: readonly HostCommand[] = ["health", "session.open"];

export function isHostCommand(value: unknown): value is HostCommand {
  return HOST_COMMANDS.includes(value as HostCommand);
}

/** One request per connection over newline-delimited JSON. */
export function requestHost<C extends HostCommand>(
  socketPath: string,
  cmd: C,
  timeoutMs = 5000,
): Promise<HostCommands[C]> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buffer = "";
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(timeoutMs, () => fail(new Error(`host did not answer ${cmd} within ${timeoutMs} ms`)));
    socket.on("error", fail);
    socket.on("connect", () => socket.write(`${JSON.stringify({ id: 1, cmd } satisfies HostRequest)}\n`));
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      socket.end();
      const response = JSON.parse(buffer.slice(0, end)) as HostResponse;
      if (response.ok) resolve(response.result as HostCommands[C]);
      else reject(new Error(`${response.error.code}: ${response.error.message}`));
    });
  });
}
