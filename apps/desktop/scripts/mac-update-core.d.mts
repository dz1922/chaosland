export const BUNDLE_ID: "com.chaosland.desktop";
export const UPDATES_DIR_NAME: "updates";
export const LOCK_FILE: ".update.lock";
export const RECLAIM_SUFFIX: ".reclaim";
export const REQUIRE_DEVELOPER_ID_ENV: "CHAOSLAND_REQUIRE_DEVELOPER_ID";
export const PS: "/bin/ps";

export class CoreError extends Error {
  readonly code: string;
  constructor(code: string);
}

export type SigningKind = "developer-id" | "ad-hoc" | "custom-identity" | "unknown";
export type SigningInfo = { readonly kind: SigningKind; readonly team: string | null; readonly authority: string | null };
export type SigningVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason:
        | "current-unknown"
        | "candidate-unknown"
        | "developer-id-required"
        | "downgrade"
        | "team-mismatch"
        | "custom-identity";
    };

export type ToolRunner = (file: string, args: readonly string[]) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export function classifySigning(text: unknown): SigningInfo;
export function checkSigningUpgrade(
  current: SigningInfo | null | undefined,
  candidate: SigningInfo | null | undefined,
  options?: { readonly requireDeveloperId?: boolean },
): SigningVerdict;
export function requireDeveloperIdFromEnv(env: Readonly<Record<string, string | undefined>>): boolean;
export function developerIdRequirement(team: string): string;
export function developerIdRequirementArgs(team: string, appPath: string): string[];
export function confirmDeveloperId(info: SigningInfo | null | undefined, requirementExit: number | null): SigningInfo;
export function readSigningInfo(run: ToolRunner, appPath: string): Promise<SigningInfo>;
export function signingLabel(info: SigningInfo | null | undefined): SigningKind;

export type ProcessIdentity =
  { readonly state: "alive"; readonly identity: string } | { readonly state: "gone" } | { readonly state: "unknown" };
export type ProcessProbe = (pid: number) => "no-such-process" | "exists" | "error";

export function psIdentityArgs(pid: number): string[];
export function probeProcess(pid: number): "no-such-process" | "exists" | "error";
export function identityFromPsResult(
  result: unknown,
  options?: { readonly pid?: number; readonly probe?: ProcessProbe },
): ProcessIdentity;
export function readIdentityWith(
  run: ToolRunner,
  pid: number,
  options?: { readonly probe?: ProcessProbe },
): Promise<ProcessIdentity>;
export function splitIdentity(identity: unknown): { readonly lstart: string; readonly command: string } | null;

export function readPrivateFile(
  filePath: string,
  maxBytes: number,
  options?: { readonly uid?: number | null; readonly privateMode?: boolean; readonly exactMode?: number },
): { readonly bytes: Buffer; readonly mtimeMs: number; readonly dev: number; readonly ino: number } | null;
export function writeNewPrivateFile(filePath: string, text: string): void;
export function replacePrivateFile(filePath: string, text: string, tmpPath?: string): void;

export type DirIdentity = { readonly dev: number; readonly ino: number };
export function expandSystemLinks(p: string): string;
export function assertSecurePath(dir: string, options?: { readonly uid?: number | null }): string;
export function dirIdentity(dir: string): DirIdentity;
export function assertSameDir(dir: string, identity: DirIdentity | null | undefined): void;
export function ensurePrivateUpdatesDir(
  dataDir: string,
  options?: { readonly uid?: number | null; readonly create?: boolean },
): string;

export type LockOwner = { readonly pid: number; readonly identity: string };
export type LockInfo = {
  readonly pid: number;
  readonly identity: string;
  readonly planId: string | null;
  readonly createdAt: string;
};
export type LockOptions = {
  readonly readIdentity: (pid: number) => Promise<ProcessIdentity>;
  readonly uid?: number | null;
  readonly now?: () => number;
};
export function inspectLock(
  lockPath: string,
  options: LockOptions,
): Promise<{
  readonly state: "free" | "active" | "stale";
  readonly lock: LockInfo | null;
  readonly dev?: number;
  readonly ino?: number;
}>;
export function acquireLock(
  lockPath: string,
  options: LockOptions & { readonly owner: LockOwner; readonly planId?: string | null },
): Promise<"acquired" | "busy">;
export function releaseLock(lockPath: string, owner: LockOwner, options?: { readonly uid?: number | null }): boolean;
export function takeOverLock(
  lockPath: string,
  options: {
    readonly from: LockOwner;
    readonly to: LockOwner;
    readonly planId: string;
    readonly uid?: number | null;
    readonly now?: () => number;
  },
): void;
