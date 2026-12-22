// Ensures workspace subpackage node_modules exist inside isolated `100x verify mutate` temp copies
// without ever redirecting `@chaosland/*` imports away from the mutated copy.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";

const cwd = process.cwd();
const rootNm = path.join(cwd, "node_modules");

function ensureWorkspaceLinks() {
  if (!existsSync(rootNm)) return;
  const origRoot = path.dirname(realpathSync(rootNm));
  if (origRoot === cwd) return;

  const pkgNames = readdirSync(path.join(cwd, "packages"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  const workspaces = [
    ...pkgNames.map((n) => path.join("packages", n)),
    ...readdirSync(path.join(cwd, "apps"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join("apps", d.name)),
  ];

  for (const rel of workspaces) {
    const origNm = path.join(origRoot, rel, "node_modules");
    const targetNm = path.join(cwd, rel, "node_modules");
    if (!existsSync(origNm) || existsSync(targetNm)) continue;
    mkdirSync(targetNm, { recursive: true });
    for (const entry of readdirSync(origNm)) {
      if (entry === ".vite-temp") continue;
      if (entry === "@chaosland") {
        const scopeDir = path.join(targetNm, "@chaosland");
        mkdirSync(scopeDir, { recursive: true });
        for (const dep of readdirSync(path.join(origNm, "@chaosland"))) {
          const localPkg = path.join(cwd, "packages", dep);
          if (existsSync(localPkg)) {
            symlinkSync(localPkg, path.join(scopeDir, dep), "dir");
          }
        }
        continue;
      }
      symlinkSync(path.join(origNm, entry), path.join(targetNm, entry));
    }
  }
}

ensureWorkspaceLinks();

const origRoot = existsSync(rootNm) ? path.dirname(realpathSync(rootNm)) : cwd;
if (origRoot !== cwd) {
  const tscBin = path.join(cwd, "node_modules", ".bin", "tsc");
  const buildRes = spawnSync(tscBin, ["-b"], { stdio: "inherit", env: process.env });
  if ((buildRes.status ?? 1) !== 0) process.exit(buildRes.status ?? 1);
}

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error("Usage: node verify/run-workspace.mjs <cmd> [args...]");
  process.exit(2);
}
const res = spawnSync(cmd, args, { stdio: "inherit", env: process.env });
process.exit(res.status ?? 1);
