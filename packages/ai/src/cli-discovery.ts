import { accessSync, constants as fsConstants, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

// Finds the user's own command line programs (assistants and a clean `node`) without relying on the search path the
// app was started with: an app opened from Finder only gets `/usr/bin:/bin:/usr/sbin:/sbin`.
//
// - Only a fixed list of folders is searched: the system-wide install folders, plus known tool folders below the user's
//   home. Folders carrying a version number are expanded by name (plain versions only), newest first.
// - Only file names, file kinds and the version field of an installed package are looked at. Nothing is started here and
//   no sign-in data is ever read (decision 7).
// - A result is always a real, executable, regular file with a clean absolute path, and never the app's own binary.

export type CliProgram = "claude" | "codex" | "copilot" | "node";

export type CliDiscoveryOptions = {
  /** The user's home folder; without a clean absolute one, only the system-wide folders are searched. */
  readonly home?: string | undefined;
  /** Test seam: replaces the system-wide install folders. */
  readonly systemDirs?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  /**
   * Places the user chose by hand. A program named here is looked for at exactly that place and nowhere else; every
   * other check (real file, permissions, not the app itself, pinned version) stays as it is.
   */
  readonly programPaths?: Readonly<Partial<Record<CliProgram, string>>>;
};

export const SYSTEM_PROGRAM_DIRS: readonly string[] = Object.freeze(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]);

/** Folders below the home folder; `*` stands for one folder named after a version. */
const HOME_PROGRAM_DIRS: readonly string[] = [
  ".local/bin",
  ".npm-global/bin",
  ".volta/bin",
  ".bun/bin",
  ".nvm/versions/node/*/bin",
  ".fnm/node-versions/*/installation/bin",
  ".local/share/fnm/node-versions/*/installation/bin",
  "Library/Application Support/fnm/node-versions/*/installation/bin",
  ".asdf/shims",
  ".mise/shims",
  ".local/share/mise/shims",
];

const T3_PROGRAM_DIRS: Readonly<Partial<Record<CliProgram, string>>> = {
  copilot: ".t3/tools/github-copilot-cli/*/npm/bin",
  codex: ".t3/tools/codex/*/bin",
};

const VERSION_DIR_RE = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9A-Za-z.-]{1,40})?$/;
const MAX_VERSION_DIRS = 50;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** A clean absolute path: no control characters, no `:` (search path separator), no `.`/`..`/empty parts. */
export function isCleanAbsolutePath(value: string): boolean {
  return (
    value.length > 1 &&
    value.startsWith("/") &&
    !value.endsWith("/") &&
    !value.includes(":") &&
    !hasControlChar(value) &&
    path.posix.normalize(value) === value
  );
}

/** Version folder names, newest first; a pre-release sorts below its release. Anything else is left out. */
export function sortVersionDirsDescending(names: readonly string[]): string[] {
  return names
    .map((name) => ({ name, m: VERSION_DIR_RE.exec(name) }))
    .filter((v): v is { name: string; m: RegExpExecArray } => v.m !== null)
    .sort((a, b) => {
      for (const i of [1, 2, 3]) {
        const diff = Number(b.m[i]) - Number(a.m[i]);
        if (diff !== 0) return diff;
      }
      const pa = a.m[4];
      const pb = b.m[4];
      if (pa === pb) return 0;
      if (pa === undefined) return -1;
      if (pb === undefined) return 1;
      return pb.localeCompare(pa, "en", { numeric: true });
    })
    .map((v) => v.name);
}

function expandDir(home: string, pattern: string): string[] {
  const star = pattern.indexOf("*");
  if (star === -1) return [path.posix.join(home, pattern)];
  const parent = path.posix.join(home, pattern.slice(0, star));
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return [];
  }
  return sortVersionDirsDescending(names)
    .slice(0, MAX_VERSION_DIRS)
    .map((name) => path.posix.join(parent, name, pattern.slice(star + 1)));
}

/** Every folder searched for a program, in order. */
export function cliProgramDirs(program: CliProgram, options: CliDiscoveryOptions = {}): string[] {
  const chosen = options.programPaths?.[program];
  if (chosen !== undefined) {
    // The file must carry the program's own name, so a chosen place can never start some other program.
    return isCleanAbsolutePath(chosen) && path.posix.basename(chosen) === program ? [path.posix.dirname(chosen)] : [];
  }
  const dirs = [...(options.systemDirs ?? SYSTEM_PROGRAM_DIRS)];
  const home = options.home;
  if (home !== undefined && isCleanAbsolutePath(home)) {
    const t3 = T3_PROGRAM_DIRS[program];
    for (const pattern of [...HOME_PROGRAM_DIRS, ...(t3 ? [t3] : [])]) dirs.push(...expandDir(home, pattern));
  }
  return dirs.filter((dir, i) => isCleanAbsolutePath(dir) && dirs.indexOf(dir) === i);
}

