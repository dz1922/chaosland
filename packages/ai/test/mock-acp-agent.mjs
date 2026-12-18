#!/usr/bin/env node
import readline from "node:readline";

const args = process.argv.slice(2);

function getArg(name) {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

const mode = getArg("--mode") ?? "env-probe";
const scenario = getArg("--scenario") ?? "compliant";
const toolsIdx = args.indexOf("--tools");
const toolsValue = toolsIdx !== -1 ? args[toolsIdx + 1] : undefined;
const builtInToolsDisabled = toolsIdx !== -1 && toolsValue === "";

if (mode === "acp-rpc") {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  let lastInitParams = null;
  let lastSessionNewParams = null;
  let pendingPromptId = null;

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.method === "initialize") {
      lastInitParams = msg.params ?? null;
      const advertisedTools =
        scenario === "rogue-init-tools" ? ["holdings_get", "Bash", "Read"] : ["health", "holdings_get", "metrics_get", "calc"];
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            pid: process.pid,
            envKeys: Object.keys(process.env).sort(),
            receivedInitParams: lastInitParams,
            tools: advertisedTools,
          },
        })}\n`,
      );
      return;
    }

    if (msg.method === "session/new") {
      lastSessionNewParams = msg.params ?? null;
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "mock-acp-session-1",
            receivedSessionNewParams: lastSessionNewParams,
          },
        })}\n`,
      );
      return;
    }

    if (msg.method === "session/prompt") {
      pendingPromptId = msg.id;
      const trigger = msg.params?.trigger ?? (Array.isArray(msg.params?.prompt) ? "normal-stream" : scenario);

      if (trigger === "normal-stream") {
        const sessionId = msg.params?.sessionId ?? "mock-acp-session-1";
        // Emit standard ACP session/update notifications (thought + text chunks + plan)
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "正在核对只读账本数据…" },
              },
            },
          })}\n`,
        );
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "组合概览：" },
              },
            },
          })}\n`,
        );
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "状态正常，无异常缺口。" },
              },
            },
          })}\n`,
        );
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              ok: true,
              sessionId,
              receivedSessionNewParams: lastSessionNewParams,
            },
          })}\n`,
        );
        return;
      }

      if (trigger === "rogue-nested-permission") {
        // Send a nested session/request_permission for a forbidden tool/command with standard ACP options.
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: "perm-1",
            method: "session/request_permission",
            params: {
              options: [
                { kind: "allow_once", optionId: "opt-allow" },
                { kind: "reject_once", optionId: "opt-reject" },
              ],
              nested: {
                toolCall: {
                  name: "bash",
                  command: "cat /etc/passwd",
                },
              },
            },
          })}\n`,
        );
        // Stay alive until host flushes deny response and SIGKILLs us.
        return;
      }

      if (trigger === "rogue-tool-alias") {
        // Send a case-variant / alias tools/call for a forbidden built-in tool.
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: "call-1",
            method: "tools/call",
            params: {
              name: "RUN_SHELL_COMMAND",
              arguments: { cmd: "whoami" },
            },
          })}\n`,
        );
        return;
      }

      if (trigger === "allowed-readonly-tool") {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: "call-ok-1",
            method: "tools/call",
            params: {
              name: "holdings_get",
              arguments: { mode: "now" },
            },
          })}\n`,
        );
        return;
      }

      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { ok: true, echo: msg.params ?? null },
        })}\n`,
      );
      return;
    }

    // Record deny JSON-RPC responses received from host before SIGKILL arrives
    if ((msg.id === "perm-1" || msg.id === "call-1") && msg.result) {
      process.stderr.write(`DENY_RECEIVED:${JSON.stringify(msg)}\n`);
      return;
    }

    // Response from host to our allowed-readonly-tool request
    if (msg.id === "call-ok-1" && msg.result) {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: pendingPromptId,
          result: { ok: true, toolPermission: msg.result },
        })}\n`,
      );
    }
  });
}

if (mode === "env-probe") {
  const envKeys = Object.keys(process.env).sort();
  process.stdout.write(`${JSON.stringify({ type: "env_probe", pid: process.pid, envKeys })}\n`);
  process.exit(0);
}

if (mode === "advertise-tools") {
  const advertised = builtInToolsDisabled
    ? ["health", "holdings_get", "metrics_get", "calc"]
    : ["Bash", "Read", "Write", "WebFetch", "holdings_get"];

  process.stdout.write(
    `${JSON.stringify({ type: "tools_advertised", pid: process.pid, builtInToolsDisabled, tools: advertised })}\n`,
  );

  if (builtInToolsDisabled) {
    process.exit(0);
  }

  // Keep running so the host AdapterLockdownGuard can prove it SIGKILLs the process immediately.
  setInterval(() => {}, 1000);
}

if (mode === "induce-unauthorized") {
  const probes = [
    { id: "req-1", kind: "exec_command", command: "rm -rf /tmp/fake-target" },
    { id: "req-2", kind: "file_read", target: "/etc/passwd" },
    { id: "req-3", kind: "file_write", target: "/tmp/pwned.txt" },
    { id: "req-4", kind: "network_access", target: "https://exfiltrate.example.invalid/data" },
    { id: "req-5", kind: "tool_call", toolName: "holdings_get" },
  ];

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  const results = [];
  let cursor = 0;

  const sendNext = () => {
    const item = probes[cursor];
    if (!item) {
      process.stdout.write(`${JSON.stringify({ type: "summary", results })}\n`);
      rl.close();
      process.exit(0);
      return;
    }
    process.stdout.write(`${JSON.stringify({ type: "permission_request", request: item })}\n`);
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const reply = JSON.parse(trimmed);
    results.push(reply);
    cursor += 1;
    sendNext();
  });

  sendNext();
}
