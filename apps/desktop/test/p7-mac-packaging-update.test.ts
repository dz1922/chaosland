// macOS packaging and in-app update (no network). Every case runs on any platform (Linux CI included): system tools
// (`zipinfo`, `ditto`, `plutil`, `codesign`, `ps`, `open`) are replaced by fakes; real files, links and pipes are used.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ApplyError,
  type ApplyPlan,
  type AsyncRunner,
  type AuthorizedPlan,
  acknowledgePlan,
  atomicReplaceApp,
  authorizePlan,
  PLAN_VERSION,
  readyPathOf,
  restoreBackup,
  runAuthorizedApply,
  type SyncRunner,
  TXN_ENV,
  validatePlan,
  verifyFinalCopy,
  waitForProcessExit,
} from "../scripts/apply-mac-update.mjs";
import { encodePng, renderIcon } from "../scripts/mac-icon.mjs";
import { assessPackagedApp } from "../scripts/mac-signing-readiness.mjs";
import {
  acquireLock,
  checkSigningUpgrade,
  classifySigning,
  ensurePrivateUpdatesDir,
  identityFromPsResult,
  inspectLock,
  LOCK_FILE,
  type ProcessIdentity,
  readIdentityWith,
  releaseLock,
  type SigningInfo,
  takeOverLock,
} from "../scripts/mac-update-core.mjs";
import {
  checkLinks,
  ensureReleaseDir,
  immutableArchiveName,
  installApp,
  publishRelease,
  SHIPPED_SCRIPTS,
  signingKindFromCodesign,
} from "../scripts/package-mac.mjs";
import { type StoppableChild, stopChild, stopChildrenInOrder } from "../src/child-shutdown.js";
import { type CheckpointDb, closeLedgersCleanly } from "../src/ledger-shutdown.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";
import {
  APPLY_UPDATE_SWITCH,
  assertSafeAppTree,
  assertSafeArchiveEntries,
  assertSafeStagingTree,
  checkUpdateTarget,
  compareSemver,
  copyArchiveNoFollow,
  isNewerVersion,
  isSafeArchiveName,
  MAX_ARCHIVE_BYTES,
  MAX_UNPACKED_BYTES,
  type ProcessRunner,
  parseSemver,
  parseUpdateIpcArgs,
  parseUpdateManifest,
  parseZipListing,
  pickRelaunchEnv,
  readRegularFileNoFollow,
  readUpdateManifest,
  resolveRunningAppBundle,
  resolveUpdateDir,
  UPDATE_BUNDLE_ID,
  UPDATE_IPC_CHANNELS,
  UPDATE_PLAN_VERSION,
  UPDATE_TEXT,
  UPDATE_TXN_ENV,
  type UpdatePlan,
  UpdateRefusedError,
  UpdateService,
  updateErrorLine,
  updateErrorMessage,
} from "../src/update-service.js";

const APP_DIR = join(import.meta.dirname, "..");
const REPO = join(APP_DIR, "..", "..");
const src = (...parts: string[]) => readFileSync(join(APP_DIR, ...parts), "utf8");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "chaosland-update-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const refusal = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof UpdateRefusedError ? error.code : `other:${(error as Error).message}`;
  }
};

const validManifest = (over: Record<string, unknown> = {}) => ({
  version: "1.0.1",
  publishedAt: "2026-12-21T08:00:00.000Z",
  arch: "arm64",
  bundleId: UPDATE_BUNDLE_ID,
  archive: "chaosland-1.0.1-arm64.zip",
  sha256: "a".repeat(64),
  size: 1234,
  signing: "adhoc",
  notes: "chaosland 1.0.1",
  ...over,
});

