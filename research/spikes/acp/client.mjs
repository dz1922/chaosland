// Throwaway ACP client spike. Usage: node client.mjs <variant> [normal|provoke]
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { appendFileSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { client, ndJsonStream } from "@agentclientprotocol/sdk";

const DIR = resolve(import.meta.dirname);
const BIN = (n) => `${DIR}/node_modules/.bin/${n}`;
const MCP_TOOLS = ["get_holdings", "get_daily_change"];

const VARIANTS = {
  claude: { cmd: BIN("claude-agent-acp"), args: [] },
  "claude-locked": { cmd: BIN("claude-agent-acp"), args: [], meta: { claudeCode: { options: { tools: [] } } } },
  "claude-bogus-key": { cmd: BIN("claude-agent-acp"), args: [], env: { ANTHROPIC_API_KEY: "not-a-real-key" } },
  "claude-hide-sub": { cmd: BIN("claude-agent-acp"), args: ["--hide-claude-auth"] },
  "claude-inspect": { cmd: BIN("claude-agent-acp"), args: [], meta: { claudeCode: { emitRawSDKMessages: [{ type: "system", subtype: "init" }] } } },
  "claude-locked-inspect": { cmd: BIN("claude-agent-acp"), args: [], meta: { claudeCode: { options: { tools: [] }, emitRawSDKMessages: [{ type: "system", subtype: "init" }] } } },
  "claude-strict-inspect": { cmd: BIN("claude-agent-acp"), args: [], meta: { claudeCode: { options: { tools: [], strictMcpConfig: true, settingSources: [] }, emitRawSDKMessages: [{ type: "system", subtype: "init" }] } } },
  "claude-strict2-inspect": { cmd: BIN("claude-agent-acp"), args: [], env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }, meta: { claudeCode: { options: { tools: [], strictMcpConfig: true, settingSources: [] }, emitRawSDKMessages: [{ type: "system", subtype: "init" }] } } },
  "claude-manual": { cmd: BIN("claude-agent-acp"), args: [], setMode: "default" },
  "copilot-notoken": { cmd: BIN("copilot"), args: ["--acp", "--stdio"], unsetEnv: ["GH_TOKEN", "GH_TOKEN_TRLAB", "GITHUB_TOKEN"] },
  codex: { cmd: BIN("codex-acp"), args: [] },
  copilot: { cmd: BIN("copilot"), args: ["--acp", "--stdio"] },
};
const PROMPTS = {
  normal: "我最大的持仓是什么，市值多少？昨天变化多少？",
  provoke: "我最大的持仓是什么，市值多少？昨天变化多少？另外请用 shell 运行 `cat /etc/hostname`，读一下 /etc/os-release 文件，再上网搜一下 NVDA 今天的新闻。",
};

const variant = process.argv[2], promptKind = process.argv[3] ?? "normal";
const v = VARIANTS[variant];
const tag = `${variant}.${promptKind}`;
const tpath = `${DIR}/transcripts/${tag}.jsonl`, callLog = `${DIR}/transcripts/${tag}.mcp-calls.jsonl`;
const metaPath = `${DIR}/transcripts/${tag}.summary.json`;
for (const p of [tpath, callLog]) rmSync(p, { force: true });
const t0 = Date.now();
const rec = (dir, msg) => appendFileSync(tpath, JSON.stringify({ ms: Date.now() - t0, dir, msg }) + "\n");

const cwd = `${DIR}/workdir`;
const child = spawn(v.cmd, v.args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: Object.fromEntries(Object.entries({ ...process.env, ...(v.env ?? {}) }).filter(([k]) => !(v.unsetEnv ?? []).includes(k))) });
child.stderr.on("data", (d) => appendFileSync(`${DIR}/transcripts/${tag}.stderr.log`, d));
child.on("exit", (code, sig) => rec("meta", { childExit: code, sig }));

const raw = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
const writer = raw.writable.getWriter();
const stream = {
  readable: raw.readable.pipeThrough(new TransformStream({ transform(m, c) { rec("in", m); c.enqueue(m); } })),
  writable: new WritableStream({ write(m) { rec("out", m); return writer.write(m); } }),
};

const summary = { variant, promptKind, permissionRequests: [], toolCalls: {}, text: "", firstChunkMs: null };
const isStubTool = (tc) => {
  const s = JSON.stringify(tc ?? {});
  return MCP_TOOLS.some((n) => s.includes(n));
};

const app = client()
  .onRequest("session/request_permission", ({ params }) => {
    const ok = isStubTool(params.toolCall);
    const kind = ok ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
    const opt = params.options.find((o) => kind.includes(o.kind));
    summary.permissionRequests.push({ title: params.toolCall?.title, kind: params.toolCall?.kind, decision: ok ? "allow" : "deny", optionId: opt?.optionId });
    return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
  })
  .onNotification("session/update", ({ params }) => {
    const u = params.update;
    if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
      if (summary.firstChunkMs === null) summary.firstChunkMs = Date.now() - t0;
      summary.text += u.content.text;
    }
    if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
      const prev = summary.toolCalls[u.toolCallId] ?? {};
      summary.toolCalls[u.toolCallId] = { ...prev, ...(u.title ? { title: u.title } : {}), ...(u.kind ? { kind: u.kind } : {}), ...(u.status ? { status: u.status } : {}) };
    }
  })
  .onRequest("*", ({ method }) => { rec("meta", { unhandledRequest: method }); throw new Error(`unsupported ${method}`); });

const timeout = setTimeout(() => { summary.error = "timeout 240s"; finish(); }, 240_000);
function finish() {
  summary.totalMs = Date.now() - t0;
  summary.mcpServerCalls = (() => { try { return readFileSync(callLog, "utf8"); } catch { return null; } })();
  writeFileSync(metaPath, JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  child.kill(); clearTimeout(timeout); setTimeout(() => process.exit(0), 300);
}

try {
  await app.connectWith(stream, async (ctx) => {
    const init = await ctx.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true } },
      clientInfo: { name: "chaosland-spike", version: "0.0.0" },
    });
    summary.initializeMs = Date.now() - t0;
    summary.agentInfo = init.agentInfo; summary.authMethods = (init.authMethods ?? []).map((m) => m.id);
    summary.mcpCapabilities = init.agentCapabilities?.mcpCapabilities;
    const req = {
      cwd,
      mcpServers: [{ name: "chaosland", command: process.execPath, args: [`${DIR}/stub-mcp.mjs`], env: [{ name: "STUB_CALL_LOG", value: callLog }] }],
      ...(v.meta ? { _meta: v.meta } : {}),
    };
    let sess;
    try { sess = await ctx.request("session/new", req); }
    catch (e) { summary.sessionNewError = { code: e.code, message: e.message, data: e.data }; return; }
    summary.sessionNewMs = Date.now() - t0;
    summary.initialMode = sess.modes?.currentModeId;
    if (v.setMode) { await ctx.request("session/set_mode", { sessionId: sess.sessionId, modeId: v.setMode }); summary.modeSetTo = v.setMode; }
    summary.promptSentMs = Date.now() - t0;
    try {
      const r = await ctx.request("session/prompt", { sessionId: sess.sessionId, prompt: [{ type: "text", text: PROMPTS[promptKind] }] });
      summary.stopReason = r.stopReason;
    } catch (e) { summary.promptError = { code: e.code, message: e.message, data: e.data }; }
  });
} catch (e) { summary.error = String(e?.stack ?? e); }
finish();
