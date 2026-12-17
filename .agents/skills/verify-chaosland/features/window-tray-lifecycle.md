# Window and tray lifecycle

Window and tray lifecycle lets a user close the chaosland window without quitting the app, keeps local background services running in the menu bar, and brings the existing window back to the front if the user opens chaosland again.

## Sub-features

- `lifecycle-close-hides` intercepts closing the main window, hiding it instead of destroying it or quitting the app.
- `lifecycle-stays-alive` keeps the main app, `chaosland-host`, `chaosland-mcp`, and `run/host.sock` healthy while the window is hidden.
- `lifecycle-single-instance-restore` exits a second launch against the same `CHAOSLAND_DATA_DIR` cleanly (`0`) and restores the existing hidden window instead of starting a duplicate host.

## How to get to it (user POV)

- Click the window close button (or press `Cmd+W`) to tuck chaosland into the menu bar.
- Open chaosland again (click the app icon or relaunch with the same data directory) or choose `Open chaosland` from the menu bar tray icon to restore the window.
- Choose `Quit` from the menu bar tray menu to exit completely.

## Driving it with drive-chaosland

Preconditions:

- `pnpm install --frozen-lockfile && pnpm build` succeeded on the current checkout.
- `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor` exits `0` with `"ok": true`.
- An output directory outside the repository is chosen, e.g. `/tmp/chaosland-verify/window-tray-lifecycle`.

- **Preflight check.** Confirm the runtime and build are healthy. Run `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs doctor`. Exit code `0` and stdout JSON show `"ok": true`.
- **Close, verify background liveness, and relaunch to restore.** Launch an isolated instance, capture `before-close.*`, trigger a real `BrowserWindow.close()`, confirm the window is hidden (`visible: false`, `destroyed: false`) while `chaosland-host`/`chaosland-mcp` and `run/host.sock` stay healthy, spawn a second Electron instance with the same `CHAOSLAND_DATA_DIR`, confirm the second process exits with code `0` and restores the original window (`visible: true`, same host PID), capture `after-restore.*`, and tear down. Run `node .agents/skills/verify-chaosland/scripts/drive-chaosland.mjs verify --feature window-tray-lifecycle --out /tmp/chaosland-verify/window-tray-lifecycle`. Exit code `0` and stdout JSON show `"ok": true`, `assertions.hiddenOnCloseNotDestroyed: true`, `assertions.processesAliveWhileHidden: true`, `assertions.secondInstanceExitedCleanly: true`, `assertions.windowRestoredVisible: true`, `assertions.sameHostInstancePreserved: true`, and `cleanup.dataDirRemoved: true`.
- **Confirm surviving before/after proof.** Inspect the output directory after cleanup. Run `ls -la /tmp/chaosland-verify/window-tray-lifecycle`. Non-empty `evidence.json`, `before-close.aria.txt`, `before-close.png`, `after-restore.aria.txt`, and `after-restore.png` remain on disk.

## Gotchas

- Electron scopes `requestSingleInstanceLock()` to `userData`. The second launch must pass the exact same `CHAOSLAND_DATA_DIR` as the first instance, or it will start an independent app instead of restoring the hidden window.
- Wait for `#health[data-status="ok"]` before closing or launching a second instance; `second-instance` ignores restore requests until initial boot sets `bootReady = true`.
- Clicking the native macOS menu bar tray icon itself is OS-chrome outside Chromium DOM; `drive-chaosland.mjs` proves the real `BrowserWindow` close-to-hide and `second-instance` restore user entry points without `CHAOSLAND_SMOKE_TEST=1`, while native macOS `Tray` bounds are additionally checked in `pnpm smoke`.
- Always check that the restored window still reports the original `chaosland-host` PID so you prove restoration rather than a restarted process.
