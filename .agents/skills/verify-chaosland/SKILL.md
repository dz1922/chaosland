---
name: verify-chaosland
description: "Verify the chaosland Electron desktop app end to end — check build and runtime readiness, drive isolated real Electron instances across startup health, window/tray lifecycle, host Unix socket security boundaries, and Electron dual-utilityProcess SQLite runtime proofs, and capture ARIA snapshots, screenshots, and structured evidence. Use when proving chaosland desktop behavior, after editing apps/desktop or packages/host or packages/mcp, or when generating verification evidence."
---

# Verify chaosland

chaosland is a local-only Electron 45 desktop app (`apps/desktop`) backed by two Electron `utilityProcess` workers: `chaosland-host` (`packages/host`, the sole SQLite writer serving a private Unix socket at `<CHAOSLAND_DATA_DIR>/run/host.sock`) and `chaosland-mcp` (`packages/mcp`, a read-only SQLite reader serving loopback HTTP with Bearer tokens). There is no remote server.

Read [the feature map](./features/README.md) before driving a feature.

## Launch

Install dependencies, compile TypeScript project references, and ensure the Electron 45 binary is downloaded once before launching (Electron 45 downloads its binary lazily on first use rather than during `pnpm install`):

```bash
pnpm install --frozen-lockfile && pnpm build && pnpm exec install-electron
```

Verify readiness with `doctor` (`node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor`) before launching.

For an isolated manual verification launch (never sharing your personal `userData` directory), assign `DATA_DIR` on its own line before backgrounding the process so the variable stays in the current shell:

```bash
# macOS (native)
DATA_DIR=$(mktemp -d "${TMPDIR:-/tmp}/chaosland-v-XXXXXX")
CHAOSLAND_DATA_DIR="$DATA_DIR" pnpm exec electron apps/desktop &
APP_PID=$!

# Linux (headless CI / remote host)
# Note: $! captures the xvfb-run wrapper PID, NOT the nested Electron main PID.
DATA_DIR=$(mktemp -d /tmp/chaosland-v-XXXXXX)
CHAOSLAND_DATA_DIR="$DATA_DIR" CHAOSLAND_ELECTRON_NO_SANDBOX=1 \
  xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- \
  pnpm exec electron --no-sandbox apps/desktop &
WRAPPER_PID=$!
```

On headless Linux (Ubuntu/Debian), ensure `xauth` (required by `xvfb-run`) and the desktop runtime libraries matching `.github/workflows/ci.yml` are installed before launching Electron: `xvfb`, `xauth`, `dbus-x11`, `libnss3`, `libgbm1`, `libdrm2`, `libxcomposite1`, `libxdamage1`, `libxfixes3`, `libxrandr2`, `libxkbcommon0`, `libpango-1.0-0`, `libcairo2`, plus the distro-matching GTK/ALSA/ATK/AT-SPI/CUPS libraries (`libgtk-3-0t64` or `libgtk-3-0`, `libasound2t64` or `libasound2`, `libatk-bridge2.0-0t64` or `libatk-bridge2.0-0`, `libatspi2.0-0t64` or `libatspi2.0-0`, `libcups2t64` or `libcups2`).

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
- The Electron 45 binary is already downloaded and executable (strictly read-only — never triggers a network download; if missing, `checks.electron.remediation` prints `pnpm exec install-electron`), and `playwright-core` resolves from `apps/desktop/package.json`.
- On Linux, `xvfb-run`, `dbus-run-session`, and `apps/desktop/test/dbus-session.conf` are present (skipped with `status: "not-required"` on macOS).
- When `--data-dir` is given, `<data-dir>` and `<data-dir>/run` are non-symlink user-owned `0700` directories, `run/host.sock` is a `0600` Unix socket, and `health` returns `status: "ok"`, `db.journalMode === "wal"`, and `mcp === "attached"`.

Exit code `0` means the checkout is ready to drive; exit code `1` prints failing fields (including exact remediation commands) in JSON.

## Drive

Drive mapped user-facing features with `.agents/skills/verify-chaosland/scripts/drive-chaosland.mjs`. Always pass a fresh, non-existent per-run `--out` path (or omit `--out` to let the driver allocate an exclusive `0700` temp directory); reusing an existing directory or passing a symlink fails closed.

### macOS (native)

