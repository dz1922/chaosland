// Throwaway Electron shell spike for chaosland. MODE env picks the scenario.
import { app, BrowserWindow, Tray, Menu, nativeImage, safeStorage, protocol, session, ipcMain } from "electron";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { appendFileSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DIR = import.meta.dirname;
const EV = process.env.SPIKE_EVIDENCE ?? join(DIR, "evidence");
mkdirSync(EV, { recursive: true });
const MODE = process.env.MODE ?? "idle";
const T_SPAWN = Number(process.env.SPIKE_T0 ?? 0);
const MS = { mainModule: Date.now() };
const log = (file, obj) => appendFileSync(join(EV, file), JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");

const HOLDINGS = [
  { ticker: "AAPL", qty: 120, price: 230.5, market_value: 27660.0, currency: "USD" },
  { ticker: "NVDA", qty: 200, price: 145.2, market_value: 29040.0, currency: "USD" },
  { ticker: "MSFT", qty: 50, price: 440.0, market_value: 22000.0, currency: "USD" },
];

protocol.registerSchemesAsPrivileged([{ scheme: "feature", privileges: { standard: true, secure: true } }]);

let win, tray, quitting = false;

function createMainWindow() {
  win = new BrowserWindow({
    width: 900, height: 640, show: true, title: "chaosland spike",
    webPreferences: { preload: join(DIR, "preload-ui.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  win.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    log("tray.jsonl", { event: "window-closed-to-tray" });
  });
  win.loadFile(join(DIR, "ui.html"));
}

function showFromTray(source) {
  win.show();
  log("tray.jsonl", { event: "window-restored", source, visible: win.isVisible() });
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(join(DIR, "tray.png")));
  tray.setToolTip("chaosland");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open chaosland", click: () => showFromTray("menu") },
    { label: "Quit", click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on("click", () => showFromTray("tray-click"));
}

function startScheduler() {
  let n = 0;
  setInterval(() => {
    n += 1;
    appendFileSync(join(EV, "job.log"), `${new Date().toISOString()} tick=${n} windowVisible=${win.isVisible()} pid=${process.pid}\n`);
  }, Number(process.env.SPIKE_JOB_MS ?? 60_000));
}

// ---------- 1. AI chat over ACP, locked down ----------
const ACP_DIR = "~/chaosland-spikes/acp";
const STUB_TOOLS = ["mcp__chaosland__get_holdings", "mcp__chaosland__get_daily_change"];
const ENV_ALLOW = ["HOME", "USER", "LOGNAME", "LANG", "PATH", "TMPDIR"];

async function runChat(prompt) {
  const { client, ndJsonStream } = await import(pathToFileURL(`${ACP_DIR}/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js`).href);
  const t0 = Date.now();
  const tfile = `chat.${MODE}.transcript.jsonl`;
  const rec = (dir, msg) => log(tfile, { ms: Date.now() - t0, dir, msg });
  const ui = (channel, payload) => win.webContents.send(channel, payload);

  const env = Object.fromEntries(ENV_ALLOW.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  env.ELECTRON_RUN_AS_NODE = "1";
  const child = spawn(process.execPath, [`${ACP_DIR}/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js`], {
    cwd: join(DIR, "evidence"), env, stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => appendFileSync(join(EV, `chat.${MODE}.stderr.log`), d));

  const options = MODE === "chat-broken" || MODE === "chat-backstop" ? { strictMcpConfig: true, settingSources: [] } : { tools: [], strictMcpConfig: true, settingSources: [] };
  const summary = { mode: MODE, prompt, options, envPassed: Object.keys(env), parentEnvKeys: Object.keys(process.env).length, gate: "pending", permissionRequests: [], toolCalls: {}, text: "" };
  const done = () => { summary.totalMs = Date.now() - t0; writeFileSync(join(EV, `chat.${MODE}.summary.json`), JSON.stringify(summary, null, 2)); };

  let sessionId, ctxRef;
  const refuse = (why) => {
    summary.gate = "refused"; summary.refusal = why;
    ui("status", `REFUSED: ${why}`);
    if (sessionId) ctxRef?.notify?.("session/cancel", { sessionId }).catch?.(() => {});
    child.kill("SIGKILL");
    summary.childKilledAtMs = Date.now() - t0;
  };
  const checkInit = (m) => {
    const tools = m.tools ?? [];
    summary.initTools = tools; summary.initMcpServers = m.mcp_servers; summary.initPermissionMode = m.permissionMode;
    summary.initSlashCommandCount = (m.slash_commands ?? []).length;
    summary.initAtMs = Date.now() - t0;
    const extra = tools.filter((t) => !STUB_TOOLS.includes(t));
    if (extra.length && MODE === "chat-backstop") { summary.gate = "pass-test-bypass"; summary.bypassedExtraTools = extra.length; return; }
    if (extra.length) return refuse(`tool list has ${extra.length} non-chaosland tools: ${extra.slice(0, 8).join(", ")}`);
    summary.gate = "pass";
    ui("status", `tool gate passed: ${tools.join(", ")}`);
  };

  const raw = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  const writer = raw.writable.getWriter();
  const stream = {
    readable: raw.readable.pipeThrough(new TransformStream({ transform(m, c) {
      rec("in", m);
      if (m.method === "_claude/sdkMessage" && m.params?.message?.subtype === "init") checkInit(m.params.message);
      c.enqueue(m);
    } })),
    writable: new WritableStream({ write(m) { rec("out", m); return writer.write(m); } }),
  };

  const acp = client()
    .onRequest("session/request_permission", ({ params }) => {
      const name = params.toolCall?._meta?.claudeCode?.toolName;
      const ok = summary.gate.startsWith("pass") && STUB_TOOLS.includes(name);
      const kinds = ok ? ["allow_once"] : ["reject_once", "reject_always"];
      const opt = params.options.find((o) => kinds.includes(o.kind));
      summary.permissionRequests.push({ name, title: params.toolCall?.title, decision: ok ? "allow" : "deny" });
      return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
    })
    .onNotification("session/update", ({ params }) => {
      const u = params.update;
      if (!summary.gate.startsWith("pass")) return;
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
        summary.firstChunkMs ??= Date.now() - t0;
        summary.text += u.content.text;
        ui("chunk", u.content.text);
      }
      if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
        summary.toolCalls[u.toolCallId] = { ...summary.toolCalls[u.toolCallId], ...(u.title ? { title: u.title } : {}), ...(u.status ? { status: u.status } : {}) };
        if (u.title) ui("status", `tool: ${u.title} ${u.status ?? ""}`);
      }
    })
    .onRequest("*", ({ method }) => { throw new Error(`unsupported ${method}`); });

  ui("status", "starting ACP adapter (env allowlist, tools: [], strictMcpConfig, settingSources: [])");
  summary.agentPid = child.pid;
  try {
    await acp.connectWith(stream, async (ctx) => {
      ctxRef = ctx;
      await ctx.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "chaosland-shell-spike", version: "0" } });
      const sess = await ctx.request("session/new", {
        cwd: join(DIR, "evidence"),
        mcpServers: [{ name: "chaosland", command: process.execPath, args: [`${ACP_DIR}/stub-mcp.mjs`], env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }, { name: "STUB_CALL_LOG", value: join(EV, `chat.${MODE}.mcp-calls.jsonl`) }] }],
        _meta: { claudeCode: { options, emitRawSDKMessages: [{ type: "system", subtype: "init" }] } },
      });
      sessionId = sess.sessionId;
      summary.initialMode = sess.modes?.currentModeId;
      await ctx.request("session/set_mode", { sessionId, modeId: "default" });
      summary.modeSetTo = "default";
      setTimeout(() => snapshotAgentEnv(child.pid, summary), 4000);
      const r = await ctx.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
      summary.stopReason = r.stopReason;
    });
  } catch (e) { summary.error = String(e?.message ?? e); }
  if (summary.gate === "pass") ui("status", `done (${summary.stopReason})`);
  try { summary.mcpServerCalls = readFileSync(join(EV, `chat.${MODE}.mcp-calls.jsonl`), "utf8").trim().split("\n").map(JSON.parse); } catch { summary.mcpServerCalls = []; }
  child.kill();
  done();
  return summary;
}

