#!/usr/bin/env node
// Stand-in for the locked assistant adapter, used only by the P7 regression tests. It speaks just enough ACP
// (initialize / session/new / session/prompt / session/cancel) to drive one turn, and records what it saw in a
// log file: one JSON line per event (`start` with its process number, each request method).
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const scenario = arg("--scenario") ?? "ok";
const logFile = arg("--log");
const reply = arg("--reply") ?? "";
const repliesRaw = arg("--replies");
const replies = repliesRaw ? JSON.parse(repliesRaw) : null;
let promptCount = 0;

const log = (event) => {
  if (logFile) appendFileSync(logFile, `${JSON.stringify(event)}\n`);
};
const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);

if (scenario === "stubborn") {
  // Ignores the polite stop request: only a forced stop ends it.
  process.on("SIGTERM", () => log({ event: "sigterm-ignored" }));
}
// A stuck assistant keeps running on its own (only a stop request or a forced stop ends it).
if (scenario === "hang" || scenario === "stubborn") setInterval(() => {}, 1_000);
log({ event: "start", pid: process.pid });

const SESSION = "stub-session-1";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof msg.method === "string") log({ event: "request", method: msg.method });
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: scenario !== "no-image", embeddedContext: true } },
        authMethods: [],
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    // `--config-options <list>`: the choices this session offers.
    const options = arg("--config-options");
    send({ id: msg.id, result: { sessionId: SESSION, ...(options ? { configOptions: JSON.parse(options) } : {}) } });
    return;
  }
  if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
    log({ event: "choice", method: msg.method, params: msg.params });
    if (arg("--config-options")) send({ id: msg.id, result: { configOptions: JSON.parse(arg("--config-options")) } });
    return;
  }
  if (msg.method === "session/prompt") {
    if (scenario === "hang" || scenario === "stubborn") return; // never answers
    const updateSession = scenario === "foreign-session" ? "someone-else" : SESSION;
    const text = Array.isArray(replies) ? String(replies[Math.min(promptCount, replies.length - 1)] ?? "") : reply;
    promptCount += 1;
    send({
      method: "session/update",
      params: {
        sessionId: updateSession,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
    send({ id: msg.id, result: { stopReason: scenario === "refusal" ? "refusal" : "end_turn" } });
    return;
  }
  if (msg.method === "session/cancel" && msg.id !== undefined) {
    send({ id: msg.id, result: null });
  }
});
rl.on("close", () => {
  if (scenario !== "stubborn") process.exit(0);
});