/** True for the app's own binary (Electron, or anything inside an app bundle). */
export function isAppBinary(realPath: string): boolean {
  if (realPath.includes(".app/Contents/") || /electron/i.test(path.posix.basename(realPath))) return true;
  // Inside the app the running binary is the app itself. Outside it (tests, plain node) it is a clean runtime.
  if (!process.versions.electron) return false;
  try {
    return realPath === realpathSync(process.execPath);
  } catch {
    return realPath === process.execPath;
  }
}

/**
 * The real file behind `candidate`, or null unless it is a regular executable file that not everybody may change, has a
 * clean path, and is not the app's own binary.
 */
export function resolveProgramFile(candidate: string): string | null {
  if (!isCleanAbsolutePath(candidate)) return null;
  try {
    const real = realpathSync(candidate);
    const stat = statSync(real);
    if (!stat.isFile() || (stat.mode & 0o002) !== 0 || !isCleanAbsolutePath(real) || isAppBinary(real)) return null;
    accessSync(real, fsConstants.X_OK);
    return real;
  } catch {
    return null;
  }
}

export type LocatedProgram = {
  /** The name found in the searched folder (tool managers such as volta decide what to run by this name). */
  readonly path: string;
  /** The real file it leads to. */
  readonly realPath: string;
};

/** All installed copies of a program, in search order, each real file once per name found. */
export function locateCliPrograms(program: CliProgram, options: CliDiscoveryOptions = {}): LocatedProgram[] {
  const out: LocatedProgram[] = [];
  for (const dir of cliProgramDirs(program, options)) {
    const candidate = path.posix.join(dir, program);
    const realPath = resolveProgramFile(candidate);
    if (realPath !== null && !out.some((p) => p.realPath === realPath)) out.push({ path: candidate, realPath });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Copilot
// ---------------------------------------------------------------------------------------------------------------

export type LocatedCopilot = {
  /** The Copilot program itself (not the `node` start script that npm puts in front of it). */
  readonly binaryPath: string;
  /** Version from the installed package; null when the program was installed without one. */
  readonly version: string | null;
};

function readPackage(dir: string): { readonly name: unknown; readonly version: unknown } | null {
  try {
    const pkg = JSON.parse(readFileSync(path.posix.join(dir, "package.json"), "utf8")) as unknown;
    return typeof pkg === "object" && pkg !== null ? (pkg as { name: unknown; version: unknown }) : null;
  } catch {
    return null;
  }
}

/**
 * The npm package only holds a small `node` script that starts the real program as a second process. That script needs a
 * `node` on the search path (missing in an app opened from Finder), and force-stopping it would leave the real program
 * running. The real, unmodified program shipped next to it is therefore started directly.
 */
function copilotProgram(found: LocatedProgram, options: CliDiscoveryOptions): LocatedCopilot | null {
  const root = path.posix.dirname(found.realPath);
  if (readPackage(root)?.name === "@github/copilot") {
    const native = `copilot-${options.platform ?? process.platform}-${options.arch ?? process.arch}`;
    for (const dir of [path.posix.join(root, "node_modules", "@github", native), path.posix.join(root, "..", native)]) {
      const binaryPath = resolveProgramFile(path.posix.join(dir, "copilot"));
      const pkg = readPackage(dir);
      if (binaryPath !== null && pkg?.name === `@github/${native}` && typeof pkg.version === "string") {
        return { binaryPath, version: pkg.version };
      }
    }
    return null;
  }
  // Installed as a single program (e.g. Homebrew). Tool manager shims have another real name and are left out.
  return path.posix.basename(found.realPath) === "copilot" ? { binaryPath: found.realPath, version: null } : null;
}

/** All installed Copilot programs that can be started directly, in search order. */
export function locateCopilotPrograms(options: CliDiscoveryOptions = {}): LocatedCopilot[] {
  const out: LocatedCopilot[] = [];
  for (const found of locateCliPrograms("copilot", options)) {
    const program = copilotProgram(found, options);
    if (program !== null && !out.some((p) => p.binaryPath === program.binaryPath)) out.push(program);
  }
  return out;
}
