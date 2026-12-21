// macOS Apple Silicon packaging of chaosland: `pnpm package:mac` / `pnpm release:mac`.
//
//   node apps/desktop/scripts/package-mac.mjs [--out <dir>] [--version <x.y.z>] [--skip-dmg]
//                                             [--publish [releaseDir]] [--install [applicationsDir]]
//
// Plain script, no packager: the installed Electron 45 `Electron.app` is the base.
//   1. `pnpm deploy --prod --legacy` exports a clean production copy of the desktop app (workspace packages copied in,
//      compiled `dist/` filled in when missing); development-only files are removed; every link is checked to stay
//      inside the copy, and the locked assistant adapter version is checked.
//   2. `ditto` copies Electron.app to `<out>/mac-arm64/chaosland.app`; the default app is removed, the production
//      copy goes to `Contents/Resources/app`, and a generated `icon.icns` is added.
//   3. The main program becomes `Contents/MacOS/chaosland`; `Info.plist` (and the helpers' identifiers) are set.
//   4. Fuses: RunAsNode off, NODE_OPTIONS off, inspector switches off, cookie encryption on, app loaded from the
//      unpacked `Resources/app` folder (needed by `utilityProcess.fork` and the pinned adapter run by system Node).
//   5. Signing: `APPLE_SIGNING_IDENTITY` (Developer ID + hardened runtime) when set, otherwise a local ad-hoc
//      signature; nested code is signed inside-out (the separately signed assistant program shipped with the adapter
//      package keeps its own signature untouched), then `codesign --verify --deep --strict` must pass.
//   6. Outputs: the app, `chaosland-<v>-arm64.zip` (ditto, keeps links / modes / signature), `chaosland-<v>-arm64.dmg`
//      (with an Applications shortcut, unless --skip-dmg) and `latest-mac.json`. `--publish` copies the package and
//      description atomically into the release folder read by the installed app; `--install` puts the app into
//      /Applications (same-folder rename swap with rollback).
//
// No environment value is ever printed. Only `APPLE_SIGNING_IDENTITY` is read (and only used, never shown).

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  cpSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { atomicReplaceApp } from "./apply-mac-update.mjs";
import { buildIcns } from "./mac-icon.mjs";

const APP_DIR = resolve(import.meta.dirname, "..");
const REPO = resolve(APP_DIR, "..", "..");
const BUNDLE_ID = "com.chaosland.desktop";
const PRODUCT = "chaosland";
const ADAPTER = "@agentclientprotocol/claude-agent-acp";
const ADAPTER_VERSION = "0.118.1";
const SEMVER_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const PLISTBUDDY = "/usr/libexec/PlistBuddy";

function fail(message) {
  console.error(`package-mac: ${message}`);
  process.exit(1);
}

function step(message) {
  console.log(`• ${message}`);
}