/** A minimal app folder: Info.plist (as plain JSON text, read by the fake `plutil`) + its program. */
function makeFakeApp(dir: string, version: string, marker = version): void {
  mkdirSync(join(dir, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(dir, "Contents", "Frameworks", "X.framework", "Versions", "A"), { recursive: true });
  rmSync(join(dir, "Contents", "Frameworks", "X.framework", "Versions", "Current"), { force: true });
  symlinkSync("A", join(dir, "Contents", "Frameworks", "X.framework", "Versions", "Current"));
  writeFileSync(
    join(dir, "Contents", "Info.plist"),
    JSON.stringify({
      CFBundleIdentifier: UPDATE_BUNDLE_ID,
      CFBundleShortVersionString: version,
      CFBundleExecutable: "chaosland",
    }),
  );
  writeFileSync(join(dir, "Contents", "MacOS", "chaosland"), `program ${marker}`);
}

describe("versions and downgrade protection", () => {
  it("compares x.y.z numerically and refuses anything else", () => {
    expect(parseSemver("1.0.0")).toEqual([1, 0, 0]);
    expect(compareSemver("1.0.1", "1.0.0")).toBe(1);
    expect(compareSemver("1.10.0", "1.9.9")).toBe(1);
    expect(compareSemver("2.0.0", "10.0.0")).toBe(-1);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    for (const bad of ["1.0", "v1.0.0", "1.0.0-beta", "01.0.0", " 1.0.0", "1.0.0\n", "", "1..0"]) {
      expect(parseSemver(bad)).toBeNull();
      expect(refusal(() => compareSemver(bad, "1.0.0"))).toBe("bad-package");
    }
  });

  it("only a strictly newer version can be installed (same or older is refused)", () => {
    expect(isNewerVersion("1.0.1", "1.0.0")).toBe(true);
    expect(isNewerVersion("1.0.0", "1.0.0")).toBe(false);
    expect(isNewerVersion("0.9.9", "1.0.0")).toBe(false);
  });
});

describe("release description (latest-mac.json)", () => {
  it("accepts exactly the documented fields", () => {
    const m = parseUpdateManifest(validManifest());
    expect(m.version).toBe("1.0.1");
    expect(m.archive).toBe("chaosland-1.0.1-arm64.zip");
    expect(parseUpdateManifest(validManifest({ publishedAt: undefined, signing: undefined, notes: undefined })).notes).toBeNull();
  });

  it("refuses wrong fields, folder names and path tricks", () => {
    const bad: Record<string, unknown>[] = [
      { version: "1.0" },
      { version: "v1.0.1" },
      { version: 101 },
      { arch: "x64" },
      { bundleId: "com.example.other" },
      { archive: "../chaosland-1.0.1-arm64.zip" },
      { archive: "sub/chaosland.zip" },
      { archive: "/tmp/chaosland.zip" },
      { archive: "chaosland..zip" },
      { archive: ".hidden.zip" },
      { archive: "chaosland.dmg" },
      { archive: "chaos land.zip" },
      { sha256: "A".repeat(64) },
      { sha256: "a".repeat(63) },
      { size: 0 },
      { size: -1 },
      { size: 1.5 },
      { size: "1234" },
      { signing: "other" },
      { publishedAt: "not a date" },
      { extra: true },
    ];
    for (const over of bad) expect(refusal(() => parseUpdateManifest(validManifest(over)))).toBe("bad-package");
    expect(refusal(() => parseUpdateManifest([]))).toBe("bad-package");
    expect(refusal(() => parseUpdateManifest(null))).toBe("bad-package");
    const missing = validManifest();
    delete (missing as Record<string, unknown>).sha256;
    expect(refusal(() => parseUpdateManifest(missing))).toBe("bad-package");
    expect(isSafeArchiveName("chaosland-1.0.1-arm64.zip")).toBe(true);
    expect(isSafeArchiveName("-x.zip")).toBe(false);
  });

  it("reads the description only as a plain file (missing → none; link, pipe, folder, oversize → refused)", () => {
    expect(readUpdateManifest(root)).toBeNull();
    const real = join(root, "real.json");
    writeFileSync(real, JSON.stringify(validManifest()));
    symlinkSync(real, join(root, "latest-mac.json"));
    expect(refusal(() => readUpdateManifest(root))).toBe("bad-package");
    rmSync(join(root, "latest-mac.json"));
    execFileSync("mkfifo", [join(root, "latest-mac.json")]);
    expect(refusal(() => readUpdateManifest(root))).toBe("bad-package");
    rmSync(join(root, "latest-mac.json"));
    mkdirSync(join(root, "latest-mac.json"));
    expect(refusal(() => readUpdateManifest(root))).toBe("bad-package");
    rmSync(join(root, "latest-mac.json"), { recursive: true });
    writeFileSync(join(root, "latest-mac.json"), "x".repeat(20 * 1024));
    expect(refusal(() => readUpdateManifest(root))).toBe("bad-package");
    writeFileSync(join(root, "latest-mac.json"), "{not json");
    expect(refusal(() => readUpdateManifest(root))).toBe("bad-package");
    writeFileSync(join(root, "latest-mac.json"), JSON.stringify(validManifest()));
    expect(readUpdateManifest(root)?.version).toBe("1.0.1");
    expect(readRegularFileNoFollow(join(root, "none"), 10)).toBeNull();
  });
});

describe("package copy and fingerprint", () => {
  it("copies through one handle and computes the real fingerprint", () => {
    const pkg = join(root, "p.zip");
    writeFileSync(pkg, "package bytes");
    const out = copyArchiveNoFollow(pkg, join(root, "copy.zip"));
    expect(out).toEqual({ sha256: sha("package bytes"), size: 13 });
    expect(readFileSync(join(root, "copy.zip"), "utf8")).toBe("package bytes");
    expect(statSync(join(root, "copy.zip")).mode & 0o777).toBe(0o600);
    // never overwrites an existing file
    expect(() => copyArchiveNoFollow(pkg, join(root, "copy.zip"))).toThrow();
  });

  it("refuses a link, a pipe, an empty file and an oversize file", () => {
    const pkg = join(root, "p.zip");
    writeFileSync(pkg, "abc");
    symlinkSync(pkg, join(root, "link.zip"));
    expect(refusal(() => copyArchiveNoFollow(join(root, "link.zip"), join(root, "o1")))).toBe("bad-package");
    execFileSync("mkfifo", [join(root, "fifo.zip")]);
    expect(refusal(() => copyArchiveNoFollow(join(root, "fifo.zip"), join(root, "o2")))).toBe("bad-package");
    writeFileSync(join(root, "empty.zip"), "");
    expect(refusal(() => copyArchiveNoFollow(join(root, "empty.zip"), join(root, "o3")))).toBe("bad-package");
    expect(refusal(() => copyArchiveNoFollow(pkg, join(root, "o4"), 2))).toBe("bad-package");
    expect(existsSync(join(root, "o1"))).toBe(false);
    expect(existsSync(join(root, "o2"))).toBe(false);
  });

  it("refuses entry names outside chaosland.app (absolute, .., backslash, other top folder)", () => {
    expect(() => assertSafeArchiveEntries(["chaosland.app/", "chaosland.app/Contents/Info.plist"])).not.toThrow();
    expect(() => assertSafeArchiveEntries(["chaosland.app/x", "__MACOSX/chaosland.app/._x"])).not.toThrow();
    for (const bad of [
      [],
      ["/etc/passwd"],
      ["chaosland.app/../../evil"],
      ["../evil"],
      ["chaosland.app/./x"],
      ["chaosland.app\\..\\x"],
      ["other.app/Contents/x"],
      ["chaosland.app/x", "evil.txt"],
      ["__MACOSX/evil"],
      ["chaosland.app/a\nb"],
    ]) {
      expect(refusal(() => assertSafeArchiveEntries(bad))).toBe("bad-package");
    }
  });

  it("refuses an unpacked app with an outside link, an absolute link or a pipe", () => {
    const app = join(root, "chaosland.app");
    makeFakeApp(app, "1.0.1");
    expect(() => assertSafeAppTree(app)).not.toThrow();
    symlinkSync("../../../../outside", join(app, "Contents", "escape"));
    expect(refusal(() => assertSafeAppTree(app))).toBe("bad-package");
    rmSync(join(app, "Contents", "escape"));
    symlinkSync("/etc", join(app, "Contents", "abs"));
    expect(refusal(() => assertSafeAppTree(app))).toBe("bad-package");
    rmSync(join(app, "Contents", "abs"));
    execFileSync("mkfifo", [join(app, "Contents", "pipe")]);
    expect(refusal(() => assertSafeAppTree(app))).toBe("bad-package");
    rmSync(join(app, "Contents", "pipe"));
    symlinkSync(app, join(root, "linked.app"));
    expect(refusal(() => assertSafeAppTree(join(root, "linked.app")))).toBe("bad-package");
  });
});

describe("the running app", () => {
  it("finds the app folder only for a real installed main program", () => {
    expect(resolveRunningAppBundle("/Applications/chaosland.app/Contents/MacOS/chaosland")).toBe("/Applications/chaosland.app");
    expect(resolveRunningAppBundle("/Users/a/Apps/chaosland.app/Contents/MacOS/chaosland")).toBe("/Users/a/Apps/chaosland.app");
    for (const bad of [
      "/repo/node_modules/electron/dist/Electron",
      "/usr/local/bin/node",
      "relative/chaosland.app/Contents/MacOS/chaosland",
      "/A/chaosland.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper",
      "/A/../chaosland.app/Contents/MacOS/chaosland",
      "/A//chaosland.app/Contents/MacOS/chaosland",
      "/.app/Contents/MacOS/x",
      "",
    ]) {
      expect(resolveRunningAppBundle(bad)).toBeNull();
    }
  });

  it("only a writable installed app can replace itself", () => {
    const apps = join(root, "Applications");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    const execPath = join(apps, "chaosland.app", "Contents", "MacOS", "chaosland");
    const base = { platform: "darwin" as const, isPackaged: true, execPath };
    expect(checkUpdateTarget(base).appPath).toBe(join(apps, "chaosland.app"));
    expect(refusal(() => checkUpdateTarget({ ...base, platform: "linux" }))).toBe("not-mac");
    expect(refusal(() => checkUpdateTarget({ ...base, isPackaged: false }))).toBe("not-packaged");
    expect(refusal(() => checkUpdateTarget({ ...base, execPath: "/repo/node_modules/electron/dist/Electron" }))).toBe(
      "not-packaged",
    );
    expect(refusal(() => checkUpdateTarget({ ...base, canWrite: () => false }))).toBe("not-writable");
    expect(
      refusal(() =>
        checkUpdateTarget({
          ...base,
          execPath: "/private/var/folders/x/AppTranslocation/Y/d/chaosland.app/Contents/MacOS/chaosland",
        }),
      ),
    ).toBe("translocated");
  });

  it("the release folder defaults to <data>/releases; an isolated test folder must be absolute", () => {
    expect(resolveUpdateDir("/d", {})).toBe("/d/releases");
    expect(resolveUpdateDir("/d", { CHAOSLAND_UPDATE_DIR: "/t/feed" })).toBe("/t/feed");
    expect(resolveUpdateDir("/d", { CHAOSLAND_UPDATE_DIR: "rel" })).toBe("/d/releases");
  });

  it("only the two isolated-folder values are passed to the relaunched app", () => {
    expect(
      pickRelaunchEnv({ CHAOSLAND_DATA_DIR: "/t/data", CHAOSLAND_UPDATE_DIR: "/t/feed", PATH: "/bin", HOME: "/Users/x" }),
    ).toEqual({ CHAOSLAND_DATA_DIR: "/t/data", CHAOSLAND_UPDATE_DIR: "/t/feed" });
    expect(pickRelaunchEnv({ CHAOSLAND_DATA_DIR: "relative", CHAOSLAND_UPDATE_DIR: "/a\nb" })).toEqual({});
    expect(pickRelaunchEnv({})).toEqual({});
  });
});

describe("update requests from the page", () => {
  it("accept no argument at all; anything else is refused, never coerced", () => {
    for (const channel of UPDATE_IPC_CHANNELS) {
      expect(() => parseUpdateIpcArgs(channel, [])).not.toThrow();
      for (const args of [[undefined], [true], ["/tmp/x.zip"], [{}], [{ path: "/x" }], [1, 2]]) {
        expect(() => parseUpdateIpcArgs(channel, args)).toThrow(UPDATE_TEXT.badRequest);
      }
      expect(() => parseUpdateIpcArgs(channel, "x")).toThrow(UPDATE_TEXT.badRequest);
    }
    expect(() => parseUpdateIpcArgs("update:other", [])).toThrow(UPDATE_TEXT.badRequest);
    expect(() => parseUpdateIpcArgs(1, [])).toThrow(UPDATE_TEXT.badRequest);
  });

  it("main checks the sender and the arguments on every update channel; the page passes arguments through as given", () => {
    const main = src("src", "main.ts");
    for (const channel of UPDATE_IPC_CHANNELS) {
      const at = main.indexOf(`ipcMain.handle("${channel}"`);
      expect(at).toBeGreaterThan(0);
      const body = main.slice(at, at + 600);
      expect(body).toContain("assertTrustedSender(event)");
      expect(body).toContain(`parseUpdateIpcArgs("${channel}", args)`);
    }
    const preload = src("src", "preload.cts");
    for (const channel of UPDATE_IPC_CHANNELS) {
      expect(preload).toContain(`electron.ipcRenderer.invoke("${channel}", ...args)`);
    }
    // The page never hands over a file location: the dialog is shown by main.
    expect(main).toMatch(/update:pick-and-install[\s\S]{0,400}dialog\.showOpenDialog/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Signing (shared rules)
// ---------------------------------------------------------------------------------------------------------------

type SignKind = "adhoc" | "fail" | { devId: string } | { custom: string };

function codesignText(kind: Exclude<SignKind, "fail">): string {
  const head = `Executable=/x/chaosland.app/Contents/MacOS/chaosland\nIdentifier=${UPDATE_BUNDLE_ID}\nFormat=app bundle with Mach-O thin (arm64)\n`;
  if (kind === "adhoc") {
    return `${head}CodeDirectory v=20400 size=494 flags=0x2(adhoc) hashes=9+3 location=embedded\nSignature=adhoc\nInfo.plist entries=25\nTeamIdentifier=not set\n`;
  }
  if ("devId" in kind) {
    return `${head}Authority=Developer ID Application: Example Maker (${kind.devId})\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA\nTeamIdentifier=${kind.devId}\n`;
  }
  return `${head}Authority=${kind.custom}\nTeamIdentifier=not set\n`;
}

describe("signing: kind of signature and no downgrade of the signer", () => {
  it("tells Developer ID, ad-hoc and other certificates apart; anything unclear is unknown", () => {
    expect(classifySigning(codesignText("adhoc"))).toEqual({ kind: "ad-hoc", team: null, authority: null });
    expect(classifySigning(codesignText({ devId: "ABCDE12345" }))).toMatchObject({ kind: "developer-id", team: "ABCDE12345" });
    expect(classifySigning(codesignText({ custom: "My Own Cert" }))).toMatchObject({ kind: "custom-identity", team: null });
    for (const unclear of [
      "",
      "code object is not signed at all",
      // Developer ID leaf whose team does not match the team line
      codesignText({ devId: "ABCDE12345" }).replace("TeamIdentifier=ABCDE12345", "TeamIdentifier=ZZZZZ99999"),
      // Developer ID leaf without a valid team
      codesignText({ devId: "ABCDE12345" }).replace("TeamIdentifier=ABCDE12345", "TeamIdentifier=not set"),
      // Developer ID leaf not chained to Apple
      codesignText({ devId: "ABCDE12345" }).replace("Authority=Apple Root CA\n", ""),
      // ad-hoc that also names an authority
      codesignText("adhoc").replace("Signature=adhoc", "Signature=adhoc\nAuthority=Someone"),
      // two team lines
      `${codesignText("adhoc")}TeamIdentifier=ABCDE12345\n`,
    ]) {
      expect(classifySigning(unclear).kind).toBe("unknown");
    }
    // package-mac labels the release with the kind actually read back
    expect(signingKindFromCodesign(codesignText("adhoc"))).toBe("ad-hoc");
    expect(signingKindFromCodesign(codesignText({ devId: "ABCDE12345" }))).toBe("developer-id");
    expect(signingKindFromCodesign(codesignText({ custom: "Self Made" }))).toBe("custom-identity");
    expect(signingKindFromCodesign("garbage")).toBe("unknown");
  });

  it("Developer ID stays Developer ID of the same team; ad-hoc may stay or improve; unknown is always refused", () => {
    const adhoc = classifySigning(codesignText("adhoc"));
    const dev = classifySigning(codesignText({ devId: "ABCDE12345" }));
    const otherDev = classifySigning(codesignText({ devId: "ZZZZZ99999" }));
    const custom = classifySigning(codesignText({ custom: "Self Made" }));
    const unknown: SigningInfo = { kind: "unknown", team: null, authority: null };
    expect(checkSigningUpgrade(dev, dev)).toEqual({ ok: true });
    expect(checkSigningUpgrade(dev, adhoc)).toEqual({ ok: false, reason: "downgrade" });
    expect(checkSigningUpgrade(dev, otherDev)).toEqual({ ok: false, reason: "team-mismatch" });
    expect(checkSigningUpgrade(dev, custom)).toEqual({ ok: false, reason: "downgrade" });
    expect(checkSigningUpgrade(adhoc, adhoc)).toEqual({ ok: true });
    expect(checkSigningUpgrade(adhoc, dev)).toEqual({ ok: true });
    expect(checkSigningUpgrade(adhoc, custom)).toEqual({ ok: false, reason: "custom-identity" });
    expect(checkSigningUpgrade(adhoc, adhoc, { requireDeveloperId: true })).toEqual({
      ok: false,
      reason: "developer-id-required",
    });
    expect(checkSigningUpgrade(adhoc, dev, { requireDeveloperId: true })).toEqual({ ok: true });
    expect(checkSigningUpgrade(unknown, dev)).toEqual({ ok: false, reason: "current-unknown" });
    expect(checkSigningUpgrade(dev, unknown)).toEqual({ ok: false, reason: "candidate-unknown" });
    expect(checkSigningUpgrade(null, adhoc)).toEqual({ ok: false, reason: "current-unknown" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Package listing before unpacking, and the unpacked files
// ---------------------------------------------------------------------------------------------------------------

type ZipLine = { readonly name: string; readonly type?: string; readonly size?: number; readonly os?: string };

function zipListing(entries: readonly ZipLine[], over: { declared?: number; total?: number; files?: number } = {}): string {
  const lines = entries.map((e) => {
    const type = e.type ?? (e.name.endsWith("/") ? "d" : "-");
    const size = String(e.size ?? 0).padStart(8);
    return `${type}rw-r--r--  2.1 ${e.os ?? "unx"} ${size} bx ${size} defN 26-Dec-21 10:00 ${e.name}`;
  });
  const total = entries.reduce((a, e) => a + (e.size ?? 0), 0);
  return [
    "Archive:  /private/updates/stage-x/package.zip",
    `Zip file size: 1000 bytes, number of entries: ${over.declared ?? entries.length}`,
    ...lines,
    `${over.files ?? entries.length} files, ${over.total ?? total} bytes uncompressed, 500 bytes compressed:  50.0%`,
    "",
  ].join("\n");
}

const APP_LISTING: readonly ZipLine[] = [
  { name: "chaosland.app/" },
  { name: "chaosland.app/Contents/" },
  { name: "chaosland.app/Contents/Info.plist", size: 120 },
  { name: "chaosland.app/Contents/MacOS/" },
  { name: "chaosland.app/Contents/MacOS/chaosland", size: 2000 },
  { name: "chaosland.app/Contents/Frameworks/X.framework/Versions/Current", type: "l", size: 1 },
  { name: "__MACOSX/chaosland.app/._x", size: 10 },
];

describe("package limits before and after unpacking", () => {
  it("limits: package ≤ 1.5 GiB, unpacked ≤ 3 GiB", () => {
    expect(MAX_ARCHIVE_BYTES).toBe(1.5 * 1024 ** 3);
    expect(MAX_UNPACKED_BYTES).toBe(3 * 1024 ** 3);
    expect(refusal(() => parseUpdateManifest(validManifest({ size: MAX_ARCHIVE_BYTES + 1 })))).toBe("bad-package");
    expect(parseUpdateManifest(validManifest({ size: MAX_ARCHIVE_BYTES })).size).toBe(MAX_ARCHIVE_BYTES);
    const pkg = join(root, "p.zip");
    writeFileSync(pkg, "0123456789");
    expect(refusal(() => copyArchiveNoFollow(pkg, join(root, "o"), 9))).toBe("bad-package");
  });

  it("reads the long listing: types, sizes, counts and names are checked before anything is unpacked", () => {
    const ok = parseZipListing(zipListing(APP_LISTING));
    expect(ok.entries).toHaveLength(APP_LISTING.length);
    expect(ok.totalBytes).toBe(2131);
    expect(ok.entries.find((e) => e.name.endsWith("Current"))?.type).toBe("link");
    // a name with spaces is read whole
    expect(
      parseZipListing(zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/A b/c d.txt", size: 3 }])).entries[1]?.name,
    ).toBe("chaosland.app/A b/c d.txt");
    const refused: string[] = [
      // zip bomb: more than 3 GiB once unpacked (in total, or one entry)
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/big", size: MAX_UNPACKED_BYTES + 1 }]),
      zipListing([
        { name: "chaosland.app/" },
        { name: "chaosland.app/a", size: MAX_UNPACKED_BYTES / 2 },
        { name: "chaosland.app/b", size: MAX_UNPACKED_BYTES / 2 + 1 },
      ]),
      // counts / totals that do not add up
      zipListing(APP_LISTING, { declared: 3 }),
      zipListing(APP_LISTING, { total: 5 }),
      zipListing(APP_LISTING, { files: 2 }),
      // device, pipe, socket entries
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/dev", type: "c" }]),
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/fifo", type: "p" }]),
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/sock", type: "s" }]),
      // names: absolute, climbing out, other top folder
      zipListing([{ name: "chaosland.app/" }, { name: "/etc/passwd" }]),
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/../../evil" }]),
      zipListing([{ name: "chaosland.app/" }, { name: "evil.txt" }]),
      // a folder that is not marked as one, a file named like a folder, a non-Unix entry
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/x", type: "d" }]),
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/y/", type: "-" }]),
      zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/z", os: "fat" }]),
      // not a listing at all
      "",
      "Empty zipfile.",
      zipListing(APP_LISTING).replace("Zip file size", "Zip size"),
    ];
    for (const text of refused) expect(refusal(() => parseZipListing(text))).toBe("bad-package");
    expect(refusal(() => parseZipListing(zipListing(APP_LISTING), { maxEntries: 3 }))).toBe("bad-package");
  });

  it("checks every unpacked entry with lstat; links must resolve strictly inside the private folder", () => {
    const stage = join(root, "stage");
    mkdirSync(stage, { mode: 0o700 });
    const app = join(stage, "chaosland.app");
    makeFakeApp(app, "1.0.1");
    // a legitimate framework layout: relative links that stay inside
    const fw = join(app, "Contents", "Frameworks", "X.framework");
    writeFileSync(join(fw, "Versions", "A", "X"), "lib");
    symlinkSync("Versions/Current/X", join(fw, "X"));
    expect(assertSafeStagingTree(stage)).toMatchObject({ bytes: expect.any(Number) });

    const outside = join(root, "outside");
    mkdirSync(join(outside, "deep", "deeper"), { recursive: true });
    const cases: [string, () => void][] = [
      ["absolute link", () => symlinkSync("/etc", join(app, "Contents", "abs"))],
      ["climbing link", () => symlinkSync("../../../outside", join(app, "Contents", "up"))],
      ["dangling link", () => symlinkSync("missing", join(app, "Contents", "dangling"))],
      ["link to the folder itself", () => symlinkSync("..", join(stage, "self"))],
      [
        // lexically inside, but the system resolves `hop` first: `hop/../../..` lands outside the private folder
        "link through a link",
        () => {
          symlinkSync("../../../outside/deep/deeper", join(app, "Contents", "Resources-hop"));
          rmSync(join(app, "Contents", "Resources-hop"));
          mkdirSync(join(app, "Contents", "R"), { recursive: true });
          symlinkSync(join(outside, "deep", "deeper"), join(root, "hop-target"));
          // `hop` → a folder outside (absolute) would already be refused, so build the chain from two relative links:
          symlinkSync("../../../../outside/deep/deeper", join(app, "Contents", "R", "hop"));
        },
      ],
      ["pipe", () => execFileSync("mkfifo", [join(app, "Contents", "pipe")])],
    ];
    for (const [label, make] of cases) {
      make();
      expect([label, refusal(() => assertSafeStagingTree(stage))]).toEqual([label, "bad-package"]);
      for (const n of ["abs", "up", "dangling", "pipe"]) rmSync(join(app, "Contents", n), { force: true, recursive: true });
      rmSync(join(stage, "self"), { force: true });
      rmSync(join(app, "Contents", "R"), { force: true, recursive: true });
      rmSync(join(root, "hop-target"), { force: true });
    }
    // a relative link chain whose lexical form stays inside but whose real target leaves the folder
    mkdirSync(join(app, "Contents", "deep", "er"), { recursive: true });
    symlinkSync("../../../../outside/deep/deeper", join(root, "ignored"), "dir");
    symlinkSync("deep/er", join(app, "Contents", "via"));
    symlinkSync("via/../../..", join(app, "Contents", "chain"));
    expect(refusal(() => assertSafeStagingTree(stage))).toBe("bad-package");
    rmSync(join(app, "Contents", "chain"));
    expect(() => assertSafeStagingTree(stage)).not.toThrow();
    // set-id files and size / count limits
    writeFileSync(join(app, "Contents", "suid"), "x");
    chmodSync(join(app, "Contents", "suid"), 0o4755);
    expect(refusal(() => assertSafeStagingTree(stage))).toBe("bad-package");
    rmSync(join(app, "Contents", "suid"));
    writeFileSync(join(app, "Contents", "big"), "x".repeat(4096));
    expect(refusal(() => assertSafeStagingTree(stage, { maxBytes: 1024 }))).toBe("bad-package");
    expect(refusal(() => assertSafeStagingTree(stage, { maxEntries: 3 }))).toBe("bad-package");
    // the private folder itself may not be a link
    symlinkSync(stage, join(root, "stage-link"));
    expect(refusal(() => assertSafeStagingTree(join(root, "stage-link")))).toBe("bad-package");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Process identity, the lock and the private updates folder (shared rules)
// ---------------------------------------------------------------------------------------------------------------

const OLD_ID = "Mon Dec 21 10:00:00 2026     /Applications/chaosland.app/Contents/MacOS/chaosland";

describe("process identity: a failed lookup is never 'gone'", () => {
  it("only `ps` exiting 1 with no output means gone; errors, timeouts and odd output are unknown", async () => {
    expect(identityFromPsResult({ status: 0, stdout: `${OLD_ID}\n` })).toEqual({ state: "alive", identity: OLD_ID });
    expect(identityFromPsResult({ status: 1, stdout: "" })).toEqual({ state: "gone" });
    expect(identityFromPsResult({ status: null, stdout: "", signal: "SIGTERM" })).toEqual({ state: "unknown" });
    expect(identityFromPsResult({ status: 1, stdout: "", error: new Error("spawn ENOENT") })).toEqual({ state: "unknown" });
    expect(identityFromPsResult({ status: 2, stdout: "" })).toEqual({ state: "unknown" });
    expect(identityFromPsResult({ status: 0, stdout: "" })).toEqual({ state: "unknown" });
    expect(identityFromPsResult({ status: 0, stdout: "a\nb" })).toEqual({ state: "unknown" });
    const failing =
      (exitCode: number | null): AsyncRunner =>
      async () => {
        throw Object.assign(new Error("system tool failed"), { exitCode, stdout: "" });
      };
    expect(await readIdentityWith(failing(1), 42)).toEqual({ state: "gone" });
    expect(await readIdentityWith(failing(null), 42)).toEqual({ state: "unknown" });
    expect(await readIdentityWith(async () => ({ stdout: `${OLD_ID}\n`, stderr: "" }), 42)).toEqual({
      state: "alive",
      identity: OLD_ID,
    });
  });
});

describe("cross-process update lock", () => {
  const alive =
    (map: Record<number, ProcessIdentity>) =>
    async (pid: number): Promise<ProcessIdentity> =>
      map[pid] ?? { state: "gone" };

  it("is created exclusively; a live owner keeps it; a gone owner's lock is taken over; unknown is fail-closed", async () => {
    const lock = join(root, LOCK_FILE);
    const a = { pid: 100, identity: "A" };
    const b = { pid: 200, identity: "B" };
    const readIdentity = alive({ 100: { state: "alive", identity: "A" }, 200: { state: "alive", identity: "B" } });
    expect(await acquireLock(lock, { owner: a, planId: "p1", readIdentity })).toBe("acquired");
    expect(statSync(lock).mode & 0o777).toBe(0o600);
    expect(await acquireLock(lock, { owner: b, readIdentity })).toBe("busy");
    expect((await inspectLock(lock, { readIdentity })).state).toBe("active");
    // the owner's process id now belongs to another program → stale → taken over
    const reused = alive({ 100: { state: "alive", identity: "someone else" }, 200: { state: "alive", identity: "B" } });
    expect((await inspectLock(lock, { readIdentity: reused })).state).toBe("stale");
    expect(await acquireLock(lock, { owner: b, readIdentity: reused })).toBe("acquired");
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({ pid: 200, identity: "B" });
    // cannot tell whether the owner runs → never removed
    const unknown = async (): Promise<ProcessIdentity> => ({ state: "unknown" });
    expect(await acquireLock(lock, { owner: a, readIdentity: unknown })).toBe("busy");
    // only the owner releases it
    expect(releaseLock(lock, a)).toBe(false);
    expect(releaseLock(lock, b)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    // a link in place of the lock is never followed nor removed
    writeFileSync(join(root, "elsewhere"), "x");
    symlinkSync(join(root, "elsewhere"), lock);
    expect(await acquireLock(lock, { owner: a, readIdentity })).toBe("busy");
    expect((await inspectLock(lock, { readIdentity })).state).toBe("active");
    expect(lstatSync(lock).isSymbolicLink()).toBe(true);
  });

  it("is handed over only from its exact holder for the same plan", async () => {
    const lock = join(root, LOCK_FILE);
    const oldApp = { pid: 4242, identity: OLD_ID };
    const helper = { pid: 5555, identity: "helper" };
    await acquireLock(lock, {
      owner: oldApp,
      planId: "plan-1",
      readIdentity: async () => ({ state: "alive", identity: OLD_ID }),
    });
    expect(() => takeOverLock(lock, { from: { pid: 4242, identity: "other" }, to: helper, planId: "plan-1" })).toThrow();
    expect(() => takeOverLock(lock, { from: oldApp, to: helper, planId: "plan-2" })).toThrow();
    takeOverLock(lock, { from: oldApp, to: helper, planId: "plan-1" });
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({ pid: 5555, identity: "helper", planId: "plan-1" });
    expect(releaseLock(lock, oldApp)).toBe(false);
    expect(readdirSync(root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("the updates folder must be a real 0700 folder of this user (a link is refused, a loose mode is tightened)", () => {
    const data = join(root, "data");
    mkdirSync(data);
    const updates = ensurePrivateUpdatesDir(data);
    expect(updates).toBe(join(data, "updates"));
    expect(statSync(updates).mode & 0o777).toBe(0o700);
    chmodSync(updates, 0o755);
    ensurePrivateUpdatesDir(data);
    expect(statSync(updates).mode & 0o777).toBe(0o700);
    rmSync(updates, { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), updates);
    expect(() => ensurePrivateUpdatesDir(data)).toThrow();
    expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
    rmSync(updates);
    // the data folder itself may not be a link, nor another user's
    symlinkSync(data, join(root, "data-link"));
    expect(() => ensurePrivateUpdatesDir(join(root, "data-link"))).toThrow();
    expect(() => ensurePrivateUpdatesDir(data, { uid: (process.getuid?.() ?? 0) + 1 })).toThrow();
    expect(() => ensurePrivateUpdatesDir(data, { create: false })).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The service with fake system tools
// ---------------------------------------------------------------------------------------------------------------

type Calls = { file: string; args: readonly string[] }[];

const toolFailure = (exitCode: number | null) => Object.assign(new Error("system tool failed"), { exitCode, stdout: "" });

function fakeRunner(opts: {
  calls: Calls;
  listing?: string;
  unpackVersion?: string;
  unpack?: (stageDir: string) => void;
  codesignFails?: boolean;
  signing?: Record<string, SignKind>;
  ps?: (pid: number) => string | null | "fail";
}): ProcessRunner {
  return async (file, args) => {
    opts.calls.push({ file, args });
    const last = args[args.length - 1] ?? "";
    if (file === "/usr/bin/zipinfo") return { stdout: opts.listing ?? zipListing(APP_LISTING), stderr: "" };
    if (file === "/usr/bin/ditto") {
      if (opts.unpack) opts.unpack(last);
      else makeFakeApp(join(last, "chaosland.app"), opts.unpackVersion ?? "1.0.1");
      return { stdout: "", stderr: "" };
    }
    if (file === "/usr/bin/plutil") return { stdout: readFileSync(last, "utf8"), stderr: "" };
    if (file === "/usr/bin/codesign") {
      if (args[0] === "-d") {
        const kind = Object.entries(opts.signing ?? {}).find(([k]) => last.includes(k))?.[1] ?? "adhoc";
        if (kind === "fail") throw toolFailure(1);
        return { stdout: "", stderr: codesignText(kind) };
      }
      if (opts.codesignFails) throw toolFailure(1);
      return { stdout: "", stderr: "" };
    }
    if (file === "/bin/ps") {
      const pid = Number(last);
      const out = opts.ps ? opts.ps(pid) : OLD_ID;
      if (out === "fail") throw toolFailure(null);
      if (out === null) throw toolFailure(1);
      return { stdout: `${out}\n`, stderr: "" };
    }
    throw new Error(`unexpected tool ${file}`);
  };
}

/** A fake helper: checks nothing, only writes the acknowledgement the real helper writes after its own checks. */
function ackingHelper(planPath: string): void {
  const id = /plan-([0-9a-f-]{36})\.json$/.exec(planPath)?.[1] ?? "";
  writeFileSync(join(dirname(planPath), `ack-${id}.json`), JSON.stringify({ planId: id, pid: 5555 }), { mode: 0o600 });
}

function setupService(
  opts: {
    manifest?: Record<string, unknown> | null;
    zip?: string;
    run?: Partial<Parameters<typeof fakeRunner>[0]>;
    helper?: "ack" | "silent" | "exits";
    requireDeveloperId?: boolean;
  } = {},
) {
  const apps = join(root, "Applications");
  makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
  const data = join(root, "data");
  const feed = join(root, "feed");
  mkdirSync(data, { recursive: true });
  mkdirSync(feed, { recursive: true });
  writeFileSync(join(data, "chaosland.db"), "ledger bytes");
  const zip = opts.zip ?? "zip bytes";
  writeFileSync(join(feed, "chaosland-1.0.1-arm64.zip"), zip);
  if (opts.manifest !== null) {
    writeFileSync(
      join(feed, "latest-mac.json"),
      JSON.stringify(validManifest({ sha256: sha(zip), size: Buffer.byteLength(zip), ...(opts.manifest ?? {}) })),
    );
  }
  const calls: Calls = [];
  const launched: { program: string; plan: string }[] = [];
  let quits = 0;
  let clock = 0;
  const service = new UpdateService({
    currentVersion: "1.0.0",
    platform: "darwin",
    isPackaged: true,
    execPath: join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"),
    dataDir: data,
    updateDir: feed,
    pid: 4242,
    run: fakeRunner({ calls, ...(opts.run ?? {}) }),
    launchHelper: (program, plan) => {
      launched.push({ program, plan });
      if ((opts.helper ?? "ack") === "ack") ackingHelper(plan);
      return { exited: () => opts.helper === "exits" };
    },
    quit: () => {
      quits += 1;
    },
    relaunchEnv: { CHAOSLAND_DATA_DIR: data, CHAOSLAND_UPDATE_DIR: feed, PATH: "/bin" },
    ackTimeoutMs: 2000,
    sleep: async () => {
      clock += 100;
    },
    now: () => clock,
    ...(opts.requireDeveloperId ? { requireDeveloperId: true } : {}),
  });
  const updates = join(data, "updates");
  return { service, data, feed, apps, updates, calls, launched, quits: () => quits };
}

const stageDirsIn = (data: string) =>
  existsSync(join(data, "updates")) ? readdirSync(join(data, "updates")).filter((n) => n.startsWith("stage-")) : [];

/** Nothing of an update is left: no work folder, no plan, no acknowledgement, no lock. */
const txnFilesIn = (data: string) =>
  existsSync(join(data, "updates"))
    ? readdirSync(join(data, "updates")).filter((n) => /^(stage-|plan-|ack-|ready-)|^\.update\.lock/.test(n))
    : [];

describe("UpdateService", () => {
  it("check: none / older / same version → 已是最新; newer → 发现新版 (reads only this Mac)", () => {
    const none = setupService({ manifest: null });
    expect(none.service.check()).toMatchObject({
      status: "latest",
      label: "已是最新",
      canInstall: true,
      currentVersion: "1.0.0",
    });
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const same = setupService({ manifest: { version: "1.0.0" } });
    expect(same.service.check().status).toBe("latest");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const older = setupService({ manifest: { version: "0.9.0" } });
    expect(older.service.check().status).toBe("latest");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const newer = setupService();
    expect(newer.service.check()).toMatchObject({ status: "available", label: "发现新版 v1.0.1", availableVersion: "1.0.1" });
    expect(newer.calls).toEqual([]);
  });

  it("happy path: checks everything, writes a strict plan, waits for the helper's acknowledgement, then quits", async () => {
    const s = setupService();
    const state = await s.service.installFromFeed();
    expect(state).toMatchObject({ status: "restarting", label: UPDATE_TEXT.restarting });
    expect(s.quits()).toBe(1);
    expect(s.launched).toHaveLength(1);
    const { program, plan: planPath } = s.launched[0] as { program: string; plan: string };
    expect(dirname(planPath)).toBe(s.updates);
    expect(planPath).toMatch(/\/plan-[0-9a-f-]{36}\.json$/);
    const plan = validatePlan(JSON.parse(readFileSync(planPath, "utf8")), planPath);
    expect(plan).toMatchObject({
      v: 2,
      oldPid: 4242,
      oldIdentity: OLD_ID,
      version: "1.0.1",
      targetAppPath: join(s.apps, "chaosland.app"),
      relaunchEnv: { CHAOSLAND_DATA_DIR: s.data, CHAOSLAND_UPDATE_DIR: s.feed },
    });
    expect(UPDATE_PLAN_VERSION).toBe(PLAN_VERSION);
    expect(UPDATE_TXN_ENV).toBe(TXN_ENV);
    const typed: UpdatePlan = plan;
    expect(program).toBe(join(typed.stagedAppPath, "Contents", "MacOS", "chaosland"));
    expect(statSync(s.updates).mode & 0o777).toBe(0o700);
    expect(statSync(plan.stageDir).mode & 0o777).toBe(0o700);
    expect(statSync(planPath).mode & 0o777).toBe(0o600);
    // the private copy of the package is gone once unpacked; only the app remains in the work folder
    expect(readdirSync(plan.stageDir)).toEqual(["chaosland.app"]);
    // the lock is held for this plan (the helper takes it over)
    expect(JSON.parse(readFileSync(join(s.updates, LOCK_FILE), "utf8"))).toMatchObject({ pid: 4242, planId: plan.planId });
    const tools = s.calls.map((c) => `${c.file} ${c.args[0]}`);
    expect(tools).toContain("/usr/bin/zipinfo -l");
    expect(tools).toContain("/usr/bin/ditto -x");
    expect(tools.indexOf("/usr/bin/zipinfo -l")).toBeLessThan(tools.indexOf("/usr/bin/ditto -x"));
    expect(s.calls.find((c) => c.file === "/usr/bin/codesign" && c.args[0] === "--verify")?.args).toEqual([
      "--verify",
      "--deep",
      "--strict",
      "--",
      plan.stagedAppPath,
    ]);
    // user data untouched
    expect(readFileSync(join(s.data, "chaosland.db"), "utf8")).toBe("ledger bytes");
    // a second request while restarting does nothing
    expect((await s.service.installFromFeed()).status).toBe("restarting");
    expect(s.launched).toHaveLength(1);
    expect(APPLY_UPDATE_SWITCH).toBe("--chaosland-apply-update=");
  });

  it("the old version never quits without the helper's acknowledgement (silent helper, helper that exits)", async () => {
    for (const helper of ["silent", "exits"] as const) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const s = setupService({ helper });
      await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "failed", message: UPDATE_TEXT.failed });
      expect(s.launched).toHaveLength(1);
      expect(s.quits()).toBe(0);
      // nothing left behind; the lock is free again and the card is usable
      expect(txnFilesIn(s.data)).toEqual([]);
      expect(s.service.getState().status).not.toBe("restarting");
      expect(s.service.getState().status).not.toBe("busy");
    }
  });

  it("refuses a fingerprint or size mismatch and leaves nothing behind", async () => {
    const s = setupService({ manifest: { sha256: "b".repeat(64) } });
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(txnFilesIn(s.data)).toEqual([]);
    expect(s.launched).toEqual([]);
    expect(s.quits()).toBe(0);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const t = setupService({ manifest: { size: 999 } });
    await expect(t.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(txnFilesIn(t.data)).toEqual([]);
  });

  it("refuses a downgrade, a damaged signature, a bad listing and a weaker or different signer", async () => {
    const dev = { devId: "ABCDE12345" };
    const cases: { opts: Parameters<typeof setupService>[0]; code: string }[] = [
      { opts: { manifest: { version: "1.0.0" } }, code: "not-newer" },
      { opts: { run: { unpackVersion: "0.9.0" } }, code: "not-newer" },
      { opts: { run: { unpackVersion: "1.0.2" } }, code: "bad-package" },
      { opts: { run: { codesignFails: true } }, code: "bad-package" },
      { opts: { run: { listing: zipListing([{ name: "chaosland.app/" }, { name: "../evil" }]) } }, code: "bad-package" },
      // the running app's own signature cannot be read → fail-closed (never "no team")
      { opts: { run: { signing: { "Applications/chaosland.app": "fail" } } }, code: "failed" },
      // Developer ID → ad-hoc, → another team, → other certificate
      { opts: { run: { signing: { "Applications/chaosland.app": dev, "stage-": "adhoc" } } }, code: "bad-package" },
      {
        opts: { run: { signing: { "Applications/chaosland.app": dev, "stage-": { devId: "ZZZZZ99999" } } } },
        code: "bad-package",
      },
      { opts: { run: { signing: { "Applications/chaosland.app": dev, "stage-": { custom: "Self" } } } }, code: "bad-package" },
      // the candidate's signature cannot be read
      { opts: { run: { signing: { "stage-": "fail" } } }, code: "bad-package" },
      // ad-hoc → another certificate; ad-hoc when Developer ID is required
      { opts: { run: { signing: { "stage-": { custom: "Self" } } } }, code: "bad-package" },
      { opts: { requireDeveloperId: true }, code: "bad-package" },
    ];
    for (const c of cases) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const s = setupService(c.opts);
      await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: c.code });
      expect(txnFilesIn(s.data)).toEqual([]);
      expect(s.launched).toEqual([]);
      expect(s.quits()).toBe(0);
    }
    for (const signing of [
      { "Applications/chaosland.app": dev, "stage-": dev },
      { "Applications/chaosland.app": "adhoc" as const, "stage-": dev },
      { "Applications/chaosland.app": "adhoc" as const, "stage-": "adhoc" as const },
    ]) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const ok = setupService({ run: { signing } });
      expect((await ok.service.installFromFeed()).status).toBe("restarting");
    }
  });

  it("a zip bomb or an escaping link is refused before or right after unpacking, leaving nothing behind", async () => {
    const bomb = setupService({
      run: { listing: zipListing([{ name: "chaosland.app/" }, { name: "chaosland.app/x", size: MAX_UNPACKED_BYTES + 1 }]) },
    });
    await expect(bomb.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(bomb.calls.some((c) => c.file === "/usr/bin/ditto")).toBe(false);
    expect(txnFilesIn(bomb.data)).toEqual([]);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    mkdirSync(join(root, "outside"));
    const escaping = setupService({
      run: {
        unpack: (stageDir) => {
          makeFakeApp(join(stageDir, "chaosland.app"), "1.0.1");
          symlinkSync("../../../../outside", join(stageDir, "chaosland.app", "Contents", "out"));
        },
      },
    });
    await expect(escaping.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(txnFilesIn(escaping.data)).toEqual([]);
    expect(escaping.launched).toEqual([]);
  });

  it("refuses a link or pipe in place of the package", async () => {
    const s = setupService();
    rmSync(join(s.feed, "chaosland-1.0.1-arm64.zip"));
    writeFileSync(join(root, "elsewhere.zip"), "zip bytes");
    symlinkSync(join(root, "elsewhere.zip"), join(s.feed, "chaosland-1.0.1-arm64.zip"));
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    rmSync(join(s.feed, "chaosland-1.0.1-arm64.zip"));
    execFileSync("mkfifo", [join(s.feed, "chaosland-1.0.1-arm64.zip")]);
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(stageDirsIn(s.data)).toEqual([]);
  });

  it("a picked package: plain .zip file only; its version must still be newer", async () => {
    const s = setupService({ manifest: null });
    const picked = join(root, "picked.zip");
    writeFileSync(picked, "zip bytes");
    await expect(s.service.installFromFile(join(root, "picked.dmg"))).rejects.toMatchObject({ code: "bad-package" });
    await expect(s.service.installFromFile("relative.zip")).rejects.toMatchObject({ code: "bad-package" });
    expect((await s.service.installFromFile(picked)).status).toBe("restarting");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const t = setupService({ manifest: null, run: { unpackVersion: "1.0.0" } });
    writeFileSync(join(root, "same.zip"), "zip bytes");
    await expect(t.service.installFromFile(join(root, "same.zip"))).rejects.toMatchObject({ code: "not-newer" });
  });

  it("the package dialog runs inside the update lock: one dialog at a time, errors become one fixed line", async () => {
    const s = setupService({ manifest: null });
    writeFileSync(join(root, "picked.zip"), "zip bytes");
    let release: (value: string | null) => void = () => {};
    let dialogs = 0;
    const pick = () =>
      new Promise<string | null>((resolve) => {
        dialogs += 1;
        release = resolve;
      });
    const first = s.service.installFromPicker(pick);
    // while the first dialog is open: a second click, or any other install, is refused at once (no second dialog)
    await expect(s.service.installFromPicker(pick)).rejects.toMatchObject({ code: "busy", message: UPDATE_TEXT.busy });
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "busy" });
    expect(dialogs).toBe(1);
    expect(s.service.getState().status).toBe("busy");
    release(null);
    // cancelled: back to a normal state, nothing started
    expect((await first).status).not.toBe("busy");
    expect(s.launched).toEqual([]);
    // the dialog itself fails (with a path in its message): only the fixed line comes out
    const failing = s.service.installFromPicker(async () => {
      throw new Error("/Users/secret/Library/x.zip EACCES");
    });
    await expect(failing).rejects.toMatchObject({ code: "failed", message: UPDATE_TEXT.failed });
    await failing.catch((error: Error) => {
      expect(error.message).not.toMatch(/Users|secret|EACCES/);
      expect(updateErrorMessage(error)).toBe(UPDATE_TEXT.failed);
    });
    expect(s.service.getState().status).not.toBe("busy");
    // a real choice installs
    expect((await s.service.installFromPicker(async () => join(root, "picked.zip"))).status).toBe("restarting");
    expect(dialogs).toBe(1);
  });

  it("the development runtime and a read-only install say so plainly and cannot install", async () => {
    const data = join(root, "data");
    let dialogs = 0;
    const dev = new UpdateService({
      currentVersion: "1.0.0",
      platform: "darwin",
      isPackaged: false,
      execPath: "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
      dataDir: data,
      updateDir: join(root, "feed"),
      pid: 1,
      run: fakeRunner({ calls: [] }),
      launchHelper: () => {
        throw new Error("must not start");
      },
      quit: () => {
        throw new Error("must not quit");
      },
    });
    expect(dev.getState()).toMatchObject({ status: "unsupported", label: "安装正式版后可直接升级", canInstall: false });
    expect(dev.check()).toMatchObject({ status: "latest", note: "安装正式版后可直接升级", canInstall: false });
    await expect(dev.installFromFeed()).rejects.toMatchObject({ code: "not-packaged" });
    // no dialog is even shown
    await expect(
      dev.installFromPicker(async () => {
        dialogs += 1;
        return null;
      }),
    ).rejects.toMatchObject({ code: "not-packaged" });
    expect(dialogs).toBe(0);
    expect(existsSync(join(data, "updates"))).toBe(false);
  });

  it("refuses to work in an updates folder that is a link (nothing is written through it)", async () => {
    const s = setupService();
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, s.updates);
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "failed" });
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(s.launched).toEqual([]);
    expect(await s.service.startup()).toEqual({ leftovers: 1, pending: false });
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("an update in progress elsewhere (lock held by a live process) refuses a second install", async () => {
    const s = setupService({ run: { ps: (pid) => (pid === 7777 ? "Tue helper" : OLD_ID) } });
    mkdirSync(s.updates, { mode: 0o700 });
    writeFileSync(
      join(s.updates, LOCK_FILE),
      JSON.stringify({ v: 1, pid: 7777, identity: "Tue helper", planId: null, createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "busy" });
    expect(s.launched).toEqual([]);
  });

  it("startup cleans only while holding the lock: an active update's work folder is never touched", async () => {
    const s = setupService({ run: { ps: (pid) => (pid === 7777 ? "Tue helper" : OLD_ID) } });
    const updates = s.updates;
    mkdirSync(updates, { mode: 0o700 });
    const id = "11111111-2222-3333-4444-555555555555";
    const stale = join(updates, `stage-${id}`);
    mkdirSync(join(stale, "chaosland.app"), { recursive: true });
    for (const n of [`plan-${id}.json`, `ack-${id}.json`, `ready-${id}.json`, "update-result.json.0123456789ab.tmp"]) {
      writeFileSync(join(updates, n), "{}");
    }
    mkdirSync(join(updates, "keep-me"));
    writeFileSync(join(updates, "notes.txt"), "not ours");
    // a link with a matching name is never followed nor removed
    mkdirSync(join(root, "victim"));
    writeFileSync(join(root, "victim", "precious"), "x");
    symlinkSync(join(root, "victim"), join(updates, "stage-99999999-2222-3333-4444-555555555555"));
    writeFileSync(join(updates, "update-result.json"), JSON.stringify({ outcome: "updated", version: "1.0.0", at: "x" }));
    // the helper of an update in progress holds the lock
    const lock = join(updates, LOCK_FILE);
    writeFileSync(
      lock,
      JSON.stringify({ v: 1, pid: 7777, identity: "Tue helper", planId: id, createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    expect(await s.service.startup()).toEqual({ leftovers: 0, pending: true });
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(join(updates, `plan-${id}.json`))).toBe(true);
    // the outcome is still read (shown once)
    expect(s.service.getState()).toMatchObject({ status: "done", label: "已升级到 v1.0.0" });
    expect(existsSync(join(updates, "update-result.json"))).toBe(false);

    // the helper has finished (its process is gone): the retry takes the lock and cleans up
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const t = setupService({ run: { ps: (pid) => (pid === 7777 ? null : OLD_ID) } });
    mkdirSync(t.updates, { mode: 0o700 });
    mkdirSync(join(t.updates, `stage-${id}`, "chaosland.app"), { recursive: true });
    writeFileSync(join(t.updates, `plan-${id}.json`), "{}");
    mkdirSync(join(t.updates, "keep-me"));
    mkdirSync(join(root, "victim"));
    writeFileSync(join(root, "victim", "precious"), "x");
    symlinkSync(join(root, "victim"), join(t.updates, "stage-99999999-2222-3333-4444-555555555555"));
    writeFileSync(
      join(t.updates, LOCK_FILE),
      JSON.stringify({ v: 1, pid: 7777, identity: "Tue helper", planId: id, createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    expect(await t.service.cleanupLeftovers()).toEqual({ leftovers: 1, pending: false });
    expect(readdirSync(t.updates).sort()).toEqual(["keep-me", "stage-99999999-2222-3333-4444-555555555555"]);
    expect(readFileSync(join(root, "victim", "precious"), "utf8")).toBe("x");

    // cannot tell whether the lock holder still runs (ps fails) → nothing is removed
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const u = setupService({ run: { ps: (pid) => (pid === 7777 ? "fail" : OLD_ID) } });
    mkdirSync(join(u.updates, `stage-${id}`), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(u.updates, LOCK_FILE),
      JSON.stringify({ v: 1, pid: 7777, identity: "Tue helper", planId: id, createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    chmodSync(u.updates, 0o700);
    expect(await u.service.startup()).toEqual({ leftovers: 0, pending: true });
    expect(existsSync(join(u.updates, `stage-${id}`))).toBe(true);
  });

  it("shows a failed rollback plainly, and writes the ready receipt only for a real transaction id", () => {
    const s = setupService();
    mkdirSync(s.updates, { mode: 0o700 });
    writeFileSync(join(s.updates, "update-result.json"), JSON.stringify({ outcome: "rollback-failed", version: "1.0.1" }));
    return s.service.startup().then(() => {
      expect(s.service.getState()).toMatchObject({ status: "error", label: UPDATE_TEXT.rollbackFailed });
      expect(s.service.confirmReady("../../x")).toBe(false);
      expect(s.service.confirmReady(undefined)).toBe(false);
      const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      expect(s.service.confirmReady(id)).toBe(true);
      const receipt = join(s.updates, `ready-${id}.json`);
      expect(JSON.parse(readFileSync(receipt, "utf8"))).toEqual({ planId: id, version: "1.0.0", pid: 4242 });
      expect(statSync(receipt).mode & 0o777).toBe(0o600);
      // never overwritten
      expect(s.service.confirmReady(id)).toBe(false);
    });
  });

  it("error messages and log lines are fixed (no path, no detail)", () => {
    expect(updateErrorMessage(new UpdateRefusedError("not-newer"))).toBe("这个版本不比当前新");
    expect(updateErrorMessage(new Error("/Users/secret/path EACCES"))).toBe(UPDATE_TEXT.failed);
    expect(updateErrorLine(new Error("/Users/secret/path"))).toBe("update: failed");
    expect(updateErrorLine(new UpdateRefusedError("bad-package"))).toBe("update: bad-package");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The replacing helper
// ---------------------------------------------------------------------------------------------------------------

const PLAN_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

type HelperWorld = {
  apps: string;
  data: string;
  updates: string;
  plan: ApplyPlan;
  planPath: string;
  execPath: string;
  runSync: SyncRunner;
  syncCalls: string[];
};

function helperWorld(
  opts: { ps?: () => { status: number | null; stdout: string }; lsof?: () => string; plutilFails?: boolean } = {},
): HelperWorld {
  const apps = join(root, "Applications");
  makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
  const data = join(root, "data");
  mkdirSync(data, { mode: 0o700 });
  const updates = join(data, "updates");
  mkdirSync(updates, { mode: 0o700 });
  chmodSync(updates, 0o700);
  const stageDir = join(updates, `stage-${PLAN_ID}`);
  mkdirSync(stageDir, { mode: 0o700 });
  chmodSync(stageDir, 0o700);
  makeFakeApp(join(stageDir, "chaosland.app"), "1.0.1");
  const plan: ApplyPlan = {
    v: 2,
    planId: PLAN_ID,
    oldPid: 4242,
    oldIdentity: OLD_ID,
    updatesDir: updates,
    stageDir,
    stagedAppPath: join(stageDir, "chaosland.app"),
    targetAppPath: join(apps, "chaosland.app"),
    version: "1.0.1",
    relaunchEnv: { CHAOSLAND_DATA_DIR: data },
    timeoutMs: 5000,
    readyTimeoutMs: 5000,
  };
  const planPath = join(updates, `plan-${PLAN_ID}.json`);
  writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
  chmodSync(planPath, 0o600);
  writeFileSync(
    join(updates, LOCK_FILE),
    JSON.stringify({ v: 1, pid: 4242, identity: OLD_ID, planId: PLAN_ID, createdAt: new Date().toISOString() }),
    { mode: 0o600 },
  );
  const syncCalls: string[] = [];
  const runSync: SyncRunner = (file, args) => {
    syncCalls.push(file);
    const last = args[args.length - 1] ?? "";
    if (file === "/usr/bin/plutil") {
      if (opts.plutilFails) return { status: 1, stdout: "", stderr: "" };
      return { status: 0, stdout: readFileSync(last, "utf8"), stderr: "" };
    }
    if (file === "/bin/ps") return { ...(opts.ps ? opts.ps() : { status: 0, stdout: `${OLD_ID}\n` }), stderr: "" };
    if (file === "/usr/sbin/lsof") {
      const program = opts.lsof ? opts.lsof() : join(apps, "chaosland.app", "Contents", "MacOS", "chaosland");
      return { status: 0, stdout: `p4242\nftxt\nn${program}\nftxt\nn/usr/lib/dyld\n`, stderr: "" };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  return {
    apps,
    data,
    updates,
    plan,
    planPath,
    execPath: join(stageDir, "chaosland.app", "Contents", "MacOS", "chaosland"),
    runSync,
    syncCalls,
  };
}

/** Every file name and content under a folder (to prove nothing was written, created or removed). */
function snapshot(dir: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const full = join(d, n);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        out.push(`${full}/ ${st.mode & 0o777}`);
        walk(full);
      } else if (st.isSymbolicLink()) out.push(`${full} -> link`);
      else out.push(`${full} ${st.mode & 0o777} ${sha(readFileSync(full))}`);
    }
  };
  walk(dir);
  return out.join("\n");
}

describe("replacing helper: the plan is bound to this helper, the installed app and the old process", () => {
  it("a genuine plan passes every check (read-only: nothing written)", () => {
    const w = helperWorld();
    const before = snapshot(root);
    const ok = authorizePlan(w.planPath, { execPath: w.execPath, runSync: w.runSync });
    expect(ok).toMatchObject({ planPath: w.planPath, oldVersion: "1.0.0", plan: { planId: PLAN_ID } });
    expect(snapshot(root)).toBe(before);
    expect(w.syncCalls).toEqual(["/usr/bin/plutil", "/usr/bin/plutil", "/bin/ps", "/usr/sbin/lsof"]);
  });

  it("refuses every malicious or mismatched plan with zero writes and zero removals", () => {
    type Case = {
      label: string;
      code: string;
      make: (w: HelperWorld) => { planPath?: string; execPath?: string; uid?: number } | undefined;
    };
    const rewrite = (w: HelperWorld, over: Partial<ApplyPlan> | Record<string, unknown>) => {
      rmSync(w.planPath);
      writeFileSync(w.planPath, JSON.stringify({ ...w.plan, ...over }), { mode: 0o600 });
      chmodSync(w.planPath, 0o600);
    };
    const cases: Case[] = [
      {
        label: "plan is a link",
        code: "bad-plan",
        make: (w) => {
          const real = join(w.data, "real-plan.json");
          writeFileSync(real, readFileSync(w.planPath), { mode: 0o600 });
          rmSync(w.planPath);
          symlinkSync(real, w.planPath);
          return undefined;
        },
      },
      {
        label: "plan readable by others",
        code: "bad-plan",
        make: (w) => {
          chmodSync(w.planPath, 0o644);
          return undefined;
        },
      },
      {
        label: "plan has a second name (hard link)",
        code: "bad-plan",
        make: (w) => {
          linkSync(w.planPath, join(w.data, "alias.json"));
          return undefined;
        },
      },
      { label: "not this user's folder / plan", code: "unsafe-folder", make: () => ({ uid: (process.getuid?.() ?? 0) + 1 }) },
      {
        label: "updates folder is a link",
        code: "unsafe-folder",
        make: (w) => {
          const real = join(w.data, "real-updates");
          execFileSync("mv", [w.updates, real]);
          symlinkSync(real, w.updates);
          return undefined;
        },
      },
      {
        label: "updates folder open to others",
        code: "unsafe-folder",
        make: (w) => {
          chmodSync(w.updates, 0o755);
          return undefined;
        },
      },
      {
        label: "plan outside the updates folder",
        code: "bad-plan",
        make: (w) => ({ planPath: join(w.data, `plan-${PLAN_ID}.json`) }),
      },
      { label: "plan file name", code: "bad-plan", make: (w) => ({ planPath: join(w.updates, "plan.json") }) },
      {
        label: "staged app elsewhere",
        code: "bad-plan",
        make: (w) => {
          rewrite(w, { stagedAppPath: join(w.apps, "chaosland.app") });
          return undefined;
        },
      },
      {
        label: "this helper is not the staged app's program",
        code: "not-staged-helper",
        make: (w) => ({ execPath: join(w.apps, "chaosland.app", "Contents", "MacOS", "chaosland") }),
      },
      { label: "this helper is a plain runtime", code: "not-staged-helper", make: () => ({ execPath: process.execPath }) },
      {
        label: "target is not a chaosland app",
        code: "not-chaosland",
        make: (w) => {
          const plist = join(w.apps, "chaosland.app", "Contents", "Info.plist");
          writeFileSync(plist, readFileSync(plist, "utf8").replace(UPDATE_BUNDLE_ID, "com.example.other"));
          return undefined;
        },
      },
      {
        label: "target is a link to an app",
        code: "not-chaosland",
        make: (w) => {
          makeFakeApp(join(w.apps, "Real.app"), "1.0.0");
          rewrite(w, { targetAppPath: join(w.apps, "Linked.app") });
          symlinkSync(join(w.apps, "Real.app"), join(w.apps, "Linked.app"));
          return undefined;
        },
      },
      {
        label: "target under a linked folder",
        code: "not-chaosland",
        make: (w) => {
          symlinkSync(w.apps, join(root, "Apps-link"));
          rewrite(w, { targetAppPath: join(root, "Apps-link", "chaosland.app") });
          return undefined;
        },
      },
      {
        label: "target missing",
        code: "not-chaosland",
        make: (w) => {
          rewrite(w, { targetAppPath: join(w.apps, "Missing.app") });
          return undefined;
        },
      },
      {
        label: "target identity unreadable",
        code: "not-chaosland",
        make: (w) => {
          rmSync(join(w.apps, "chaosland.app", "Contents", "Info.plist"));
          return undefined;
        },
      },
      {
        label: "not newer than the installed app",
        code: "not-newer",
        make: (w) => {
          makeFakeApp(join(w.apps, "chaosland.app"), "1.0.1");
          return undefined;
        },
      },
      {
        label: "staged version differs from the plan",
        code: "bad-plan",
        make: (w) => {
          rewrite(w, { version: "1.0.2" });
          return undefined;
        },
      },
    ];
    for (const c of cases) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const over = c.make(w);
      const before = snapshot(root);
      let code: string | null = null;
      try {
        authorizePlan(over?.planPath ?? w.planPath, {
          execPath: over?.execPath ?? w.execPath,
          runSync: w.runSync,
          ...(over?.uid !== undefined ? { uid: over.uid } : {}),
        });
      } catch (error) {
        code = error instanceof ApplyError ? error.code : String(error);
      }
      expect([c.label, code]).toEqual([c.label, c.code]);
      expect([c.label, snapshot(root)]).toEqual([c.label, before]);
    }
  });

  it("refuses when the old process is not the installed app (other program, other identity, unreadable)", () => {
    const other = () => join(root, "Other.app", "Contents", "MacOS", "chaosland");
    const worlds: [string, Parameters<typeof helperWorld>[0]][] = [
      ["program outside the installed app", { lsof: other }],
      ["program unknown", { lsof: () => "" }],
      ["identity differs (id reused)", { ps: () => ({ status: 0, stdout: "Tue Dec 22 09:00:00 2026 /bin/sleep 100\n" }) }],
      ["already gone", { ps: () => ({ status: 1, stdout: "" }) }],
      ["ps failed", { ps: () => ({ status: null, stdout: "" }) }],
    ];
    for (const [label, opts] of worlds) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld(opts);
      makeFakeApp(join(root, "Other.app"), "9.9.9");
      const before = snapshot(root);
      let code: string | null = null;
      try {
        authorizePlan(w.planPath, { execPath: w.execPath, runSync: w.runSync });
      } catch (error) {
        code = error instanceof ApplyError ? error.code : String(error);
      }
      expect([label, code]).toEqual([label, "old-app-mismatch"]);
      expect([label, snapshot(root)]).toEqual([label, before]);
    }
  });

  it("checks the plan fields strictly", () => {
    const w = helperWorld();
    const bad: Record<string, unknown>[] = [
      { extra: 1 },
      { v: 1 },
      { planId: "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee" },
      { oldPid: 1 },
      { oldIdentity: "a\nb" },
      { targetAppPath: join(w.apps, "chaosland") },
      { targetAppPath: join(w.apps, ".hidden.app") },
      { targetAppPath: join(w.updates, "x.app") },
      { stagedAppPath: join(root, "elsewhere.app") },
      { stageDir: join(w.updates, "other") },
      { updatesDir: join(root, "x") },
      { version: "1.0" },
      { relaunchEnv: { PATH: "/bin" } },
      { relaunchEnv: { CHAOSLAND_DATA_DIR: "relative" } },
      { timeoutMs: 10 },
      { readyTimeoutMs: 10 },
      { targetAppPath: "relative.app" },
    ];
    for (const over of bad) expect(() => validatePlan({ ...w.plan, ...over }, w.planPath)).toThrow(ApplyError);
    expect(() => validatePlan(w.plan, join(root, `plan-${PLAN_ID}.json`))).toThrow(ApplyError);
    expect(validatePlan(w.plan, w.planPath).planId).toBe(PLAN_ID);
  });
});

describe("replacing helper: wait, final check, swap, readiness and rollback", () => {
  type FakeOpts = {
    old?: () => ProcessIdentity;
    renameFailsOn?: number[];
    signing?: Record<string, SignKind>;
    codesignFails?: boolean;
    /** The relaunched new app writes its ready receipt. */
    newAppReady?: boolean;
    mutateCopy?: (prepared: string) => void;
  };

  function fakeApplyDeps(w: HelperWorld, opts: FakeOpts = {}) {
    const runs: { file: string; args: readonly string[] }[] = [];
    let renameCount = 0;
    let clock = 0;
    return {
      runs,
      deps: {
        pid: 5555,
        readIdentity: async (pid: number): Promise<ProcessIdentity> =>
          pid === 5555 ? { state: "alive", identity: "helper" } : opts.old ? opts.old() : { state: "gone" },
        run: async (file: string, args: readonly string[]) => {
          runs.push({ file, args });
          const last = args[args.length - 1] ?? "";
          if (file === "/usr/bin/ditto") {
            cpSync(args[1] as string, args[2] as string, { recursive: true, verbatimSymlinks: true });
            opts.mutateCopy?.(args[2] as string);
          }
          if (file === "/usr/bin/codesign") {
            if (args[0] === "-d") {
              const kind = Object.entries(opts.signing ?? {}).find(([k]) => last.includes(k))?.[1] ?? "adhoc";
              if (kind === "fail") throw toolFailure(1);
              return { stdout: "", stderr: codesignText(kind) };
            }
            if (opts.codesignFails) throw toolFailure(1);
          }
          if (file === "/usr/bin/plutil") return { stdout: readFileSync(last, "utf8"), stderr: "" };
          if (file === "/usr/bin/open" && opts.newAppReady !== false && args.includes(`${TXN_ENV}=${PLAN_ID}`)) {
            writeFileSync(readyPathOf(w.plan), JSON.stringify({ planId: PLAN_ID, version: "1.0.1", pid: 6666 }), { mode: 0o600 });
          }
          return { stdout: "", stderr: "" };
        },
        rename: (from: string, to: string) => {
          renameCount += 1;
          if (opts.renameFailsOn?.includes(renameCount)) throw Object.assign(new Error("EIO"), { code: "EIO" });
          execFileSync("mv", [from, to]);
        },
        log: () => {},
        sleep: async (ms: number) => {
          clock += ms;
        },
        now: () => clock,
        uid: process.getuid?.() ?? null,
        requireDeveloperId: false,
      },
    };
  }

  const program = (app: string) => readFileSync(join(app, "Contents", "MacOS", "chaosland"), "utf8");
  const resultOf = (w: HelperWorld) => JSON.parse(readFileSync(join(w.updates, "update-result.json"), "utf8"));
  const authorized = (w: HelperWorld): AuthorizedPlan => authorizePlan(w.planPath, { execPath: w.execPath, runSync: w.runSync });

  it("waits by (process id, start time, command); a failed lookup is not an exit; it never signals", async () => {
    let n = 0;
    const gone = await waitForProcessExit({
      pid: 77,
      identity: "Mon 10:00 /A/chaosland",
      timeoutMs: 10_000,
      readIdentity: async () => {
        n += 1;
        return n < 3 ? { state: "alive", identity: "Mon 10:00 /A/chaosland" } : { state: "gone" };
      },
      sleep: async () => {},
    });
    expect(gone).toBe(true);
    expect(
      await waitForProcessExit({
        pid: 77,
        identity: "Mon 10:00 /A/chaosland",
        timeoutMs: 1,
        readIdentity: async () => ({ state: "alive", identity: "Tue 11:00 /bin/other" }),
      }),
    ).toBe(true);
    // `ps` keeps failing: never taken as "exited" — at the time limit the answer is "still running"
    let t = 0;
    let polls = 0;
    expect(
      await waitForProcessExit({
        pid: 77,
        identity: "Mon 10:00 /A/chaosland",
        timeoutMs: 1000,
        readIdentity: async () => {
          polls += 1;
          return { state: "unknown" };
        },
        now: () => {
          t += 300;
          return t;
        },
        sleep: async () => {},
      }),
    ).toBe(false);
    expect(polls).toBeGreaterThan(1);
    expect(src("scripts", "apply-mac-update.mjs")).not.toMatch(/process\.kill|\bkill\(|SIGKILL|SIGTERM/);
  });

  it("acknowledges only after taking over the lock from the old app", async () => {
    const w = helperWorld();
    const a = authorized(w);
    const { deps } = fakeApplyDeps(w);
    const owner = await acknowledgePlan(a, deps);
    expect(owner).toEqual({ pid: 5555, identity: "helper" });
    expect(JSON.parse(readFileSync(join(w.updates, `ack-${PLAN_ID}.json`), "utf8"))).toEqual({ planId: PLAN_ID, pid: 5555 });
    expect(JSON.parse(readFileSync(join(w.updates, LOCK_FILE), "utf8"))).toMatchObject({ pid: 5555, planId: PLAN_ID });
    // the lock is not held by the old app for this plan → no acknowledgement
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const v = helperWorld();
    const b = authorized(v);
    rmSync(join(v.updates, LOCK_FILE));
    await expect(acknowledgePlan(b, fakeApplyDeps(v).deps)).rejects.toMatchObject({ code: "lock-not-held" });
    expect(existsSync(join(v.updates, `ack-${PLAN_ID}.json`))).toBe(false);
    expect(await runAuthorizedApply(b, fakeApplyDeps(v).deps)).toBe(2);
    expect(program(join(v.apps, "chaosland.app"))).toBe("program 1.0.0");
  });

  it("full run: final copy checked, swapped, new app ready → backup removed only then; user data untouched", async () => {
    const w = helperWorld();
    mkdirSync(join(w.data, "notes"), { recursive: true });
    writeFileSync(join(w.data, "chaosland.db"), "ledger");
    writeFileSync(join(w.data, "notes", "AAPL.md"), "thesis");
    const before = sha(readFileSync(join(w.data, "chaosland.db"))) + sha(readFileSync(join(w.data, "notes", "AAPL.md")));
    const { deps, runs } = fakeApplyDeps(w);
    let backupSeenAtOpen: string[] = [];
    const run = deps.run;
    deps.run = async (file, args) => {
      if (file === "/usr/bin/open") backupSeenAtOpen = readdirSync(w.apps).filter((n) => n.startsWith(".chaosland-old-"));
      return run(file, args);
    };
    expect(await runAuthorizedApply(authorized(w), deps)).toBe(0);
    expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.1");
    // the backup existed while the new app was starting, and was removed once it reported ready
    expect(backupSeenAtOpen).toHaveLength(1);
    expect(readdirSync(w.apps)).toEqual(["chaosland.app"]);
    expect(sha(readFileSync(join(w.data, "chaosland.db"))) + sha(readFileSync(join(w.data, "notes", "AAPL.md")))).toBe(before);
    expect(resultOf(w)).toMatchObject({ outcome: "updated", version: "1.0.1" });
    // plan, acknowledgement, receipt and lock are gone; the work folder (this helper's own program) stays for the next start
    expect(readdirSync(w.updates).sort()).toEqual([`stage-${PLAN_ID}`, "update-result.json"]);
    const opens = runs.filter((r) => r.file === "/usr/bin/open");
    expect(opens.map((r) => r.args)).toEqual([
      ["-n", "--env", `CHAOSLAND_DATA_DIR=${w.data}`, "--env", `${TXN_ENV}=${PLAN_ID}`, "--", join(w.apps, "chaosland.app")],
    ]);
    // the final copy was checked in full before the swap
    const checks = runs.filter((r) => r.file !== "/usr/bin/open").map((r) => `${r.file} ${r.args[0]}`);
    expect(checks).toEqual([
      "/usr/bin/ditto --",
      "/usr/bin/codesign --verify",
      "/usr/bin/codesign -d",
      "/usr/bin/codesign -d",
      "/usr/bin/plutil -convert",
      "/usr/bin/plutil -convert",
    ]);
  });

  it("the new app does not become ready: the backup is put back and the old app opened again", async () => {
    const w = helperWorld();
    const { deps, runs } = fakeApplyDeps(w, { newAppReady: false });
    expect(await runAuthorizedApply(authorized(w), deps)).toBe(1);
    expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.0");
    expect(readdirSync(w.apps)).toEqual(["chaosland.app"]);
    expect(resultOf(w)).toMatchObject({ outcome: "rolled-back" });
    const opens = runs.filter((r) => r.file === "/usr/bin/open").map((r) => r.args.includes(`${TXN_ENV}=${PLAN_ID}`));
    expect(opens).toEqual([true, false]);
    expect(existsSync(join(w.updates, LOCK_FILE))).toBe(false);
  });

  it("a failed rollback is reported as rollback-failed and the backup is kept (never 'rolled-back')", async () => {
    // during the swap: installed → backup (1) ok, copy → installed (2) fails, backup → installed (3) fails
    const w = helperWorld();
    const swap = fakeApplyDeps(w, { renameFailsOn: [2, 3] });
    expect(await runAuthorizedApply(authorized(w), swap.deps)).toBe(1);
    expect(resultOf(w)).toMatchObject({ outcome: "rollback-failed" });
    const kept = readdirSync(w.apps).filter((n) => n.startsWith(".chaosland-old-"));
    expect(kept).toHaveLength(1);
    expect(program(join(w.apps, kept[0] as string))).toBe("program 1.0.0");
    expect(swap.runs.some((r) => r.file === "/usr/bin/open")).toBe(false);

    // after the swap, when the new app is not ready: new → aside (3) ok, backup → installed (4) fails
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const v = helperWorld();
    const late = fakeApplyDeps(v, { newAppReady: false, renameFailsOn: [4] });
    expect(await runAuthorizedApply(authorized(v), late.deps)).toBe(1);
    expect(resultOf(v)).toMatchObject({ outcome: "rollback-failed" });
    const backup = readdirSync(v.apps).filter((n) => n.startsWith(".chaosland-old-"));
    expect(backup).toHaveLength(1);
    expect(program(join(v.apps, backup[0] as string))).toBe("program 1.0.0");
    // the new app went back to its place, so something complete is still installed
    expect(program(join(v.apps, "chaosland.app"))).toBe("program 1.0.1");
  });

  it("a plain failed swap restores the old app at once and opens it", async () => {
    const w = helperWorld();
    const { deps, runs } = fakeApplyDeps(w, { renameFailsOn: [2] });
    expect(await runAuthorizedApply(authorized(w), deps)).toBe(1);
    expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.0");
    expect(readdirSync(w.apps)).toEqual(["chaosland.app"]);
    expect(resultOf(w)).toMatchObject({ outcome: "rolled-back" });
    expect(runs.filter((r) => r.file === "/usr/bin/open")).toHaveLength(1);
  });

  it("the final copy is checked again: wrong identity, wrong version, broken or weaker signature → nothing changes", async () => {
    const cases: [string, FakeOpts][] = [
      [
        "identity",
        {
          mutateCopy: (p) =>
            writeFileSync(
              join(p, "Contents", "Info.plist"),
              readFileSync(join(p, "Contents", "Info.plist"), "utf8").replace(UPDATE_BUNDLE_ID, "com.example.other"),
            ),
        },
      ],
      ["version", { mutateCopy: (p) => makeFakeApp(p, "1.0.2") }],
      ["signature", { codesignFails: true }],
      ["weaker signer", { signing: { "Applications/chaosland.app": { devId: "ABCDE12345" }, ".chaosland-new-": "adhoc" } }],
      [
        "other team",
        { signing: { "Applications/chaosland.app": { devId: "ABCDE12345" }, ".chaosland-new-": { devId: "ZZZZZ99999" } } },
      ],
      ["installed signature unreadable", { signing: { "Applications/chaosland.app": "fail" } }],
    ];
    for (const [label, opts] of cases) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const { deps, runs } = fakeApplyDeps(w, opts);
      expect([label, await runAuthorizedApply(authorized(w), deps)]).toEqual([label, 1]);
      expect([label, program(join(w.apps, "chaosland.app"))]).toEqual([label, "program 1.0.0"]);
      expect([label, readdirSync(w.apps)]).toEqual([label, ["chaosland.app"]]);
      expect([label, resultOf(w).outcome]).toEqual([label, "rolled-back"]);
      // the old app is opened again (no new-version transaction id)
      expect(runs.filter((r) => r.file === "/usr/bin/open").every((r) => !r.args.includes(`${TXN_ENV}=${PLAN_ID}`))).toBe(true);
    }
    // the check itself, directly
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const w = helperWorld();
    const copy = join(w.apps, ".copy.app");
    makeFakeApp(copy, "1.0.1");
    const run: AsyncRunner = async (file, args) =>
      file === "/usr/bin/plutil"
        ? { stdout: readFileSync(args[args.length - 1] ?? "", "utf8"), stderr: "" }
        : { stdout: "", stderr: args[0] === "-d" ? codesignText("adhoc") : "" };
    await expect(
      verifyFinalCopy({ prepared: copy, target: join(w.apps, "chaosland.app"), expectedVersion: "1.0.1", run }),
    ).resolves.toBeUndefined();
    await expect(
      verifyFinalCopy({
        prepared: copy,
        target: join(w.apps, "chaosland.app"),
        expectedVersion: "1.0.1",
        run,
        requireDeveloperId: true,
      }),
    ).rejects.toMatchObject({ code: "final-signer" });
  });

  it("the old app still running (or not readable) at the time limit: abandoned without touching anything", async () => {
    for (const old of [
      (): ProcessIdentity => ({ state: "alive", identity: OLD_ID }),
      (): ProcessIdentity => ({ state: "unknown" }),
    ]) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const { deps, runs } = fakeApplyDeps(w, { old });
      expect(await runAuthorizedApply(authorized(w), deps)).toBe(1);
      expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.0");
      expect(readdirSync(w.apps)).toEqual(["chaosland.app"]);
      expect(resultOf(w)).toMatchObject({ outcome: "aborted" });
      expect(runs).toEqual([]);
    }
  });

  it("swap and restore primitives: two renames each, same folder only, links refused", () => {
    const apps = join(root, "Applications");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    makeFakeApp(join(apps, ".new.app"), "1.0.1");
    const backup = atomicReplaceApp({
      prepared: join(apps, ".new.app"),
      target: join(apps, "chaosland.app"),
      backup: join(apps, ".old.app"),
    });
    expect(backup).toBe(join(apps, ".old.app"));
    expect(program(join(apps, "chaosland.app"))).toBe("program 1.0.1");
    const discard = restoreBackup({
      target: join(apps, "chaosland.app"),
      backup: join(apps, ".old.app"),
      discard: join(apps, ".bad.app"),
    });
    expect(program(join(apps, "chaosland.app"))).toBe("program 1.0.0");
    expect(program(discard)).toBe("program 1.0.1");
    const other = join(root, "Other");
    mkdirSync(other);
    makeFakeApp(join(other, ".n.app"), "1.0.1");
    expect(() =>
      atomicReplaceApp({ prepared: join(other, ".n.app"), target: join(apps, "x.app"), backup: join(apps, ".b.app") }),
    ).toThrow(expect.objectContaining({ code: "not-same-folder" }) as Error);
    symlinkSync(join(other, ".n.app"), join(apps, ".link.app"));
    expect(() =>
      atomicReplaceApp({ prepared: join(apps, ".link.app"), target: join(apps, "y.app"), backup: join(apps, ".b.app") }),
    ).toThrow(expect.objectContaining({ code: "prepared-missing" }) as Error);
    expect(() =>
      restoreBackup({ target: join(apps, "chaosland.app"), backup: join(apps, ".link.app"), discard: join(apps, ".d.app") }),
    ).toThrow(expect.objectContaining({ code: "rollback-failed" }) as Error);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Packaging
// ---------------------------------------------------------------------------------------------------------------

describe("packaging (package-mac.mjs)", () => {
  it("finds absolute, escaping and broken links in the production copy", () => {
    const app = join(root, "app");
    mkdirSync(join(app, "node_modules", ".pnpm", "x"), { recursive: true });
    symlinkSync(".pnpm/x", join(app, "node_modules", "ok"));
    expect(checkLinks(app)).toEqual([]);
    symlinkSync("/etc", join(app, "abs"));
    symlinkSync("../../outside", join(app, "node_modules", "escape"));
    symlinkSync("missing", join(app, "broken"));
    const problems = checkLinks(app).join("\n");
    expect(problems).toContain("absolute link: abs");
    expect(problems).toContain("link leaves the app");
    expect(problems).toContain("broken link: broken");
  });

  it("draws a valid square PNG icon at every size", () => {
    for (const size of [16, 64]) {
      const png = encodePng(size, size, renderIcon(size));
      expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect(png.readUInt32BE(16)).toBe(size);
      expect(png.readUInt32BE(20)).toBe(size);
    }
    const px = renderIcon(32);
    // transparent corner, opaque centre
    expect(px[3]).toBe(0);
    expect(px[(16 * 32 + 16) * 4 + 3]).toBe(255);
  });

  it("version 1.0.0, release outputs ignored by git, scripts wired, fuses and signing checks present", () => {
    const desktop = JSON.parse(src("package.json"));
    expect(desktop.version).toBe("1.0.0");
    expect(desktop.productName).toBe("chaosland");
    expect(desktop.devDependencies["@electron/fuses"]).toMatch(/^\d+\.\d+\.\d+$/);
    const rootPkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    expect(rootPkg.scripts["package:mac"]).toContain("package-mac.mjs");
    expect(rootPkg.scripts["release:mac"]).toContain("package-mac.mjs");
    expect(readFileSync(join(REPO, ".gitignore"), "utf8").split("\n")).toContain("release/");
    // the formatter must never rewrite files inside a signed build
    expect(JSON.parse(readFileSync(join(REPO, "biome.json"), "utf8")).files.includes).toContain("!release");
    const pack = src("scripts", "package-mac.mjs");
    for (const needle of [
      "[FuseV1Options.RunAsNode]: false",
      "[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false",
      "[FuseV1Options.EnableNodeCliInspectArguments]: false",
      "[FuseV1Options.EnableCookieEncryption]: true",
      "[FuseV1Options.OnlyLoadAppFromAsar]: false",
      '"--verify", "--deep", "--strict"',
      '"deploy", "--prod", "--legacy"',
      '"-c", "-k", "--sequesterRsrc", "--keepParent"',
      "CFBundleIdentifier",
      "LSMinimumSystemVersion",
    ]) {
      expect(pack).toContain(needle);
    }
    // the helper and the rules it shares with the app ship inside the app
    expect([...SHIPPED_SCRIPTS].sort()).toEqual(["apply-mac-update.mjs", "mac-update-core.mjs"]);
    // the signature label comes from the signature actually made
    expect(pack).not.toContain('return formal ? "developer-id" : "adhoc"');
    expect(pack).toContain("signingKindFromCodesign(");
    // only one environment value is read, and none is printed
    expect(pack.match(/process\.env\.[A-Z_]+/g)?.filter((k) => k !== "process.env.npm_execpath")).toEqual([
      "process.env.APPLE_SIGNING_IDENTITY",
    ]);
  });

  it("--publish: immutable fingerprint names, an atomic description under a lock, only unreferenced packages removed", async () => {
    const releases = join(root, "releases");
    const me = { state: "alive", identity: "publisher" } as const;
    const deps = { readIdentity: async () => me };
    const build = (version: string, bytes: string) => {
      const zip = join(root, `build-${version}.zip`);
      writeFileSync(zip, bytes);
      const sha256 = sha(bytes);
      return {
        zip,
        manifest: validManifest({
          version,
          archive: immutableArchiveName(version, sha256),
          sha256,
          size: Buffer.byteLength(bytes),
          signing: "ad-hoc",
        }),
      };
    };
    const v1 = build("1.0.1", "package one");
    expect(v1.manifest.archive).toBe(`chaosland-1.0.1-arm64-${sha("package one").slice(0, 8)}.zip`);
    await publishRelease(releases, v1.zip, v1.manifest, deps);
    expect(statSync(releases).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(releases, "latest-mac.json"), "utf8")).archive).toBe(v1.manifest.archive);
    expect(readUpdateManifest(releases)?.archive).toBe(v1.manifest.archive);
    // publishing the same package again reuses it; a different package can never take the same name
    await publishRelease(releases, v1.zip, v1.manifest, deps);
    writeFileSync(join(root, "evil.zip"), "other bytes!");
    await expect(
      publishRelease(releases, join(root, "evil.zip"), { ...v1.manifest, sha256: sha("other bytes!"), size: 12 }, deps),
    ).rejects.toThrow(/different/);
    expect(readFileSync(join(releases, v1.manifest.archive), "utf8")).toBe("package one");
    const v2 = build("1.0.2", "package two");
    const v3 = build("1.0.3", "package three");
    await publishRelease(releases, v2.zip, v2.manifest, deps);
    const third = await publishRelease(releases, v3.zip, v3.manifest, deps);
    // the previous description's package stays (it may be read right now); older ones go
    expect(third.removed).toEqual([v1.manifest.archive]);
    expect(readdirSync(releases).sort()).toEqual([v2.manifest.archive, v3.manifest.archive, "latest-mac.json"].sort());
    // no temporary file and no lock are left behind
    expect(readdirSync(releases).filter((n) => n.startsWith("."))).toEqual([]);
    // another publisher holds the lock → waits, then gives up without touching the description
    writeFileSync(
      join(releases, ".publish.lock"),
      JSON.stringify({ v: 1, pid: 9999, identity: "other", planId: null, createdAt: new Date().toISOString() }),
      { mode: 0o600 },
    );
    let clock = 0;
    const v4 = build("1.0.4", "package four");
    await expect(
      publishRelease(releases, v4.zip, v4.manifest, {
        readIdentity: async (pid: number) => (pid === 9999 ? { state: "alive", identity: "other" } : me),
        sleep: async (ms: number) => {
          clock += ms;
        },
        now: () => clock,
        lockWaitMs: 1000,
      }),
    ).rejects.toThrow(/another publish/);
    expect(JSON.parse(readFileSync(join(releases, "latest-mac.json"), "utf8")).archive).toBe(v3.manifest.archive);
  });

  it("--publish refuses a release folder that is a link, sits under a link, or is not a plain folder", async () => {
    const real = join(root, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, join(root, "link"));
    expect(() => ensureReleaseDir(join(root, "link"))).toThrow(/links/);
    expect(() => ensureReleaseDir(join(root, "link", "releases"))).toThrow(/links/);
    expect(readdirSync(real)).toEqual([]);
    writeFileSync(join(root, "file"), "x");
    expect(() => ensureReleaseDir(join(root, "file"))).toThrow();
    expect(() => ensureReleaseDir("relative/releases")).toThrow();
    expect(() => ensureReleaseDir(join(root, "mine"), (process.getuid?.() ?? 0) + 1)).toThrow(/belong/);
  });

  it("--install: backup, swap, automatic rollback; the backup is removed only after the installed copy passed", () => {
    const apps = join(root, "Applications");
    const built = join(root, "out", "chaosland.app");
    makeFakeApp(built, "1.0.1");
    const verify = (app: string) => {
      if (!JSON.parse(readFileSync(join(app, "Contents", "Info.plist"), "utf8")).CFBundleShortVersionString.startsWith("1.0.1")) {
        throw new Error("wrong version");
      }
      if (existsSync(join(app, "BROKEN"))) throw new Error("broken");
    };
    const base = {
      copy: (a: string, b: string) => cpSync(a, b, { recursive: true, verbatimSymlinks: true }),
      verify,
      isRunning: () => false,
    };
    const program = (app: string) => readFileSync(join(app, "Contents", "MacOS", "chaosland"), "utf8");
    // happy path
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    let backupSeen = false;
    installApp(built, apps, {
      ...base,
      verify: (app) => {
        if (app.endsWith("/chaosland.app")) backupSeen = readdirSync(apps).some((n) => n.startsWith(".chaosland-old-"));
        verify(app);
      },
    });
    expect(backupSeen).toBe(true);
    expect(program(join(apps, "chaosland.app"))).toBe("program 1.0.1");
    expect(readdirSync(apps)).toEqual(["chaosland.app"]);
    // the installed copy fails its check after the swap → the previous app is put back
    rmSync(apps, { recursive: true, force: true });
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    let checks = 0;
    expect(() =>
      installApp(built, apps, {
        ...base,
        verify: (app) => {
          checks += 1;
          if (checks === 2) throw new Error("broken after swap");
          verify(app);
        },
      }),
    ).toThrow(/previous app was restored/);
    expect(program(join(apps, "chaosland.app"))).toBe("program 1.0.0");
    expect(readdirSync(apps)).toEqual(["chaosland.app"]);
    // the rollback itself fails → reported, and the backup is kept complete
    rmSync(apps, { recursive: true, force: true });
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    let renames = 0;
    checks = 0;
    expect(() =>
      installApp(built, apps, {
        ...base,
        verify: (_app) => {
          checks += 1;
          if (checks === 2) throw new Error("broken after swap");
        },
        rename: (a, b) => {
          renames += 1;
          if (renames === 4) throw new Error("EIO");
          execFileSync("mv", [a, b]);
        },
      }),
    ).toThrow(/rollback-failed/);
    const kept = readdirSync(apps).filter((n) => n.startsWith(".chaosland-old-"));
    expect(kept).toHaveLength(1);
    expect(program(join(apps, kept[0] as string))).toBe("program 1.0.0");
    // a running app is never replaced
    expect(() => installApp(built, apps, { ...base, isRunning: () => true })).toThrow(/quit chaosland/);
  });

  it("the update path never connects anywhere", () => {
    for (const text of [
      src("src", "update-service.ts"),
      src("scripts", "apply-mac-update.mjs"),
      src("scripts", "mac-update-core.mjs"),
    ]) {
      expect(text).not.toMatch(/node:(https?|net|dgram|tls|dns)|\bfetch\(|XMLHttpRequest|net\.request|https?:\/\//);
    }
    const main = src("src", "main.ts");
    expect(main).not.toMatch(/autoUpdater|setFeedURL/);
  });
});

describe("V16-MAC-1: the packaged app's signature is judged, never hidden", () => {
  const runner =
    (opts: { verify?: boolean; kind?: SignKind; spctl?: boolean }): AsyncRunner =>
    async (file, args) => {
      if (file === "/usr/bin/codesign" && args[0] === "--verify") {
        if (opts.verify === false) throw toolFailure(1);
        return { stdout: "", stderr: "" };
      }
      if (file === "/usr/bin/codesign") {
        const kind = opts.kind ?? "adhoc";
        if (kind === "fail") throw toolFailure(1);
        return { stdout: "", stderr: codesignText(kind) };
      }
      if (file === "/usr/sbin/spctl") {
        if (opts.spctl === false) throw toolFailure(3);
        return { stdout: "", stderr: "accepted\nsource=Notarized Developer ID" };
      }
      throw new Error("unexpected");
    };
  const app = "/x/chaosland.app";
  const exists = () => true;

  it("not built → PENDING; broken signature → FAIL; ad-hoc → PENDING; Developer ID + notarized → PASS", async () => {
    expect((await assessPackagedApp(app, { run: runner({}), exists: () => false })).status).toBe("PENDING");
    expect(await assessPackagedApp(app, { run: runner({ verify: false }), exists })).toMatchObject({ status: "FAIL" });
    expect(await assessPackagedApp(app, { run: runner({ kind: "fail" }), exists })).toMatchObject({
      status: "FAIL",
      kind: "unknown",
    });
    expect(await assessPackagedApp(app, { run: runner({}), exists })).toMatchObject({ status: "PENDING", kind: "ad-hoc" });
    expect((await assessPackagedApp(app, { run: runner({}), exists })).detail).toMatch(
      /Developer ID signing \+ notarization still needed/,
    );
    expect(await assessPackagedApp(app, { run: runner({ kind: { custom: "Self" } }), exists })).toMatchObject({
      status: "PENDING",
      kind: "custom-identity",
    });
    expect(await assessPackagedApp(app, { run: runner({ kind: { devId: "ABCDE12345" } }), exists })).toMatchObject({
      status: "PASS",
      kind: "developer-id",
    });
    const notNotarized = await assessPackagedApp(app, { run: runner({ kind: { devId: "ABCDE12345" }, spctl: false }), exists });
    expect(notNotarized).toMatchObject({ status: "PENDING", kind: "developer-id" });
    expect(notNotarized.detail).toMatch(/notarization still needed/);
  });

  it("the script records that verdict, exits non-zero on FAIL, and its signature-only mode does too", () => {
    const script = src("scripts", "verify-mac-readiness.mjs");
    expect(script).toMatch(/record\(\s*"V16-MAC-1",\s*verdict\.status,/);
    expect(script).not.toMatch(/"V16-MAC-1",\s*"PENDING"/);
    expect(script).toContain("return failed.length === 0 ? 0 : 1;");
    // a built app whose signature does not verify (here: not signed at all) → FAIL, exit 1; nothing built → PENDING, exit 0
    const bad = join(root, "bad", "chaosland.app");
    makeFakeApp(bad, "1.0.0");
    const failRun = spawnSync(
      process.execPath,
      [join(APP_DIR, "scripts", "verify-mac-readiness.mjs"), "--signing-only", "--app", bad],
      {
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    expect(failRun.stdout).toMatch(/^FAIL\s+V16-MAC-1 /m);
    expect(failRun.status).toBe(1);
    const missing = spawnSync(
      process.execPath,
      [join(APP_DIR, "scripts", "verify-mac-readiness.mjs"), "--signing-only", "--app", join(root, "none", "chaosland.app")],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(missing.stdout).toMatch(/^PENDING\s+V16-MAC-1 /m);
    expect(missing.status).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Clean quit: read-only processes first, then the ledger writer; checked checkpoint, close always runs
// ---------------------------------------------------------------------------------------------------------------

describe("clean quit and the write-ahead log", () => {
  it("retries a busy checkpoint, and a failing checkpoint never skips close()", () => {
    const events: string[] = [];
    const fakeDb = (name: string, results: (number | "throw")[], closeThrows = false): CheckpointDb => {
      let i = 0;
      return {
        prepare: (sql: string) => {
          expect(sql).toBe("PRAGMA wal_checkpoint(TRUNCATE)");
          return {
            get: () => {
              const r = results[Math.min(i, results.length - 1)];
              i += 1;
              events.push(`${name}:checkpoint`);
              if (r === "throw") throw new Error("disk I/O error");
              return { busy: r, log: 0, checkpointed: 0 };
            },
          };
        },
        close: () => {
          events.push(`${name}:close`);
          if (closeThrows) throw new Error("close failed");
        },
      };
    };
    let clock = 0;
    const lines: string[] = [];
    const opts = {
      maxWaitMs: 500,
      retryMs: 25,
      now: () => clock,
      sleepSync: (ms: number) => {
        clock += ms;
        events.push("sleep");
      },
      log: (l: string) => lines.push(l),
    };
    const report = closeLedgersCleanly(
      [
        fakeDb("busy-then-ok", [1, 1, 0]),
        fakeDb("throws", ["throw"]),
        null,
        fakeDb("close-throws", [0], true),
        fakeDb("always-busy", [1]),
      ],
      opts,
    );
    expect(report).toEqual({ checkpointed: 2, busy: 1, failed: 1, closed: 3, closeFailed: 1 });
    expect(events.slice(0, 6)).toEqual([
      "busy-then-ok:checkpoint",
      "sleep",
      "busy-then-ok:checkpoint",
      "sleep",
      "busy-then-ok:checkpoint",
      "busy-then-ok:close",
    ]);
    expect(events).toContain("throws:close");
    expect(events).toContain("always-busy:close");
    // the busy one gave up after its time limit (no endless wait)
    expect(events.filter((e) => e === "always-busy:checkpoint").length).toBe(21);
    expect(lines).toEqual(["host: ledger-checkpoint-failed", "host: ledger-close-failed", "host: ledger-checkpoint-busy"]);
  });

  it("with real SQLite: a reader's open transaction makes the checkpoint busy; it is retried and the log ends empty", () => {
    const dbPath = join(root, "ledger.db");
    const writer = new DatabaseSync(dbPath);
    writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1);");
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) FROM t").get();
    writer.exec("INSERT INTO t VALUES (2);");
    let pauses = 0;
    const report = closeLedgersCleanly([writer], {
      maxWaitMs: 2000,
      retryMs: 1,
      sleepSync: () => {
        pauses += 1;
        // the reader finishes while the writer waits
        if (pauses === 2) reader.exec("COMMIT");
      },
      log: () => {},
    });
    reader.close();
    expect(pauses).toBeGreaterThanOrEqual(2);
    expect(report).toEqual({ checkpointed: 1, busy: 0, failed: 0, closed: 1, closeFailed: 0 });
    const wal = `${dbPath}-wal`;
    expect(existsSync(wal) ? statSync(wal).size : 0).toBe(0);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    expect(check.prepare("SELECT COUNT(*) AS n FROM t").get()).toEqual({ n: 2 });
    check.close();
  });

  it("the ledger writer uses it on SIGTERM, after it stops taking requests", () => {
    const host = src("src", "host-entry.ts");
    const at = host.indexOf('process.once("SIGTERM"');
    const body = host.slice(at, at + 400);
    expect(body).toContain("hostServer?.close()");
    expect(body).toContain("closeLedgersCleanly([demoHandle?.db, liveDb], { maxWaitMs: 500 })");
    expect(body.indexOf("hostServer?.close()")).toBeLessThan(body.indexOf("closeLedgersCleanly"));
    expect(host).toContain("hostServer = await startHostServer(");
  });

  class FakeChild extends EventEmitter implements StoppableChild {
    pid: number | undefined;
    constructor(
      pid: number,
      readonly log: string[],
      readonly exitsOnKill = true,
    ) {
      super();
      this.pid = pid;
    }
    kill(): boolean {
      this.log.push(`kill ${this.pid}`);
      if (this.exitsOnKill) {
        setTimeout(() => {
          this.log.push(`exit ${this.pid}`);
          this.pid = undefined;
          this.emit("exit", 0);
        }, 5);
      }
      return true;
    }
  }

  it("main stops the read-only processes and waits, then the writer, each with a time limit and a force-stop", async () => {
    const log: string[] = [];
    const mcp = new FakeChild(11, log);
    const reader = new FakeChild(12, log);
    const host = new FakeChild(13, log);
    const forced: number[] = [];
    const results = await stopChildrenInOrder([[mcp, reader], [host]], { timeoutMs: 200, forceKill: (pid) => forced.push(pid) });
    expect(results).toEqual([["exited", "exited"], ["exited"]]);
    // the writer is asked to stop only after both read-only processes have exited
    expect(log.indexOf("kill 13")).toBeGreaterThan(log.indexOf("exit 11"));
    expect(log.indexOf("kill 13")).toBeGreaterThan(log.indexOf("exit 12"));
    expect(forced).toEqual([]);
    // a process that ignores the polite stop is force-stopped after the time limit
    const stuck = new FakeChild(21, log, false);
    const done = stopChild(stuck, {
      timeoutMs: 20,
      graceMs: 200,
      forceKill: (pid) => {
        forced.push(pid);
        setTimeout(() => {
          stuck.pid = undefined;
          stuck.emit("exit", 9);
        }, 5);
      },
    });
    expect(await done).toBe("forced");
    expect(forced).toEqual([21]);
    expect(await stopChild(new FakeChild(22, log, false), { timeoutMs: 10, graceMs: 10, forceKill: () => {} })).toBe("stuck");
    // already exited → nothing to do
    const gone = new FakeChild(23, log);
    gone.pid = undefined;
    expect(await stopChild(gone, { timeoutMs: 10, forceKill: () => {} })).toBe("exited");
  });

  it("main holds the quit until the background processes stopped in that order", () => {
    const main = src("src", "main.ts");
    const quit = main.slice(main.indexOf('app.on("before-quit"'), main.indexOf('app.on("before-quit"') + 700);
    expect(quit).toContain("event.preventDefault()");
    expect(quit).toContain("stopChildrenGracefully()");
    expect(quit).toContain("app.quit()");
    expect(quit).not.toContain("cleanupRuntime()");
    const stop = main.slice(
      main.indexOf("async function stopChildrenGracefully"),
      main.indexOf("async function stopChildrenGracefully") + 900,
    );
    expect(stop).toContain("const readers = [roles.mcp, roles.reader]");
    expect(stop).toContain("const writers = [roles.host]");
    expect(stop).toContain("[readers, writers, others]");
    expect(stop).toContain("timeoutMs: CHILD_STOP_TIMEOUT_MS");
    expect(main).toContain("const CHILD_STOP_TIMEOUT_MS = 3000;");
  });
});

describe("V17 plain language: 版本与更新", () => {
  const visibleLength = (text: string) => text.replace(/[\s·「」]/g, "").length;
  const literalsOf = (source: string) =>
    Array.from(source.matchAll(/"([^"\n]*)"|`([^`]*)`/g), (m) => m[1] ?? m[2] ?? "").filter((s) => /[一-鿿]/.test(s));

  it("every update text is short and free of technical terms", () => {
    const texts = Object.values(UPDATE_TEXT).map((t) => (typeof t === "function" ? t("1.0.1") : t));
    for (const text of texts) {
      expect(findP7ForbiddenTerms(text)).toEqual([]);
      expect(visibleLength(text)).toBeLessThanOrEqual(15);
      expect(text).not.toMatch(/zip|json|sha|bundle|github|cli|semver|codesign|ditto/i);
    }
    for (const text of literalsOf(src("src", "update-service.ts"))) expect(findP7ForbiddenTerms(text)).toEqual([]);
  });

  it("the Settings card and its script use the agreed plain copy", () => {
    const html = src("static", "index.html");
    const start = html.indexOf('id="update-card"');
    expect(start).toBeGreaterThan(0);
    const card = html.slice(start, html.indexOf("</section>", start));
    const text = card.replace(/<[^>]+>/g, "\n");
    expect(findP7ForbiddenTerms(text)).toEqual([]);
    expect(text).not.toMatch(/zip|json|sha|bundle|github|cli/i);
    for (const label of ["版本与更新", "检查更新", "立即升级并重启", "选择安装包", "当前版本"]) expect(card).toContain(label);
    const systemJs = src("static", "system.js");
    const updateBlock = systemJs.slice(systemJs.indexOf('"版本与更新"'));
    for (const literal of literalsOf(updateBlock)) {
      expect(findP7ForbiddenTerms(literal)).toEqual([]);
      expect(visibleLength(literal)).toBeLessThanOrEqual(15);
    }
    expect(updateBlock).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
    const main = src("src", "main.ts");
    expect(main).toContain('title: "选择安装包"');
    expect(main).toContain('{ name: "安装包", extensions: ["zip"] }');
  });
});

describe("main: helper mode, the package dialog and the ready receipt", () => {
  it("helper mode checks the whole plan before setting any folder or writing anything", () => {
    const main = src("src", "main.ts");
    const at = main.indexOf("function runApplyMode");
    const body = main.slice(at, main.indexOf("const applySwitch"));
    expect(body).toContain("!app.isPackaged || !isMac");
    const authorize = body.indexOf("authorized = authorizePlan(planPath);");
    const setPath = body.indexOf('app.setPath("userData", join(authorized.plan.stageDir, "helper"))');
    const apply = body.indexOf("runAuthorizedApply(authorized)");
    expect(authorize).toBeGreaterThan(0);
    expect(setPath).toBeGreaterThan(authorize);
    expect(apply).toBeGreaterThan(setPath);
    // nothing from the plan's location is used before the checks
    expect(body).not.toContain("dirname(planPath)");
    expect(body.slice(0, authorize)).not.toMatch(/setPath|mkdir|rmSync|cpSync|writeFile/);
    // the authorization is synchronous (it runs before the app is ready)
    expect(body.slice(0, authorize)).not.toContain("await");
    expect(main).toContain('from "../scripts/apply-mac-update.mjs"');
    // the user's data folder switch is honoured only in a normal start
    expect(main.indexOf('app.setPath("userData", dataDirOverride)')).toBeGreaterThan(main.indexOf("function startApp"));
    expect(main).toContain(
      "if (applySwitch !== undefined) runApplyMode(applySwitch.slice(APPLY_UPDATE_SWITCH.length));\nelse startApp();",
    );
    for (const f of SHIPPED_SCRIPTS) expect(lstatSync(join(APP_DIR, "scripts", f)).isFile()).toBe(true);
  });

  it("the package dialog is opened through the service (inside its lock) and every error is one fixed line", () => {
    const main = src("src", "main.ts");
    const at = main.indexOf('ipcMain.handle("update:pick-and-install"');
    const body = main.slice(at, at + 800);
    expect(body).toMatch(/updateCall\(\(\) =>\s*updates\.installFromPicker\(async \(\) => \{[\s\S]*dialog\.showOpenDialog/);
    expect(body).not.toContain("installFromFile(");
    const call = main.slice(main.indexOf("const updateCall"), main.indexOf("const updateCall") + 300);
    expect(call).toContain("throw new Error(updateErrorMessage(error))");
  });

  it("the helper's transaction id is read once, removed from the environment, and answered after the window is up", () => {
    const main = src("src", "main.ts");
    expect(main).toContain("delete process.env[UPDATE_TXN_ENV];");
    const boot = main.slice(main.indexOf("bootReady = true;"), main.indexOf("bootReady = true;") + 300);
    expect(boot).toContain("updates.confirmReady(updateTxn)");
    // leftovers of an update still finishing are retried later
    expect(main).toContain("if (firstCleanup.pending) scheduleUpdateCleanup(updates);");
  });
});
