# Window and tray lifecycle

Window and tray lifecycle lets a user close the chaosland window without quitting the app, keeps local background services running in the menu bar, and brings the existing window back to the front if the user opens chaosland again. Automated verification via `drive-chaosland.mjs` proves close-to-hide, background process survival, single-instance relaunch restore, and clean exit; clicking OS-native tray context menu items (`Open chaosland` / `Quit`) is manual macOS verification.

## Sub-features

- `lifecycle-close-hides` (automated) intercepts closing the main window, hiding it instead of destroying it or quitting the app.
- `lifecycle-stays-alive` (automated) keeps the main app, `chaosland-host`, `chaosland-mcp`, and `run/host.sock` healthy while the window is hidden.
- `lifecycle-single-instance-restore` (automated) exits a second launch against the same `CHAOSLAND_DATA_DIR` cleanly (`0`) and restores the existing hidden window instead of starting a duplicate host, followed by clean teardown exit (`aliveAfterTeardown: []`).
- `lifecycle-tray-menu-clicks` (manual macOS verification — not automated by `drive-chaosland.mjs`) restores the hidden window via the native macOS menu bar tray menu item `Open chaosland` and exits via `Quit`.

## How to get to it (user POV)

- Automated paths: click the window close button (or press `Cmd+W`) to hide chaosland while background services stay alive, then relaunch chaosland against the same `CHAOSLAND_DATA_DIR` to restore the hidden window, and close the app cleanly on teardown.
- Manual macOS path (not driven by `drive-chaosland.mjs`): click the menu bar tray icon and choose `Open chaosland` to restore the hidden window, or choose `Quit` to exit completely.

## Driving it with drive-chaosland

Preconditions:

- `pnpm install --frozen-lockfile && pnpm build && pnpm exec install-electron` succeeded on the current checkout.
- `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor` exits `0` with `"ok": true`.
- A fresh, non-existent per-run output directory outside the repository is chosen, e.g. `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-lifecycle"` (existing directories or symlinks are rejected).

- **Preflight check.** Confirm the runtime and build are healthy. Run `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor`. Exit code `0` and stdout JSON show `"ok": true`.
- **Automated close-to-hide, background liveness, single-instance restore, and clean exit.** Launch an isolated instance, capture `before-close.*`, trigger a real `BrowserWindow.close()`, confirm the window is hidden (`visible: false`, `destroyed: false`) while `chaosland-host`/`chaosland-mcp` and `run/host.sock` stay healthy, spawn a second Electron instance with the same `CHAOSLAND_DATA_DIR`, confirm the second process exits with code `0` and restores the original window (`visible: true`, same host PID), capture `after-restore.*`, and exit cleanly.
  - macOS: run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-lifecycle" && node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature window-tray-lifecycle --out "$OUT_DIR"`.
  - Linux (headless): run `OUT_DIR="/tmp/chaosland-verify-$(date +%Y%m%d-%H%M%S)-$$-lifecycle" && CHAOSLAND_ELECTRON_NO_SANDBOX=1 xvfb-run -a dbus-run-session --config-file apps/desktop/test/dbus-session.conf -- node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature window-tray-lifecycle --out "$OUT_DIR"`.
  - Observable result: exit code `0` and stdout JSON show `"ok": true`, `assertions.hiddenOnCloseNotDestroyed: true`, `assertions.processesAliveWhileHidden: true`, `assertions.secondInstanceExitedCleanly: true`, `assertions.windowRestoredVisible: true`, `assertions.sameHostInstancePreserved: true`, `cleanup.aliveAfterTeardown: []`, `cleanup.teardownUnknown: []`, `cleanup.closeError: null`, and `cleanup.dataDirRemoved: true`.
- **Confirm surviving before/after proof.** Inspect the output directory after cleanup. Run `ls -la "$OUT_DIR"`. Non-empty `evidence.json`, `before-close.aria.txt`, `before-close.png`, `after-restore.aria.txt`, and `after-restore.png` remain on disk.
- **Manual macOS check for native tray menu clicks (not automated).** On macOS, launch an isolated instance with `DATA_DIR` assigned in the foreground shell before starting the background process:
  ```bash
  DATA_DIR=$(mktemp -d "${TMPDIR:-/tmp}/chaosland-v-XXXXXX")
  CHAOSLAND_DATA_DIR="$DATA_DIR" pnpm exec electron apps/desktop &
  APP_PID=$!
  ```
  Close the window, manually click the menu bar tray icon and choose `Open chaosland` to confirm restore, then choose `Quit` from the tray menu and verify `$APP_PID` exits cleanly without masking its exit status (`wait "$APP_PID"` must exit `0`; do not use `|| true`), then remove `$DATA_DIR`:
  ```bash
  wait "$APP_PID" && rm -rf "$DATA_DIR"
  ```
  Do not report native tray menu clicks as verified unless this manual macOS check was actually performed.

## Gotchas

- Electron scopes `requestSingleInstanceLock()` to `userData`. The second launch must pass the exact same `CHAOSLAND_DATA_DIR` as the first instance, or it will start an independent app instead of restoring the hidden window.
- Wait for `#health[data-status="ok"]` before closing or launching a second instance; `second-instance` ignores restore requests until initial boot sets `bootReady = true`.
- Clicking the native macOS menu bar tray context menu (`Open chaosland` / `Quit`) is OS-chrome outside Chromium DOM and is **not** automated by `drive-chaosland.mjs`; treat it as manual macOS verification (`pnpm smoke` separately checks native macOS `Tray` icon bounds via internal test hooks, not native menu clicks).
- Always check that the restored window still reports the original `chaosland-host` PID so you prove restoration rather than a restarted process.
- Do not reuse an existing `--out` directory; `drive-chaosland.mjs` fails closed if `--out` already exists or follows a symlink.
