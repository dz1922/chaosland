# Startup and health

Startup and health lets a user open chaosland from a clean state, see the window transition from starting to ready in plain Chinese (`已就绪`), and know that its local ledger host and read-only MCP companion are running in the background.

## Sub-features

- `startup-window` opens the `chaosland` desktop window from an empty data directory with heading `chaosland`.
- `startup-ready-ui` transitions `#health` from `pending` (`正在启动…`) to `data-status="ok"` (`已就绪`) with the live host PID in `data-pid`.
- `startup-workers` starts `chaosland-host` and `chaosland-mcp` as distinct live utility processes.
- `startup-ledger-wal` initializes `chaosland.db` in WAL mode and serves `health` on `run/host.sock` with `mcp: "attached"`.

## How to get to it (user POV)

- Open chaosland from the desktop app launcher or run `pnpm start` in the repository root.
- Launch an isolated instance with a dedicated `CHAOSLAND_DATA_DIR` directory.

## Driving it with drive-chaosland

Preconditions:

- `pnpm install --frozen-lockfile && pnpm build && pnpm exec install-electron` succeeded on the current checkout.
- `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor` exits `0` with `"ok": true`.
- A fresh, non-existent per-run output directory outside the repository is chosen, e.g. `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-startup"` (existing directories or symlinks are rejected).

- **Preflight check.** Verify Node, built `dist/` files, Electron 45 binary, and Playwright before launching. Run `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor`. Exit code `0` and stdout JSON show `"ok": true`.
- **Cold launch and health proof.** Launch chaosland against a fresh disposable `CHAOSLAND_DATA_DIR` without `CHAOSLAND_SMOKE_TEST`, wait for `#health[data-status="ok"]`, verify live `chaosland-host`/`chaosland-mcp` PIDs and WAL health on `run/host.sock`, capture ARIA + screenshot, and clean up.
  - macOS: run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-startup" && node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature startup-health --out "$OUT_DIR"`.
  - Linux (headless): run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-startup" && CHAOSLAND_ELECTRON_NO_SANDBOX=1 xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature startup-health --out "$OUT_DIR"`.
  - Observable result: exit code `0` and stdout JSON show `"ok": true`, `observed.healthText: "已就绪"`, `observed.hostHealth.db.journalMode: "wal"`, `observed.hostHealth.mcp: "attached"`, `cleanup.aliveAfterTeardown: []`, `cleanup.teardownUnknown: []`, `cleanup.closeError: null`, and `cleanup.dataDirRemoved: true`.
- **Confirm surviving proof.** Inspect the output directory after cleanup. Run `ls -la "$OUT_DIR"`. Non-empty `evidence.json`, `startup-health.aria.txt`, and `startup-health.png` exist and show the `chaosland` heading and `已就绪` status.

## Gotchas

- Launching before `pnpm build` leaves `apps/desktop/dist/main.js` or `packages/*/dist/process.js` missing, and Electron 45 downloads its binary lazily (`pnpm exec install-electron`); always run `doctor` first.
- Do not reuse an existing `--out` directory; `drive-chaosland.mjs` creates `--out` atomically as `0700` and fails closed if the path already exists or follows a symlink.
- Do not assert on `#health` before `data-status="ok"` arrives; initial HTML renders `data-status="pending"` (`正在启动…`) until the IPC round-trip to `run/host.sock` finishes.
- On Linux without a desktop display, running without `xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf --` and `CHAOSLAND_ELECTRON_NO_SANDBOX=1` fails during Electron/Tray startup.
- Do not set `CHAOSLAND_SMOKE_TEST=1` for this journey; it is reserved for `pnpm smoke` and is stripped by `drive-chaosland.mjs`.
