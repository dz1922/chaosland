import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { type HostCommands, type HostResponse, isHostCommand } from "./protocol.js";

export type HostHandlers = { [C in keyof HostCommands]: () => HostCommands[C] | Promise<HostCommands[C]> };

/** Listens on a Unix socket that only this user can open. */
export async function startHostServer(socketPath: string, handlers: HostHandlers): Promise<Server> {
  rmSync(socketPath, { force: true });
  const server = createServer((socket) => serve(socket, handlers));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  chmodSync(socketPath, 0o600);
  return server;
}

function serve(socket: Socket, handlers: HostHandlers): void {
  socket.on("error", () => socket.destroy());
  const lines = createInterface({ input: socket, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on("line", async (line) => {
    const response = await handle(line, handlers);
    if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
  });
}

async function handle(line: string, handlers: HostHandlers): Promise<HostResponse> {
  let request: { id?: unknown; cmd?: unknown };
  try {
    request = JSON.parse(line);
  } catch {
    return { id: -1, ok: false, error: { code: "bad-request", message: "not JSON" } };
  }
  const id = typeof request.id === "number" ? request.id : -1;
  if (!isHostCommand(request.cmd)) {
    return { id, ok: false, error: { code: "unknown-command", message: String(request.cmd) } };
  }
  try {
    return { id, ok: true, result: await handlers[request.cmd]() };
  } catch (error) {
    return { id, ok: false, error: { code: "failed", message: (error as Error).message } };
  }
}