```bash
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$"

# 1. Cold startup, renderer health display, dual utilityProcesses, and WAL ledger creation
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature startup-health \
  --out "/tmp/chaosland-verify-${RUN_ID}-startup"

# 2. Close-to-hide persistence, single-instance window restore, and clean teardown
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature window-tray-lifecycle \
  --out "/tmp/chaosland-verify-${RUN_ID}-lifecycle"

# 3. Host Unix socket permissions (0700/0600), unauthorized command rejection, and preload API / no Node globals
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature host-socket-boundary \
  --out "/tmp/chaosland-verify-${RUN_ID}-boundary"

# 4. Electron 45 dual-utilityProcess 7-item SQLite runtime probe (pnpm probe:sqlite)
node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature sqlite-runtime \
  --out "/tmp/chaosland-verify-${RUN_ID}-sqlite"
```

### Linux (headless CI / remote host)

```bash
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$"

# 1. Cold startup and health
CHAOSLAND_ELECTRON_NO_SANDBOX=1 xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- \
  node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature startup-health \
  --out "/tmp/chaosland-verify-${RUN_ID}-startup"

# 2. Window close-to-hide and single-instance restore
CHAOSLAND_ELECTRON_NO_SANDBOX=1 xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- \
  node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature window-tray-lifecycle \
  --out "/tmp/chaosland-verify-${RUN_ID}-lifecycle"

# 3. Host Unix socket boundary and preload surface
CHAOSLAND_ELECTRON_NO_SANDBOX=1 xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- \
  node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature host-socket-boundary \
  --out "/tmp/chaosland-verify-${RUN_ID}-boundary"

# 4. Electron 45 dual-utilityProcess SQLite runtime probe (run-sqlite-probe.mjs wraps Electron in xvfb-run -a)
CHAOSLAND_ELECTRON_NO_SANDBOX=1 \
  node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify \
  --feature sqlite-runtime \
  --out "/tmp/chaosland-verify-${RUN_ID}-sqlite"
```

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

Always point `--out` to a **fresh, non-existent** temporary directory **outside** the repository (for example `/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-startup`), or omit `--out` to let `drive-chaosland.mjs` create an exclusive `0700` temp directory automatically. The driver rejects symlink ancestors and unprotected world-writable ancestors owned by another user without the sticky bit (`0o1000`), atomically creates `--out` as `0700`, records its `lstatSync` identity (`dev`, `ino`, `uid`), and re-verifies that identity and `0700` mode before every exclusive (`wx`) write — including PNG screenshots captured in memory via `page.screenshot()` — failing closed if anything changes or already exists. Never commit proof artifacts or real portfolio data into git.

Each `verify` run writes into `--out`:

- `evidence.json`: structured assertions, observed values, PIDs, permissions/protocol replies, artifact sizes, and post-teardown cleanup verification (`dataDirRemoved: true`, `aliveAfterTeardown: []`, `teardownUnknown: []`, `closeError: null`, and for `sqlite-runtime`, `processGroupStatus: "clean"`).
- `*.aria.txt`: ARIA accessibility snapshots captured with `page.ariaSnapshot()` (`startup-health.aria.txt`, `before-close.aria.txt`, `after-restore.aria.txt`, `host-socket-boundary.aria.txt`).
- `*.png`: window screenshots captured in memory via `page.screenshot()` and written exclusively (`wx`, `0600`).
- For `sqlite-runtime`: `sqlite-probe.stdout.txt`, `sqlite-probe.stderr.txt` (exists; may be empty on success), and `sqlite-probe.report.json`.

### Proof standards

- Exercise the real user path without `CHAOSLAND_SMOKE_TEST=1` or internal state setters.
- Capture both the action and the resulting state (for example `before-close.*` and `after-restore.*` in `window-tray-lifecycle`).
- Verify runtime side effects (`chaosland.db`, `run/host.sock`, `0700`/`0600` permissions, live utilityProcess PIDs, and `requestHost` JSON responses) alongside visible UI output.
- If a precondition is unmet, fail and record the reason in the feature's `Gotchas`; never weaken assertions to force a pass.

## Cleanup

`drive-chaosland.mjs` registers the `ElectronApplication` handle and PID identities immediately upon launch and always cleans up in a `finally` block, including on startup failures:

