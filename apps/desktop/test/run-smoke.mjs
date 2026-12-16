import { spawnSync } from "node:child_process";

const extraArgs = process.argv.slice(2);
const vitestArgs = ["exec", "vitest", "run", "--config", "apps/desktop/vitest.smoke.config.ts", ...extraArgs];

const command = process.platform === "linux" ? "xvfb-run" : "pnpm";
const args = process.platform === "linux" ? ["-a", "dbus-run-session", "--", "pnpm", ...vitestArgs] : vitestArgs;

const result = spawnSync(command, args, { stdio: "inherit" });
if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
