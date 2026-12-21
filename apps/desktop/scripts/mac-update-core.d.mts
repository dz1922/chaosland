export const BUNDLE_ID: "com.chaosland.desktop";
export const UPDATES_DIR_NAME: "updates";
export const LOCK_FILE: ".update.lock.sqlite";
export const PUBLISH_LOCK_FILE: ".publish.lock.sqlite";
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
export function assertSameDir(
  dir: string,
  identity: DirIdentity | null | undefined,
  expect?: { readonly uid?: number | null; readonly mode?: number },
): void;
export function ensurePrivateUpdatesDir(
  dataDir: string,
  options?: { readonly uid?: number | null; readonly create?: boolean },
): string;

export type LockOwner = { readonly pid: number; readonly identity: string };
export type LeaseState = "held" | "handoff" | "applying";
export type Lease = {
  readonly token: string;
  readonly pid: number;
  readonly lstart: string;
  readonly command: string;
  readonly state: LeaseState;
  readonly nonce: string | null;
  readonly updatedAt: number;
};
export type LeaseTxnOptions = {
  readonly uid?: number | null;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** How long to wait for another process's transaction (not for the lease itself). Default 5 s. */
  readonly txnWaitMs?: number;
};
export const LEASE_SCHEMA: string;
export function leaseHolderGone(
  row: { readonly lstart: string; readonly command: string },
  who: ProcessIdentity | null | undefined,
): boolean;
export function acquireLease(
  lockPath: string,
  options: LeaseTxnOptions & {
    readonly owner: LockOwner;
    readonly readIdentity: (pid: number) => Promise<ProcessIdentity>;
  },
): Promise<{ readonly state: "acquired"; readonly token: string } | { readonly state: "busy" }>;
export function handoffLease(
  lockPath: string,
  options: LeaseTxnOptions & { readonly token: string; readonly nonce: string },
): Promise<boolean>;
export function takeOverLease(
  lockPath: string,
  options: LeaseTxnOptions & { readonly from: LockOwner; readonly to: LockOwner; readonly nonce: string },
): Promise<string>;
export function releaseLease(lockPath: string, token: string, options?: LeaseTxnOptions): Promise<boolean>;
export function readLease(lockPath: string, options?: LeaseTxnOptions): Promise<Lease | null>;
