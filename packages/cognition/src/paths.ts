import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isCanonicalNotePath } from "@chaosland/ledger";
import { CognitionError } from "./errors.js";

/**
 * 04b §1 layout under `notes/`. v1 manages `theses/` and `archive/theses/`; the other entries are reserved
 * so v2 kinds (principles, profile, journal, reviews) need no migration.
 */
export const NOTES_LAYOUT = {
  theses: "theses",
  archive: "archive",
  archivedTheses: "archive/theses",
  journal: "journal",
  reviews: "reviews",
  principles: "principles.md",
  profile: "profile.md",
} as const;

/** Hidden app folders inside `notes/` (rebuildable search index, pending-save markers). Never scanned as notes. */
export const INDEX_DIR_NAME = ".index";
export const STATE_DIR_NAME = ".state";

const TOP_LEVEL_FILES = new Set<string>([NOTES_LAYOUT.principles, NOTES_LAYOUT.profile]);
const TOP_LEVEL_DIRS = new Set<string>([NOTES_LAYOUT.theses, NOTES_LAYOUT.archive, NOTES_LAYOUT.journal, NOTES_LAYOUT.reviews]);

const INSTRUMENT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,30}[A-Za-z0-9])?$/;

export type NoteKind = "thesis" | "archived-thesis" | "principles" | "profile" | "journal" | "review" | "archive-other";

/** Canonical instrument key used in file names (upper-case so case-insensitive volumes never collide). */
export function canonicalInstrument(instrument: unknown): string {
  if (typeof instrument !== "string") {
    throw new CognitionError("INVALID_INSTRUMENT", "证券代码不正确");
  }
  const trimmed = instrument.trim().normalize("NFC");
  if (!INSTRUMENT_PATTERN.test(trimmed)) {
    throw new CognitionError("INVALID_INSTRUMENT", "证券代码不正确");
  }
  return trimmed.toUpperCase();
}

export function thesisPath(instrument: string): string {
  return `${NOTES_LAYOUT.theses}/${canonicalInstrument(instrument)}.md`;
}

export function archivedThesisPath(instrument: string): string {
  return `${NOTES_LAYOUT.archivedTheses}/${canonicalInstrument(instrument)}.md`;
}

/**
 * Strict canonicalisation of a note path relative to `notes/`. Rejects anything that is not already canonical
 * (no silent fix-ups), so `theses/../x.md`, `/abs.md`, `theses\\x.md`, NUL, hidden segments, and paths outside the
 * 04b §1 layout all fail.
 */
export function normalizeNotePath(input: unknown): string {
  if (typeof input !== "string") {
    throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
  }
  const value = input.normalize("NFC");
  if (!isCanonicalNotePath(value)) {
    throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
  }
  const segments = value.split("/");
  const head = segments[0] ?? "";
  if (segments.length === 1) {
    if (!TOP_LEVEL_FILES.has(head)) throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
    return value;
  }
  if (!TOP_LEVEL_DIRS.has(head)) {
    throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
  }
  if (head === NOTES_LAYOUT.theses) {
    if (segments.length !== 2) throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
    const instrument = (segments[1] ?? "").slice(0, -3);
    if (canonicalInstrument(instrument) !== instrument) throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
  }
  if (value.startsWith(`${NOTES_LAYOUT.archivedTheses}/`)) {
    if (segments.length !== 3) throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
    const instrument = (segments[2] ?? "").slice(0, -3);
    if (canonicalInstrument(instrument) !== instrument) throw new CognitionError("INVALID_NOTE_PATH", "持仓逻辑的位置不正确");
  }
  return value;
}

export function noteKind(notePath: string): NoteKind {
  if (notePath === NOTES_LAYOUT.principles) return "principles";
  if (notePath === NOTES_LAYOUT.profile) return "profile";
  if (notePath.startsWith(`${NOTES_LAYOUT.theses}/`)) return "thesis";
  if (notePath.startsWith(`${NOTES_LAYOUT.archivedTheses}/`)) return "archived-thesis";
  if (notePath.startsWith(`${NOTES_LAYOUT.journal}/`)) return "journal";
  if (notePath.startsWith(`${NOTES_LAYOUT.reviews}/`)) return "review";
  return "archive-other";
}

export function isArchivedPath(notePath: string): boolean {
  return notePath.startsWith(`${NOTES_LAYOUT.archive}/`);
}

