// Stand-in for the user's Copilot program, used only by offline tests. A test copies it next to a `scenario.json` as an
// executable named `copilot`; what it saw goes to `log.jsonl` in the same folder. It speaks just enough of the protocol
// (`--acp`) to answer a login check or to hold one locked conversation. It never uses the network except for the local
// data service the app itself hands over.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const scenario = JSON.parse(fs.readFileSync(path.join(__dirname, "scenario.json"), "utf8"));
const logFile = path.join(__dirname, "log.jsonl");
const log = (event) => fs.appendFileSync(logFile, `${JSON.stringify(event)}\n`);
const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);

log({
  event: "start",
  pid: process.pid,
  args: process.argv.slice(2),
  envKeys: Object.keys(process.env).sort(),
  env: process.env.PATH,
});
const startCount = fs
  .readFileSync(logFile, "utf8")
  .split("\n")
  .filter((l) => l.includes('"event":"start"')).length;

if (!process.argv.includes("--acp")) {
  process.stdout.write(`GitHub Copilot CLI ${scenario.version ?? "1.0.129"}.\n`);
  process.exit(0);
}

const SESSION = "fake-session-1";
let mcp = null;
let promptIndex = 0;
const update = (value) => send({ method: "session/update", params: { sessionId: SESSION, update: value } });

async function ledgerTotal() {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of mcp.headers) headers[h.name] = h.value;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "holdings_get", arguments: {} } });
  const answer = await (await fetch(mcp.url, { method: "POST", headers, body })).json();
  return JSON.parse(answer.result.content[0].text).total.usd;
}

async function runPrompt(msg) {
  log({ event: "prompt", text: msg.params.prompt.map((b) => b.text ?? `<${b.type}>`).join("\n") });
  if (startCount <= (scenario.policyBlockedRuns ?? 0)) {
    const text = "Warning: 1 MCP server was blocked by policy: 'chaosland-readonly'";
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return; // keeps thinking; the app has to stop it
  }
  const turn = scenario.turns?.[promptIndex] ?? { text: "好的。" };
  promptIndex += 1;
  for (const frame of turn.frames ?? []) send(frame);
  for (const value of turn.updates ?? []) update(value);
  let text = turn.text ?? "";
  if (text.includes("{{TOTAL}}")) {
    update({ sessionUpdate: "tool_call", toolCallId: "call-1", title: "chaosland-readonly-holdings_get", kind: "read" });
    const total = await ledgerTotal();
    update({ sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" });
    text = text.replaceAll("{{TOTAL}}", `${total.value} 美元[fact:${total.factId}]`);
  }
  if (turn.stay) return;
  update({ sessionUpdate: "agent_message_chunk", messageId: `m-${promptIndex}`, content: { type: "text", text } });
  send({ id: msg.id, result: { stopReason: turn.stopReason ?? "end_turn" } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (typeof msg.method !== "string") {
    log({ event: "answer", id: msg.id, result: msg.result });
    return;
  }
  log({ event: "request", method: msg.method });
  if (msg.method === "initialize") {
    const agentInfo = { name: "Copilot", version: scenario.version ?? "1.0.129" };
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo, agentCapabilities: { promptCapabilities: { image: true } } } });
  } else if (msg.method === "session/load") {
    if (scenario.login === "hang") return;
    if (scenario.login === "crash") process.exit(3);
    const error =
      scenario.login === "signed-out"
        ? { code: -32000, message: "Authentication required" }
        : scenario.login === "unknown"
          ? { code: -32603, message: "Internal error" }
          : { code: -32002, message: "Resource not found" };
    send({ id: msg.id, error });
  } else if (msg.method === "session/new") {
    if (scenario.login === "signed-out") {
      send({ id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    mcp = msg.params.mcpServers[0];
    const models = scenario.models ? { models: { availableModels: scenario.models } } : {};
    send({ id: msg.id, result: { sessionId: SESSION, configOptions: scenario.configOptions ?? [], ...models } });
  } else if (msg.method === "session/set_model" || msg.method === "session/set_config_option") {
    // `choices`: "accept", "refuse", or left out (a program that does not know the request and stays silent).
    log({ event: "choice", method: msg.method, params: msg.params });
    if (scenario.choices === "accept") {
      send({ id: msg.id, result: { configOptions: scenario.configOptionsAfter ?? scenario.configOptions ?? [] } });
    } else if (scenario.choices === "refuse") {
      send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
    }
  } else if (msg.method === "session/prompt") {
    void runPrompt(msg);
  }
});
rl.on("close", () => process.exit(0));