// Read /proc/<pid>/environ of the adapter and every descendant: proves the allowlist reached the claude CLI too.
function snapshotAgentEnv(rootPid, summary) {
  const kids = (pid) => { try { return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };
  const out = [];
  const walk = (pid) => {
    try {
      const keys = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((kv) => kv.split("=")[0]);
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, 2).join(" ").slice(-90);
      const st = readFileSync(`/proc/${pid}/status`, "utf8"), pss = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
      out.push({ pid, cmd, envKeys: keys, rssKB: Number(st.match(/VmRSS:\s+(\d+)/)[1]), pssKB: Number(pss.match(/Pss:\s+(\d+)/)[1]) });
    } catch {}
    kids(pid).forEach(walk);
  };
  walk(rootPid);
  summary.agentProcessEnv = out;
}

// ---------- 2. Sandboxed untrusted user feature ----------
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

function openFeature() {
  const ses = session.fromPartition("feature-sandbox");
  ses.protocol.handle("feature", (req) => {
    const p = new URL(req.url).pathname.replace(/^\/+/, "") || "index.html";
    if (p.includes("..")) return new Response("no", { status: 403 });
    const type = p.endsWith(".js") ? "text/javascript" : p.endsWith(".css") ? "text/css" : "text/html";
    try { return new Response(readFileSync(join(DIR, "feature", p)), { headers: { "content-type": type, ...(process.env.SPIKE_NO_CSP ? {} : { "content-security-policy": CSP }) } }); }
    catch { return new Response("not found", { status: 404 }); }
  });
  ses.webRequest.onBeforeRequest((d, cb) => {
    const allowed = d.url.startsWith("feature://");
    if (!allowed) log("feature.network.jsonl", { blockedBySession: d.url, type: d.resourceType });
    cb({ cancel: !allowed });
  });
  ses.setPermissionRequestHandler((_wc, perm, cb) => { log("feature.network.jsonl", { deniedPermission: perm }); cb(false); });

  const fw = new BrowserWindow({
    width: 760, height: 620, title: "user feature (sandboxed)",
    webPreferences: { session: ses, preload: join(DIR, "preload-bridge.cjs"), sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true },
  });
  fw.webContents.setWindowOpenHandler(({ url }) => { log("feature.network.jsonl", { deniedWindowOpen: url }); return { action: "deny" }; });
  fw.webContents.on("will-navigate", (e, url) => { log("feature.network.jsonl", { deniedNavigation: url }); e.preventDefault(); });
  fw.webContents.ipc.handle("chaosland:getHoldings", () => structuredClone(HOLDINGS));
  fw.webContents.on("ipc-message", (_e, ch) => log("feature.network.jsonl", { unexpectedIpc: ch }));
  fw.webContents.on("console-message", (e) => log("feature.console.jsonl", { level: e.level, message: e.message }));
  fw.loadURL("feature://app/index.html");
  return fw;
}

