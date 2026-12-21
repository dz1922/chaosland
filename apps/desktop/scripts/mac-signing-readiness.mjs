// V16-MAC-1 of `pnpm verify:mac`: what the packaged app's signature allows (plain Node, unit-tested on any platform
// with a fake runner).
//
//   not built                                              → PENDING
//   built, `codesign --verify --deep --strict` fails       → FAIL (the whole run fails)
//   built, verified, kind of signature cannot be told      → FAIL
//   built, verified, ad-hoc (local) signature              → PENDING (Developer ID signing and notarization missing)
//   built, verified, another certificate                   → PENDING (Developer ID signing and notarization missing)
//   built, verified, Developer ID, Gatekeeper accepts it   → PASS
//   built, verified, Developer ID, Gatekeeper refuses it   → PENDING (notarization missing)

import { existsSync } from "node:fs";
import { readSigningInfo } from "./mac-update-core.mjs";

/** `run(file, args)` resolves `{ stdout, stderr }` and rejects when the tool fails. */
export async function assessPackagedApp(appPath, { run, exists = existsSync }) {
  if (!exists(appPath)) return { status: "PENDING", kind: null, detail: "packaged app not built yet" };
  try {
    await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--", appPath]);
  } catch {
    return {
      status: "FAIL",
      kind: null,
      detail: "packaged app built, but its signature check FAILED (codesign --verify --deep --strict)",
    };
  }
  const info = await readSigningInfo(run, appPath);
  if (info.kind === "unknown") {
    return { status: "FAIL", kind: "unknown", detail: "packaged app built, but the kind of its signature cannot be told" };
  }
  if (info.kind === "ad-hoc") {
    return {
      status: "PENDING",
      kind: "ad-hoc",
      detail: "packaged app built, local ad-hoc signature verified (Developer ID signing + notarization still needed)",
    };
  }
  if (info.kind === "custom-identity") {
    return {
      status: "PENDING",
      kind: "custom-identity",
      detail:
        "packaged app built, signed with a non-Developer ID certificate and verified (Developer ID signing + notarization still needed)",
    };
  }
  try {
    await run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", appPath]);
    return {
      status: "PASS",
      kind: "developer-id",
      detail: `packaged app built, Developer ID (team ${info.team}) verified, Gatekeeper accepts it (notarized)`,
    };
  } catch {
    return {
      status: "PENDING",
      kind: "developer-id",
      detail: `packaged app built, Developer ID (team ${info.team}) verified, Gatekeeper does not accept it yet (notarization still needed)`,
    };
  }
}