1. Prefers graceful shutdown (`electronApp.close()` with a 10 s timeout) and direct child-process handles (`child.kill()` for the Electron main process and any spawned second-instance child while unreaped).
2. Sends fallback `SIGTERM` then `SIGKILL` signals only to PIDs/PGIDs registered for this run whose captured identity (`lstart`, `command`) or process-group membership was re-verified via async `ps` queries — never uses `pkill`, `killall`, or name-based bulk killing. For `sqlite-runtime`, spawns `pnpm probe:sqlite` in its own detached process group, signals `-child.pid` before the child exits on timeout/teardown, and only reports `processGroupClean: true` when process-group inspection explicitly confirms an empty group (`processGroupStatus: "clean"`).
3. Fails closed (`ok: false`) if `closeError` is non-null, any tracked process remains `alive` or `unknown` (`teardownUnknown` non-empty), or `sqlite-runtime` process-group verification is non-empty or `unknown`.
4. Deletes only the disposable `CHAOSLAND_DATA_DIR` created for that run inside an isolated `try/catch` so any removal error is recorded in `cleanup.dataDirRemoveError` without blocking `evidence.json` creation.
5. Leaves `--out <evidence-dir>` completely intact and records `cleanup.dataDirRemoved`, `cleanup.aliveAfterTeardown`, `cleanup.teardownUnknown`, `cleanup.closeError` (and `cleanup.processGroupStatus` for `sqlite-runtime`) inside `<evidence-dir>/evidence.json`.

Confirm cleanup after a scripted run:

```bash
OUT_DIR="/tmp/chaosland-verify-${RUN_ID}-startup"

# Confirm evidence survived and is non-empty
ls -la "$OUT_DIR"

# Confirm the disposable data directory recorded in evidence.json was removed
DATA_DIR=$(node -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).cleanup.dataDir)' "$OUT_DIR/evidence.json")
test ! -d "$DATA_DIR" && echo "disposable dataDir removed: $DATA_DIR"
```

If you launched Electron manually using the Launch snippet above, confirm the launched processes have exited before deleting `$DATA_DIR`:

```bash
# macOS (native): $APP_PID is the direct pnpm/Electron launch process.
# If you quit via the app/tray menu, wait "$APP_PID" exits 0 (do not mask with || true).
# If you terminate it from the shell, wait for the process to exit before removing $DATA_DIR:
kill -TERM "$APP_PID"
wait "$APP_PID" || true
kill -0 "$APP_PID" 2>/dev/null || rm -rf "$DATA_DIR"

# Linux (headless): $WRAPPER_PID is the xvfb-run wrapper, NOT the nested Electron main PID.
# Stop the wrapper and confirm BOTH the xvfb-run wrapper AND the nested Electron main process
# (and its utility processes) have exited before deleting $DATA_DIR.
# (CHAOSLAND_DATA_DIR is in the process environment, not argv, so inspect the wrapper process
# tree / PGID or verify host.sock is no longer served via `drive-chaosland.mjs doctor`.)
WRAPPER_PGID=$(ps -o pgid= -p "$WRAPPER_PID" | tr -d ' ')
kill -TERM "$WRAPPER_PID"
wait "$WRAPPER_PID" || true
# Confirm neither the xvfb-run wrapper nor any remaining Electron process in that PGID is alive,
# and only remove $DATA_DIR when the PGID query succeeds with no surviving members:
REMAINING=$(ps -eo pid=,pgid= | awk -v pgid="$WRAPPER_PGID" '$2 == pgid { print $1 }') && test -z "$REMAINING" && rm -rf "$DATA_DIR"
```

## Helpers

- [`.agents/skills/verify-chaosland/scripts/drive-chaosland.mjs`](./scripts/drive-chaosland.mjs) — executable ESM Node CLI using the repo's installed `playwright-core`, `electron`, and `@chaosland/host/protocol`:
  - `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor [--data-dir <dir>]`
  - `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature <startup-health|window-tray-lifecycle|host-socket-boundary|sqlite-runtime> [--out <new-evidence-dir>]`
  - Exit code `0` on pass, `1` on failure or invalid arguments.

As chaosland progresses from P0 to P1–P7 (ledger views, connectors, screenshot import, Lynch advisor), run `/maintain-verification-skill` to keep the feature map and helper script aligned with new user-facing flows.