function run(file, args, options = {}) {
  const r = spawnSync(file, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", ...options });
  if (r.status !== 0) {
    const tail = `${r.stderr ?? ""}`.trim().split("\n").slice(-6).join("\n");
    throw new Error(`${basename(file)} ${args[0] ?? ""} failed (${r.status ?? r.signal})${tail ? `\n${tail}` : ""}`);
  }
  return r.stdout;
}

// ---------------------------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------------------------

export function parseArgs(argv) {
  const opts = { out: join(REPO, "release"), version: null, skipDmg: false, publish: null, install: null };
  const optional = (i) => (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[i + 1] : null);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out") {
      const v = optional(i);
      if (!v) fail("--out needs a folder");
      opts.out = resolve(v);
      i += 1;
    } else if (a === "--version") {
      const v = optional(i);
      if (!v || !SEMVER_RE.test(v)) fail("--version needs x.y.z");
      opts.version = v;
      i += 1;
    } else if (a === "--skip-dmg") {
      opts.skipDmg = true;
    } else if (a === "--publish") {
      const v = optional(i);
      opts.publish = v ? resolve(v) : join(homedir(), "Library", "Application Support", PRODUCT, "releases");
      if (v) i += 1;
    } else if (a === "--install") {
      const v = optional(i);
      opts.install = v ? resolve(v) : "/Applications";
      if (v) i += 1;
    } else {
      fail(`unknown argument ${JSON.stringify(a)}`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Production copy
// ---------------------------------------------------------------------------------------------------------------

function pnpmCommand() {
  const execPath = process.env.npm_execpath;
  if (execPath && /pnpm(\.c?js)?$/.test(execPath) && existsSync(execPath)) {
    return execPath.endsWith("js") ? [process.execPath, [execPath]] : [execPath, []];
  }
  return ["pnpm", []];
}

function walk(root, visit) {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const descend = visit(full, entry);
      if (descend !== false && entry.isDirectory() && !entry.isSymbolicLink()) stack.push(full);
    }
  }
}

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Every link is relative, resolves, and stays inside `root`. */
export function checkLinks(root) {
  const problems = [];
  walk(root, (full, entry) => {
    if (!entry.isSymbolicLink()) return true;
    const link = readlinkSync(full);
    const target = resolve(dirname(full), link);
    if (isAbsolute(link)) problems.push(`absolute link: ${relative(root, full)}`);
    else if (!isInside(root, target)) problems.push(`link leaves the app: ${relative(root, full)}`);
    else if (!existsSync(full)) problems.push(`broken link: ${relative(root, full)}`);
    return false;
  });
  return problems;
}

function exportProduction(stage, version) {
  const [pnpm, pre] = pnpmCommand();
  step("exporting the production copy (pnpm deploy --prod --legacy)");
  run(pnpm, [...pre, "--filter", "@chaosland/desktop", "deploy", "--prod", "--legacy", stage], { cwd: REPO });

  // The desktop app itself: compiled code and page files only.
  for (const name of readdirSync(stage)) {
    if (!["dist", "static", "node_modules", "package.json", "scripts"].includes(name)) {
      rmSync(join(stage, name), { recursive: true, force: true });
    }
  }
  if (!existsSync(join(stage, "dist", "main.js"))) cpSync(join(APP_DIR, "dist"), join(stage, "dist"), { recursive: true });
  // Only the replacing helper is shipped from `scripts/`.
  rmSync(join(stage, "scripts"), { recursive: true, force: true });
  mkdirSync(join(stage, "scripts"));
  copyFileSync(join(APP_DIR, "scripts", "apply-mac-update.mjs"), join(stage, "scripts", "apply-mac-update.mjs"));
  for (const f of readdirSync(join(stage, "dist"))) {
    if (f.endsWith(".tsbuildinfo")) rmSync(join(stage, "dist", f));
  }

  // Workspace packages: make sure the compiled `dist/` is there, drop sources / tests / build caches.
  const pnpmStore = join(stage, "node_modules", ".pnpm");
  for (const entry of readdirSync(pnpmStore)) {
    if (!entry.startsWith("@chaosland+")) continue;
    const scopeDir = join(pnpmStore, entry, "node_modules", "@chaosland");
    for (const name of readdirSync(scopeDir)) {
      const pkgDir = join(scopeDir, name);
      if (lstatSync(pkgDir).isSymbolicLink()) continue;
      const srcDist = join(REPO, "packages", name, "dist");
      if (!existsSync(join(pkgDir, "dist"))) {
        if (!existsSync(srcDist)) fail(`packages/${name} has no compiled output — run pnpm build first`);
        cpSync(srcDist, join(pkgDir, "dist"), { recursive: true });
      }
      for (const n of readdirSync(pkgDir)) {
        if (!["dist", "package.json", "node_modules"].includes(n)) rmSync(join(pkgDir, n), { recursive: true, force: true });
      }
      for (const f of readdirSync(join(pkgDir, "dist"))) {
        if (f.endsWith(".tsbuildinfo")) rmSync(join(pkgDir, "dist", f));
      }
    }
  }

  // Install-time leftovers that name the build folder (command shims, install state) are not needed at run time.
  walk(join(stage, "node_modules"), (full, entry) => {
    if (entry.isDirectory() && entry.name === ".bin") {
      rmSync(full, { recursive: true, force: true });
      return false;
    }
    return true;
  });
  for (const f of [".modules.yaml", ".pnpm-workspace-state-v1.json", ".pnpm/lock.yaml"]) {
    rmSync(join(stage, "node_modules", f), { force: true });
  }

  // package.json of the shipped app.
  const pkg = JSON.parse(readFileSync(join(stage, "package.json"), "utf8"));
  const shipped = {
    name: pkg.name,
    productName: PRODUCT,
    version,
    private: true,
    type: "module",
    main: "dist/main.js",
    dependencies: pkg.dependencies,
  };
  writeFileSync(join(stage, "package.json"), `${JSON.stringify(shipped, null, 2)}\n`);

  // Checks of the copy.
  const required = [
    "dist/main.js",
    "dist/preload.cjs",
    "dist/host-entry.js",
    "dist/reader-entry.js",
    "dist/update-service.js",
    "static/index.html",
    "static/trayTemplate.png",
    "scripts/apply-mac-update.mjs",
    "node_modules/@chaosland/mcp/dist/process.js",
    `node_modules/${ADAPTER}/package.json`,
    `node_modules/${ADAPTER}/dist/index.js`,
  ];
  for (const rel of required) if (!existsSync(join(stage, rel))) fail(`production copy is missing ${rel}`);
  const adapterPkg = JSON.parse(readFileSync(join(stage, "node_modules", ADAPTER, "package.json"), "utf8"));
  if (adapterPkg.version !== ADAPTER_VERSION) fail(`assistant adapter must be ${ADAPTER_VERSION}`);
  const linkProblems = checkLinks(stage);
  if (linkProblems.length > 0) fail(`links in the production copy:\n${linkProblems.slice(0, 10).join("\n")}`);
  const leaked = findText(stage, [REPO, stage]);
  if (leaked.length > 0) fail(`build folder named inside the copy:\n${leaked.slice(0, 10).join("\n")}`);

  // Resolution exactly as the app does it at run time.
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "import { createRequire } from 'node:module';",
        `const main = new URL('./dist/main.js', 'file://${stage}/');`,
        `const req = createRequire(main);`,
        `const p = req.resolve('${ADAPTER}/package.json');`,
        `if (!p.startsWith('${stage}/')) process.exit(3);`,
        `const mcp = import.meta.resolve('@chaosland/mcp/process', main);`,
        `if (!mcp.startsWith('file://${stage}/')) process.exit(4);`,
      ].join("\n"),
    ],
    { cwd: stage },
  );
}