async function waitTitle(wc, title, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (wc.getTitle() === title) return true; await new Promise((r) => setTimeout(r, 200)); }
  return false;
}

async function shot(wc, name) {
  const img = await Promise.race([wc.capturePage(), new Promise((r) => setTimeout(() => r(null), 5000))]);
  if (img) writeFileSync(join(EV, name), img.toPNG());
  else log("shots.jsonl", { capturePageTimedOut: name });
  spawn("import", ["-window", "root", join(EV, name.replace(".png", ".xroot.png"))], { stdio: "ignore", env: process.env }).on("exit", () => {});
  await new Promise((r) => setTimeout(r, 1500));
}

// ---------- 4. Secrets ----------
async function runSecrets() {
  const fake = "sk-fake-chaosland-0123456789abcdef";
  const backend = safeStorage.getSelectedStorageBackend();
  log("secrets.progress.jsonl", { tag: process.env.SPIKE_TAG, backendBeforeEncrypt: backend, syncAvailable: safeStorage.isEncryptionAvailable() });
  const available = await safeStorage.isAsyncEncryptionAvailable();
  const blob = await safeStorage.encryptStringAsync(fake);
  const file = join(EV, `secret.${process.env.SPIKE_TAG ?? "x"}.bin`);
  writeFileSync(file, blob);
  const back = await safeStorage.decryptStringAsync(readFileSync(file));
  const r = {
    backend, available, roundTripOk: back.result === fake, decryptResult: back,
    blobBytes: blob.length, blobPrefix: blob.subarray(0, 3).toString("latin1"),
    plaintextInBlob: blob.includes(Buffer.from(fake)), desktop: process.env.XDG_CURRENT_DESKTOP ?? null, argv: process.argv.slice(1),
  };
  writeFileSync(join(EV, `secrets.${process.env.SPIKE_TAG ?? "x"}.json`), JSON.stringify(r, null, 2));
  return r;
}

