---
name: verify-chaosland
description: "Verify the chaosland Electron desktop app end to end — check build and runtime readiness, drive isolated real Electron instances across startup health, window/tray lifecycle, host Unix socket security boundaries, and Electron dual-utilityProcess SQLite runtime proofs, and capture ARIA snapshots, screenshots, and structured evidence. Use when proving chaosland desktop behavior, after editing apps/desktop or packages/host or packages/mcp, or when generating verification evidence."
---

# Verify chaosland

chaosland is a local-only Electron 45 desktop app (`apps/desktop`) backed by two Electron `utilityProcess` workers: `chaosland-host` (`packages/host`, the sole SQLite writer serving a private Unix socket at `<CHAOSLAND_DATA_DIR>/run/host.sock`) and `chaosland-mcp` (`packages/mcp`, a read-only SQLite reader serving loopback HTTP with Bearer tokens). There is no remote server.

Read [the feature map](./features/README.md) before driving a feature.

## Launch

Install dependencies and compile the TypeScript project references once before launching:

```bash
pnpm install --frozen-lockfile && pnpm build
```

For an isolated verification launch (never sharing your personal `userData` directory):

```bash
# macOS (native)
DATA_DIR=$(mktemp -d "${TMPDIR:-/tmp}/chaosland-v-XXXXXX")
CHAOSLAND_DATA_DIR="$DATA_DIR" pnpm exec electron apps/desktop

# Linux (headless CI / remote host)
DATA_DIR=$(mktemp -d /tmp/chaosland-v-XXXXXX)
CHAOSLAND_DATA_DIR="$DATA_DIR" CHAOSLAND_ELECTRON_NO_SANDBOX=1 \
  xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- \
  pnpm exec electron --no-sandbox apps/desktop
```

For normal interactive local launch against the default Electron `userData` path:

```bash
pnpm start
```

### Isolation and readiness

- **Instance isolation:** `apps/desktop/src/main.ts` reads `CHAOSLAND_DATA_DIR` and calls `app.setPath("userData", dataDirOverride)` before `app.requestSingleInstanceLock()`. Two instances with distinct `CHAOSLAND_DATA_DIR` paths run side by side without contending for locks, `chaosland.db`, or `run/host.sock`. Two instances with the **same** `CHAOSLAND_DATA_DIR` trigger Electron's `second-instance` event on the first instance and exit the second process with code `0`.
- **Never set `CHAOSLAND_SMOKE_TEST=1` for user-visible verification:** That flag exposes internal `Symbol.for("chaosland.desktop.tray")` / `Symbol.for("chaosland.desktop.sessions")` hooks on `globalThis` for `apps/desktop/test/smoke.test.ts`. `drive-chaosland.mjs` explicitly strips `CHAOSLAND_SMOKE_TEST` from the child environment so verification always exercises the production path.
- **Usable ready state (from an empty `CHAOSLAND_DATA_DIR`):**
  1. `chaosland-host` creates `CHAOSLAND_DATA_DIR` (`0700`), `run/` (`0700`), `chaosland.db` (WAL mode, `recursive_triggers=ON`, `secure_delete=ON`), and `run/host.sock` (`0600`).
  2. `chaosland-mcp` opens `chaosland.db` read-only (`mode=ro` + `PRAGMA query_only = ON`) and attaches to `chaosland-host` over `MessageChannelMain`.
  3. The primary `BrowserWindow` (`title: "chaosland"`, `apps/desktop/static/index.html`) loads `renderer.js`, invokes `window.chaosland.health()` (`ipcMain.handle("host:health")`), and updates `#health` to `data-status="ok"`, `data-pid="<hostPid>"`, and text `已就绪`.
  4. `requestHost("<CHAOSLAND_DATA_DIR>/run/host.sock", "health")` returns `{ status: "ok", pid, db: { journalMode: "wal", sqliteVersion }, mcp: "attached" }`.

## Doctor

Run the read-only preflight check before driving the app or whenever a run looks off:

```bash
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor
```

To also inspect a live running instance's private directory permissions and Unix socket health (read-only):

```bash
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor --data-dir "<active-data-dir>"
```

`doctor` verifies:

- Node.js version is `>=22.18` (matches `package.json` `engines.node`).
- Built `dist/` artifacts exist and are non-empty: `apps/desktop/dist/main.js`, `apps/desktop/dist/preload.cjs`, `packages/host/dist/process.js`, `packages/host/dist/protocol.js`, and `packages/mcp/dist/process.js`.
- The `electron` binary resolves and is executable, and `playwright-core` resolves from `apps/desktop/package.json`.
- On Linux, `xvfb-run`, `dbus-run-session`, and `apps/desktop/test/dbus-session.conf` are present (skipped with `status: "not-required"` on macOS).
- When `--data-dir` is given, `<data-dir>` and `<data-dir>/run` are non-symlink user-owned `0700` directories, `run/host.sock` is a `0600` Unix socket, and `health` returns `status: "ok"`, `db.journalMode === "wal"`, and `mcp === "attached"`.

Exit code `0` means the checkout is ready to drive; exit code `1` prints failing fields in JSON.

## Drive

Drive mapped user-facing features with `.agents/skills/verify-chaosland/scripts/drive-chaosland.mjs`:

```bash
# 1. Cold startup, renderer health display, dual utilityProcesses, and WAL ledger creation
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature startup-health \
  --out /tmp/chaosland-verify-startup

# 2. Close-to-tray persistence and single-instance window restore
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature window-tray-lifecycle \
  --out /tmp/chaosland-verify-lifecycle

# 3. Host Unix socket permissions (0700/0600), unauthorized command rejection, and preload sandbox
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature host-socket-boundary \
  --out /tmp/chaosland-verify-boundary

# 4. Electron 45 dual-utilityProcess 7-item SQLite runtime probe (pnpm probe:sqlite)
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature sqlite-runtime \
  --out /tmp/chaosland-verify-sqlite
```

On headless Linux without `DISPLAY`, wrap the Electron feature invocations with `xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf --` and set `CHAOSLAND_ELECTRON_NO_SANDBOX=1`.

### Stable repo handles

- Window title: `chaosland` (`apps/desktop/src/main.ts`, `apps/desktop/static/index.html`)
- Heading: role `heading` with accessible name `chaosland`
- Health output: `#health[data-status="ok"]` with visible text `已就绪` and `data-pid="<chaosland-host PID>"` (`apps/desktop/static/renderer.js`)
- Preload bridge: `window.chaosland.health()` -> IPC channel `host:health` (`apps/desktop/src/preload.cts`)
- Host Unix socket: `<CHAOSLAND_DATA_DIR>/run/host.sock` (newline-delimited JSON; allows `health`, rejects `session.open` / `session.close` with `unknown-command` and invalid JSON with `bad-request`)

### Feature map and repo test suites

- [Feature index](./features/README.md) — baseline preconditions, proof contract, and all 4 mapped features:
  - [Startup and health](./features/startup-health.md)
  - [Window and tray lifecycle](./features/window-tray-lifecycle.md)
  - [Host socket boundary](./features/host-socket-boundary.md)
  - [SQLite runtime](./features/sqlite-runtime.md)
- Complementary repository checks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm verify`, and `pnpm smoke`.

## Evidence

Always point `--out` to a temporary directory **outside** the repository (for example `/tmp/chaosland-verify-<timestamp>/<feature>`). Never commit proof artifacts or real portfolio data into git.

Each `verify` run writes into `--out`:

- `evidence.json`: structured assertions, observed values, PIDs, permissions/protocol replies, artifact sizes, and post-teardown cleanup verification (`dataDirRemoved: true`, `aliveAfterTeardown: []`).
- `*.aria.txt`: ARIA accessibility snapshots captured with `page.ariaSnapshot()` (`startup-health.aria.txt`, `before-close.aria.txt`, `after-restore.aria.txt`, `host-socket-boundary.aria.txt`).
- `*.png`: window screenshots captured with `page.screenshot()`.
- For `sqlite-runtime`: `sqlite-probe.stdout.txt`, `sqlite-probe.stderr.txt`, and `sqlite-probe.report.json`.

### Proof standards

- Exercise the real user path without `CHAOSLAND_SMOKE_TEST=1` or internal state setters.
- Capture both the action and the resulting state (for example `before-close.*` and `after-restore.*` in `window-tray-lifecycle`).
- Verify runtime side effects (`chaosland.db`, `run/host.sock`, `0700`/`0600` permissions, live utilityProcess PIDs, and `requestHost` JSON responses) alongside visible UI output.
- If a precondition is unmet, fail and record the reason in the feature's `Gotchas`; never weaken assertions to force a pass.

## Cleanup

`drive-chaosland.mjs` always cleans up in a `finally` block, including on failures:

1. Closes only the `ElectronApplication` it launched (`electronApp.close()` with a 10 s timeout).
2. Checks only the exact PIDs it spawned or discovered for that instance (main Electron PID, its `chaosland-host` and `chaosland-mcp` utilityProcess PIDs, and any second-instance child PID). Sends `SIGTERM` then `SIGKILL` to those exact PIDs only if still alive — **never** uses `pkill`, `killall`, or name-based killing.
3. Deletes only the disposable `CHAOSLAND_DATA_DIR` created for that run (`rmSync(dataDir, { recursive: true, force: true })`).
4. Leaves `--out <evidence-dir>` completely intact and records `cleanup.dataDirRemoved` and `cleanup.aliveAfterTeardown` inside `<evidence-dir>/evidence.json`.

Confirm cleanup after a manual or scripted run:

```bash
# Confirm evidence survived and is non-empty
ls -la /tmp/chaosland-verify-startup

# Confirm the disposable data directory recorded in evidence.json was removed
DATA_DIR=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).cleanup.dataDir)' /tmp/chaosland-verify-startup/evidence.json)
test ! -d "$DATA_DIR" && echo "disposable dataDir removed: $DATA_DIR"
```

If you launched Electron manually with `CHAOSLAND_DATA_DIR="$DATA_DIR"`, terminate only that shell's PID (`kill "$PID"`), then `rm -rf "$DATA_DIR"`.

## Helpers

- [`.agents/skills/verify-chaosland/scripts/drive-chaosland.mjs`](./scripts/drive-chaosland.mjs) — executable ESM Node CLI using the repo's installed `playwright-core`, `electron`, and `@chaosland/host/protocol`:
  - `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor [--data-dir <dir>]`
  - `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature <startup-health|window-tray-lifecycle|host-socket-boundary|sqlite-runtime> --out <evidence-dir>`
  - Exit code `0` on pass, `1` on failure or invalid arguments.

As chaosland progresses from P0 to P1–P7 (ledger views, connectors, screenshot import, Lynch advisor), run `/maintain-verification-skill` to keep the feature map and helper script aligned with new user-facing flows.
