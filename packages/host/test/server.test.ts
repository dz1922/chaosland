import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionCoordinator, type HostToMcp } from "../src/mcp-link.js";
import { type Health, type HostResponse, requestHost, requestSocket } from "../src/protocol.js";
import { ensurePrivateDir, startHostServer, startSocketServer, verifyPrivateDir } from "../src/server.js";

const tempDirs: string[] = [];
const servers: Server[] = [];
const openSockets = new Set<Socket>();

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-host-test-"));
  tempDirs.push(dir);
  return dir;
}

const sampleHealth: Health = {
  status: "ok",
  pid: process.pid,
  db: { journalMode: "wal", sqliteVersion: "3.51.3" },
  mcp: "attached",
};

function sendRaw(socketPath: string, payload: string): Promise<{ readonly response: HostResponse; readonly closed: boolean }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let data = "";
    socket.on("error", reject);
    socket.on("connect", () => {
      if (payload.length > 0) socket.write(payload);
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
    });
    socket.on("close", () => {
      const line = data.split("\n")[0] ?? "";
      try {
        resolve({ response: JSON.parse(line) as HostResponse, closed: true });
      } catch (error) {
        reject(error);
      }
    });
  });
}

afterEach(async () => {
  for (const socket of openSockets) {
    socket.destroy();
  }
  openSockets.clear();
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("host socket server and protocol validation", () => {
  it("handles health and rejects malformed JSON, non-object JSON, invalid id, and unknown commands", async () => {
    const dir = createTempDir();
    const socketPath = join(dir, "run", "host.sock");
    const server = await startHostServer(socketPath, { health: () => sampleHealth });
    servers.push(server);

    expect(await requestHost(socketPath, "health")).toEqual(sampleHealth);

    const badJson = await sendRaw(socketPath, "{not-json\n");
    expect(badJson.response).toEqual({ id: -1, ok: false, error: { code: "bad-request", message: "not JSON" } });

    for (const nonObject of ["null\n", "[]\n", "123\n", '"health"\n']) {
      const result = await sendRaw(socketPath, nonObject);
      expect(result.response).toEqual({
        id: -1,
        ok: false,
        error: { code: "bad-request", message: "request must be a JSON object" },
      });
    }

    const badId = await sendRaw(socketPath, `${JSON.stringify({ id: 1.5, cmd: "health" })}\n`);
    expect(badId.response).toEqual({
      id: -1,
      ok: false,
      error: { code: "bad-request", message: "request id must be a finite integer" },
    });

    const sessionOpen = await sendRaw(socketPath, `${JSON.stringify({ id: 7, cmd: "session.open" })}\n`);
    expect(sessionOpen.response).toEqual({
      id: 7,
      ok: false,
      error: { code: "unknown-command", message: "session.open" },
    });

    const unknown = await sendRaw(socketPath, `${JSON.stringify({ id: 8, cmd: "drop-table" })}\n`);
    expect(unknown.response).toEqual({
      id: 8,
      ok: false,
      error: { code: "unknown-command", message: "drop-table" },
    });
  });

  it("enforces frame size limit, read timeout, and closes after one request", async () => {
    const dir = createTempDir();
    const socketPath = join(dir, "run", "host.sock");
    const server = await startHostServer(socketPath, { health: () => sampleHealth }, { maxFrameBytes: 128, readTimeoutMs: 120 });
    servers.push(server);

    const oversized = await sendRaw(socketPath, `${JSON.stringify({ id: 1, cmd: "health", pad: "x".repeat(256) })}\n`);
    expect(oversized.response).toEqual({
      id: -1,
      ok: false,
      error: { code: "frame-too-large", message: "request exceeded 128 bytes" },
    });

    const timedOut = await sendRaw(socketPath, '{"id":1');
    expect(timedOut.response).toEqual({
      id: -1,
      ok: false,
      error: { code: "timeout", message: "request timed out" },
    });

    // Sending two newline-delimited requests on one socket should only produce one response and close.
    const twoRequests = `${JSON.stringify({ id: 1, cmd: "health" })}\n${JSON.stringify({ id: 2, cmd: "health" })}\n`;
    const received = await new Promise<string>((resolve, reject) => {
      const socket = connect(socketPath);
      let output = "";
      socket.on("error", reject);
      socket.on("connect", () => socket.write(twoRequests));
      socket.on("data", (chunk) => {
        output += chunk.toString("utf8");
      });
      socket.on("close", () => resolve(output));
    });
    const lines = received.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ id: 1, ok: true });
  });

  it("rejects cleanly on premature disconnect, invalid server JSON, oversized response, and client timeout", async () => {
    const dir = createTempDir();

    const startMockServer = async (name: string, onConnection: (socket: Socket) => void) => {
      const socketPath = join(dir, name);
      const server = createServer((socket) => {
        openSockets.add(socket);
        socket.on("close", () => openSockets.delete(socket));
        onConnection(socket);
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      servers.push(server);
      return socketPath;
    };

    const eofSocket = await startMockServer("eof.sock", (socket) => {
      socket.once("data", () => {
        socket.write('{"id":1,"ok":true');
        socket.end();
      });
    });
    await expect(requestHost(eofSocket, "health", 1000)).rejects.toThrow(/closed connection before responding/);

    const badJsonSocket = await startMockServer("bad-json.sock", (socket) => {
      socket.once("data", () => socket.end("not-json\n"));
    });
    await expect(requestHost(badJsonSocket, "health", 1000)).rejects.toThrow(/malformed JSON/);

    const badShapeSocket = await startMockServer("bad-shape.sock", (socket) => {
      socket.once("data", () => socket.end('{"id":99,"ok":true,"result":{}}\n'));
    });
    await expect(requestHost(badShapeSocket, "health", 1000)).rejects.toThrow(/id mismatch/);

    const bigResponseSocket = await startMockServer("big.sock", (socket) => {
      socket.once("data", () => socket.end(`${JSON.stringify({ id: 1, ok: true, result: "a".repeat(512) })}\n`));
    });
    await expect(requestHost(bigResponseSocket, "health", 1000, 128)).rejects.toThrow(/exceeded 128 bytes/);

    const silentSocket = await startMockServer("silent.sock", () => {
      // Intentionally never respond.
    });
    await expect(requestHost(silentSocket, "health", 100)).rejects.toThrow(/did not answer health within 100 ms/);

    // Slow trickle data without a newline must hit the client's whole-frame deadline.
    const trickleTimers: ReturnType<typeof setInterval>[] = [];
    const trickleServerSocket = await startMockServer("trickle-server.sock", (socket) => {
      socket.once("data", () => {
        const timer = setInterval(() => {
          if (socket.destroyed) {
            clearInterval(timer);
            return;
          }
          socket.write(" ");
        }, 25);
        trickleTimers.push(timer);
        socket.on("close", () => clearInterval(timer));
      });
    });
    try {
      await expect(requestHost(trickleServerSocket, "health", 120)).rejects.toThrow(/did not answer health within 120 ms/);
    } finally {
      for (const timer of trickleTimers) clearInterval(timer);
    }

    // Malformed Health payloads must be rejected by runtime schema validation.
    const malformedHealthPayloads: unknown[] = [
      null,
      {},
      { status: "degraded", pid: 1, db: { journalMode: "wal", sqliteVersion: "3.51.3" }, mcp: "attached" },
      { status: "ok", pid: 1.5, db: { journalMode: "wal", sqliteVersion: "3.51.3" }, mcp: "attached" },
      { status: "ok", pid: 0, db: { journalMode: "wal", sqliteVersion: "3.51.3" }, mcp: "attached" },
      { status: "ok", pid: 1, db: { journalMode: "", sqliteVersion: "3.51.3" }, mcp: "attached" },
      { status: "ok", pid: 1, db: { journalMode: "wal", sqliteVersion: "" }, mcp: "attached" },
      { status: "ok", pid: 1, db: { journalMode: "wal", sqliteVersion: "3.51.3" }, mcp: "unknown" },
    ];
    for (const [index, badResult] of malformedHealthPayloads.entries()) {
      const badHealthSocket = await startMockServer(`bad-health-${index}.sock`, (socket) => {
        socket.once("data", () => socket.end(`${JSON.stringify({ id: 1, ok: true, result: badResult })}\n`));
      });
      await expect(requestHost(badHealthSocket, "health", 1000)).rejects.toThrow(/malformed health result/);
    }

    // Client must fully destroy its socket after reading the first line rather than leaving a half-open socket.
    let serverWriteFailedAfterClientRead = false;
    const keepOpenSocketPath = join(dir, "keep-open.sock");
    const keepOpenServer = createServer({ allowHalfOpen: true }, (socket) => {
      openSockets.add(socket);
      socket.on("close", () => openSockets.delete(socket));
      socket.on("error", () => {
        serverWriteFailedAfterClientRead = true;
      });
      socket.once("data", () => {
        socket.write(`${JSON.stringify({ id: 1, ok: true, result: sampleHealth })}\n`);
        setTimeout(() => {
          if (socket.destroyed) {
            serverWriteFailedAfterClientRead = true;
            return;
          }
          socket.write("trailing-after-response\n", (error) => {
            if (error) serverWriteFailedAfterClientRead = true;
          });
        }, 40);
      });
    });
    await new Promise<void>((resolve) => keepOpenServer.listen(keepOpenSocketPath, resolve));
    servers.push(keepOpenServer);
    const health = await requestHost(keepOpenSocketPath, "health", 1000);
    expect(health).toEqual(sampleHealth);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(serverWriteFailedAfterClientRead).toBe(true);
  });

  it("enforces whole-frame deadline on the server against slow trickle requests without a newline", async () => {
    const dir = createTempDir();
    const socketPath = join(dir, "run", "host.sock");
    const server = await startHostServer(socketPath, { health: () => sampleHealth }, { readTimeoutMs: 120 });
    servers.push(server);

    const response = await new Promise<HostResponse>((resolve, reject) => {
      const socket = connect(socketPath);
      openSockets.add(socket);
      let data = "";
      let trickle: ReturnType<typeof setInterval> | undefined;
      socket.on("error", reject);
      socket.on("connect", () => {
        socket.write("{");
        trickle = setInterval(() => {
          if (socket.destroyed) {
            clearInterval(trickle);
            return;
          }
          socket.write(" ");
        }, 25);
      });
      socket.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      socket.on("close", () => {
        if (trickle) clearInterval(trickle);
        openSockets.delete(socket);
        try {
          resolve(JSON.parse(data.trim()) as HostResponse);
        } catch (error) {
          reject(error);
        }
      });
    });

    expect(response).toEqual({
      id: -1,
      ok: false,
      error: { code: "timeout", message: "request timed out" },
    });
  });

  it("refuses to unlink a regular file or symlink at socketPath and rejects symlink runtime dirs", async () => {
    const dir = createTempDir();

    const regularFile = join(dir, "not-a-socket");
    writeFileSync(regularFile, "keep-me");
    await expect(startHostServer(regularFile, { health: () => sampleHealth })).rejects.toThrow(/non-socket/);

    const symlinkTarget = join(dir, "target");
    writeFileSync(symlinkTarget, "keep-me");
    const symlinkSocket = join(dir, "link.sock");
    symlinkSync(symlinkTarget, symlinkSocket);
    await expect(startHostServer(symlinkSocket, { health: () => sampleHealth })).rejects.toThrow(/non-socket/);

    const realSubdir = join(dir, "real-dir");
    ensurePrivateDir(realSubdir);
    const symlinkDir = join(dir, "link-dir");
    symlinkSync(realSubdir, symlinkDir);
    expect(() => ensurePrivateDir(symlinkDir)).toThrow(/symlink/);
  });

  it("reclaims pending session on MCP when session.add confirmation times out", async () => {
    const sent: HostToMcp[] = [];
    const coordinator = createSessionCoordinator();
    coordinator.attach("http://127.0.0.1:12345/mcp", {
      postMessage(message) {
        sent.push(message);
      },
    });

    await expect(coordinator.openSession({ timeoutMs: 40 })).rejects.toThrow(/did not confirm the session/);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ type: "session.add" });
    expect(sent[1]).toEqual({ type: "session.remove", sessionId: sent[0]?.sessionId });
  });

  it("propagates main-side session.cancel for both in-flight and recently opened requests", async () => {
    const sent: HostToMcp[] = [];
    const coordinator = createSessionCoordinator();
    coordinator.attach("http://127.0.0.1:12345/mcp", {
      postMessage(message) {
        sent.push(message);
      },
    });

    // Case 1: cancel arrives while openSession is still in-flight; late session.added immediately triggers session.remove.
    const inFlightPromise = coordinator.openSession({ requestId: "req-in-flight", timeoutMs: 5000 });
    expect(sent).toHaveLength(1);
    const inFlightSessionId = sent[0]?.sessionId ?? "";
    coordinator.cancelOpen("req-in-flight");
    coordinator.handleMcpMessage({ type: "session.added", sessionId: inFlightSessionId, expiresAt: Date.now() + 60_000 });
    await expect(inFlightPromise).rejects.toThrow(/cancelled/);
    expect(sent[1]).toEqual({ type: "session.remove", sessionId: inFlightSessionId });

    // Case 2: cancel arrives right after openSession completed; coordinator immediately sends session.remove.
    const completedPromise = coordinator.openSession({ requestId: "req-completed", timeoutMs: 5000 });
    const completedSessionId = sent[2]?.sessionId ?? "";
    coordinator.handleMcpMessage({ type: "session.added", sessionId: completedSessionId, expiresAt: Date.now() + 60_000 });
    const session = await completedPromise;
    expect(session.sessionId).toBe(completedSessionId);
    coordinator.cancelOpen("req-completed");
    expect(sent[3]).toEqual({ type: "session.remove", sessionId: completedSessionId });

    // Case 3: MCP reports session.add_failed; coordinator fails fast.
    const failedPromise = coordinator.openSession({ requestId: "req-failed", timeoutMs: 5000 });
    const failedSessionId = sent[4]?.sessionId ?? "";
    coordinator.handleMcpMessage({
      type: "session.add_failed",
      sessionId: failedSessionId,
      message: "session ttlMs must be a positive finite integer",
    });
    await expect(failedPromise).rejects.toThrow(/positive finite integer/);
  });

  it("enforces per-launch auth token on business commands while keeping health public and unknown commands as unknown-command", async () => {
    const dir = createTempDir();
    const socketPath = join(dir, "run", "auth.sock");
    const token = "a".repeat(64);
    const server = await startHostServer(
      socketPath,
      {
        health: () => sampleHealth,
        "portfolio.overview": () => ({ ok: true }),
      },
      { authToken: token },
    );
    servers.push(server);

    // Public health probe remains accessible without auth token.
    expect(await requestHost(socketPath, "health")).toEqual(sampleHealth);

    // Unknown commands preserve backward-compatible `unknown-command` contract.
    const sessionOpen = await sendRaw(socketPath, `${JSON.stringify({ id: 2, cmd: "session.open" })}\n`);
    expect(sessionOpen.response).toEqual({
      id: 2,
      ok: false,
      error: { code: "unknown-command", message: "session.open" },
    });

    // Missing or wrong token on protected command returns `unauthorized`.
    const missingAuth = await sendRaw(socketPath, `${JSON.stringify({ id: 3, cmd: "portfolio.overview" })}\n`);
    expect(missingAuth.response).toEqual({
      id: 3,
      ok: false,
      error: { code: "unauthorized", message: "未经授权的访问" },
    });

    const wrongAuth = await sendRaw(
      socketPath,
      `${JSON.stringify({ id: 4, cmd: "portfolio.overview", auth: "b".repeat(64) })}\n`,
    );
    expect(wrongAuth.response).toEqual({
      id: 4,
      ok: false,
      error: { code: "unauthorized", message: "未经授权的访问" },
    });

    // Valid token succeeds.
    const authed = await requestSocket<{ ok: boolean }>(socketPath, "portfolio.overview", { authToken: token });
    expect(authed).toEqual({ ok: true });
  });

  it("verify-only mode (read-only callers) never creates the folder or changes its permissions", async () => {
    const base = createTempDir();
    // Missing folder: refused, and nothing is created.
    const missing = join(base, "missing-run");
    await expect(
      startSocketServer(join(missing, "reader.sock"), { health: () => sampleHealth }, { verifyDirOnly: true }),
    ).rejects.toThrow(/missing runtime directory/);
    expect(existsSync(missing)).toBe(false);

    // Existing 0750 folder (group may read, nobody else may write): used as it is, mode untouched.
    const runDir = join(base, "run");
    mkdirSync(runDir);
    chmodSync(runDir, 0o750);
    const before = readdirSync(runDir);
    const server = await startSocketServer(join(runDir, "reader.sock"), { health: () => sampleHealth }, { verifyDirOnly: true });
    servers.push(server);
    expect(statSync(runDir).mode & 0o777).toBe(0o750);
    expect(readdirSync(runDir).filter((f) => !before.includes(f))).toEqual(["reader.sock"]);
    const health = await requestHost(join(runDir, "reader.sock"), "health");
    expect(health.status).toBe("ok");
    expect(statSync(runDir).mode & 0o777).toBe(0o750);

    // A folder others can write to, or a link, is refused without being changed.
    const openDir = join(base, "open-run");
    mkdirSync(openDir);
    chmodSync(openDir, 0o770);
    expect(() => verifyPrivateDir(openDir)).toThrow(/writable by group or others/);
    expect(statSync(openDir).mode & 0o777).toBe(0o770);
    const linked = join(base, "linked-run");
    symlinkSync(runDir, linked);
    expect(() => verifyPrivateDir(linked)).toThrow(/symlink/);

    // The writer mode (default) still prepares and tightens its own folder.
    const hostDir = join(base, "host-run");
    mkdirSync(hostDir);
    chmodSync(hostDir, 0o750);
    servers.push(await startSocketServer(join(hostDir, "host.sock"), { health: () => sampleHealth }));
    expect(statSync(hostDir).mode & 0o777).toBe(0o700);
  });
});