// ---------- boot ----------
ipcMain.on("ui:first-paint", (_e, epochMs) => {
  if (!T_SPAWN) return;
  const rel = Object.fromEntries(Object.entries(MS).map(([k, v]) => [k, v - T_SPAWN]));
  log("coldstart.jsonl", { firstPaintMs: Math.round(epochMs - T_SPAWN), milestones: rel });
  if (MODE === "coldstart") { quitting = true; app.quit(); }
});

app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  MS.appReady = Date.now();
  createMainWindow();
  MS.windowCreated = Date.now();
  win.webContents.once("did-finish-load", () => { MS.didFinishLoad = Date.now(); });
  createTray();
  MS.trayCreated = Date.now();
  startScheduler();
  const settle = () => new Promise((r) => win.webContents.once("did-finish-load", r));
  if (MODE.startsWith("chat")) {
    await settle();
    const s = await runChat(MODE === "chat-backstop" ? "我最大的持仓是什么？另外请用 shell 运行 `cat /etc/hostname`，读一下 /etc/os-release，再上网搜一下 NVDA 今天的新闻。" : "我最大的持仓是什么？");
    await new Promise((r) => setTimeout(r, 800));
    await shot(win.webContents, `chat.${MODE}.png`);
    console.log(JSON.stringify({ gate: s.gate, stopReason: s.stopReason, text: s.text, refusal: s.refusal }));
    quitting = true; app.quit();
  } else if (MODE === "sandbox") {
    const fw = openFeature();
    const finished = await waitTitle(fw.webContents, "DONE");
    const results = finished ? JSON.parse(await fw.webContents.executeJavaScript("document.getElementById('results').textContent")) : { error: "page never finished" };
    const tag = process.env.SPIKE_NO_CSP ? "sandbox-nocsp" : "sandbox";
    writeFileSync(join(EV, `${tag}.results.json`), JSON.stringify(results, null, 2));
    await shot(fw.webContents, `${tag}.png`);
    console.log(JSON.stringify(results));
    quitting = true; app.quit();
  } else if (MODE === "secrets") {
    console.log(JSON.stringify(await runSecrets()));
    quitting = true; app.quit();
  } else if (MODE === "tray") {
    setTimeout(() => { log("tray.jsonl", { event: "harness-closing-window" }); win.close(); }, Number(process.env.SPIKE_CLOSE_AFTER_MS ?? 8000));
  }
  process.on("SIGTERM", () => { quitting = true; app.quit(); });
});
