import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const electronPath = require("electron");
const entryPath = join(import.meta.dirname, "sqlite-probe-main.mjs");
const isLinux = process.platform === "linux";
const noSandbox = isLinux && (process.env.CI || process.env.CHAOSLAND_ELECTRON_NO_SANDBOX === "1");
const electronArgs = noSandbox ? ["--no-sandbox", entryPath] : [entryPath];

const command = isLinux ? "xvfb-run" : electronPath;
const args = isLinux ? ["-a", electronPath, ...electronArgs] : electronArgs;

const result = spawnSync(command, args, { stdio: "inherit" });
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
