import type { ProcessIdentity } from "./mac-update-core.mjs";

export type PackageOptions = {
  readonly out: string;
  readonly version: string | null;
  readonly skipDmg: boolean;
  readonly publish: string | null;
  readonly install: string | null;
};
export const SHIPPED_SCRIPTS: readonly string[];
export const ZIP_ARGS: readonly string[];
export function parseArgs(argv: readonly string[]): PackageOptions;
export function checkLinks(root: string): string[];
export function signingKindFromCodesign(text: string): "developer-id" | "ad-hoc" | "custom-identity" | "unknown";
export function readSigningKindSync(
  appPath: string,
  runSync?: (
    file: string,
    args: readonly string[],
  ) => { readonly status: number | null; readonly stdout: string; readonly stderr: string },
): "developer-id" | "ad-hoc" | "custom-identity" | "unknown";
export function immutableArchiveName(version: string, sha256: string): string;
export function ensureReleaseDir(dir: string, uid?: number | null): string;
export type ReleaseManifest = {
  readonly version: string;
  readonly archive: string;
  readonly sha256: string;
  readonly size: number;
  readonly [key: string]: unknown;
};
export function publishRelease(
  releaseDir: string,
  zipPath: string,
  manifest: ReleaseManifest,
  deps?: {
    readonly uid?: number | null;
    readonly readIdentity?: (pid: number) => Promise<ProcessIdentity>;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly now?: () => number;
    readonly lockWaitMs?: number;
    readonly pid?: number;
    readonly onStep?: (step: "archive" | "manifest" | "cleanup" | "unlocked") => void;
  },
): Promise<{ readonly archive: string; readonly removed: readonly string[] }>;
export function installApp(
  appPath: string,
  applicationsDir: string,
  deps?: {
    readonly version?: string;
    readonly copy?: (src: string, dst: string) => void;
    readonly verify?: (app: string) => void;
    readonly rename?: (from: string, to: string) => void;
    readonly remove?: (p: string) => void;
    readonly isRunning?: (target: string) => boolean;
  },
): string;