/** Instrument encoded in a thesis / archived-thesis path, or null for other note kinds. */
export function instrumentFromPath(notePath: string): string | null {
  const kind = noteKind(notePath);
  if (kind !== "thesis" && kind !== "archived-thesis") return null;
  const name = notePath.slice(notePath.lastIndexOf("/") + 1);
  return name.slice(0, -3);
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Deepest existing ancestor (inclusive) of an absolute path. */
function deepestExisting(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

/**
 * Resolves a canonical note path to an absolute file path and proves it stays inside `notesDir` even after
 * resolving symlinks on every existing ancestor. The note file itself must not be a symlink.
 */
export function resolveNoteFile(notesDir: string, notePath: string): string {
  const canonical = normalizeNotePath(notePath);
  const root = resolve(notesDir);
  const target = join(root, ...canonical.split("/"));
  if (!isInside(root, target)) {
    throw new CognitionError("PATH_ESCAPE", "持仓逻辑的位置不正确");
  }
  const realRoot = existsSync(root) ? realpathSync(root) : root;
  const anchor = deepestExisting(dirname(target));
  const realAnchor = realpathSync(anchor);
  if (!isInside(realRoot, realAnchor)) {
    throw new CognitionError("PATH_ESCAPE", "持仓逻辑的位置不正确");
  }
  if (existsSync(target) || isDanglingLink(target)) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CognitionError("PATH_ESCAPE", "持仓逻辑的位置不正确");
    }
  }
  return target;
}

function isDanglingLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The managed spelling of a file path that differs from a canonical note path only by upper/lower case
 * (e.g. `theses/nvda.md` or `Theses/NVDA.MD` → `theses/NVDA.md`). Returns null when `relPath` is already canonical
 * or is not a case variant of any managed note path.
 */
export function canonicalCaseOf(relPath: string): string | null {
  const segments = relPath.normalize("NFC").split("/");
  const lower = segments.map((s) => s.toLowerCase());
  const last = lower[lower.length - 1] ?? "";
  if (!last.endsWith(".md")) return null;
  const upperName = (segment: string) => `${segment.slice(0, -3).toUpperCase()}.md`;
  let candidate: string | null = null;
  if (segments.length === 1) {
    candidate = last;
  } else if (segments.length === 2 && lower[0] === NOTES_LAYOUT.theses) {
    candidate = `${NOTES_LAYOUT.theses}/${upperName(segments[1] ?? "")}`;
  } else if (segments.length === 3 && lower[0] === NOTES_LAYOUT.archive && lower[1] === NOTES_LAYOUT.theses) {
    candidate = `${NOTES_LAYOUT.archivedTheses}/${upperName(segments[2] ?? "")}`;
  } else if (segments.length >= 2 && (lower[0] === NOTES_LAYOUT.journal || lower[0] === NOTES_LAYOUT.reviews)) {
    const rest = segments.slice(1);
    const name = rest[rest.length - 1] ?? "";
    rest[rest.length - 1] = `${name.slice(0, -3)}.md`;
    candidate = [lower[0], ...rest].join("/");
  }
  if (candidate === null || candidate === relPath) return null;
  try {
    return normalizeNotePath(candidate);
  } catch {
    return null;
  }
}

export type PhysicalLookup =
  /** Every segment exists with exactly this spelling. */
  | { readonly status: "present" }
  | { readonly status: "absent" }
  /** Segment `index` exists only under other spellings (case-only differences), listed in `variants`. */
  | { readonly status: "variant"; readonly index: number; readonly variants: readonly string[] };

function listNames(dir: string): string[] | null {
  try {
    return readdirSync(dir).map((name) => String(name));
  } catch {
    return null;
  }
}

/**
 * Checks a note path against the real directory entries, segment by segment. On a case-insensitive disk
 * (the macOS default) `stat("theses/NVDA.md")` also succeeds for a file actually named `nvda.md`; this lookup does not,
 * so a file is only ever treated as a managed note under its exact canonical name.
 */
export function physicalLookup(notesDir: string, notePath: string): PhysicalLookup {
  const segments = normalizeNotePath(notePath).split("/");
  let dir = resolve(notesDir);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const names = listNames(dir);
    if (names === null) return { status: "absent" };
    if (names.some((name) => name.normalize("NFC") === segment)) {
      dir = join(dir, segment);
      continue;
    }
    const folded = segment.toLowerCase();
    const variants = names.filter((name) => name.normalize("NFC").toLowerCase() === folded);
    if (variants.length > 0) return { status: "variant", index, variants };
    return { status: "absent" };
  }
  return { status: "present" };
}
