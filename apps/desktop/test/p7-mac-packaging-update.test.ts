// macOS packaging and in-app update (no network). Every case runs on any platform (Linux CI included): system tools
// (`ditto`, `plutil`, `codesign`, `ps`, `lsof`, `open`) are replaced by fakes; real files, links, pipes and real zip
// packages (written here byte by byte, unpacked by the app's own controlled unpacker) are used.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { deflateRawSync, inflateSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ApplyError,
  type ApplyPlan,
  type AsyncRunner,
  type AuthorizedPlan,
  acknowledgePlan,
  atomicReplaceApp,
  authorizePlan,
  findProcessesOf,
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
import { encodePng, renderIcon, renderTrayIcon } from "../scripts/mac-icon.mjs";
import { assessPackagedApp } from "../scripts/mac-signing-readiness.mjs";
import {
  acquireLease,
  assertSameDir,
  assertSecurePath,
  checkSigningUpgrade,
  classifySigning,
  confirmDeveloperId,
  developerIdRequirement,
  developerIdRequirementArgs,
  ensurePrivateUpdatesDir,
  expandSystemLinks,
  handoffLease,
  identityFromPsResult,
  LEASE_SCHEMA,
  LOCK_FILE,
  type ProcessIdentity,
  PUBLISH_LOCK_FILE,
  readIdentityWith,
  readLease,
  readPrivateFile,
  readSigningInfo,
  releaseLease,
  type SigningInfo,
  splitIdentity,
  takeOverLease,
} from "../scripts/mac-update-core.mjs";
import {
  checkLinks,
  ensureReleaseDir,
  immutableArchiveName,
  installApp,
  publishRelease,
  readSigningKindSync,
  SHIPPED_SCRIPTS,
  signingKindFromCodesign,
  ZIP_ARGS,
} from "../scripts/package-mac.mjs";
import {
  checkEntryName,
  checkLinkTarget,
  crc32,
  dataStartOf,
  isStrictlyInside,
  resolveRealTarget,
  safeUnzip,
  sharedFdReader,
  UNZIP_LIMITS,
  UnzipError,
} from "../scripts/safe-unzip.mjs";
import { type StoppableChild, stopChild, stopChildrenForQuit, stopChildrenInOrder } from "../src/child-shutdown.js";
import { type CheckpointDb, closeLedgersCleanly } from "../src/ledger-shutdown.js";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";
import {
  APPLY_UPDATE_SWITCH,
  assertSafeAppTree,
  assertSafeStagingTree,
  checkUpdateTarget,
  compareSemver,
  copyArchiveNoFollow,
  helperEnvironment,
  isNewerVersion,
  isSafeArchiveName,
  MAX_ARCHIVE_BYTES,
  MAX_UNPACKED_BYTES,
  type ProcessRunner,
  parseSemver,
  parseUpdateIpcArgs,
  parseUpdateManifest,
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

  it("refuses entry names outside chaosland.app (absolute, .., backslash, other top folder, __MACOSX)", () => {
    expect(checkEntryName("chaosland.app/")).toEqual(["chaosland.app"]);
    expect(checkEntryName("chaosland.app/Contents/Info.plist")).toEqual(["chaosland.app", "Contents", "Info.plist"]);
    for (const name of [
      "",
      "/etc/passwd",
      "chaosland.app/../../evil",
      "../evil",
      "chaosland.app/./x",
      "chaosland.app//x",
      "chaosland.app\\..\\x",
      "other.app/Contents/x",
      "evil.txt",
      "__MACOSX/chaosland.app/._x",
      "chaosland.app/__MACOSX/x",
      "chaosland.app/a\nb",
      "chaosland.app/a\u0000b",
      `chaosland.app/${"x".repeat(300)}`,
    ]) {
      expect(() => checkEntryName(name)).toThrow(UnzipError);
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

/** One entry of a test package (written byte by byte below). */
type ZipItem = {
  readonly name: string;
  readonly type?: "file" | "dir" | "link";
  readonly data?: string | Buffer;
  readonly mode?: number;
  /** Raw Unix mode (type + permission bits) instead of the one derived from `type` / `mode`. */
  readonly rawMode?: number;
  readonly method?: 0 | 8;
  /** A lie in the headers: the declared unpacked size. */
  readonly fakeSize?: number;
  readonly madeBy?: number;
  /** Sizes and offset through the ZIP64 extra field (0x0001). */
  readonly zip64?: boolean;
  /** General-purpose flags of both headers (default 0x800: UTF-8 names). */
  readonly flags?: number;
  /** Bytes added after the compressed data (counted in both headers' compressed size). */
  readonly trailing?: Buffer;
  /** Bytes cut from the end of the compressed data (counted in both headers' compressed size). */
  readonly truncate?: number;
  /** A data descriptor after the data (use with flag bit 3). */
  readonly descriptor?: boolean;
  /** Lies in the local header only (the central directory keeps the true values). */
  readonly local?: {
    readonly signature?: number;
    readonly flags?: number;
    readonly method?: number;
    readonly name?: string;
    readonly crc?: number;
    readonly compressedSize?: number;
    readonly size?: number;
    /** The local header's own ZIP64 field: both sizes (unpacked first). */
    readonly zip64?: { readonly size: number; readonly compressedSize: number };
  };
};

/** A real zip package (PKZip): local headers, central directory, end record (optionally the ZIP64 end records). */
function buildZip(items: readonly ZipItem[], options: { readonly zip64End?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const it of items) {
    const type = it.type ?? (it.name.endsWith("/") ? "dir" : "file");
    const data = Buffer.isBuffer(it.data) ? it.data : Buffer.from(it.data ?? (type === "dir" ? "" : "x"));
    const method = it.method ?? (type === "dir" ? 0 : 8);
    let comp = method === 8 ? deflateRawSync(data) : data;
    if (it.trailing) comp = Buffer.concat([comp, it.trailing]);
    if (it.truncate) comp = comp.subarray(0, comp.length - it.truncate);
    const crc = crc32(data);
    const size = it.fakeSize ?? data.length;
    const name = Buffer.from(it.name, "utf8");
    const fmt = type === "dir" ? 0o040000 : type === "link" ? 0o120000 : 0o100000;
    const mode = it.rawMode ?? fmt + (it.mode ?? (type === "file" ? 0o644 : 0o755));
    const flags = it.flags ?? 0x800;
    const lf = it.local ?? {};
    const localName = lf.name !== undefined ? Buffer.from(lf.name, "utf8") : name;
    let localExtra = Buffer.alloc(0);
    if (lf.zip64) {
      localExtra = Buffer.alloc(20);
      localExtra.writeUInt16LE(0x0001, 0);
      localExtra.writeUInt16LE(16, 2);
      localExtra.writeBigUInt64LE(BigInt(lf.zip64.size), 4);
      localExtra.writeBigUInt64LE(BigInt(lf.zip64.compressedSize), 12);
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(lf.signature ?? 0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(lf.flags ?? flags, 6);
    local.writeUInt16LE(lf.method ?? method, 8);
    local.writeUInt32LE(lf.crc ?? crc, 14);
    local.writeUInt32LE(lf.compressedSize ?? comp.length, 18);
    local.writeUInt32LE(lf.size ?? Math.min(size, 0xfffffffe), 22);
    local.writeUInt16LE(localName.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    let descriptor = Buffer.alloc(0);
    if (it.descriptor) {
      descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(comp.length, 8);
      descriptor.writeUInt32LE(size, 12);
    }
    parts.push(local, localName, localExtra, comp, descriptor);
    let extra = Buffer.alloc(0);
    if (it.zip64) {
      extra = Buffer.alloc(28);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(size), 4);
      extra.writeBigUInt64LE(BigInt(comp.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    }
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(it.madeBy ?? 0x031e, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(it.zip64 ? 0xffffffff : comp.length, 20);
    c.writeUInt32LE(it.zip64 ? 0xffffffff : size, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt16LE(extra.length, 30);
    c.writeUInt32LE(mode * 0x10000, 38);
    c.writeUInt32LE(it.zip64 ? 0xffffffff : offset, 42);
    central.push(c, name, extra);
    offset += 30 + localName.length + localExtra.length + comp.length + descriptor.length;
  }
  const cd = Buffer.concat(central);
  const tail: Buffer[] = [];
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  if (options.zip64End) {
    const rec = Buffer.alloc(56);
    rec.writeUInt32LE(0x06064b50, 0);
    rec.writeBigUInt64LE(44n, 4);
    rec.writeUInt16LE(45, 12);
    rec.writeUInt16LE(45, 14);
    rec.writeBigUInt64LE(BigInt(items.length), 24);
    rec.writeBigUInt64LE(BigInt(items.length), 32);
    rec.writeBigUInt64LE(BigInt(cd.length), 40);
    rec.writeBigUInt64LE(BigInt(offset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(offset + cd.length), 8);
    loc.writeUInt32LE(1, 16);
    tail.push(rec, loc);
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    end.writeUInt32LE(0xffffffff, 12);
    end.writeUInt32LE(0xffffffff, 16);
  } else {
    end.writeUInt16LE(items.length, 8);
    end.writeUInt16LE(items.length, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
  }
  return Buffer.concat([...parts, cd, ...tail, end]);
}

/** The same small app as `makeFakeApp`, as package entries (with a program mode and a framework's internal link). */
function appItems(version: string, marker = version): ZipItem[] {
  const fw = "chaosland.app/Contents/Frameworks/X.framework";
  return [
    { name: "chaosland.app/" },
    { name: "chaosland.app/Contents/" },
    {
      name: "chaosland.app/Contents/Info.plist",
      data: JSON.stringify({
        CFBundleIdentifier: UPDATE_BUNDLE_ID,
        CFBundleShortVersionString: version,
        CFBundleExecutable: "chaosland",
      }),
    },
    { name: "chaosland.app/Contents/MacOS/" },
    { name: "chaosland.app/Contents/MacOS/chaosland", data: `program ${marker}`, mode: 0o755 },
    { name: "chaosland.app/Contents/Frameworks/" },
    { name: `${fw}/` },
    { name: `${fw}/Versions/` },
    { name: `${fw}/Versions/A/` },
    { name: `${fw}/Versions/A/X`, data: "framework code", mode: 0o755 },
    { name: `${fw}/Versions/Current`, type: "link", data: "A" },
    { name: `${fw}/X`, type: "link", data: "Versions/Current/X" },
  ];
}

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

const noSuchProcess = () => "no-such-process" as const;

describe("process identity: a failed lookup is never 'gone'", () => {
  it("gone only when `ps` exits 1 with no output and no error text AND kill(pid, 0) says ESRCH; else unknown", async () => {
    expect(identityFromPsResult({ status: 0, stdout: `${OLD_ID}\n` })).toEqual({ state: "alive", identity: OLD_ID });
    const clean = { status: 1, stdout: "", stderr: "" };
    expect(identityFromPsResult(clean, { pid: 42, probe: noSuchProcess })).toEqual({ state: "gone" });
    // the system still sees the process (ours or another user's), or cannot tell → never "gone"
    expect(identityFromPsResult(clean, { pid: 42, probe: () => "exists" })).toEqual({ state: "unknown" });
    expect(identityFromPsResult(clean, { pid: 42, probe: () => "error" })).toEqual({ state: "unknown" });
    // no process id to confirm with → unknown
    expect(identityFromPsResult(clean, { probe: noSuchProcess })).toEqual({ state: "unknown" });
    // `ps` exits 1 but wrote an error text (e.g. it could not read the process table) → unknown
    expect(
      identityFromPsResult(
        { status: 1, stdout: "", stderr: "ps: sysctl: Operation not permitted" },
        { pid: 42, probe: noSuchProcess },
      ),
    ).toEqual({
      state: "unknown",
    });
    // error text not known at all → unknown
    expect(identityFromPsResult({ status: 1, stdout: "" }, { pid: 42, probe: noSuchProcess })).toEqual({ state: "unknown" });
    expect(
      identityFromPsResult({ status: null, stdout: "", stderr: "", signal: "SIGTERM" }, { pid: 42, probe: noSuchProcess }),
    ).toEqual({
      state: "unknown",
    });
    expect(
      identityFromPsResult(
        { status: 1, stdout: "", stderr: "", error: new Error("spawn ENOENT") },
        { pid: 42, probe: noSuchProcess },
      ),
    ).toEqual({
      state: "unknown",
    });
    expect(identityFromPsResult({ status: 2, stdout: "", stderr: "" }, { pid: 42, probe: noSuchProcess })).toEqual({
      state: "unknown",
    });
    expect(identityFromPsResult({ status: 0, stdout: "" })).toEqual({ state: "unknown" });
    expect(identityFromPsResult({ status: 0, stdout: "a\nb" })).toEqual({ state: "unknown" });
    const failing =
      (exitCode: number | null, extra: Record<string, unknown> = { stderrEmpty: true }): AsyncRunner =>
      async () => {
        throw Object.assign(new Error("system tool failed"), { exitCode, stdout: "", ...extra });
      };
    expect(await readIdentityWith(failing(1), 42, { probe: noSuchProcess })).toEqual({ state: "gone" });
    expect(await readIdentityWith(failing(1), 42, { probe: () => "exists" })).toEqual({ state: "unknown" });
    expect(await readIdentityWith(failing(1, { stderrEmpty: false }), 42, { probe: noSuchProcess })).toEqual({
      state: "unknown",
    });
    expect(await readIdentityWith(failing(1, { stderr: "ps: error" }), 42, { probe: noSuchProcess })).toEqual({
      state: "unknown",
    });
    expect(await readIdentityWith(failing(1, {}), 42, { probe: noSuchProcess })).toEqual({ state: "unknown" });
    expect(await readIdentityWith(failing(null), 42, { probe: noSuchProcess })).toEqual({ state: "unknown" });
    expect(await readIdentityWith(async () => ({ stdout: `${OLD_ID}\n`, stderr: "" }), 42)).toEqual({
      state: "alive",
      identity: OLD_ID,
    });
    // the real system check: this test's own process exists → never "gone"
    expect(identityFromPsResult(clean, { pid: process.pid })).toEqual({ state: "unknown" });
    // `lstart` + command split (the acknowledgement carries both)
    expect(splitIdentity(OLD_ID)).toEqual({
      lstart: "Mon Dec 21 10:00:00 2026",
      command: "/Applications/chaosland.app/Contents/MacOS/chaosland",
    });
    expect(splitIdentity("Tue Dec  1 09:05:00 2026 /x/y --a=b")).toEqual({
      lstart: "Tue Dec  1 09:05:00 2026",
      command: "/x/y --a=b",
    });
    expect(splitIdentity("helper")).toBeNull();
    expect(splitIdentity(`${OLD_ID}\nmore`)).toBeNull();
  });
});

/** A `ps -o lstart= -o command=` line for a test process. */
const psLine = (name: string, lstart = "Mon Dec 21 10:00:00 2026") => `${lstart}     /x/${name}`;

type LeaseRow = { token: string; pid: number; lstart: string; command: string; state: string; nonce: string | null };

/** The lease row of a lock file, read directly with SQLite (null when free or never used). */
function leaseOf(lockPath: string): LeaseRow | null {
  if (!existsSync(lockPath)) return null;
  const db = new DatabaseSync(lockPath);
  try {
    if (!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'lease'").get()) return null;
    const row = db.prepare("SELECT token, pid, lstart, command, state, nonce FROM lease WHERE id = 1").get();
    return row ? ({ ...row } as LeaseRow) : null;
  } finally {
    db.close();
  }
}

/** Puts a lease in place directly, as another process would have left it (file created 0600 first). */
function writeLease(
  lockPath: string,
  lease: { pid: number; identity: string; state?: string; nonce?: string | null; token?: string },
): void {
  if (!existsSync(lockPath)) writeFileSync(lockPath, "", { mode: 0o600 });
  chmodSync(lockPath, 0o600);
  const parts = splitIdentity(lease.identity);
  if (!parts) throw new Error("a test lease needs a ps-like identity");
  const db = new DatabaseSync(lockPath);
  try {
    db.exec("PRAGMA journal_mode = DELETE");
    db.exec(LEASE_SCHEMA);
    db.prepare(
      "INSERT OR REPLACE INTO lease (id, token, pid, lstart, command, state, nonce, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, 0)",
    ).run(lease.token ?? "c".repeat(32), lease.pid, parts.lstart, parts.command, lease.state ?? "held", lease.nonce ?? null);
  } finally {
    db.close();
  }
}

const tokenOf = (r: { readonly state: string; readonly token?: string }): string => {
  if (r.state !== "acquired" || typeof r.token !== "string") throw new Error(`lease not acquired: ${r.state}`);
  return r.token;
};

/** Tries `chmod`; returns the mode the file really has afterwards (some systems refuse or drop special bits). */
const chmodAs = (path: string, mode: number): number => {
  try {
    chmodSync(path, mode);
  } catch {
    // e.g. macOS refuses the sticky bit on a plain file for a normal user (EFTYPE)
  }
  return lstatSync(path).mode & 0o7777;
};

describe("cross-process update lease (one SQLite file, never removed)", () => {
  it("free → taken; a live holder keeps it; a holder that certainly exited is taken over in place; unknown is fail-closed", async () => {
    const lock = join(root, LOCK_FILE);
    const a = { pid: 100, identity: psLine("A") };
    const b = { pid: 200, identity: psLine("B") };
    const ids: Record<number, ProcessIdentity> = {
      100: { state: "alive", identity: a.identity },
      200: { state: "alive", identity: b.identity },
    };
    const readIdentity = async (pid: number): Promise<ProcessIdentity> => ids[pid] ?? { state: "gone" };
    const first = await acquireLease(lock, { owner: a, readIdentity });
    const tokenA = tokenOf(first);
    expect(tokenA).toMatch(/^[0-9a-f]{32}$/);
    const file = lstatSync(lock);
    expect(file.mode & 0o7777).toBe(0o600);
    expect(leaseOf(lock)).toMatchObject({ pid: 100, command: "/x/A", state: "held", nonce: null });
    expect(await readLease(lock)).toMatchObject({ pid: 100, state: "held", token: tokenA });
    // a live holder (same start time and command) keeps it
    expect(await acquireLease(lock, { owner: b, readIdentity })).toEqual({ state: "busy" });
    // the holder's process id now runs another program (other start time) → it certainly exited → taken over in place
    ids[100] = { state: "alive", identity: psLine("A", "Tue Dec 22 08:00:00 2026") };
    const tokenB = tokenOf(await acquireLease(lock, { owner: b, readIdentity }));
    expect(leaseOf(lock)).toMatchObject({ pid: 200, command: "/x/B", state: "held" });
    // cannot tell whether the holder runs (ps failed, or an identity that is not a ps line) → never taken over
    expect(await acquireLease(lock, { owner: a, readIdentity: async () => ({ state: "unknown" }) })).toEqual({ state: "busy" });
    expect(await acquireLease(lock, { owner: a, readIdentity: async () => ({ state: "alive", identity: "garbled" }) })).toEqual({
      state: "busy",
    });
    expect(
      await acquireLease(lock, {
        owner: a,
        readIdentity: async () => {
          throw new Error("ps crashed");
        },
      }),
    ).toEqual({ state: "busy" });
    expect(leaseOf(lock)).toMatchObject({ pid: 200 });
    // an owner whose own identity is not a ps line never takes it
    expect(
      await acquireLease(lock, { owner: { pid: 300, identity: "x" }, readIdentity: async () => ({ state: "gone" }) }),
    ).toEqual({ state: "busy" });
    // only the current token releases it: A's old token does nothing
    expect(await releaseLease(lock, tokenA)).toBe(false);
    expect(await releaseLease(lock, "not-a-token")).toBe(false);
    expect(await releaseLease(lock, tokenB)).toBe(true);
    expect(leaseOf(lock)).toBeNull();
    expect(await releaseLease(lock, tokenB)).toBe(false);
    // the file itself is never removed: the very same file (device, inode) all along; no journal, -wal or -shm left
    const after = lstatSync(lock);
    expect([after.dev, after.ino]).toEqual([file.dev, file.ino]);
    expect(readdirSync(root).filter((n) => n.startsWith(LOCK_FILE))).toEqual([LOCK_FILE]);
    const db = new DatabaseSync(lock);
    expect({ ...db.prepare("PRAGMA journal_mode").get() }).toEqual({ journal_mode: "delete" });
    db.close();
    // the lease code removes no file at all and does every step in one exclusive transaction
    const core = src("scripts", "mac-update-core.mjs");
    const leaseCode = core.slice(core.indexOf("// Cross-process lease"));
    expect(leaseCode).not.toMatch(/unlink|rmSync|rename|\.reclaim/);
    expect(leaseCode).toContain('db.exec("BEGIN EXCLUSIVE")');
    expect(leaseCode).toContain("PRAGMA journal_mode = DELETE");
    expect(core).not.toMatch(/acquireLock|releaseLock|takeOverLock|RECLAIM_SUFFIX/);
  });

  it("refuses an unsafe lease file or folder as it is (link, alias, loose or special permission bits, stray -wal)", async () => {
    const dir = join(root, "locks");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const lock = join(dir, LOCK_FILE);
    const owner = { pid: 100, identity: psLine("A") };
    const readIdentity = async (): Promise<ProcessIdentity> => ({ state: "gone" });
    const busy = async () => (await acquireLease(lock, { owner, readIdentity, txnWaitMs: 0 })).state;
    // the folder: anything but exactly 0700 (special bits included) → refused, nothing created, mode left as it is
    const dirModes: number[] = [];
    for (const mode of [0o1700, 0o2700, 0o4700, 0o750, 0o755, 0o701]) {
      const actual = chmodAs(dir, mode);
      if (actual === 0o700) continue;
      dirModes.push(actual);
      expect([mode, await busy()]).toEqual([mode, "busy"]);
      expect(existsSync(lock)).toBe(false);
      expect(lstatSync(dir).mode & 0o7777).toBe(actual);
    }
    expect(dirModes).toContain(0o1700);
    chmodSync(dir, 0o700);
    expect(await busy()).toBe("acquired");
    rmSync(lock);
    // the file: anything but a plain 0600 file of this user with one name → refused, never changed
    writeFileSync(lock, "", { mode: 0o600 });
    const fileModes: number[] = [];
    for (const mode of [0o4600, 0o2600, 0o1600, 0o644, 0o640, 0o400]) {
      const actual = chmodAs(lock, mode);
      if (actual === 0o600) continue;
      fileModes.push(actual);
      expect([mode, await busy()]).toEqual([mode, "busy"]);
      expect(lstatSync(lock).mode & 0o7777).toBe(actual);
    }
    expect(fileModes).toContain(0o4600);
    chmodSync(lock, 0o600);
    linkSync(lock, join(dir, "alias"));
    expect(await busy()).toBe("busy");
    rmSync(join(dir, "alias"));
    rmSync(lock);
    writeFileSync(join(root, "elsewhere.sqlite"), "", { mode: 0o600 });
    symlinkSync(join(root, "elsewhere.sqlite"), lock);
    expect(await busy()).toBe("busy");
    expect(readFileSync(join(root, "elsewhere.sqlite"), "utf8")).toBe("");
    expect(lstatSync(lock).isSymbolicLink()).toBe(true);
    rmSync(lock);
    // a stray -wal / -shm, or a journal that is a link, is refused
    writeFileSync(`${lock}-wal`, "");
    expect(await busy()).toBe("busy");
    rmSync(`${lock}-wal`);
    symlinkSync(join(root, "elsewhere.sqlite"), `${lock}-journal`);
    expect(await busy()).toBe("busy");
    rmSync(`${lock}-journal`);
    expect(await busy()).toBe("acquired");
    // another user's folder
    expect((await acquireLease(lock, { owner, readIdentity, uid: (process.getuid?.() ?? 0) + 1, txnWaitMs: 0 })).state).toBe(
      "busy",
    );
  });

  it("concurrent callers racing for one stale lease: exactly one wins, and the winner's lease is never removed", async () => {
    const lock = join(root, LOCK_FILE);
    const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let round = 0; round < 10; round += 1) {
      writeLease(lock, { pid: 100, identity: psLine("gone-holder") });
      const ino = lstatSync(lock).ino;
      const owners = [201, 202, 203, 204, 205, 206].map((pid) => ({ pid, identity: psLine(`p${pid}`) }));
      const readIdentity = async (pid: number): Promise<ProcessIdentity> => {
        await tick(2);
        if (pid === 100) return { state: "gone" };
        return { state: "alive", identity: psLine(`p${pid}`) };
      };
      const results = await Promise.all(owners.map((owner) => acquireLease(lock, { owner, readIdentity })));
      const winners = results.flatMap((r, i) => (r.state === "acquired" ? [owners[i]?.pid] : []));
      expect(winners).toHaveLength(1);
      expect(leaseOf(lock)).toMatchObject({ pid: winners[0], state: "held" });
      expect(lstatSync(lock).ino).toBe(ino);
      expect(readdirSync(root).filter((n) => n.startsWith(LOCK_FILE))).toEqual([LOCK_FILE]);
    }
  });

  it("separate processes racing for one stale lease: exactly one wins (system file locks), the file stays", async () => {
    const lock = join(root, LOCK_FILE);
    writeLease(lock, { pid: 99_999_999, identity: psLine("gone-holder") });
    const ino = lstatSync(lock).ino;
    const coreUrl = pathToFileURL(join(APP_DIR, "scripts", "mac-update-core.mjs")).href;
    const child = join(root, "racer.mjs");
    writeFileSync(
      child,
      [
        `import { acquireLease } from ${JSON.stringify(coreUrl)};`,
        "const [lock, startAt, stale] = process.argv.slice(2);",
        "const line = (pid) => 'Mon Dec 21 10:00:00 2026     /x/racer-' + pid;",
        "const readIdentity = async (pid) => {",
        "  await new Promise((r) => setTimeout(r, 25));",
        "  return pid === Number(stale) ? { state: 'gone' } : { state: 'alive', identity: line(pid) };",
        "};",
        "while (Date.now() < Number(startAt)) {}",
        "const r = await acquireLease(lock, { owner: { pid: process.pid, identity: line(process.pid) }, readIdentity, txnWaitMs: 20000 });",
        "process.stdout.write(JSON.stringify({ pid: process.pid, state: r.state }));",
      ].join("\n"),
    );
    const startAt = Date.now() + 1500;
    const runs = Array.from(
      { length: 6 },
      () =>
        new Promise<{ pid: number; state: string }>((resolve, reject) => {
          const p = spawn(process.execPath, ["--no-warnings", child, lock, String(startAt), "99999999"], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          p.stdout.on("data", (c) => {
            out += String(c);
          });
          p.on("error", reject);
          p.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`racer exited ${code}`))));
        }),
    );
    const results = await Promise.all(runs);
    const winners = results.filter((r) => r.state === "acquired");
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r.state === "busy")).toHaveLength(5);
    expect(leaseOf(lock)).toMatchObject({ pid: winners[0]?.pid, command: `/x/racer-${winners[0]?.pid}`, state: "held" });
    expect(lstatSync(lock).ino).toBe(ino);
    expect(readdirSync(root).filter((n) => n.startsWith(LOCK_FILE))).toEqual([LOCK_FILE]);
  }, 30_000);

  it("is handed to the helper only from its exact holder, in state handoff, with exactly the plan's nonce", async () => {
    const lock = join(root, LOCK_FILE);
    const oldApp = { pid: 4242, identity: OLD_ID };
    const helper = {
      pid: 5555,
      identity: "Mon Dec 21 10:05:00 2026     /stage/chaosland.app/Contents/MacOS/chaosland --chaosland-apply-update=/x",
    };
    const nonce = "ab".repeat(32);
    const token = tokenOf(
      await acquireLease(lock, { owner: oldApp, readIdentity: async () => ({ state: "alive", identity: OLD_ID }) }),
    );
    // not yet handed off → never taken over
    await expect(takeOverLease(lock, { from: oldApp, to: helper, nonce })).rejects.toMatchObject({ code: "lock-not-held" });
    expect(await handoffLease(lock, { token: "0".repeat(32), nonce })).toBe(false);
    expect(await handoffLease(lock, { token, nonce: "short" })).toBe(false);
    expect(await handoffLease(lock, { token, nonce })).toBe(true);
    expect(leaseOf(lock)).toMatchObject({ pid: 4242, state: "handoff", nonce });
    expect(await handoffLease(lock, { token, nonce })).toBe(false);
    // other nonce, other process id, same id with another start time or command → refused, lease unchanged
    const wrong: [{ pid: number; identity: string }, string][] = [
      [oldApp, "cd".repeat(32)],
      [{ pid: 4243, identity: OLD_ID }, nonce],
      [{ pid: 4242, identity: OLD_ID.replace("10:00:00", "10:00:01") }, nonce],
      [{ pid: 4242, identity: "Mon Dec 21 10:00:00 2026     /tmp/evil" }, nonce],
    ];
    for (const [from, n] of wrong) {
      await expect(takeOverLease(lock, { from, to: helper, nonce: n })).rejects.toMatchObject({ code: "lock-not-held" });
      expect(leaseOf(lock)).toMatchObject({ pid: 4242, state: "handoff", nonce, token });
    }
    const helperToken = await takeOverLease(lock, { from: oldApp, to: helper, nonce });
    expect(helperToken).toMatch(/^[0-9a-f]{32}$/);
    expect(helperToken).not.toBe(token);
    expect(leaseOf(lock)).toMatchObject({
      pid: 5555,
      lstart: "Mon Dec 21 10:05:00 2026",
      state: "applying",
      nonce: null,
      token: helperToken,
    });
    // the same nonce cannot be replayed; the old app's token no longer releases anything; the helper's does
    await expect(takeOverLease(lock, { from: oldApp, to: helper, nonce })).rejects.toMatchObject({ code: "lock-not-held" });
    expect(await releaseLease(lock, token)).toBe(false);
    expect(await releaseLease(lock, helperToken)).toBe(true);
    expect(leaseOf(lock)).toBeNull();
    expect(existsSync(lock)).toBe(true);
  });

  it("checks a folder again by (device, inode), owner and the exact mode with special bits", () => {
    const dir = join(root, "u");
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    const st = lstatSync(dir);
    const id = { dev: st.dev, ino: st.ino };
    const uid = process.getuid?.() ?? 0;
    expect(() => assertSameDir(dir, id, { uid, mode: 0o700 })).not.toThrow();
    expect(chmodAs(dir, 0o1700)).toBe(0o1700);
    expect(() => assertSameDir(dir, id, { uid, mode: 0o700 })).toThrow();
    chmodSync(dir, 0o700);
    expect(() => assertSameDir(dir, id, { uid: uid + 1, mode: 0o700 })).toThrow();
    renameSync(dir, `${dir}-moved`);
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    expect(() => assertSameDir(dir, id, { uid, mode: 0o700 })).toThrow();
  });

  it("the updates folder must be a real 0700 folder of this user: a link, another owner or a loose mode is refused as is", () => {
    const data = join(root, "data");
    mkdirSync(data);
    const updates = ensurePrivateUpdatesDir(data);
    expect(updates).toBe(join(data, "updates"));
    expect(statSync(updates).mode & 0o777).toBe(0o700);
    // an existing folder open to others is refused and NOT tightened behind the user's back
    for (const loose of [0o755, 0o750, 0o701, 0o770]) {
      chmodSync(updates, loose);
      expect(() => ensurePrivateUpdatesDir(data)).toThrow();
      expect(() => ensurePrivateUpdatesDir(data, { create: false })).toThrow();
      expect(statSync(updates).mode & 0o777).toBe(loose);
    }
    // special bits count too (`mode & 0o7777` must be exactly 0700): sticky / set-group-id / set-user-id refused as is
    const specials: number[] = [];
    for (const special of [0o1700, 0o2700, 0o4700]) {
      const actual = chmodAs(updates, special);
      if (actual === 0o700) continue;
      specials.push(actual);
      expect([special, refusal(() => ensurePrivateUpdatesDir(data))]).toEqual([special, "other:unsafe-folder"]);
      expect(lstatSync(updates).mode & 0o7777).toBe(actual);
    }
    expect(specials).toContain(0o1700);
    chmodSync(updates, 0o700);
    expect(ensurePrivateUpdatesDir(data)).toBe(updates);
    rmSync(updates, { recursive: true });
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), updates);
    expect(() => ensurePrivateUpdatesDir(data)).toThrow();
    expect(readdirSync(join(root, "elsewhere"))).toEqual([]);
    rmSync(updates);
    // the data folder itself may not be a link, nor sit under one, nor be another user's
    symlinkSync(data, join(root, "data-link"));
    expect(() => ensurePrivateUpdatesDir(join(root, "data-link"))).toThrow();
    mkdirSync(join(root, "real-parent", "data"), { recursive: true });
    symlinkSync(join(root, "real-parent"), join(root, "parent-link"));
    expect(() => ensurePrivateUpdatesDir(join(root, "parent-link", "data"))).toThrow();
    expect(existsSync(join(root, "real-parent", "data", "updates"))).toBe(false);
    expect(() => ensurePrivateUpdatesDir(data, { uid: (process.getuid?.() ?? 0) + 1 })).toThrow();
    expect(() => ensurePrivateUpdatesDir(data, { create: false })).toThrow();
    // a level of the path that others may write to (without the sticky bit) is refused
    mkdirSync(join(root, "shared", "data"), { recursive: true });
    chmodSync(join(root, "shared"), 0o777);
    expect(() => ensurePrivateUpdatesDir(join(root, "shared", "data"))).toThrow();
    chmodSync(join(root, "shared"), 0o1777);
    expect(ensurePrivateUpdatesDir(join(root, "shared", "data"))).toBe(join(root, "shared", "data", "updates"));
    chmodSync(join(root, "shared"), 0o755);
  });

  it("every level of a private path is checked; only the fixed system links at the very top are allowed", () => {
    expect(assertSecurePath(root)).toBe(root);
    expect(() => assertSecurePath("relative/path")).toThrow();
    expect(() => assertSecurePath(`${root}/../x`)).toThrow();
    // `/tmp`, `/var`, `/etc` are spelled out only when they really are the system's own links into /private
    const tmpTop = lstatSync("/tmp");
    if (tmpTop.isSymbolicLink()) expect(expandSystemLinks("/tmp/a")).toBe("/private/tmp/a");
    else expect(expandSystemLinks("/tmp/a")).toBe("/tmp/a");
    expect(expandSystemLinks("/tmpx/a")).toBe("/tmpx/a");
    expect(expandSystemLinks("/Users/x")).toBe("/Users/x");
    mkdirSync(join(root, "a", "b"), { recursive: true });
    symlinkSync(join(root, "a"), join(root, "a-link"));
    expect(() => assertSecurePath(join(root, "a-link", "b"))).toThrow();
    expect(assertSecurePath(join(root, "a", "b"))).toBe(join(root, "a", "b"));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The service with fake system tools
// ---------------------------------------------------------------------------------------------------------------

type Calls = { file: string; args: readonly string[] }[];

const toolFailure = (exitCode: number | null, stderrEmpty = true) =>
  Object.assign(new Error("system tool failed"), { exitCode, stdout: "", stderrEmpty });

const HELPER_PID = 5555;
const HELPER_LSTART = "Mon Dec 21 10:05:00 2026";
/** The `ps` line of another update's helper (process 7777) that holds the lease. */
const OTHER_HELPER_ID = "Tue Dec 22 09:00:00 2026     /x/chaosland.app/Contents/MacOS/chaosland --chaosland-apply-update=/y";

/**
 * Fake system tools. `signing`: kind of signature per path part; `forged`: path parts whose Developer ID text does
 * NOT pass the system requirement check (`codesign -R` exits 3). `ps`: per process id — a line, null (no such
 * process), "fail" (no exit status) or "stderr" (exit 1 with an error text).
 */
function fakeRunner(opts: {
  calls: Calls;
  codesignFails?: boolean;
  signing?: Record<string, SignKind>;
  forged?: readonly string[];
  ps?: (pid: number) => string | null | "fail" | "stderr";
}): ProcessRunner {
  return async (file, args) => {
    opts.calls.push({ file, args });
    const last = args[args.length - 1] ?? "";
    if (file === "/usr/bin/plutil") return { stdout: readFileSync(last, "utf8"), stderr: "" };
    if (file === "/usr/bin/codesign") {
      if (args[0] === "-d") {
        const kind = Object.entries(opts.signing ?? {}).find(([k]) => last.includes(k))?.[1] ?? "adhoc";
        if (kind === "fail") throw toolFailure(1);
        return { stdout: "", stderr: codesignText(kind) };
      }
      if (args.some((a) => a.startsWith("-R="))) {
        if ((opts.forged ?? []).some((k) => last.includes(k))) throw toolFailure(3, false);
        return { stdout: "", stderr: "" };
      }
      if (opts.codesignFails) throw toolFailure(1);
      return { stdout: "", stderr: "" };
    }
    if (file === "/bin/ps") {
      const pid = Number(last);
      const out = opts.ps ? opts.ps(pid) : OLD_ID;
      if (out === "fail") throw toolFailure(null);
      if (out === "stderr") throw toolFailure(1, false);
      if (out === null) throw toolFailure(1);
      return { stdout: `${out}\n`, stderr: "" };
    }
    throw new Error(`unexpected tool ${file}`);
  };
}

type HelperMode = "ack" | "silent" | "exits" | "bad-nonce" | "wrong-pid" | "loose-ack" | "not-accepted" | "other-command";

/**
 * A fake helper: checks nothing, only publishes the acknowledgement the real helper publishes after its own checks
 * (with the plan's nonce, its process id and its `ps` start time / command). Returns the `ps` line of that process.
 */
function ackingHelper(program: string, planPath: string, mode: HelperMode = "ack"): string {
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as { planId: string; nonce: string };
  const command = `${program} ${APPLY_UPDATE_SWITCH}${planPath}`;
  const ack = {
    status: mode === "not-accepted" ? "refused" : "accepted",
    planId: plan.planId,
    helperPid: mode === "wrong-pid" ? 7777 : HELPER_PID,
    helperLstart: HELPER_LSTART,
    helperCommand: mode === "other-command" ? "/bin/sh -c evil" : command,
    nonce: mode === "bad-nonce" ? "0".repeat(64) : plan.nonce,
  };
  const ackPath = join(dirname(planPath), `ack-${plan.planId}.json`);
  writeFileSync(ackPath, JSON.stringify(ack), { mode: 0o600 });
  chmodSync(ackPath, mode === "loose-ack" ? 0o644 : 0o600);
  return `${HELPER_LSTART}     ${command}`;
}

function setupService(
  opts: {
    manifest?: Record<string, unknown> | null;
    zip?: Buffer | string;
    items?: ZipItem[];
    unpackVersion?: string;
    run?: Partial<Parameters<typeof fakeRunner>[0]>;
    helper?: HelperMode;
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
  const zip = opts.zip ?? buildZip(opts.items ?? appItems(opts.unpackVersion ?? "1.0.1"));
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
  let helperLine: string | null = null;
  const helperMode = opts.helper ?? "ack";
  const ps =
    opts.run?.ps ??
    ((pid: number) => {
      if (pid === HELPER_PID) return helperLine;
      return OLD_ID;
    });
  const service = new UpdateService({
    currentVersion: "1.0.0",
    platform: "darwin",
    isPackaged: true,
    execPath: join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"),
    dataDir: data,
    updateDir: feed,
    pid: 4242,
    run: fakeRunner({ calls, ...(opts.run ?? {}), ps }),
    launchHelper: (program, plan) => {
      launched.push({ program, plan });
      if (helperMode !== "silent" && helperMode !== "exits") helperLine = ackingHelper(program, plan, helperMode);
      return { pid: HELPER_PID, exited: () => helperMode === "exits" };
    },
    quit: () => {
      quits += 1;
    },
    relaunchEnv: { CHAOSLAND_DATA_DIR: data, CHAOSLAND_UPDATE_DIR: feed, PATH: "/bin" },
    ackTimeoutMs: 2000,
    probe: noSuchProcess,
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

/**
 * Nothing of an update is left: no work folder, no plan, no acknowledgement, no journal, and the lease is free (the
 * lease file itself always stays).
 */
const txnFilesIn = (data: string) => {
  const updates = join(data, "updates");
  if (!existsSync(updates)) return [];
  const names = readdirSync(updates).filter((n) => /^(stage-|plan-|ack-|ready-)|^\.update\.lock/.test(n) && n !== LOCK_FILE);
  return leaseOf(join(updates, LOCK_FILE)) ? [...names, "lease-held"] : names;
};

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
      v: 3,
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
    expect(plan.nonce).toMatch(/^[0-9a-f]{64}$/);
    // the private copy of the package is gone once unpacked; only the app remains in the work folder, unpacked by the
    // app's own unpacker (program mode kept, the framework's internal links in place)
    expect(readdirSync(plan.stageDir)).toEqual(["chaosland.app"]);
    expect(statSync(program).mode & 0o777).toBe(0o755);
    expect(readFileSync(program, "utf8")).toBe("program 1.0.1");
    const fw = join(plan.stagedAppPath, "Contents", "Frameworks", "X.framework");
    expect(lstatSync(join(fw, "Versions", "Current")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(fw, "X"), "utf8")).toBe("framework code");
    // the lease is held by this app and marked for exactly this plan's helper (state handoff + the plan's nonce)
    expect(leaseOf(join(s.updates, LOCK_FILE))).toMatchObject({ pid: 4242, state: "handoff", nonce: plan.nonce });
    expect(lstatSync(join(s.updates, LOCK_FILE)).mode & 0o7777).toBe(0o600);
    // no system tool unpacks anything
    expect(s.calls.some((c) => c.file === "/usr/bin/ditto" || c.file === "/usr/bin/zipinfo" || c.file === "/usr/bin/unzip")).toBe(
      false,
    );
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

  it("the old version quits only on the acknowledgement of exactly its helper (nonce, process id, ps identity, 0600)", async () => {
    for (const helper of ["silent", "exits", "bad-nonce", "wrong-pid", "loose-ack", "not-accepted", "other-command"] as const) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const s = setupService({ helper });
      await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "failed", message: UPDATE_TEXT.failed });
      expect([helper, s.launched.length]).toEqual([helper, 1]);
      expect([helper, s.quits()]).toEqual([helper, 0]);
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
      { opts: { unpackVersion: "0.9.0" }, code: "not-newer" },
      { opts: { unpackVersion: "1.0.2" }, code: "bad-package" },
      { opts: { run: { codesignFails: true } }, code: "bad-package" },
      { opts: { items: [...appItems("1.0.1"), { name: "chaosland.app/../evil" }] }, code: "bad-package" },
      // the running app's own signature cannot be read → fail-closed (never "no team")
      { opts: { run: { signing: { "Applications/chaosland.app": "fail" } } }, code: "failed" },
      // Developer ID → ad-hoc, → another team, → other certificate
      { opts: { run: { signing: { "Applications/chaosland.app": dev, "stage-": "adhoc" } } }, code: "bad-package" },
      {
        opts: { run: { signing: { "Applications/chaosland.app": dev, "stage-": { devId: "ZZZZZ99999" } } } },
        code: "bad-package",
      },
      { opts: { run: { signing: { "Applications/chaosland.app": dev, "stage-": { custom: "Self" } } } }, code: "bad-package" },
      // the candidate's text says Developer ID of the same team, but the system requirement check fails
      {
        opts: { run: { signing: { "Applications/chaosland.app": dev, "stage-": dev }, forged: ["stage-"] } },
        code: "bad-package",
      },
      // ad-hoc → a forged "Developer ID" (only a custom certificate in truth)
      { opts: { run: { signing: { "stage-": dev }, forged: ["stage-"] } }, code: "bad-package" },
      // Developer ID required: a forged one is not enough
      { opts: { requireDeveloperId: true, run: { signing: { "stage-": dev }, forged: ["stage-"] } }, code: "bad-package" },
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

  it("a zip bomb or an escaping link is refused by the controlled unpacker, leaving nothing behind", async () => {
    // declared bigger than the limits: refused from the central directory, nothing written
    const declared = setupService({
      items: [...appItems("1.0.1"), { name: "chaosland.app/x", fakeSize: MAX_UNPACKED_BYTES + 1 }],
    });
    await expect(declared.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(txnFilesIn(declared.data)).toEqual([]);
    // the headers lie (declared 100 bytes, 4 MiB inside): stopped while unpacking
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const lying = setupService({
      items: [...appItems("1.0.1"), { name: "chaosland.app/bomb", data: Buffer.alloc(4 * 1024 * 1024), fakeSize: 100 }],
    });
    await expect(lying.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(txnFilesIn(lying.data)).toEqual([]);
    expect(lying.launched).toEqual([]);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    mkdirSync(join(root, "outside"));
    const escaping = setupService({
      items: [...appItems("1.0.1"), { name: "chaosland.app/Contents/out", type: "link", data: "../../../../outside" }],
    });
    await expect(escaping.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(txnFilesIn(escaping.data)).toEqual([]);
    expect(readdirSync(join(root, "outside"))).toEqual([]);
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
    writeFileSync(picked, buildZip(appItems("1.0.1")));
    await expect(s.service.installFromFile(join(root, "picked.dmg"))).rejects.toMatchObject({ code: "bad-package" });
    await expect(s.service.installFromFile("relative.zip")).rejects.toMatchObject({ code: "bad-package" });
    expect((await s.service.installFromFile(picked)).status).toBe("restarting");
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const t = setupService({ manifest: null });
    writeFileSync(join(root, "same.zip"), buildZip(appItems("1.0.0")));
    await expect(t.service.installFromFile(join(root, "same.zip"))).rejects.toMatchObject({ code: "not-newer" });
  });

  it("the package dialog runs inside the update lock: one dialog at a time, errors become one fixed line", async () => {
    const s = setupService({ manifest: null });
    writeFileSync(join(root, "picked.zip"), buildZip(appItems("1.0.1")));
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

  it("an update in progress elsewhere (lease held by a live process) refuses a second install", async () => {
    const s = setupService({ run: { ps: (pid) => (pid === 7777 ? OTHER_HELPER_ID : OLD_ID) } });
    mkdirSync(s.updates, { mode: 0o700 });
    chmodSync(s.updates, 0o700);
    writeLease(join(s.updates, LOCK_FILE), { pid: 7777, identity: OTHER_HELPER_ID, state: "applying" });
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "busy" });
    expect(s.launched).toEqual([]);
    expect(leaseOf(join(s.updates, LOCK_FILE))).toMatchObject({ pid: 7777, state: "applying" });
  });

  it("startup cleans only while holding the lock: an active update's work folder is never touched", async () => {
    const s = setupService({ run: { ps: (pid) => (pid === 7777 ? OTHER_HELPER_ID : OLD_ID) } });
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
    // the helper of an update in progress holds the lease
    chmodSync(updates, 0o700);
    writeLease(join(updates, LOCK_FILE), { pid: 7777, identity: OTHER_HELPER_ID, state: "applying" });
    expect(await s.service.startup()).toEqual({ leftovers: 0, pending: true });
    expect(existsSync(stale)).toBe(true);
    expect(existsSync(join(updates, `plan-${id}.json`))).toBe(true);
    // without the lock the outcome file is neither read nor removed (the helper may still be writing it)
    expect(existsSync(join(updates, "update-result.json"))).toBe(true);
    expect(s.service.getState().status).not.toBe("done");

    // the helper has finished (its process is gone): the retry takes the lock and cleans up
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const t = setupService({ run: { ps: (pid) => (pid === 7777 ? null : OLD_ID) } });
    mkdirSync(t.updates, { mode: 0o700 });
    mkdirSync(join(t.updates, `stage-${id}`, "chaosland.app"), { recursive: true });
    writeFileSync(join(t.updates, `plan-${id}.json`), "{}");
    writeFileSync(join(t.updates, "update-result.json"), JSON.stringify({ outcome: "updated", version: "1.0.0", at: "x" }));
    mkdirSync(join(t.updates, "keep-me"));
    mkdirSync(join(root, "victim"));
    writeFileSync(join(root, "victim", "precious"), "x");
    symlinkSync(join(root, "victim"), join(t.updates, "stage-99999999-2222-3333-4444-555555555555"));
    chmodSync(t.updates, 0o700);
    writeLease(join(t.updates, LOCK_FILE), { pid: 7777, identity: OTHER_HELPER_ID, state: "applying" });
    expect(await t.service.cleanupLeftovers()).toEqual({ leftovers: 1, pending: false });
    expect(readdirSync(t.updates).sort()).toEqual([LOCK_FILE, "keep-me", "stage-99999999-2222-3333-4444-555555555555"]);
    // the gone helper's lease was taken over in place and then released (the file stays)
    expect(leaseOf(join(t.updates, LOCK_FILE))).toBeNull();
    // read (shown once) and removed only now, while holding the lock
    expect(t.service.getState()).toMatchObject({ status: "done", label: "已升级到 v1.0.0" });
    expect(readFileSync(join(root, "victim", "precious"), "utf8")).toBe("x");

    // cannot tell whether the lock holder still runs (ps fails) → nothing is removed
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const u = setupService({ run: { ps: (pid) => (pid === 7777 ? "fail" : OLD_ID) } });
    mkdirSync(join(u.updates, `stage-${id}`), { recursive: true, mode: 0o700 });
    chmodSync(u.updates, 0o700);
    writeLease(join(u.updates, LOCK_FILE), { pid: 7777, identity: OTHER_HELPER_ID, state: "applying" });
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
const NONCE = "ab".repeat(32);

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
    v: 3,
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
    nonce: NONCE,
  };
  const planPath = join(updates, `plan-${PLAN_ID}.json`);
  writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
  chmodSync(planPath, 0o600);
  // the old app holds the lease and has marked it for this plan's helper
  writeLease(join(updates, LOCK_FILE), { pid: 4242, identity: OLD_ID, state: "handoff", nonce: NONCE });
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
        label: "plan mode is not exactly 0600 (0400)",
        code: "bad-plan",
        make: (w) => {
          chmodSync(w.planPath, 0o400);
          return undefined;
        },
      },
      {
        label: "plan mode is not exactly 0600 (0700)",
        code: "bad-plan",
        make: (w) => {
          chmodSync(w.planPath, 0o700);
          return undefined;
        },
      },
      {
        label: "plan without its nonce",
        code: "bad-plan",
        make: (w) => {
          const { nonce: _n, ...rest } = w.plan;
          rmSync(w.planPath);
          writeFileSync(w.planPath, JSON.stringify(rest), { mode: 0o600 });
          return undefined;
        },
      },
      {
        label: "this helper is another program inside the staged app's MacOS folder (not its CFBundleExecutable)",
        code: "not-staged-helper",
        make: (w) => {
          const other = join(w.plan.stagedAppPath, "Contents", "MacOS", "chaosland Helper");
          writeFileSync(other, "other program");
          return { execPath: other };
        },
      },
      {
        label: "the staged app names another program as its CFBundleExecutable",
        code: "not-staged-helper",
        make: (w) => {
          const plist = join(w.plan.stagedAppPath, "Contents", "Info.plist");
          writeFileSync(join(w.plan.stagedAppPath, "Contents", "MacOS", "other"), "other program");
          writeFileSync(
            plist,
            readFileSync(plist, "utf8").replace('"CFBundleExecutable":"chaosland"', '"CFBundleExecutable":"other"'),
          );
          return undefined;
        },
      },
      {
        label: "CFBundleExecutable with a parent step",
        code: "not-chaosland",
        make: (w) => {
          const plist = join(w.plan.stagedAppPath, "Contents", "Info.plist");
          writeFileSync(
            plist,
            readFileSync(plist, "utf8").replace('"CFBundleExecutable":"chaosland"', '"CFBundleExecutable":"a..b"'),
          );
          return undefined;
        },
      },
      {
        label: "updates folder under a linked folder",
        code: "unsafe-folder",
        make: (w) => {
          symlinkSync(w.data, join(root, "data-link"));
          return { planPath: join(root, "data-link", "updates", `plan-${PLAN_ID}.json`) };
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

  it("refuses a plan file or updates folder with any special permission bit (mode & 0o7777), with zero writes", () => {
    const cases: [string, (w: HelperWorld) => number, string][] = [
      ["plan set-user-id 4600", (w) => chmodAs(w.planPath, 0o4600), "bad-plan"],
      ["plan set-group-id 2600", (w) => chmodAs(w.planPath, 0o2600), "bad-plan"],
      ["plan sticky 1600", (w) => chmodAs(w.planPath, 0o1600), "bad-plan"],
      ["updates sticky 1700", (w) => chmodAs(w.updates, 0o1700), "unsafe-folder"],
      ["updates set-group-id 2700", (w) => chmodAs(w.updates, 0o2700), "unsafe-folder"],
      ["updates set-user-id 4700", (w) => chmodAs(w.updates, 0o4700), "unsafe-folder"],
    ];
    const produced: string[] = [];
    for (const [label, make, expected] of cases) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const actual = make(w);
      // the system refused or dropped that bit for a normal user: nothing special to refuse on this system
      if (actual === 0o600 || actual === 0o700) continue;
      produced.push(label);
      const before = snapshot(root);
      let code: string | null = null;
      try {
        authorizePlan(w.planPath, { execPath: w.execPath, runSync: w.runSync });
      } catch (error) {
        code = error instanceof ApplyError ? error.code : String(error);
      }
      expect([label, code]).toEqual([label, expected]);
      expect([label, snapshot(root)]).toEqual([label, before]);
    }
    expect(produced).toEqual(expect.arrayContaining(["plan set-user-id 4600", "updates sticky 1700"]));
    // the shared reader compares all twelve bits too
    const f = join(root, "f");
    writeFileSync(f, "x", { mode: 0o600 });
    expect(readPrivateFile(f, 10, { exactMode: 0o600 })?.bytes.toString()).toBe("x");
    chmodSync(f, 0o4600);
    expect(() => readPrivateFile(f, 10, { exactMode: 0o600 })).toThrow();
    for (const file of ["mac-update-core.mjs", "apply-mac-update.mjs"]) {
      expect(src("scripts", file)).not.toMatch(/mode & 0o777\)/);
    }
  });

  it("refuses when the old process is not the installed app (other program, other identity, unreadable)", () => {
    const other = () => join(root, "Other.app", "Contents", "MacOS", "chaosland");
    const worlds: [string, Parameters<typeof helperWorld>[0]][] = [
      ["program outside the installed app", { lsof: other }],
      [
        "another program inside the installed app's MacOS folder (not its CFBundleExecutable)",
        { lsof: () => join(root, "Applications", "chaosland.app", "Contents", "MacOS", "chaosland Helper") },
      ],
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
      writeFileSync(join(w.apps, "chaosland.app", "Contents", "MacOS", "chaosland Helper"), "helper program");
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
      { nonce: "short" },
      { nonce: "AB".repeat(32) },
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
    /** Path parts whose Developer ID text fails the system requirement check. */
    forged?: readonly string[];
    codesignFails?: boolean;
    /** The relaunched new app writes its ready receipt. */
    newAppReady?: boolean;
    /**
     * How the relaunched new app (when it does not become ready) reacts: stops on the polite request, only on the
     * force-stop, never, or the process list cannot be read at all.
     */
    newApp?: "exits-on-term" | "exits-on-kill" | "never" | "unlisted";
    /** `lsof` for the new app's process: cannot tell (null), fails (throws) or names nothing. */
    lsof?: "null" | "throw" | "empty";
    mutateCopy?: (prepared: string) => void;
    /** "env": not given, so taken from CHAOSLAND_REQUIRE_DEVELOPER_ID of this process. */
    requireDeveloperId?: boolean | "env";
  };

  const HELPER_ID = `${HELPER_LSTART}     /stage/chaosland.app/Contents/MacOS/chaosland --chaosland-apply-update=/x`;
  const NEW_PID = 6666;
  const NEW_ID = "Mon Dec 21 10:06:00 2026     /Applications/chaosland.app/Contents/MacOS/chaosland";

  function fakeApplyDeps(w: HelperWorld, opts: FakeOpts = {}) {
    const runs: { file: string; args: readonly string[] }[] = [];
    const signals: string[] = [];
    let renameCount = 0;
    let clock = 0;
    let newAlive = false;
    const newExe = join(w.apps, "chaosland.app", "Contents", "MacOS", "chaosland");
    return {
      runs,
      signals,
      deps: {
        pid: HELPER_PID,
        readIdentity: async (pid: number): Promise<ProcessIdentity> => {
          if (pid === HELPER_PID) return { state: "alive", identity: HELPER_ID };
          if (pid === NEW_PID) return newAlive ? { state: "alive", identity: NEW_ID } : { state: "gone" };
          return opts.old ? opts.old() : { state: "gone" };
        },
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
            if (args.some((a) => a.startsWith("-R="))) {
              if ((opts.forged ?? []).some((k) => last.includes(k))) throw toolFailure(3, false);
              return { stdout: "", stderr: "" };
            }
            if (opts.codesignFails) throw toolFailure(1);
          }
          if (file === "/usr/bin/plutil") return { stdout: readFileSync(last, "utf8"), stderr: "" };
          if (file === "/usr/bin/open" && args.includes(`${TXN_ENV}=${PLAN_ID}`)) {
            if (opts.newAppReady !== false) {
              writeFileSync(readyPathOf(w.plan), JSON.stringify({ planId: PLAN_ID, version: "1.0.1", pid: NEW_PID }), {
                mode: 0o600,
              });
            } else {
              newAlive = true;
            }
          }
          if (file === "/bin/ps") {
            if (opts.newApp === "unlisted") throw toolFailure(1, false);
            const lines = [`    1 /sbin/launchd`, `${HELPER_PID} ${w.execPath} --chaosland-apply-update=${w.planPath}`];
            // a look-alike whose command line claims the app's path, but whose program file is something else
            lines.push(`  9999 ${newExe} --pretend`);
            if (newAlive) lines.push(`${NEW_PID} ${newExe}`);
            return { stdout: `${lines.join("\n")}\n`, stderr: "" };
          }
          return { stdout: "", stderr: "" };
        },
        programOf: (pid: number): string | null => {
          if (pid === NEW_PID && newAlive) {
            if (opts.lsof === "null") return null;
            if (opts.lsof === "throw") throw new Error("lsof timed out");
            if (opts.lsof === "empty") return "";
            return newExe;
          }
          return pid === 9999 ? "/bin/sleep" : null;
        },
        signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => {
          signals.push(`${sig} ${pid}`);
          if (pid !== NEW_PID) return;
          const mode = opts.newApp ?? "exits-on-term";
          if (sig === "SIGTERM" && mode === "exits-on-term") newAlive = false;
          if (sig === "SIGKILL" && (mode === "exits-on-term" || mode === "exits-on-kill")) newAlive = false;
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
        ...(opts.requireDeveloperId === "env" ? {} : { requireDeveloperId: opts.requireDeveloperId ?? false }),
      },
      newAppAlive: () => newAlive,
    };
  }

  const program = (app: string) => readFileSync(join(app, "Contents", "MacOS", "chaosland"), "utf8");
  const resultOf = (w: HelperWorld) => JSON.parse(readFileSync(join(w.updates, "update-result.json"), "utf8"));
  const authorized = (w: HelperWorld): AuthorizedPlan => authorizePlan(w.planPath, { execPath: w.execPath, runSync: w.runSync });

  it("waits by (process id, start time, command); a failed lookup is not an exit; the old app is never signalled", async () => {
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
    // the only signal ever sent goes through the identity-checked sender, to the new app's own processes
    const helper = src("scripts", "apply-mac-update.mjs");
    expect(helper.match(/process\.kill\(/g)).toHaveLength(1);
    expect(helper).toContain("signal: (pid, sig) => process.kill(pid, sig),");
    expect(helper.match(/d\.signal\(/g)).toHaveLength(1);
    const sender = helper.slice(
      helper.indexOf("async function signalVerified"),
      helper.indexOf("export async function stopNewApp"),
    );
    expect(sender).toContain('if (who.state !== "alive" || who.identity !== p.identity) return;');
    expect(helper.slice(helper.indexOf("export async function waitForProcessExit"), helper.indexOf("// 3–4."))).not.toMatch(
      /signal|kill/,
    );
  });

  it("acknowledges only after taking over the lock from the old app", async () => {
    const w = helperWorld();
    const a = authorized(w);
    const { deps } = fakeApplyDeps(w);
    const owner = await acknowledgePlan(a, deps);
    expect(owner).toEqual({ pid: HELPER_PID, identity: HELPER_ID, token: expect.stringMatching(/^[0-9a-f]{32}$/) });
    const ackFile = join(w.updates, `ack-${PLAN_ID}.json`);
    expect(JSON.parse(readFileSync(ackFile, "utf8"))).toEqual({
      status: "accepted",
      planId: PLAN_ID,
      helperPid: HELPER_PID,
      helperLstart: HELPER_LSTART,
      helperCommand: "/stage/chaosland.app/Contents/MacOS/chaosland --chaosland-apply-update=/x",
      nonce: NONCE,
    });
    // published in one step from a private temporary file: exactly 0600, one name, no temporary file left
    expect(statSync(ackFile).mode & 0o777).toBe(0o600);
    expect(statSync(ackFile).nlink).toBe(1);
    expect(readdirSync(w.updates).filter((n) => n.includes(".tmp"))).toEqual([]);
    expect(leaseOf(join(w.updates, LOCK_FILE))).toMatchObject({
      pid: 5555,
      state: "applying",
      nonce: null,
      token: owner.token,
    });
    // the lease is not handed to this plan by the old app → no acknowledgement, nothing changed
    const notHanded: [string, (lock: string) => void][] = [
      ["free", (lock) => writeLease(lock, { pid: 4242, identity: OLD_ID }) /* replaced just below */],
      ["held, not handed off", (lock) => writeLease(lock, { pid: 4242, identity: OLD_ID, state: "held" })],
      ["another nonce", (lock) => writeLease(lock, { pid: 4242, identity: OLD_ID, state: "handoff", nonce: "cd".repeat(32) })],
      ["another process", (lock) => writeLease(lock, { pid: 4343, identity: OLD_ID, state: "handoff", nonce: NONCE })],
      [
        "same id, other start time",
        (lock) =>
          writeLease(lock, { pid: 4242, identity: OLD_ID.replace("10:00:00", "09:59:59"), state: "handoff", nonce: NONCE }),
      ],
      ["already applying", (lock) => writeLease(lock, { pid: 4242, identity: OLD_ID, state: "applying" })],
    ];
    for (const [label, make] of notHanded) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const v = helperWorld();
      const b = authorized(v);
      const lock = join(v.updates, LOCK_FILE);
      make(lock);
      if (label === "free") {
        const db = new DatabaseSync(lock);
        db.exec("DELETE FROM lease");
        db.close();
      }
      const before = leaseOf(lock);
      await expect(acknowledgePlan(b, fakeApplyDeps(v).deps)).rejects.toMatchObject({ code: "lock-not-held" });
      expect([label, existsSync(join(v.updates, `ack-${PLAN_ID}.json`))]).toEqual([label, false]);
      expect([label, leaseOf(lock)]).toEqual([label, before]);
      expect(await runAuthorizedApply(b, fakeApplyDeps(v).deps)).toBe(2);
      expect(program(join(v.apps, "chaosland.app"))).toBe("program 1.0.0");
    }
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
    // plan, acknowledgement and receipt are gone and the lease is free (its file stays); the work folder (this
    // helper's own program) stays for the next start
    expect(readdirSync(w.updates).sort()).toEqual([LOCK_FILE, `stage-${PLAN_ID}`, "update-result.json"]);
    expect(leaseOf(join(w.updates, LOCK_FILE))).toBeNull();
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

  it("the new app does not become ready: it is stopped and confirmed gone first, then the backup is put back", async () => {
    for (const [newApp, expected] of [
      ["exits-on-term", ["SIGTERM 6666"]],
      ["exits-on-kill", ["SIGTERM 6666", "SIGKILL 6666"]],
    ] as const) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const f = fakeApplyDeps(w, { newAppReady: false, newApp });
      expect(await runAuthorizedApply(authorized(w), f.deps)).toBe(1);
      expect([newApp, f.signals]).toEqual([newApp, expected]);
      expect(f.newAppAlive()).toBe(false);
      expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.0");
      expect(readdirSync(w.apps)).toEqual(["chaosland.app"]);
      expect(resultOf(w)).toMatchObject({ outcome: "rolled-back" });
      // the old app is opened only after the new one is gone
      const order = f.runs.map((r) => (r.file === "/usr/bin/open" ? `open:${r.args.includes(`${TXN_ENV}=${PLAN_ID}`)}` : r.file));
      expect(order.indexOf("open:false")).toBeGreaterThan(order.lastIndexOf("/bin/ps"));
      expect(order.filter((o) => o.startsWith("open:"))).toEqual(["open:true", "open:false"]);
      expect(leaseOf(join(w.updates, LOCK_FILE))).toBeNull();
    }
  });

  it("the new app cannot be confirmed gone: nothing is put back or opened, rollback-blocked, backup kept", async () => {
    for (const newApp of ["never", "unlisted"] as const) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const f = fakeApplyDeps(w, { newAppReady: false, newApp });
      expect(await runAuthorizedApply(authorized(w), f.deps)).toBe(1);
      expect([newApp, resultOf(w).outcome]).toEqual([newApp, "rollback-blocked"]);
      // the new version stays in place (it may still be running); the old one is kept, complete, as the backup
      expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.1");
      const kept = readdirSync(w.apps).filter((n) => n.startsWith(".chaosland-old-"));
      expect(kept).toHaveLength(1);
      expect(program(join(w.apps, kept[0] as string))).toBe("program 1.0.0");
      // the old app is not opened (it would fight the new one for the single-instance lock)
      expect(f.runs.filter((r) => r.file === "/usr/bin/open").map((r) => r.args.includes(`${TXN_ENV}=${PLAN_ID}`))).toEqual([
        true,
      ]);
      // only the verified new-app process was ever signalled (never the look-alike, never the helper)
      expect(f.signals.every((x) => x.endsWith(" 6666"))).toBe(true);
      expect(newApp === "never" ? f.signals : []).toEqual(newApp === "never" ? ["SIGTERM 6666", "SIGKILL 6666"] : []);
    }
  });

  it("rollback scan is fail-closed: lsof cannot tell a candidate's program → never skipped, rollback-blocked, backup kept", async () => {
    for (const lsof of ["null", "throw", "empty"] as const) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const f = fakeApplyDeps(w, { newAppReady: false, lsof });
      expect(await runAuthorizedApply(authorized(w), f.deps)).toBe(1);
      expect([lsof, resultOf(w).outcome]).toEqual([lsof, "rollback-blocked"]);
      // nothing signalled, nothing put back, the old app not opened: the unknown process may be the new app
      expect([lsof, f.signals]).toEqual([lsof, []]);
      expect(f.newAppAlive()).toBe(true);
      expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.1");
      const kept = readdirSync(w.apps).filter((n) => n.startsWith(".chaosland-old-"));
      expect(kept).toHaveLength(1);
      expect(program(join(w.apps, kept[0] as string))).toBe("program 1.0.0");
      expect(f.runs.filter((r) => r.file === "/usr/bin/open").map((r) => r.args.includes(`${TXN_ENV}=${PLAN_ID}`))).toEqual([
        true,
      ]);
      expect(leaseOf(join(w.updates, LOCK_FILE))).toBeNull();
    }
    // the scan itself
    const exe = "/Applications/chaosland.app/Contents/MacOS/chaosland";
    const listing =
      (lines: string[]): AsyncRunner =>
      async () => ({ stdout: `${lines.join("\n")}\n`, stderr: "" });
    const readIdentity = async (pid: number): Promise<ProcessIdentity> => ({ state: "alive", identity: `${NEW_ID} ${pid}` });
    const base = { readIdentity, pid: 1 };
    const failing: AsyncRunner = async () => {
      throw toolFailure(1, false);
    };
    expect(await findProcessesOf(exe, { ...base, run: failing, programOf: () => exe })).toBeNull();
    const two = listing([`10 ${exe}`, `11 ${exe} --x`]);
    expect(await findProcessesOf(exe, { ...base, run: two, programOf: (pid) => (pid === 10 ? exe : null) })).toBeNull();
    expect(
      await findProcessesOf(exe, {
        ...base,
        run: two,
        programOf: (pid) => {
          if (pid === 11) throw new Error("timeout");
          return exe;
        },
      }),
    ).toBeNull();
    // a candidate whose real program is known to be something else is not the new app; others are never looked up
    const looked: number[] = [];
    expect(
      await findProcessesOf(exe, {
        ...base,
        run: listing(["20 /bin/zsh", `10 ${exe}`, `11 ${exe} --x`]),
        programOf: (pid) => {
          looked.push(pid);
          return pid === 10 ? exe : "/bin/sleep";
        },
      }),
    ).toEqual([{ pid: 10, identity: `${NEW_ID} 10` }]);
    expect(looked).toEqual([10, 11]);
  });

  it("right before the swap the updates folder is checked again: swapped, loosened or special bits → copy removed, app untouched", async () => {
    const changes: [string, (w: HelperWorld) => void][] = [
      [
        "swapped for another folder (other device / inode)",
        (w) => {
          renameSync(w.updates, `${w.updates}-moved`);
          mkdirSync(w.updates, { mode: 0o700 });
          chmodSync(w.updates, 0o700);
        },
      ],
      ["sticky bit added (0o1700)", (w) => chmodSync(w.updates, 0o1700)],
      ["opened to the group (0o750)", (w) => chmodSync(w.updates, 0o750)],
    ];
    for (const [label, change] of changes) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const w = helperWorld();
      const f = fakeApplyDeps(w);
      const run = f.deps.run;
      let changed = false;
      f.deps.run = async (file, args) => {
        // the copy is made; while its signature is being checked the folder changes underneath
        if (file === "/usr/bin/codesign" && args[0] === "--verify" && !changed) {
          changed = true;
          change(w);
        }
        return run(file, args);
      };
      expect([label, await runAuthorizedApply(authorized(w), f.deps)]).toEqual([label, 1]);
      expect(changed).toBe(true);
      // never swapped: the installed app is the old one, the copy is gone, no backup was made
      expect([label, program(join(w.apps, "chaosland.app"))]).toEqual([label, "program 1.0.0"]);
      expect([label, readdirSync(w.apps)]).toEqual([label, ["chaosland.app"]]);
      // nothing written into a folder that is not the authorized one; only the old app is opened again
      expect([label, existsSync(join(w.updates, "update-result.json"))]).toEqual([label, false]);
      expect(f.runs.filter((r) => r.file === "/usr/bin/open").map((r) => r.args.includes(`${TXN_ENV}=${PLAN_ID}`))).toEqual([
        false,
      ]);
      chmodSync(w.updates, 0o700);
    }
    const helper = src("scripts", "apply-mac-update.mjs");
    const prepare = helper.slice(helper.indexOf("await verifyFinalCopy({ prepared"), helper.indexOf("// 4. The swap."));
    expect(prepare).toContain('if (!sameFolderAs(authorized, d.uid)) throw new ApplyError("folder-changed");');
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

  it("the final copy follows CHAOSLAND_REQUIRE_DEVELOPER_ID handed on by the app, with the system requirement check", async () => {
    const previous = process.env.CHAOSLAND_REQUIRE_DEVELOPER_ID;
    try {
      // the app hands the policy on to the helper's environment
      expect(helperEnvironment({ CHAOSLAND_REQUIRE_DEVELOPER_ID: "1", HOME: "/Users/x", SECRET_TOKEN: "s" })).toEqual({
        PATH: "/usr/bin:/bin",
        HOME: "/Users/x",
        CHAOSLAND_REQUIRE_DEVELOPER_ID: "1",
      });
      expect(helperEnvironment({ HOME: "/Users/x" })).toEqual({ PATH: "/usr/bin:/bin", HOME: "/Users/x" });
      const main = src("src", "main.ts");
      const launch = main.slice(main.indexOf("function launchUpdateHelper"), main.indexOf("function scheduleUpdateCleanup"));
      expect(launch).toContain("const env = helperEnvironment(process.env);");
      expect(launch).toContain("return { pid: child.pid, exited: () => exited };");
      // in the helper (no explicit setting): the environment value decides; an ad-hoc copy is refused
      process.env.CHAOSLAND_REQUIRE_DEVELOPER_ID = "1";
      const w = helperWorld();
      const f = fakeApplyDeps(w, { requireDeveloperId: "env" });
      expect(await runAuthorizedApply(authorized(w), f.deps)).toBe(1);
      expect(resultOf(w).outcome).toBe("rolled-back");
      expect(program(join(w.apps, "chaosland.app"))).toBe("program 1.0.0");
      // a Developer ID copy whose text is right but whose system requirement check fails is refused too
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const v = helperWorld();
      const dev = { devId: "ABCDE12345" };
      const forged = fakeApplyDeps(v, {
        requireDeveloperId: "env",
        signing: { "Applications/chaosland.app": "adhoc", ".chaosland-new-": dev },
        forged: [".chaosland-new-"],
      });
      expect(await runAuthorizedApply(authorized(v), forged.deps)).toBe(1);
      expect(resultOf(v).outcome).toBe("rolled-back");
      expect(forged.runs.some((r) => r.file === "/usr/bin/codesign" && r.args.some((a) => a.startsWith("-R=")))).toBe(true);
      // a real Developer ID copy (requirement check passes) is accepted under the same policy
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const u = helperWorld();
      const real = fakeApplyDeps(u, { requireDeveloperId: "env", signing: { ".chaosland-new-": dev } });
      expect(await runAuthorizedApply(authorized(u), real.deps)).toBe(0);
      expect(program(join(u.apps, "chaosland.app"))).toBe("program 1.0.1");
    } finally {
      if (previous === undefined) delete process.env.CHAOSLAND_REQUIRE_DEVELOPER_ID;
      else process.env.CHAOSLAND_REQUIRE_DEVELOPER_ID = previous;
    }
  });

  it("the updates folder swapped after the checks (same path, other folder): no acknowledgement, nothing written", async () => {
    const w = helperWorld();
    const a = authorized(w);
    expect(a.folder).toEqual({ dev: statSync(w.updates).dev, ino: statSync(w.updates).ino });
    expect(a.newExecutable).toBe("chaosland");
    // the folder is moved away and an identical-looking one put in its place
    execFileSync("mv", [w.updates, join(w.data, "moved")]);
    cpSync(join(w.data, "moved"), w.updates, { recursive: true });
    chmodSync(w.updates, 0o700);
    const before = snapshot(root);
    await expect(acknowledgePlan(a, fakeApplyDeps(w).deps)).rejects.toMatchObject({ code: "unsafe-folder" });
    expect(snapshot(root)).toBe(before);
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
    // static/app-icon.png stays pixel-identical to mac-icon.mjs (comparing IHDR + inflated IDAT scanlines so
    // Node/zlib deflate differences between Node 22 and Node 24 never cause spurious failures) and is wired into main.ts
    const unpackPng = (buf: Buffer) => {
      expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      let ihdr: Buffer | null = null;
      const idat: Buffer[] = [];
      for (let off = 8; off + 12 <= buf.length; ) {
        const len = buf.readUInt32BE(off);
        const type = buf.subarray(off + 4, off + 8).toString("ascii");
        const data = buf.subarray(off + 8, off + 8 + len);
        if (type === "IHDR") ihdr = data;
        else if (type === "IDAT") idat.push(data);
        off += 12 + len;
      }
      expect(ihdr).not.toBeNull();
      return { ihdr: ihdr as Buffer, raw: inflateSync(Buffer.concat(idat)) };
    };
    const shipped = unpackPng(readFileSync(join(APP_DIR, "static", "app-icon.png")));
    const expected = unpackPng(encodePng(512, 512, renderIcon(512)));
    expect(shipped.ihdr.equals(expected.ihdr)).toBe(true);
    expect(shipped.raw.equals(expected.raw)).toBe(true);
    for (const [name, size] of [
      ["trayTemplate.png", 18],
      ["trayTemplate@2x.png", 36],
    ] as const) {
      const shippedTray = unpackPng(readFileSync(join(APP_DIR, "static", name)));
      const expectedTray = unpackPng(encodePng(size, size, renderTrayIcon(size)));
      expect(shippedTray.ihdr.equals(expectedTray.ihdr)).toBe(true);
      expect(shippedTray.raw.equals(expectedTray.raw)).toBe(true);
    }
    expect(src("src", "main.ts")).toContain("app.dock.setIcon");
  });

  it("valid semver version, release outputs ignored by git, scripts wired, fuses and signing checks present", () => {
    const desktop = JSON.parse(src("package.json"));
    expect(parseSemver(desktop.version)).not.toBeNull();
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
      "[...ZIP_ARGS, appPath, building]",
      "CFBundleIdentifier",
      "LSMinimumSystemVersion",
    ]) {
      expect(pack).toContain(needle);
    }
    // the package carries no side data (no __MACOSX), exactly what the app's own unpacker accepts
    expect(ZIP_ARGS).toEqual(["-c", "-k", "--norsrc", "--noextattr", "--noqtn", "--noacl", "--keepParent"]);
    expect(pack).not.toContain("--sequesterRsrc");
    // the helper, the rules it shares with the app and the unpacker ship inside the app
    expect([...SHIPPED_SCRIPTS].sort()).toEqual(["apply-mac-update.mjs", "mac-update-core.mjs", "safe-unzip.mjs"]);
    // the signature label comes from the signature actually made (codesign must succeed; -R for Developer ID)
    expect(pack).not.toContain('return formal ? "developer-id" : "adhoc"');
    expect(pack).toContain("kind = readSigningKindSync(appPath);");
    // only one environment value is read, and none is printed
    expect(pack.match(/process\.env\.[A-Z_]+/g)?.filter((k) => k !== "process.env.npm_execpath")).toEqual([
      "process.env.APPLE_SIGNING_IDENTITY",
    ]);
  });

  it("--publish: immutable fingerprint names, an atomic description under a lock, only unreferenced packages removed", async () => {
    const releases = join(root, "releases");
    const me = { state: "alive", identity: psLine("publisher") } as const;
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
    expect(readdirSync(releases).sort()).toEqual(
      [PUBLISH_LOCK_FILE, v2.manifest.archive, v3.manifest.archive, "latest-mac.json"].sort(),
    );
    // no temporary file is left behind; the lease file stays (never removed) and the lease is free
    expect(readdirSync(releases).filter((n) => n.startsWith("."))).toEqual([PUBLISH_LOCK_FILE]);
    expect(PUBLISH_LOCK_FILE).toBe(".publish.lock.sqlite");
    expect(leaseOf(join(releases, PUBLISH_LOCK_FILE))).toBeNull();
    expect(lstatSync(join(releases, PUBLISH_LOCK_FILE)).mode & 0o7777).toBe(0o600);
    // another publisher holds the lease → waits, then gives up without touching the description
    writeLease(join(releases, PUBLISH_LOCK_FILE), { pid: 9999, identity: psLine("other") });
    let clock = 0;
    const v4 = build("1.0.4", "package four");
    await expect(
      publishRelease(releases, v4.zip, v4.manifest, {
        readIdentity: async (pid: number) => (pid === 9999 ? { state: "alive", identity: psLine("other") } : me),
        sleep: async (ms: number) => {
          clock += ms;
        },
        now: () => clock,
        lockWaitMs: 1000,
      }),
    ).rejects.toThrow(/another publish/);
    expect(JSON.parse(readFileSync(join(releases, "latest-mac.json"), "utf8")).archive).toBe(v3.manifest.archive);
    // nothing was written before the lock was held: not even the package
    expect(existsSync(join(releases, v4.manifest.archive))).toBe(false);
    expect(readdirSync(releases).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(leaseOf(join(releases, PUBLISH_LOCK_FILE))).toMatchObject({ pid: 9999 });
    // that publisher has exited: its lease is taken over in place and the publish goes through
    const v5 = await publishRelease(releases, v4.zip, v4.manifest, {
      readIdentity: async (pid: number) => (pid === 9999 ? { state: "gone" } : me),
    });
    expect(v5.archive).toBe(v4.manifest.archive);
    expect(leaseOf(join(releases, PUBLISH_LOCK_FILE))).toBeNull();
  });

  it("--publish: package, description and clean-up all happen inside one lock; concurrent publishers take turns", async () => {
    const releases = join(root, "releases");
    const me = { state: "alive", identity: psLine("publisher") } as const;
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
        }),
      };
    };
    const steps: string[] = [];
    const lockState = () => (leaseOf(join(releases, PUBLISH_LOCK_FILE)) ? "locked" : "free");
    const v1 = build("1.0.1", "one");
    const v2 = build("1.0.2", "two");
    const v3 = build("1.0.3", "three");
    await publishRelease(releases, v1.zip, v1.manifest, {
      readIdentity: async () => me,
      onStep: (step) => steps.push(`${step}:${lockState()}`),
    });
    expect(steps).toEqual(["archive:locked", "manifest:locked", "cleanup:locked", "unlocked:free"]);
    // two publishers at once (different processes): never interleaved, every step of one inside its own lock
    const trace: string[] = [];
    const ids: Record<number, ProcessIdentity> = {
      801: { state: "alive", identity: psLine("p801") },
      802: { state: "alive", identity: psLine("p802") },
    };
    let clock = 0;
    const publisher = (pid: number, b: ReturnType<typeof build>) =>
      publishRelease(releases, b.zip, b.manifest, {
        pid,
        readIdentity: async (p: number) => (p === process.pid ? (ids[pid] ?? me) : (ids[p] ?? { state: "gone" })),
        sleep: async (ms: number) => {
          clock += ms;
          await new Promise((r) => setImmediate(r));
        },
        now: () => clock,
        onStep: (step) => {
          const holder = leaseOf(join(releases, PUBLISH_LOCK_FILE))?.pid ?? null;
          trace.push(`${pid}:${step}:${holder}`);
        },
      });
    await Promise.all([publisher(801, v2), publisher(802, v3)]);
    for (const line of trace.filter((t) => !t.includes(":unlocked:"))) {
      const [pid, , holder] = line.split(":");
      expect(holder).toBe(pid);
    }
    const first = trace[0]?.split(":")[0];
    expect(trace.slice(0, 4).every((t) => t.startsWith(`${first}:`))).toBe(true);
    const final = JSON.parse(readFileSync(join(releases, "latest-mac.json"), "utf8")).archive;
    expect([v2.manifest.archive, v3.manifest.archive]).toContain(final);
    expect(readdirSync(releases).filter((n) => n.startsWith("."))).toEqual([PUBLISH_LOCK_FILE]);
    expect(leaseOf(join(releases, PUBLISH_LOCK_FILE))).toBeNull();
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
    // happy path (even when the staged bundle has a stale 1980-01-01 mtime copied from Electron.app)
    const stale = new Date("1980-01-01T00:00:00Z");
    utimesSync(built, stale, stale);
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
    expect(statSync(join(apps, "chaosland.app")).mtimeMs).toBeGreaterThan(Date.UTC(2025, 0, 1));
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
    (opts: { verify?: boolean; kind?: SignKind; spctl?: boolean; forged?: boolean }): AsyncRunner =>
    async (file, args) => {
      if (file === "/usr/bin/codesign" && args[0] === "--verify" && args.some((a) => a.startsWith("-R="))) {
        if (opts.forged) throw toolFailure(3, false);
        return { stdout: "", stderr: "" };
      }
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
    // Developer ID text whose system requirement check fails is never judged as Developer ID
    expect(await assessPackagedApp(app, { run: runner({ kind: { devId: "ABCDE12345" }, forged: true }), exists })).toMatchObject({
      status: "PENDING",
      kind: "custom-identity",
    });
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
      main.indexOf("async function stopChildrenGracefully") + 1400,
    );
    expect(stop).toContain("const readers = [roles.mcp, roles.reader]");
    expect(stop).toContain("const writers = [roles.host]");
    expect(stop).toContain("stopChildrenForQuit(");
    expect(stop).toContain("{ readers, writers, others }");
    expect(stop).toContain("timeoutMs: CHILD_STOP_TIMEOUT_MS");
    expect(stop).toContain("graceMs: CHILD_KILL_GRACE_MS");
    expect(stop).toContain('isGone: (pid) => probeProcess(pid) === "no-such-process"');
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

// ---------------------------------------------------------------------------------------------------------------
// The controlled unpacker (scripts/safe-unzip.mjs): real packages, real files and links
// ---------------------------------------------------------------------------------------------------------------

describe("controlled unpacking: names, types, link targets and sizes are enforced by the app itself", () => {
  const unpack = async (items: readonly ZipItem[], options: Parameters<typeof safeUnzip>[2] = {}, zipOptions = {}) => {
    const dest = join(root, "stage");
    mkdirSync(dest, { mode: 0o700 });
    const zip = join(dest, "package.zip");
    writeFileSync(zip, buildZip(items, zipOptions));
    try {
      return { result: await safeUnzip(zip, dest, options), code: null as string | null, dest };
    } catch (error) {
      return { result: null, code: error instanceof UnzipError ? error.code : `other:${String(error)}`, dest };
    }
  };
  const left = (dest: string) => readdirSync(dest).filter((n) => n !== "package.zip");

  it("restores a real package: files with their modes, folders, and the framework's internal relative links", async () => {
    const items: ZipItem[] = [
      ...appItems("1.0.1"),
      { name: "chaosland.app/Contents/Resources/" },
      { name: "chaosland.app/Contents/Resources/stored.txt", data: "stored as is", method: 0 },
      { name: "chaosland.app/Contents/Resources/empty", data: "" },
      { name: "chaosland.app/Contents/Resources/中文.txt", data: "名字" },
      { name: "chaosland.app/Contents/Resources/ro/", mode: 0o555 },
      { name: "chaosland.app/Contents/Resources/ro/file", data: "inside a read-only folder", mode: 0o444 },
      { name: "chaosland.app/Contents/Resources/big.bin", data: Buffer.alloc(3 * 1024 * 1024, 7) },
    ];
    const { result, code, dest } = await unpack(items);
    expect(code).toBeNull();
    expect(result).toMatchObject({ links: 2 });
    const app = join(dest, "chaosland.app");
    expect(readFileSync(join(app, "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.1");
    expect(statSync(join(app, "Contents", "MacOS", "chaosland")).mode & 0o777).toBe(0o755);
    expect(statSync(join(app, "Contents", "Info.plist")).mode & 0o777).toBe(0o644);
    const fw = join(app, "Contents", "Frameworks", "X.framework");
    expect(lstatSync(join(fw, "Versions", "Current")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(fw, "X"), "utf8")).toBe("framework code");
    expect(realpathSync(join(fw, "X"))).toBe(join(fw, "Versions", "A", "X"));
    expect(readFileSync(join(app, "Contents", "Resources", "stored.txt"), "utf8")).toBe("stored as is");
    expect(readFileSync(join(app, "Contents", "Resources", "empty"), "utf8")).toBe("");
    expect(readFileSync(join(app, "Contents", "Resources", "中文.txt"), "utf8")).toBe("名字");
    expect(statSync(join(app, "Contents", "Resources", "ro")).mode & 0o777).toBe(0o555);
    expect(statSync(join(app, "Contents", "Resources", "big.bin")).size).toBe(3 * 1024 * 1024);
    expect(() => assertSafeStagingTree(dest)).not.toThrow();
    chmodSync(join(app, "Contents", "Resources", "ro"), 0o755);
  });

  it("reads ZIP64 sizes and offsets (extra field 0x0001 and the ZIP64 end records)", async () => {
    const items = appItems("1.0.1").map((it) => ({ ...it, zip64: true }));
    const { code, dest } = await unpack(items, {}, { zip64End: true });
    expect(code).toBeNull();
    expect(readFileSync(join(dest, "chaosland.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.1");

    // An unsaturated field in the regular EOCD must agree with the ZIP64 EOCD record.
    const zipBytes = buildZip(items, { zip64End: true });
    const matchingUnsaturated = Buffer.from(zipBytes);
    matchingUnsaturated.writeUInt16LE(items.length, matchingUnsaturated.length - 12);
    const okDest = join(root, "stage-z64-ok");
    mkdirSync(okDest, { mode: 0o700 });
    const okZip = join(okDest, "package.zip");
    writeFileSync(okZip, matchingUnsaturated);
    await expect(safeUnzip(okZip, okDest)).resolves.toMatchObject({ links: 2 });

    const disagreeingUnsaturated = Buffer.from(zipBytes);
    disagreeingUnsaturated.writeUInt16LE(items.length - 1, disagreeingUnsaturated.length - 12);
    const badDest = join(root, "stage-z64-bad");
    mkdirSync(badDest, { mode: 0o700 });
    const badZip = join(badDest, "package.zip");
    writeFileSync(badZip, disagreeingUnsaturated);
    await expect(safeUnzip(badZip, badDest)).rejects.toMatchObject({ code: "bad-package" });

    // Even when NO regular EOCD field is saturated, a present ZIP64 locator must still be validated.
    const allUnsaturated = Buffer.from(zipBytes);
    const eocdAt = allUnsaturated.length - 22;
    const locAt = eocdAt - 20;
    const z64At = Number(allUnsaturated.readBigUInt64LE(locAt + 8));
    const cdSize = Number(allUnsaturated.readBigUInt64LE(z64At + 40));
    const cdOff = Number(allUnsaturated.readBigUInt64LE(z64At + 48));
    allUnsaturated.writeUInt16LE(items.length, eocdAt + 8);
    allUnsaturated.writeUInt16LE(items.length, eocdAt + 10);
    allUnsaturated.writeUInt32LE(cdSize, eocdAt + 12);
    allUnsaturated.writeUInt32LE(cdOff, eocdAt + 16);
    // Corrupt ZIP64 EOCD entries count while regular EOCD has no saturated fields → must still be rejected.
    allUnsaturated.writeBigUInt64LE(BigInt(items.length + 1), z64At + 32);
    const unsatDest = join(root, "stage-z64-unsat");
    mkdirSync(unsatDest, { mode: 0o700 });
    const unsatZip = join(unsatDest, "package.zip");
    writeFileSync(unsatZip, allUnsaturated);
    await expect(safeUnzip(unsatZip, unsatDest)).rejects.toMatchObject({ code: "bad-package" });

    // Unaccounted gap between ZIP64 EOCD record end and ZIP64 locator → rejected.
    const gapped = Buffer.concat([zipBytes.subarray(0, locAt), Buffer.alloc(8, 0xaa), zipBytes.subarray(locAt)]);
    const gapDest = join(root, "stage-z64-gap");
    mkdirSync(gapDest, { mode: 0o700 });
    const gapZip = join(gapDest, "package.zip");
    writeFileSync(gapZip, gapped);
    await expect(safeUnzip(gapZip, gapDest)).rejects.toMatchObject({ code: "bad-package" });
  });

  it("verifies trailing data descriptors for bit-3 entries and rejects 0-byte deflate streams", async () => {
    const file = "chaosland.app/Contents/f.txt";
    const data = "data descriptor payload";
    const withBit3 = (descriptor: boolean): ZipItem[] => [
      ...appItems("1.0.1"),
      { name: file, data, flags: 0x808, descriptor, local: { crc: 0, compressedSize: 0, size: 0 } },
    ];

    // Bit 3 set without a trailing data descriptor → rejected.
    const missingDesc = await unpack(withBit3(false));
    expect(missingDesc.code).toBe("bad-package");
    expect(left(missingDesc.dest)).toEqual([]);

    // Bit 3 set with a corrupted trailing data descriptor CRC → rejected.
    rmSync(join(root, "stage"), { recursive: true, force: true });
    const dest = join(root, "stage");
    mkdirSync(dest, { mode: 0o700 });
    const raw = buildZip(withBit3(true));
    const sig = Buffer.from([0x50, 0x4b, 0x07, 0x08]);
    const sigIdx = raw.lastIndexOf(sig);
    expect(sigIdx).toBeGreaterThan(0);
    raw.writeUInt32LE((raw.readUInt32LE(sigIdx + 4) ^ 0x12345678) >>> 0, sigIdx + 4);
    const corruptZip = join(dest, "package.zip");
    writeFileSync(corruptZip, raw);
    await expect(safeUnzip(corruptZip, dest)).rejects.toMatchObject({ code: "bad-package" });
    expect(left(dest)).toEqual([]);

    // Unsigned ZIP64 data descriptor whose CRC equals 0x08074b50, followed by high-bit bytes of the next entry → falls back cleanly.
    const nameBytes = Buffer.from("chaosland.app/Contents/u.bin", "utf8");
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(45, 4);
    lfh.writeUInt16LE(0x808, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(nameBytes.length, 26);
    const payload = Buffer.from("abcd");
    const unsignedDesc = Buffer.alloc(20);
    unsignedDesc.writeUInt32LE(0x08074b50, 0);
    unsignedDesc.writeBigUInt64LE(BigInt(payload.length), 4);
    unsignedDesc.writeBigUInt64LE(BigInt(payload.length), 12);
    const nextEntryBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0xff, 0xff, 0xff]);
    const blob = Buffer.concat([lfh, nameBytes, payload, unsignedDesc, nextEntryBytes]);
    const blobPath = join(root, "unsigned-z64-desc.bin");
    writeFileSync(blobPath, blob);
    const fd = openSync(blobPath, "r");
    try {
      expect(
        dataStartOf(
          fd,
          {
            flags: 0x808,
            method: 0,
            crc: 0x08074b50,
            compressedSize: payload.length,
            size: payload.length,
            localOffset: 0,
            zip64: true,
            nameBytes,
          },
          blob.length,
        ),
      ).toBe(30 + nameBytes.length);
    } finally {
      closeSync(fd);
    }

    // Zero-byte compressed stream with method=8 (deflate) → rejected.
    rmSync(join(root, "stage"), { recursive: true, force: true });
    const zeroDeflate = await unpack([
      ...appItems("1.0.1"),
      { name: "chaosland.app/Contents/empty-deflate", data: "", method: 8, truncate: 2 },
    ]);
    expect(zeroDeflate.code).toBe("bad-package");
    expect(left(zeroDeflate.dest)).toEqual([]);
  });

  it("stops a zip bomb while writing, whatever its headers claim, and removes what was written", async () => {
    // declared 100 bytes; 8 MiB inside → stopped at the declared size, nothing beyond it reaches the disk
    let most = 0;
    const lying = await unpack(
      [...appItems("1.0.1"), { name: "chaosland.app/bomb", data: Buffer.alloc(8 * 1024 * 1024), fakeSize: 100 }],
      { onBytes: (n) => (most = Math.max(most, n)) },
    );
    expect(lying.code).toBe("too-large");
    expect(left(lying.dest)).toEqual([]);
    expect(most).toBeLessThan(1024);
    // headers within a (test-sized) hard limit, real content above it: stopped at the hard limit
    rmSync(join(root, "stage"), { recursive: true, force: true });
    most = 0;
    const limit = 1024 * 1024;
    const over = await unpack(
      [
        ...appItems("1.0.1"),
        { name: "chaosland.app/a", data: Buffer.alloc(600 * 1024) },
        { name: "chaosland.app/b", data: Buffer.alloc(600 * 1024) },
      ],
      { limits: { maxTotalBytes: limit, maxFileBytes: limit }, onBytes: (n) => (most = Math.max(most, n)) },
    );
    // the declared total is already over: refused before anything is written
    expect(over.code).toBe("bad-package");
    expect(most).toBe(0);
    rmSync(join(root, "stage"), { recursive: true, force: true });
    most = 0;
    const lyingTotal = await unpack(
      [
        ...appItems("1.0.1"),
        { name: "chaosland.app/a", data: Buffer.alloc(600 * 1024), fakeSize: 600 * 1024 },
        { name: "chaosland.app/b", data: Buffer.alloc(600 * 1024), fakeSize: 1000 },
      ],
      { limits: { maxTotalBytes: limit, maxFileBytes: limit }, onBytes: (n) => (most = Math.max(most, n)) },
    );
    expect(lyingTotal.code).toBe("too-large");
    expect(most).toBeLessThanOrEqual(limit);
    expect(left(lyingTotal.dest)).toEqual([]);
    // the real hard limits
    expect(UNZIP_LIMITS.maxTotalBytes).toBe(3 * 1024 ** 3);
    expect(UNZIP_LIMITS.maxFileBytes).toBe(1024 ** 3);
    expect(UNZIP_LIMITS.maxTotalBytes).toBe(MAX_UNPACKED_BYTES);
  });

  it("refuses unsafe names, entry types and packages before anything is written", async () => {
    mkdirSync(join(root, "outside"));
    const cases: [string, ZipItem[]][] = [
      ["absolute name", [...appItems("1.0.1"), { name: "/etc/evil" }]],
      ["climbing name", [...appItems("1.0.1"), { name: "chaosland.app/../../evil" }]],
      ["other top folder", [...appItems("1.0.1"), { name: "evil.txt" }]],
      ["__MACOSX side data", [...appItems("1.0.1"), { name: "__MACOSX/chaosland.app/._x" }]],
      ["backslash", [...appItems("1.0.1"), { name: "chaosland.app\\evil" }]],
      ["NUL", [...appItems("1.0.1"), { name: "chaosland.app/a\u0000b" }]],
      ["empty part", [...appItems("1.0.1"), { name: "chaosland.app//x" }]],
      ["duplicate", [...appItems("1.0.1"), { name: "chaosland.app/Contents/Info.plist", data: "again" }]],
      ["duplicate by letter case", [...appItems("1.0.1"), { name: "chaosland.app/Contents/info.plist", data: "again" }]],
      ["pipe entry", [...appItems("1.0.1"), { name: "chaosland.app/fifo", rawMode: 0o010644 }]],
      ["device entry", [...appItems("1.0.1"), { name: "chaosland.app/dev", rawMode: 0o020644 }]],
      ["socket entry", [...appItems("1.0.1"), { name: "chaosland.app/sock", rawMode: 0o140644 }]],
      ["set-id file", [...appItems("1.0.1"), { name: "chaosland.app/suid", mode: 0o4755 }]],
      ["not a Unix entry", [...appItems("1.0.1"), { name: "chaosland.app/dos", madeBy: 0x0014 }]],
      ["folder not marked as one", [...appItems("1.0.1"), { name: "chaosland.app/x", type: "dir" }]],
      ["absolute link", [...appItems("1.0.1"), { name: "chaosland.app/abs", type: "link", data: "/etc" }]],
      ["climbing link", [...appItems("1.0.1"), { name: "chaosland.app/Contents/up", type: "link", data: "../../outside" }]],
      ["link to the top folder", [...appItems("1.0.1"), { name: "chaosland.app/Contents/top", type: "link", data: ".." }]],
      [
        "link to a sibling with a common prefix",
        [...appItems("1.0.1"), { name: "chaosland.app/p", type: "link", data: "../chaosland.app-evil/x" }],
      ],
      [
        "entry written through a link",
        [...appItems("1.0.1"), { name: "chaosland.app/Contents/Frameworks/X.framework/Versions/Current/evil" }],
      ],
      ["oversize link target", [...appItems("1.0.1"), { name: "chaosland.app/long", type: "link", data: "a/".repeat(3000) }]],
    ];
    for (const [label, items] of cases) {
      rmSync(join(root, "stage"), { recursive: true, force: true });
      let wrote = 0;
      const { code, dest } = await unpack(items, { onBytes: (n) => (wrote = n) });
      expect([label, code]).toEqual([label, "bad-package"]);
      expect([label, wrote]).toEqual([label, 0]);
      expect([label, left(dest)]).toEqual([label, []]);
    }
    expect(readdirSync(join(root, "outside"))).toEqual([]);
    // not a package at all, a truncated one, a damaged one (CRC), too many entries
    for (const [label, bytes] of [
      ["empty", Buffer.alloc(0)],
      ["text", Buffer.from("not a zip")],
      ["truncated", buildZip(appItems("1.0.1")).subarray(0, 200)],
    ] as const) {
      rmSync(join(root, "stage"), { recursive: true, force: true });
      mkdirSync(join(root, "stage"));
      writeFileSync(join(root, "stage", "package.zip"), bytes);
      await expect(safeUnzip(join(root, "stage", "package.zip"), join(root, "stage"))).rejects.toMatchObject({
        code: "bad-package",
      });
      expect([label, left(join(root, "stage"))]).toEqual([label, []]);
    }
    rmSync(join(root, "stage"), { recursive: true, force: true });
    const damaged = buildZip(appItems("1.0.1"));
    const at = damaged.indexOf(Buffer.from("program 1.0.1"));
    expect(at).toBe(-1); // deflated: flip a byte of the stored copy instead
    const stored = buildZip(appItems("1.0.1").map((it) => ({ ...it, method: 0 as const })));
    const pos = stored.indexOf(Buffer.from("program 1.0.1"));
    stored[pos] = "P".charCodeAt(0);
    mkdirSync(join(root, "stage"));
    writeFileSync(join(root, "stage", "package.zip"), stored);
    await expect(safeUnzip(join(root, "stage", "package.zip"), join(root, "stage"))).rejects.toMatchObject({
      code: "bad-package",
    });
    expect(left(join(root, "stage"))).toEqual([]);
    rmSync(join(root, "stage"), { recursive: true, force: true });
    expect((await unpack(appItems("1.0.1"), { limits: { maxEntries: 3 } })).code).toBe("bad-package");
  });

  it("links are checked again on disk by their real location: dangling, looping or escaping links are refused", async () => {
    // lexically inside, but through another link the real location leaves the top folder
    const via: ZipItem[] = [
      ...appItems("1.0.1"),
      { name: "chaosland.app/Contents/deep/" },
      { name: "chaosland.app/Contents/deep/er/" },
      { name: "chaosland.app/Contents/via", type: "link", data: "deep/er" },
      { name: "chaosland.app/Contents/chain", type: "link", data: "via/../../../.." },
    ];
    const cases: [string, ZipItem[]][] = [
      ["dangling", [...appItems("1.0.1"), { name: "chaosland.app/Contents/dangling", type: "link", data: "missing" }]],
      [
        "loop",
        [
          ...appItems("1.0.1"),
          { name: "chaosland.app/Contents/l1", type: "link", data: "l2" },
          { name: "chaosland.app/Contents/l2", type: "link", data: "l1" },
        ],
      ],
      ["escape through another link", via],
    ];
    for (const [label, items] of cases) {
      rmSync(join(root, "stage"), { recursive: true, force: true });
      const { code, dest } = await unpack(items);
      expect([label, code]).toEqual([label, "bad-package"]);
      expect([label, left(dest)]).toEqual([label, []]);
    }
    // the inside test is a real path test, never a string prefix
    expect(isStrictlyInside("/tmp/stage-1", "/tmp/stage-10/x")).toBe(false);
    expect(isStrictlyInside("/tmp/stage-1", "/tmp/stage-1")).toBe(false);
    expect(isStrictlyInside("/tmp/stage-1", "/tmp/stage-1/x")).toBe(true);
    expect(() => checkLinkTarget(["chaosland.app", "a"], "../chaosland.app-2/x")).toThrow(UnzipError);
    expect(checkLinkTarget(["chaosland.app", "F", "Current"], "A")).toBe("chaosland.app/F/A");
  });

  it("a link whose real path escapes through another link ('..' after a link) is stopped before it is written", async () => {
    // `up` → `../..` lands lexically and really on Contents/a; `esc` → `up/../../../..` is lexically inside
    // (Contents) but the system resolves `up` first, then climbs three folders: out of the top folder.
    const base: ZipItem[] = [
      ...appItems("1.0.1"),
      { name: "chaosland.app/Contents/a/" },
      { name: "chaosland.app/Contents/a/b/" },
      { name: "chaosland.app/Contents/a/b/c/" },
    ];
    const up: ZipItem = { name: "chaosland.app/Contents/a/b/c/up", type: "link", data: "../.." };
    const esc: ZipItem = { name: "chaosland.app/Contents/a/b/c/esc", type: "link", data: "up/../../../.." };
    expect(checkLinkTarget(["chaosland.app", "Contents", "a", "b", "c", "esc"], "up/../../../..")).toBe("chaosland.app/Contents");
    for (const [label, items] of [
      ["link first, escape second", [...base, up, esc]],
      ["escape first, link second", [...base, esc, up]],
    ] as const) {
      rmSync(join(root, "stage"), { recursive: true, force: true });
      const { code, dest } = await unpack(items);
      expect([label, code]).toEqual([label, "bad-package"]);
      expect([label, left(dest)]).toEqual([label, []]);
      expect(readdirSync(root).sort()).toEqual(["stage"]);
    }
    // the step-by-step walk itself, on real folders: through the link the real path leaves the top folder
    const top = join(root, "walk", "chaosland.app");
    mkdirSync(join(top, "a", "b", "c"), { recursive: true });
    symlinkSync("../..", join(top, "a", "b", "c", "up"));
    const realTop = realpathSync.native(top);
    expect(resolveRealTarget(realTop, join(realTop, "a", "b", "c"), "up/x")).toBe(join(realTop, "a", "x"));
    expect(() => resolveRealTarget(realTop, join(realTop, "a", "b", "c"), "up/../../../..")).toThrow(UnzipError);
    expect(() => resolveRealTarget(realTop, join(realTop, "a"), "/etc")).toThrow(UnzipError);
    symlinkSync("loop2", join(top, "loop1"));
    symlinkSync("loop1", join(top, "loop2"));
    expect(() => resolveRealTarget(realTop, realTop, "loop1/x")).toThrow(UnzipError);
    // checked before each link is written (its folder's real path, then the step-by-step walk), not only afterwards
    const unzipSrc = src("scripts", "safe-unzip.mjs");
    const loop = unzipSrc.slice(unzipSrc.indexOf("for (const { entry, target } of links)"));
    const written = loop.indexOf("symlinkSync(target, path)");
    expect(loop.indexOf("realParent = realpathSync.native(parent)")).toBeGreaterThan(0);
    expect(loop.indexOf("realParent = realpathSync.native(parent)")).toBeLessThan(written);
    expect(loop.indexOf("if (!isStrictlyInside(realTop, resolved)) throw bad();")).toBeGreaterThan(0);
    expect(loop.indexOf("if (!isStrictlyInside(realTop, resolved)) throw bad();")).toBeLessThan(written);
    // every path check of the unpacker and of the unpacked-tree check uses the system's own realpath(3)
    for (const file of [src("scripts", "safe-unzip.mjs"), src("src", "update-service.ts")]) {
      expect(file).toContain("realpathSync.native(");
      expect(file).not.toMatch(/realpathSync\(/);
    }
  });

  it("checks every local header against the central directory — folders too — and refuses any difference", async () => {
    const file = "chaosland.app/Contents/Resources/x.txt";
    const data = "local header test";
    const withFile = (over: Partial<ZipItem>): ZipItem[] => [
      ...appItems("1.0.1"),
      { name: "chaosland.app/Contents/Resources/" },
      { name: file, data, ...over },
    ];
    const withDir = (over: Partial<ZipItem>): ZipItem[] => [
      ...appItems("1.0.1"),
      { name: "chaosland.app/Contents/Resources/", ...over },
    ];
    const len = Buffer.byteLength(data);
    const deflated = deflateRawSync(Buffer.from(data)).length;
    const refused: [string, ZipItem[]][] = [
      // folder entries are no longer taken on trust: their local header is read and checked too
      ["folder: not a local header", withDir({ local: { signature: 0x12345678 } })],
      ["folder: other name", withDir({ local: { name: "chaosland.app/Contents/Resourcez/" } })],
      ["folder: other method", withDir({ local: { method: 8 } })],
      ["folder: unpacked size", withDir({ local: { size: 5 } })],
      ["folder: compressed size", withDir({ local: { compressedSize: 2 } })],
      ["folder: other flags", withDir({ local: { flags: 0 } })],
      ["folder: deflated in the central directory", withDir({ method: 8 })],
      ["folder: with data", withDir({ data: "x", method: 0 })],
      // files: method, name, flags, CRC-32 and both sizes must be identical
      ["file: other method", withFile({ local: { method: 0 } })],
      ["file: other name (same length)", withFile({ local: { name: file.replace("x.txt", "y.txt") } })],
      ["file: other flags", withFile({ local: { flags: 0 } })],
      ["file: encrypted in the local header", withFile({ local: { flags: 0x801 } })],
      ["file: encrypted in both", withFile({ flags: 0x801 })],
      ["file: other CRC-32", withFile({ local: { crc: 1 } })],
      ["file: other unpacked size", withFile({ local: { size: len + 1 } })],
      ["file: other compressed size", withFile({ local: { compressedSize: deflated + 1 } })],
      ["file: zero sizes without a data descriptor", withFile({ local: { crc: 0, compressedSize: 0, size: 0 } })],
      // with a data descriptor the local values are each 0 or equal — never another value
      ["descriptor: other size", withFile({ flags: 0x808, descriptor: true, local: { crc: 0, compressedSize: 0, size: 3 } })],
      ["descriptor: other CRC-32", withFile({ flags: 0x808, descriptor: true, local: { crc: 7, compressedSize: 0, size: 0 } })],
      // ZIP64: the local header's own 0x0001 field must agree with the central directory's
      [
        "zip64: other local unpacked size",
        withFile({
          zip64: true,
          local: { size: 0xffffffff, compressedSize: 0xffffffff, zip64: { size: len + 9, compressedSize: deflated } },
        }),
      ],
      [
        "zip64: other local compressed size",
        withFile({
          zip64: true,
          local: { size: 0xffffffff, compressedSize: 0xffffffff, zip64: { size: len, compressedSize: deflated + 9 } },
        }),
      ],
      ["zip64: saturated local size without the field", withFile({ zip64: true, local: { size: 0xffffffff } })],
      // the compressed stream must be used up exactly; a stored entry's two sizes are equal
      ["data after the end of the compressed stream", withFile({ trailing: Buffer.from("JUNKJUNKJUNK") })],
      ["compressed stream cut short", withFile({ truncate: 3 })],
      ["stored entry with extra bytes", withFile({ method: 0, trailing: Buffer.from("zz") })],
      [
        "link: data after the end of its compressed target",
        [...appItems("1.0.1"), { name: "chaosland.app/Contents/l", type: "link", data: "MacOS", trailing: Buffer.from("XX") }],
      ],
    ];
    for (const [label, items] of refused) {
      rmSync(join(root, "stage"), { recursive: true, force: true });
      const { code, dest } = await unpack(items);
      expect([label, code]).toEqual([label, "bad-package"]);
      expect([label, left(dest)]).toEqual([label, []]);
    }
    // accepted: a data descriptor with zero local values (as `ditto` writes), or with the true values; ZIP64 that agrees
    const accepted: [string, ZipItem[]][] = [
      [
        "descriptor, zero local values",
        withFile({ flags: 0x808, descriptor: true, local: { crc: 0, compressedSize: 0, size: 0 } }),
      ],
      ["descriptor, true local values", withFile({ flags: 0x808, descriptor: true })],
      [
        "zip64 in both headers",
        withFile({
          zip64: true,
          local: { size: 0xffffffff, compressedSize: 0xffffffff, zip64: { size: len, compressedSize: deflated } },
        }),
      ],
    ];
    for (const [label, items] of accepted) {
      rmSync(join(root, "stage"), { recursive: true, force: true });
      const { code, dest } = await unpack(items);
      expect([label, code]).toEqual([label, null]);
      expect([label, readFileSync(join(dest, file), "utf8")]).toEqual([label, data]);
    }
  });

  it("a stopped entry's read in flight is waited for before the shared package handle is closed (no EBADF, no reuse)", async () => {
    // the reader on its own: a read in flight is finished before drain() returns; a late read never reaches the handle
    const blob = join(root, "blob");
    writeFileSync(blob, Buffer.alloc(8 * 1024 * 1024, 1));
    const fd = openSync(blob, "r");
    const reader = sharedFdReader();
    const events: string[] = [];
    const buf = Buffer.alloc(8 * 1024 * 1024);
    reader.fs.read(fd, buf, 0, buf.length, 0, (error, n) => events.push(error ? `error:${error.code}` : `read:${n}`));
    expect(reader.pending).toBe(1);
    const drained = reader.drain().then(() => events.push("drained"));
    reader.fs.read(fd, Buffer.alloc(1), 0, 1, 0, (error) => events.push(`late:${error?.code}`));
    await drained;
    expect(reader.pending).toBe(0);
    closeSync(fd);
    expect(events).toEqual(["late:EBADF", `read:${8 * 1024 * 1024}`, "drained"]);
    // the unpacker drains the reader before closing the package, also when an entry is stopped past its limit
    const unzipSrc = src("scripts", "safe-unzip.mjs");
    const tail = unzipSrc.slice(unzipSrc.lastIndexOf("} finally {"));
    expect(tail.indexOf("await reader.drain();")).toBeGreaterThan(0);
    expect(tail.indexOf("await reader.drain();")).toBeLessThan(tail.indexOf("closeSync(fd);"));
    expect(unzipSrc).not.toContain("SHARED_FD");
    const errors: unknown[] = [];
    const onError = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onError);
    process.on("unhandledRejection", onError);
    try {
      // incompressible data: the stream holds megabytes of reads in flight when it is stopped after 100 bytes
      const noise = randomBytes(12 * 1024 * 1024);
      for (let i = 0; i < 5; i += 1) {
        rmSync(join(root, "stage"), { recursive: true, force: true });
        const stopped = await unpack([
          ...appItems("1.0.1"),
          { name: "chaosland.app/big", data: Buffer.alloc(3 * 1024 * 1024, i), method: 0 },
          { name: "chaosland.app/bomb", data: noise, fakeSize: 100 },
        ]);
        expect(stopped.code).toBe("too-large");
        expect(left(stopped.dest)).toEqual([]);
      }
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      process.off("uncaughtException", onError);
      process.off("unhandledRejection", onError);
    }
    expect(errors).toEqual([]);
  });

  it("never writes through a link placed in the destination and never into a destination that is a link", async () => {
    mkdirSync(join(root, "outside"));
    // destination is a link
    mkdirSync(join(root, "real-stage"));
    symlinkSync(join(root, "real-stage"), join(root, "stage"));
    writeFileSync(join(root, "real-stage", "package.zip"), buildZip(appItems("1.0.1")));
    await expect(safeUnzip(join(root, "stage", "package.zip"), join(root, "stage"))).rejects.toMatchObject({
      code: "bad-destination",
    });
    expect(readdirSync(join(root, "real-stage"))).toEqual(["package.zip"]);
    rmSync(join(root, "stage"));
    // the top folder is already there as a link to elsewhere
    mkdirSync(join(root, "stage"));
    writeFileSync(join(root, "stage", "package.zip"), buildZip(appItems("1.0.1")));
    symlinkSync(join(root, "outside"), join(root, "stage", "chaosland.app"));
    await expect(safeUnzip(join(root, "stage", "package.zip"), join(root, "stage"))).rejects.toMatchObject({
      code: "bad-destination",
    });
    expect(readdirSync(join(root, "outside"))).toEqual([]);
    // the package itself is a link
    rmSync(join(root, "stage"), { recursive: true, force: true });
    mkdirSync(join(root, "stage"));
    writeFileSync(join(root, "pkg.zip"), buildZip(appItems("1.0.1")));
    symlinkSync(join(root, "pkg.zip"), join(root, "stage", "package.zip"));
    await expect(safeUnzip(join(root, "stage", "package.zip"), join(root, "stage"))).rejects.toMatchObject({
      code: "bad-package",
    });
    // source: files are created exclusively without following links, folders checked level by level
    const unzipSrc = src("scripts", "safe-unzip.mjs");
    expect(unzipSrc).toContain("fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW");
    expect(unzipSrc).toContain("if (!st || st.isSymbolicLink() || !st.isDirectory()) throw bad();");
    expect(unzipSrc).not.toMatch(/child_process|ditto|unzip -|zipinfo/);
    // the app no longer hands unpacking to a system tool
    const service = src("src", "update-service.ts");
    expect(service).toContain("await safeUnzip(archive, stageDir, { top: UPDATE_APP_DIR_NAME });");
    expect(service).not.toMatch(/"\/usr\/bin\/ditto"|"\/usr\/bin\/zipinfo"/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Developer ID only with the system requirement check
// ---------------------------------------------------------------------------------------------------------------

describe("Developer ID is never taken from codesign's text alone", () => {
  it("builds the exact Developer ID requirement for a valid team only (nothing can be injected)", () => {
    expect(developerIdRequirement("ABCDE12345")).toBe(
      'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = "ABCDE12345"',
    );
    expect(developerIdRequirementArgs("ABCDE12345", "/A/chaosland.app")).toEqual([
      "--verify",
      "--deep",
      "--strict",
      `-R=${developerIdRequirement("ABCDE12345")}`,
      "--",
      "/A/chaosland.app",
    ]);
    for (const bad of ["", "abcde12345", 'ABCDE1234"', 'X" or anchor apple', "ABCDE123456", null]) {
      expect(() => developerIdRequirement(bad as string)).toThrow();
    }
  });

  it("text that reads as Developer ID becomes developer-id only when the requirement check exits 0", async () => {
    const dev = classifySigning(codesignText({ devId: "ABCDE12345" }));
    expect(dev.kind).toBe("developer-id");
    expect(confirmDeveloperId(dev, 0)).toEqual(dev);
    expect(confirmDeveloperId(dev, 3)).toMatchObject({ kind: "custom-identity", team: "ABCDE12345" });
    expect(confirmDeveloperId(dev, 1)).toMatchObject({ kind: "unknown" });
    expect(confirmDeveloperId(dev, null)).toMatchObject({ kind: "unknown" });
    const adhoc = classifySigning(codesignText("adhoc"));
    expect(confirmDeveloperId(adhoc, 3)).toEqual(adhoc);

    const calls: string[][] = [];
    const runner =
      (requirementExit: number | null): AsyncRunner =>
      async (file, args) => {
        calls.push([file, ...args]);
        if (args[0] === "-d") return { stdout: "", stderr: codesignText({ devId: "ABCDE12345" }) };
        if (args.some((a) => a.startsWith("-R="))) {
          if (requirementExit === 0) return { stdout: "", stderr: "" };
          throw Object.assign(new Error("failed"), { exitCode: requirementExit, stdout: "" });
        }
        throw new Error("unexpected");
      };
    expect((await readSigningInfo(runner(0), "/A/x.app")).kind).toBe("developer-id");
    expect(calls.at(-1)).toEqual(["/usr/bin/codesign", ...developerIdRequirementArgs("ABCDE12345", "/A/x.app")]);
    expect((await readSigningInfo(runner(3), "/A/x.app")).kind).toBe("custom-identity");
    expect((await readSigningInfo(runner(1), "/A/x.app")).kind).toBe("unknown");
    expect((await readSigningInfo(runner(null), "/A/x.app")).kind).toBe("unknown");
    // ad-hoc never runs the requirement check
    calls.length = 0;
    await readSigningInfo(async () => ({ stdout: "", stderr: codesignText("adhoc") }), "/A/x.app");
    expect(calls).toEqual([]);
    // a forged Developer ID can never replace a real Developer ID app, nor pass the Developer-ID-only policy
    const forged = confirmDeveloperId(dev, 3);
    expect(checkSigningUpgrade(dev, forged).ok).toBe(false);
    expect(checkSigningUpgrade(adhoc, forged).ok).toBe(false);
    expect(checkSigningUpgrade(adhoc, forged, { requireDeveloperId: true })).toEqual({
      ok: false,
      reason: "developer-id-required",
    });
  });

  it("packaging reads the kind with codesign's exit status checked, and -R for Developer ID", () => {
    type R = { status: number | null; stdout: string; stderr: string };
    const seen: string[][] = [];
    const fake =
      (d: R, req: R = { status: 0, stdout: "", stderr: "" }) =>
      (file: string, args: readonly string[]): R => {
        seen.push([file, ...args]);
        return args[0] === "-d" ? d : req;
      };
    const ok = (text: string): R => ({ status: 0, stdout: "", stderr: text });
    expect(readSigningKindSync("/o/chaosland.app", fake(ok(codesignText("adhoc"))))).toBe("ad-hoc");
    expect(readSigningKindSync("/o/chaosland.app", fake(ok(codesignText({ devId: "ABCDE12345" }))))).toBe("developer-id");
    expect(seen.at(-1)).toEqual(["/usr/bin/codesign", ...developerIdRequirementArgs("ABCDE12345", "/o/chaosland.app")]);
    expect(
      readSigningKindSync(
        "/o/chaosland.app",
        fake(ok(codesignText({ devId: "ABCDE12345" })), { status: 3, stdout: "", stderr: "" }),
      ),
    ).toBe("custom-identity");
    expect(
      readSigningKindSync(
        "/o/chaosland.app",
        fake(ok(codesignText({ devId: "ABCDE12345" })), { status: 1, stdout: "", stderr: "" }),
      ),
    ).toBe("unknown");
    // codesign itself failed: an error, never a guess from whatever text it printed
    expect(() =>
      readSigningKindSync("/o/chaosland.app", fake({ status: 1, stdout: "", stderr: codesignText({ devId: "ABCDE12345" }) })),
    ).toThrow(/codesign -d failed/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Quit: a stuck read-only process is reported, and the ledger writer still stops (checkpoint + close)
// ---------------------------------------------------------------------------------------------------------------

describe("quit: read-only processes confirmed gone after a force-stop, or reported", () => {
  class Child extends EventEmitter implements StoppableChild {
    pid: number | undefined;
    constructor(
      pid: number,
      readonly log: string[],
      readonly behaviour: "polite" | "kill-only" | "never",
    ) {
      super();
      this.pid = pid;
    }
    kill(): boolean {
      this.log.push(`term ${this.pid}`);
      if (this.behaviour === "polite") this.exitSoon();
      return true;
    }
    exitSoon(): void {
      setTimeout(() => {
        this.log.push(`exit ${this.pid}`);
        this.pid = undefined;
        this.emit("exit", 0);
      }, 2);
    }
  }

  it("a reader that survives the force-stop → readersStopped: false, one fixed line; the writer is still stopped", async () => {
    const log: string[] = [];
    const lines: string[] = [];
    const children: Record<number, Child> = {};
    const mk = (pid: number, b: "polite" | "kill-only" | "never") => {
      children[pid] = new Child(pid, log, b);
      return children[pid] as Child;
    };
    const report = await stopChildrenForQuit(
      { readers: [mk(11, "polite"), mk(12, "never")], writers: [mk(13, "polite")], others: [] },
      {
        timeoutMs: 20,
        graceMs: 20,
        forceKill: (pid) => {
          log.push(`kill ${pid}`);
          if (children[pid]?.behaviour === "kill-only") children[pid]?.exitSoon();
        },
        isGone: () => false,
        log: (l) => lines.push(l),
      },
    );
    expect(report.readersStopped).toBe(false);
    expect(report.writersStopped).toBe(true);
    expect(report.results).toEqual([["exited", "stuck"], ["exited"], []]);
    // the writer (which checkpoints with retries and closes in its own finally) is asked to stop after the readers
    expect(log.indexOf("term 13")).toBeGreaterThan(log.indexOf("kill 12"));
    expect(log).toContain("exit 13");
    expect(lines).toEqual(["quit: reader-process-stuck", "quit: background-process-forced"]);
    for (const l of lines) expect(l).not.toMatch(/\d{2,}|\//);

    // force-stopped and its exit seen → forced, readers stopped
    log.length = 0;
    lines.length = 0;
    const ok = await stopChildrenForQuit(
      { readers: [mk(21, "kill-only")], writers: [mk(22, "polite")], others: [] },
      {
        timeoutMs: 10,
        graceMs: 200,
        forceKill: (pid) => children[pid]?.exitSoon(),
        log: (l) => lines.push(l),
      },
    );
    expect(ok).toMatchObject({ readersStopped: true, forced: true, results: [["forced"], ["exited"], []] });
    // no exit event, but the system confirms the process is gone → forced, not stuck
    const confirmed = await stopChildrenForQuit(
      { readers: [mk(31, "never")], writers: [], others: [] },
      { timeoutMs: 5, graceMs: 5, forceKill: () => {}, isGone: (pid) => pid === 31, log: () => {} },
    );
    expect(confirmed).toMatchObject({ readersStopped: true, results: [["forced"], [], []] });
    // the ledger writer's own shutdown keeps its retried checkpoint and independent close
    const host = src("src", "host-entry.ts");
    expect(host).toContain("closeLedgersCleanly([demoHandle?.db, liveDb], { maxWaitMs: 500 })");
    const ledger = src("src", "ledger-shutdown.ts");
    expect(ledger).toContain("PRAGMA wal_checkpoint(TRUNCATE)");
    expect(ledger).toMatch(/finally \{\s*try \{\s*db\.close\(\);/);
  });
});