/** Small text files (≤ 2 MB) under `root` that contain any of `needles`. */
function findText(root, needles) {
  const hits = [];
  walk(root, (full, entry) => {
    if (!entry.isFile()) return true;
    const st = statSync(full);
    if (st.size > 2 * 1024 * 1024) return true;
    if (!/\.(m?js|cjs|json|ya?ml|txt|md|sh)$/i.test(entry.name) && entry.name !== ".modules.yaml") return true;
    const text = readFileSync(full, "utf8");
    if (needles.some((n) => text.includes(n))) hits.push(relative(root, full));
    return true;
  });
  return hits;
}

// ---------------------------------------------------------------------------------------------------------------
// 2–3. The app bundle
// ---------------------------------------------------------------------------------------------------------------

function plistSet(plist, key, type, value) {
  const set = spawnSync(PLISTBUDDY, ["-c", `Set :${key} ${value}`, plist], { stdio: "ignore" });
  if (set.status !== 0) run(PLISTBUDDY, ["-c", `Add :${key} ${type} ${value}`, plist]);
}

function plistDelete(plist, key) {
  spawnSync(PLISTBUDDY, ["-c", `Delete :${key}`, plist], { stdio: "ignore" });
}

function electronAppPath() {
  const electronBin = createRequire(join(APP_DIR, "package.json"))("electron");
  const appPath = resolve(electronBin, "..", "..", "..");
  if (!appPath.endsWith(".app") || !existsSync(join(appPath, "Contents", "Info.plist"))) {
    fail("Electron.app not found — run pnpm install");
  }
  return appPath;
}

