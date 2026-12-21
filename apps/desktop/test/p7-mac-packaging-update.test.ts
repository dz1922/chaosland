// macOS packaging and in-app update (no network). Every case runs on any platform (Linux CI included): system tools
// (`zipinfo`, `ditto`, `plutil`, `codesign`, `ps`, `open`) are replaced by fakes; real files, links and pipes are used.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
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
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ApplyError,
  type ApplyPlan,
  applyUpdate,
  atomicReplaceApp,
  readPlan,
  validatePlan,
  waitForProcessExit,
} from "../scripts/apply-mac-update.mjs";
import { encodePng, renderIcon } from "../scripts/mac-icon.mjs";
import { checkLinks } from "../scripts/package-mac.mjs";
import { findP7ForbiddenTerms } from "../src/ui-terms.js";
import {
  APPLY_UPDATE_SWITCH,
  assertSafeAppTree,
  assertSafeArchiveEntries,
  checkUpdateTarget,
  compareSemver,
  copyArchiveNoFollow,
  isNewerVersion,
  isSafeArchiveName,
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
  UPDATE_TEXT,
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
// The service with fake system tools
// ---------------------------------------------------------------------------------------------------------------

type Calls = { file: string; args: readonly string[] }[];

function fakeRunner(opts: {
  calls: Calls;
  entries?: string[];
  unpackVersion?: string;
  codesignFails?: boolean;
  team?: Record<string, string>;
}): ProcessRunner {
  return async (file, args) => {
    opts.calls.push({ file, args });
    const last = args[args.length - 1] ?? "";
    if (file === "/usr/bin/zipinfo") {
      return { stdout: `${(opts.entries ?? ["chaosland.app/", "chaosland.app/Contents/Info.plist"]).join("\n")}\n`, stderr: "" };
    }
    if (file === "/usr/bin/ditto") {
      makeFakeApp(join(last, "chaosland.app"), opts.unpackVersion ?? "1.0.1");
      return { stdout: "", stderr: "" };
    }
    if (file === "/usr/bin/plutil") return { stdout: readFileSync(last, "utf8"), stderr: "" };
    if (file === "/usr/bin/codesign") {
      if (args[0] === "-d") {
        const team = Object.entries(opts.team ?? {}).find(([k]) => last.includes(k))?.[1] ?? "not set";
        return { stdout: "", stderr: `Identifier=${UPDATE_BUNDLE_ID}\nTeamIdentifier=${team}\n` };
      }
      if (opts.codesignFails) throw new Error("invalid signature");
      return { stdout: "", stderr: "" };
    }
    if (file === "/bin/ps")
      return { stdout: "Mon Dec 21 10:00:00 2026     /Applications/chaosland.app/Contents/MacOS/chaosland\n", stderr: "" };
    throw new Error(`unexpected tool ${file}`);
  };
}

function setupService(
  opts: { manifest?: Record<string, unknown> | null; zip?: string; run?: Partial<Parameters<typeof fakeRunner>[0]> } = {},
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
  const service = new UpdateService({
    currentVersion: "1.0.0",
    platform: "darwin",
    isPackaged: true,
    execPath: join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"),
    dataDir: data,
    updateDir: feed,
    pid: 4242,
    run: fakeRunner({ calls, ...(opts.run ?? {}) }),
    launchHelper: (program, plan) => launched.push({ program, plan }),
    quit: () => {
      quits += 1;
    },
    relaunchEnv: { CHAOSLAND_DATA_DIR: data, CHAOSLAND_UPDATE_DIR: feed, PATH: "/bin" },
  });
  return { service, data, feed, apps, calls, launched, quits: () => quits };
}

const stageDirsIn = (data: string) =>
  existsSync(join(data, "updates")) ? readdirSync(join(data, "updates")).filter((n) => n.startsWith("stage-")) : [];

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

  it("happy path: checks everything, writes a strict plan, starts the helper from the new app, then quits", async () => {
    const s = setupService();
    const state = await s.service.installFromFeed();
    expect(state).toMatchObject({ status: "restarting", label: UPDATE_TEXT.restarting });
    expect(s.quits()).toBe(1);
    expect(s.launched).toHaveLength(1);
    const { program, plan: planPath } = s.launched[0] as { program: string; plan: string };
    const plan = readPlan(planPath);
    expect(plan).toMatchObject({
      v: 1,
      pid: 4242,
      version: "1.0.1",
      target: join(s.apps, "chaosland.app"),
      relaunchEnv: { CHAOSLAND_DATA_DIR: s.data, CHAOSLAND_UPDATE_DIR: s.feed },
    });
    expect(program).toBe(join(plan.stagedApp, "Contents", "MacOS", "chaosland"));
    expect(statSync(plan.stageDir).mode & 0o777).toBe(0o700);
    expect(statSync(planPath).mode & 0o777).toBe(0o600);
    // the private copy of the package is gone once unpacked; only the app and the plan remain
    expect(readdirSync(plan.stageDir).sort()).toEqual(["chaosland.app", "plan.json"]);
    const tools = s.calls.map((c) => `${c.file} ${c.args[0]}`);
    expect(tools).toContain("/usr/bin/zipinfo -1");
    expect(tools).toContain("/usr/bin/ditto -x");
    expect(tools).toContain("/usr/bin/codesign --verify");
    expect(s.calls.find((c) => c.file === "/usr/bin/codesign" && c.args[0] === "--verify")?.args).toEqual([
      "--verify",
      "--deep",
      "--strict",
      "--",
      plan.stagedApp,
    ]);
    // user data untouched
    expect(readFileSync(join(s.data, "chaosland.db"), "utf8")).toBe("ledger bytes");
    // a second request while restarting does nothing
    expect((await s.service.installFromFeed()).status).toBe("restarting");
    expect(s.launched).toHaveLength(1);
    expect(APPLY_UPDATE_SWITCH).toBe("--chaosland-apply-update=");
  });

  it("refuses a fingerprint or size mismatch and leaves nothing behind", async () => {
    const s = setupService({ manifest: { sha256: "b".repeat(64) } });
    await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(stageDirsIn(s.data)).toEqual([]);
    expect(s.launched).toEqual([]);
    expect(s.quits()).toBe(0);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const t = setupService({ manifest: { size: 999 } });
    await expect(t.service.installFromFeed()).rejects.toMatchObject({ code: "bad-package" });
    expect(stageDirsIn(t.data)).toEqual([]);
  });

  it("refuses a downgrade (description and unpacked app), a damaged signature, a bad entry and another signer", async () => {
    const cases: { opts: Parameters<typeof setupService>[0]; code: string }[] = [
      { opts: { manifest: { version: "1.0.0" } }, code: "not-newer" },
      { opts: { run: { unpackVersion: "0.9.0" } }, code: "not-newer" },
      { opts: { run: { unpackVersion: "1.0.2" } }, code: "bad-package" },
      { opts: { run: { codesignFails: true } }, code: "bad-package" },
      { opts: { run: { entries: ["chaosland.app/", "../evil"] } }, code: "bad-package" },
      { opts: { run: { team: { "Applications/chaosland.app": "ABCDE12345", "stage-": "ZZZZZ99999" } } }, code: "bad-package" },
    ];
    for (const c of cases) {
      rmSync(root, { recursive: true, force: true });
      mkdirSync(root);
      const s = setupService(c.opts);
      await expect(s.service.installFromFeed()).rejects.toMatchObject({ code: c.code });
      expect(stageDirsIn(s.data)).toEqual([]);
      expect(s.launched).toEqual([]);
      expect(s.quits()).toBe(0);
    }
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    const sameTeam = setupService({ run: { team: { "Applications/chaosland.app": "ABCDE12345", "stage-": "ABCDE12345" } } });
    expect((await sameTeam.service.installFromFeed()).status).toBe("restarting");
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

  it("the development runtime and a read-only install say so plainly and cannot install", async () => {
    const data = join(root, "data");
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
    expect(existsSync(join(data, "updates"))).toBe(false);
  });

  it("startup removes work folders of an interrupted update and shows the last outcome once", () => {
    const s = setupService();
    const updates = join(s.data, "updates");
    const stale = join(updates, "stage-11111111-2222-3333-4444-555555555555");
    mkdirSync(join(stale, "chaosland.app"), { recursive: true });
    mkdirSync(join(updates, "keep-me"));
    writeFileSync(join(updates, "update-result.json"), JSON.stringify({ outcome: "updated", version: "1.0.0", at: "x" }));
    expect(s.service.startup()).toEqual({ leftovers: 0 });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(updates, "keep-me"))).toBe(true);
    expect(existsSync(join(updates, "update-result.json"))).toBe(false);
    expect(s.service.getState()).toMatchObject({ status: "done", label: "已升级到 v1.0.0" });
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

describe("replacing helper (apply-mac-update.mjs)", () => {
  it("waits by (process id, start time, command) and never signals; a reused id counts as exited", async () => {
    const seen: number[] = [];
    let n = 0;
    const gone = await waitForProcessExit({
      pid: 77,
      identity: "Mon 10:00 /A/chaosland",
      timeoutMs: 10_000,
      readIdentity: async (pid) => {
        seen.push(pid);
        n += 1;
        return n < 3 ? "Mon 10:00 /A/chaosland" : null;
      },
      sleep: async () => {},
    });
    expect(gone).toBe(true);
    expect(seen).toEqual([77, 77, 77]);
    expect(
      await waitForProcessExit({
        pid: 77,
        identity: "Mon 10:00 /A/chaosland",
        timeoutMs: 1,
        readIdentity: async () => "Tue 11:00 /bin/other",
      }),
    ).toBe(true);
    let t = 0;
    expect(
      await waitForProcessExit({
        pid: 77,
        identity: "Mon 10:00 /A/chaosland",
        timeoutMs: 1000,
        readIdentity: async () => "Mon 10:00 /A/chaosland",
        now: () => {
          t += 400;
          return t;
        },
        sleep: async () => {},
      }),
    ).toBe(false);
    expect(src("scripts", "apply-mac-update.mjs")).not.toMatch(/process\.kill|\bkill\(|SIGKILL|SIGTERM/);
  });

  it("swaps in place with two renames and keeps the old app as the backup", () => {
    const apps = join(root, "Applications");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    makeFakeApp(join(apps, ".new.app"), "1.0.1");
    const backup = atomicReplaceApp({
      prepared: join(apps, ".new.app"),
      target: join(apps, "chaosland.app"),
      backup: join(apps, ".old.app"),
    });
    expect(backup).toBe(join(apps, ".old.app"));
    expect(readFileSync(join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.1");
    expect(readFileSync(join(apps, ".old.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.0");
    expect(existsSync(join(apps, ".new.app"))).toBe(false);
  });

  it("rolls the old app straight back when the second rename fails", () => {
    const apps = join(root, "Applications");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    makeFakeApp(join(apps, ".new.app"), "1.0.1");
    const renames: string[] = [];
    let call = 0;
    const rename = (from: string, to: string) => {
      call += 1;
      renames.push(`${from.slice(apps.length)}→${to.slice(apps.length)}`);
      if (call === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
      execFileSync("mv", [from, to]);
    };
    expect(() =>
      atomicReplaceApp({
        prepared: join(apps, ".new.app"),
        target: join(apps, "chaosland.app"),
        backup: join(apps, ".old.app"),
        ops: { rename },
      }),
    ).toThrow(expect.objectContaining({ code: "swap-failed" }) as Error);
    expect(renames).toEqual(["/chaosland.app→/.old.app", "/.new.app→/chaosland.app", "/.old.app→/chaosland.app"]);
    expect(readFileSync(join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.0");
    expect(existsSync(join(apps, ".old.app"))).toBe(false);
    expect(existsSync(join(apps, ".new.app"))).toBe(true);
  });

  it("reports a failed rollback (the old app stays complete at the backup) and refuses unsafe swaps", () => {
    const apps = join(root, "Applications");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    makeFakeApp(join(apps, ".new.app"), "1.0.1");
    let call = 0;
    const rename = (from: string, to: string) => {
      call += 1;
      if (call >= 2) throw new Error("EIO");
      execFileSync("mv", [from, to]);
    };
    expect(() =>
      atomicReplaceApp({
        prepared: join(apps, ".new.app"),
        target: join(apps, "chaosland.app"),
        backup: join(apps, ".old.app"),
        ops: { rename },
      }),
    ).toThrow(expect.objectContaining({ code: "rollback-failed" }) as Error);
    expect(readFileSync(join(apps, ".old.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.0");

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
    // nothing installed yet → a single rename
    expect(
      atomicReplaceApp({ prepared: join(apps, ".new.app"), target: join(apps, "fresh.app"), backup: join(apps, ".b2.app") }),
    ).toBeNull();
    expect(existsSync(join(apps, "fresh.app", "Contents", "Info.plist"))).toBe(true);
  });

  function planFor(apps: string, data: string): { plan: ApplyPlan; planPath: string } {
    const updatesDir = join(data, "updates");
    const stageDir = join(updatesDir, "stage-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    makeFakeApp(join(stageDir, "chaosland.app"), "1.0.1");
    const plan: ApplyPlan = {
      v: 1,
      pid: 4242,
      identity: "Mon Dec 21 10:00:00 2026     /A/chaosland",
      updatesDir,
      stageDir,
      stagedApp: join(stageDir, "chaosland.app"),
      target: join(apps, "chaosland.app"),
      version: "1.0.1",
      relaunchEnv: { CHAOSLAND_DATA_DIR: data },
      timeoutMs: 5000,
    };
    const planPath = join(stageDir, "plan.json");
    writeFileSync(planPath, JSON.stringify(plan), { mode: 0o600 });
    return { plan, planPath };
  }

  function fakeApplyDeps(opts: { identity?: () => string | null; renameFailsOn?: number; execPath?: string } = {}) {
    const runs: { file: string; args: readonly string[] }[] = [];
    let renameCount = 0;
    return {
      runs,
      deps: {
        readIdentity: async () => (opts.identity ? opts.identity() : null),
        run: async (file: string, args: readonly string[]) => {
          runs.push({ file, args });
          if (file === "/usr/bin/ditto")
            cpSync(args[1] as string, args[2] as string, { recursive: true, verbatimSymlinks: true });
          return "";
        },
        rename: (from: string, to: string) => {
          renameCount += 1;
          if (renameCount === opts.renameFailsOn) throw Object.assign(new Error("EIO"), { code: "EIO" });
          execFileSync("mv", [from, to]);
        },
        log: () => {},
        sleep: async () => {},
        execPath: opts.execPath ?? "/usr/local/bin/node",
      },
    };
  }

  it("full run: replaces the app, keeps user data byte-for-byte, cleans up and relaunches with only the test folders", async () => {
    const apps = join(root, "Applications");
    const data = join(root, "data");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    mkdirSync(join(data, "notes"), { recursive: true });
    writeFileSync(join(data, "chaosland.db"), "ledger");
    writeFileSync(join(data, "notes", "AAPL.md"), "thesis");
    const before = sha(readFileSync(join(data, "chaosland.db"))) + sha(readFileSync(join(data, "notes", "AAPL.md")));
    const { plan } = planFor(apps, data);
    const { deps, runs } = fakeApplyDeps();
    expect(await applyUpdate(plan, deps)).toEqual({ outcome: "updated" });
    expect(readFileSync(join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.1");
    expect(readdirSync(apps)).toEqual(["chaosland.app"]);
    expect(existsSync(plan.stageDir)).toBe(false);
    expect(sha(readFileSync(join(data, "chaosland.db"))) + sha(readFileSync(join(data, "notes", "AAPL.md")))).toBe(before);
    expect(JSON.parse(readFileSync(join(data, "updates", "update-result.json"), "utf8"))).toMatchObject({
      outcome: "updated",
      version: "1.0.1",
    });
    const open = runs.find((r) => r.file === "/usr/bin/open");
    expect(open?.args).toEqual(["-n", "--env", `CHAOSLAND_DATA_DIR=${data}`, "--", join(apps, "chaosland.app")]);
    expect(runs.find((r) => r.file === "/usr/bin/codesign")?.args.slice(0, 3)).toEqual(["--verify", "--deep", "--strict"]);
  });

  it("run from the staged app itself: copies instead of moving and leaves the work folder for the next start", async () => {
    const apps = join(root, "Applications");
    const data = join(root, "data");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    const { plan } = planFor(apps, data);
    const { deps, runs } = fakeApplyDeps({ execPath: join(plan.stagedApp, "Contents", "MacOS", "chaosland") });
    expect(await applyUpdate(plan, deps)).toEqual({ outcome: "updated" });
    expect(runs.some((r) => r.file === "/usr/bin/ditto")).toBe(true);
    expect(existsSync(join(plan.stagedApp, "Contents", "MacOS", "chaosland"))).toBe(true);
    expect(readFileSync(join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.1");
  });

  it("a failed swap restores the old app and relaunches it; the old app still running aborts without touching it", async () => {
    const apps = join(root, "Applications");
    const data = join(root, "data");
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    const { plan } = planFor(apps, data);
    // rename #1 = staged → prepared, #2 = installed → backup, #3 = prepared → installed (fails)
    const failing = fakeApplyDeps({ renameFailsOn: 3 });
    expect(await applyUpdate(plan, failing.deps)).toEqual({ outcome: "rolled-back" });
    expect(readFileSync(join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.0");
    expect(readdirSync(apps)).toEqual(["chaosland.app"]);
    expect(existsSync(plan.stageDir)).toBe(false);
    expect(failing.runs.some((r) => r.file === "/usr/bin/open")).toBe(true);

    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
    makeFakeApp(join(apps, "chaosland.app"), "1.0.0");
    const second = planFor(apps, data);
    const running = fakeApplyDeps({ identity: () => second.plan.identity });
    expect(await applyUpdate({ ...second.plan, timeoutMs: 1000 }, { ...running.deps })).toEqual({ outcome: "aborted" });
    expect(readFileSync(join(apps, "chaosland.app", "Contents", "MacOS", "chaosland"), "utf8")).toBe("program 1.0.0");
    expect(existsSync(second.plan.stageDir)).toBe(false);
    expect(running.runs.some((r) => r.file === "/usr/bin/open")).toBe(false);
  }, 15_000);

  it("the plan is read without following links and checked field by field", () => {
    const apps = join(root, "Applications");
    const data = join(root, "data");
    const { plan, planPath } = planFor(apps, data);
    expect(readPlan(planPath).version).toBe("1.0.1");
    const bad: Record<string, unknown>[] = [
      { extra: 1 },
      { v: 2 },
      { pid: 1 },
      { target: join(apps, "chaosland") },
      { target: join(apps, ".hidden.app") },
      { stagedApp: join(root, "elsewhere.app") },
      { stageDir: join(data, "updates", "other") },
      { updatesDir: join(root, "x") },
      { version: "1.0" },
      { relaunchEnv: { PATH: "/bin" } },
      { relaunchEnv: { CHAOSLAND_DATA_DIR: "relative" } },
      { timeoutMs: 10 },
      { target: "relative.app" },
    ];
    for (const over of bad) {
      expect(() => validatePlan({ ...plan, ...over }, planPath)).toThrow(ApplyError);
    }
    expect(() => validatePlan(plan, join(root, "plan.json"))).toThrow(ApplyError);
    const link = join(plan.stageDir, "link");
    mkdirSync(link);
    symlinkSync(planPath, join(link, "plan.json"));
    expect(() => readPlan(join(link, "plan.json"))).toThrow(ApplyError);
    expect(() => readPlan("relative/plan.json")).toThrow(ApplyError);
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
    // only one environment value is read, and none is printed
    expect(pack.match(/process\.env\.[A-Z_]+/g)?.filter((k) => k !== "process.env.npm_execpath")).toEqual([
      "process.env.APPLE_SIGNING_IDENTITY",
    ]);
  });

  it("the update path never connects anywhere", () => {
    for (const text of [src("src", "update-service.ts"), src("scripts", "apply-mac-update.mjs")]) {
      expect(text).not.toMatch(/node:(https?|net|dgram|tls|dns)|\bfetch\(|XMLHttpRequest|net\.request|https?:\/\//);
    }
    const main = src("src", "main.ts");
    expect(main).not.toMatch(/autoUpdater|setFeedURL/);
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

describe("helper mode in main", () => {
  it("is only honoured for the installed Mac app and keeps the helper away from the user's data folder", () => {
    const main = src("src", "main.ts");
    const at = main.indexOf("function runApplyMode");
    const body = main.slice(at, at + 1400);
    expect(body).toContain("!app.isPackaged || !isMac");
    expect(body).toContain('app.setPath("userData", join(dirname(planPath), "helper"))');
    expect(body).toContain('join(import.meta.dirname, "..", "scripts", "apply-mac-update.mjs")');
    // normal start (single-instance lock, windows, ledger) never runs in helper mode
    expect(main).toContain(
      "if (applySwitch !== undefined) runApplyMode(applySwitch.slice(APPLY_UPDATE_SWITCH.length));\nelse startApp();",
    );
    expect(lstatSync(join(APP_DIR, "scripts", "apply-mac-update.mjs")).isFile()).toBe(true);
  });

  it("the ledger writer folds its write-ahead log back on a normal quit", () => {
    const host = src("src", "host-entry.ts");
    expect(host).toMatch(/process\.once\("SIGTERM"[\s\S]{0,300}PRAGMA wal_checkpoint\(TRUNCATE\)[\s\S]{0,80}close\(\)/);
  });
});
