#!/usr/bin/env node
import readline from "node:readline";

const args = process.argv.slice(2);

function getArg(name) {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

const mode = getArg("--mode") ?? "env-probe";
const toolsIdx = args.indexOf("--tools");
const toolsValue = toolsIdx !== -1 ? args[toolsIdx + 1] : undefined;
const builtInToolsDisabled = toolsIdx !== -1 && toolsValue === "";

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