function assembleApp({ appPath, stage, version, work }) {
  const base = electronAppPath();
  step("copying Electron.app");
  rmSync(appPath, { recursive: true, force: true });
  mkdirSync(dirname(appPath), { recursive: true });
  run("/usr/bin/ditto", [base, appPath]);

  const contents = join(appPath, "Contents");
  const resources = join(contents, "Resources");
  rmSync(join(resources, "default_app.asar"), { force: true });
  rmSync(join(resources, "electron.icns"), { force: true });
  run("/usr/bin/ditto", [stage, join(resources, "app")]);

  step("drawing the app icon");
  buildIcns(work, join(resources, "icon.icns"));

  renameSync(join(contents, "MacOS", "Electron"), join(contents, "MacOS", PRODUCT));
  const plist = join(contents, "Info.plist");
  plistSet(plist, "CFBundleName", "string", PRODUCT);
  plistSet(plist, "CFBundleDisplayName", "string", PRODUCT);
  plistSet(plist, "CFBundleExecutable", "string", PRODUCT);
  plistSet(plist, "CFBundleIdentifier", "string", BUNDLE_ID);
  plistSet(plist, "CFBundleShortVersionString", "string", version);
  plistSet(plist, "CFBundleVersion", "string", version);
  plistSet(plist, "CFBundleIconFile", "string", "icon.icns");
  plistSet(plist, "LSMinimumSystemVersion", "string", "13.0");
  plistSet(plist, "NSHighResolutionCapable", "bool", "true");
  plistSet(plist, "LSApplicationCategoryType", "string", "public.app-category.finance");
  plistSet(plist, "NSHumanReadableCopyright", "string", "chaosland");
  // Nothing here uses the camera, microphone or Bluetooth, and nothing is loaded from the network.
  for (const key of [
    "ElectronAsarIntegrity",
    "NSAppTransportSecurity",
    "NSAudioCaptureUsageDescription",
    "NSBluetoothAlwaysUsageDescription",
    "NSBluetoothPeripheralUsageDescription",
    "NSCameraUsageDescription",
    "NSMicrophoneUsageDescription",
  ]) {
    plistDelete(plist, key);
  }

  for (const helper of readdirSync(join(contents, "Frameworks"))) {
    if (!helper.endsWith(".app")) continue;
    const m = /^Electron Helper(?: \((GPU|Plugin|Renderer)\))?\.app$/.exec(helper);
    if (!m) fail(`unexpected helper ${helper}`);
    const id = m[1] ? `${BUNDLE_ID}.helper.${m[1].toLowerCase()}` : `${BUNDLE_ID}.helper`;
    plistSet(join(contents, "Frameworks", helper, "Contents", "Info.plist"), "CFBundleIdentifier", "string", id);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 4. Fuses
// ---------------------------------------------------------------------------------------------------------------

async function setFuses(appPath) {
  step("setting fuses");
  const { flipFuses, getCurrentFuseWire, FuseState, FuseV1Options, FuseVersion } = await import("@electron/fuses");
  await flipFuses(appPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: false,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: false,
  });
  const wire = await getCurrentFuseWire(appPath);
  const expect = [
    [FuseV1Options.RunAsNode, FuseState.DISABLE],
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseState.DISABLE],
    [FuseV1Options.EnableNodeCliInspectArguments, FuseState.DISABLE],
    [FuseV1Options.EnableCookieEncryption, FuseState.ENABLE],
    [FuseV1Options.OnlyLoadAppFromAsar, FuseState.DISABLE],
  ];
  for (const [fuse, wanted] of expect) {
    if (wire[fuse] !== wanted) fail(`fuse ${FuseV1Options[fuse]} not set`);
  }
  return {
    RunAsNode: "off",
    EnableNodeOptionsEnvironmentVariable: "off",
    EnableNodeCliInspectArguments: "off",
    EnableCookieEncryption: "on",
    OnlyLoadAppFromAsar: "off",
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 5. Signing
// ---------------------------------------------------------------------------------------------------------------

function isMachO(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(4);
    if (readSync(fd, head, 0, 4, 0) !== 4) return false;
    return [0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xfeedface, 0xcefaedfe].includes(head.readUInt32BE(0));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeEntitlements(work) {
  const file = join(work, "entitlements.plist");
  writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
</dict>
</plist>
`,
  );
  return file;
}

/**
 * Inside-out signing of the Electron parts (`Contents/Frameworks`) and the main program. Code inside
 * `Contents/Resources/app` is sealed as data by the outer signature and keeps whatever signature it already has
 * (the assistant program shipped with the adapter package is signed by its maker and must stay unchanged).
 */
function signApp(appPath, work) {
  const identity = process.env.APPLE_SIGNING_IDENTITY?.trim() || "";
  const formal = identity.length > 0 && identity !== "-";
  const base = formal
    ? ["--force", "--timestamp", "--options", "runtime", "--entitlements", writeEntitlements(work), "--sign", identity]
    : ["--force", "--sign", "-"];
  step(formal ? "signing with the given identity (hardened runtime)" : "signing locally (ad-hoc)");

  const frameworks = join(appPath, "Contents", "Frameworks");
  const files = [];
  const bundles = [];
  walk(frameworks, (full, entry) => {
    if (entry.isSymbolicLink()) return false;
    if (entry.isDirectory() && /\.(app|framework)$/.test(entry.name)) bundles.push(full);
    if (entry.isFile() && isMachO(full)) files.push(full);
    return true;
  });
  const depth = (p) => p.split(sep).length;
  files.sort((a, b) => depth(b) - depth(a));
  bundles.sort((a, b) => depth(b) - depth(a));
  for (const f of files) run("/usr/bin/codesign", [...base, f]);
  for (const b of bundles) {
    const args = [...base];
    if (b.endsWith(".app")) {
      const id = run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", join(b, "Contents", "Info.plist")]).trim();
      args.push("--identifier", id);
    }
    run("/usr/bin/codesign", [...args, b]);
  }
  run("/usr/bin/codesign", [...base, "--identifier", BUNDLE_ID, appPath]);

  step("verifying the signature (codesign --verify --deep --strict)");
  const verify = spawnSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (verify.status !== 0) {
    console.error(verify.stderr);
    fail("codesign --verify --deep --strict failed");
  }
  return formal ? "developer-id" : "adhoc";
}

/** The assistant program inside the adapter package keeps its maker's signature (checked, never changed). */
function checkVendorSignatures(appPath) {
  const root = join(appPath, "Contents", "Resources", "app", "node_modules", ".pnpm");
  const checked = [];
  if (!existsSync(root)) return checked;
  for (const entry of readdirSync(root)) {
    if (!entry.startsWith("@anthropic-ai+claude-agent-sdk-darwin")) continue;
    walk(join(root, entry), (full, e) => {
      if (e.isFile() && e.name === "claude" && isMachO(full)) {
        run("/usr/bin/codesign", ["--verify", "--strict", full]);
        const info = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=2", full], { encoding: "utf8" });
        const team = /^TeamIdentifier=(.+)$/m.exec(info.stderr ?? "")?.[1]?.trim();
        if (!team || team === "not set") fail("assistant program lost its maker's signature");
        checked.push(team);
      }
      return true;
    });
  }
  return checked;
}

// ---------------------------------------------------------------------------------------------------------------
// 6. Outputs
// ---------------------------------------------------------------------------------------------------------------

function sha256File(file) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (d) => hash.update(d))
      .on("error", reject)
      .on("end", () => resolveHash(hash.digest("hex")));
  });
}

function writeFileAtomic(file, data) {
  const tmp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmp, data, { flag: "wx", mode: 0o644 });
  renameSync(tmp, file);
}

function makeDmg(appPath, dmgPath, work) {
  step("building the disk image");
  const src = join(work, "dmg");
  mkdirSync(src);
  run("/usr/bin/ditto", [appPath, join(src, `${PRODUCT}.app`)]);
  symlinkSync("/Applications", join(src, "Applications"));
  rmSync(dmgPath, { force: true });
  run("/usr/bin/hdiutil", ["create", "-volname", PRODUCT, "-srcfolder", src, "-ov", "-format", "UDZO", "-fs", "HFS+", dmgPath]);
}

function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) fail("release folder must be a real folder");
}

/** Package first, description last (so the description never names a package that is not there yet). */
function publish(releaseDir, zipPath, manifest) {
  step("publishing to the local release folder");
  privateDir(releaseDir);
  const tmpZip = join(releaseDir, `.${manifest.archive}.${randomBytes(6).toString("hex")}.tmp`);
  copyFileSync(zipPath, tmpZip);
  renameSync(tmpZip, join(releaseDir, manifest.archive));
  writeFileAtomic(join(releaseDir, "latest-mac.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const name of readdirSync(releaseDir)) {
    if (/^chaosland-\d+\.\d+\.\d+-arm64\.zip$/.test(name) && name !== manifest.archive) unlinkSync(join(releaseDir, name));
  }
}

function runningFrom(appPath) {
  const out = spawnSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" }).stdout ?? "";
  return out.split("\n").some((line) => line.startsWith(`${appPath}/Contents/`));
}

function install(appPath, applicationsDir) {
  const target = join(applicationsDir, `${PRODUCT}.app`);
  step("installing");
  if (runningFrom(target)) fail("quit chaosland before installing over it");
  const prepared = join(applicationsDir, `.chaosland-new-${randomBytes(6).toString("hex")}.app`);
  run("/usr/bin/ditto", [appPath, prepared]);
  try {
    run("/usr/bin/codesign", ["--verify", "--deep", "--strict", prepared]);
    const backup = join(applicationsDir, `.chaosland-old-${randomBytes(6).toString("hex")}.app`);
    const old = atomicReplaceApp({ prepared, target, backup });
    if (old) rmSync(old, { recursive: true, force: true });
  } catch (error) {
    rmSync(prepared, { recursive: true, force: true });
    throw error;
  }
  return target;
}

// ---------------------------------------------------------------------------------------------------------------

async function main() {
  if (process.platform !== "darwin") fail("macOS only");
  if (process.arch !== "arm64") fail("Apple Silicon only");
  const opts = parseArgs(process.argv.slice(2));
  const version = opts.version ?? JSON.parse(readFileSync(join(APP_DIR, "package.json"), "utf8")).version;
  if (!SEMVER_RE.test(version)) fail("version must be x.y.z");
  if (!existsSync(join(APP_DIR, "dist", "main.js"))) fail("run pnpm build first");

  const work = mkdtempSync(join(realpathSync(tmpdir()), "chaosland-pack-"));
  const cleanup = () => rmSync(work, { recursive: true, force: true });
  process.once("exit", cleanup);
  try {
    const stage = join(work, "app");
    exportProduction(stage, version);
    const appPath = join(opts.out, "mac-arm64", `${PRODUCT}.app`);
    assembleApp({ appPath, stage, version, work });
    const fuses = await setFuses(appPath);
    const signing = signApp(appPath, work);
    const vendorTeams = checkVendorSignatures(appPath);

    const archive = `${PRODUCT}-${version}-arm64.zip`;
    const zipPath = join(opts.out, archive);
    step("building the update package (ditto)");
    rmSync(zipPath, { force: true });
    run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, zipPath]);
    const sha256 = await sha256File(zipPath);
    const size = statSync(zipPath).size;
    const manifest = {
      version,
      publishedAt: new Date().toISOString(),
      arch: "arm64",
      bundleId: BUNDLE_ID,
      archive,
      sha256,
      size,
      signing,
      notes: `chaosland ${version}`,
    };
    writeFileAtomic(join(opts.out, "latest-mac.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    let dmgPath = null;
    if (!opts.skipDmg) {
      dmgPath = join(opts.out, `${PRODUCT}-${version}-arm64.dmg`);
      makeDmg(appPath, dmgPath, work);
    }
    if (opts.publish) publish(opts.publish, zipPath, manifest);
    const installed = opts.install ? install(appPath, opts.install) : null;

    console.log("");
    console.log(`chaosland ${version} (arm64, ${signing})`);
    console.log(`  app:      ${appPath}`);
    console.log(`  package:  ${zipPath} (${(size / 1024 / 1024).toFixed(1)} MB, sha256 ${sha256.slice(0, 16)}…)`);
    if (dmgPath) console.log(`  disk:     ${dmgPath}`);
    console.log(`  manifest: ${join(opts.out, "latest-mac.json")}`);
    console.log(
      `  fuses:    ${Object.entries(fuses)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}`,
    );
    console.log(`  verified: codesign --verify --deep --strict OK; assistant program signature kept (${vendorTeams.length})`);
    if (opts.publish) console.log(`  published to the local release folder`);
    if (installed) console.log(`  installed: ${installed}`);
  } finally {
    cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch((error) => {
    console.error(`package-mac: ${error instanceof Error ? error.message : "failed"}`);
    process.exit(1);
  });
}
