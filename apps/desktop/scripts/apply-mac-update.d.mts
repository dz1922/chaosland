import type { DirIdentity, LockOwner, ProcessIdentity } from "./mac-update-core.mjs";

export const PLAN_VERSION: 3;
export const TXN_ENV: "CHAOSLAND_UPDATE_TXN";
export const RESULT_FILE: "update-result.json";

export class ApplyError extends Error {
  readonly code: string;
  constructor(code: string);
}

export type ApplyPlan = {
  readonly v: 3;
  readonly planId: string;
  readonly oldPid: number;
  readonly oldIdentity: string;
  readonly updatesDir: string;
  readonly stageDir: string;
  readonly stagedAppPath: string;
  readonly targetAppPath: string;
  readonly version: string;
  readonly relaunchEnv: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly readyTimeoutMs: number;
  readonly nonce: string;
};

export type AuthorizedPlan = {
  readonly plan: ApplyPlan;
  readonly planPath: string;
  readonly oldVersion: string;
  /** (device, inode) of the updates folder as authorized. */
  readonly folder: DirIdentity;
  /** CFBundleExecutable of the new app. */
  readonly newExecutable: string;
};

export type SyncToolResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: unknown;
  readonly signal?: string | null;
};
export type SyncRunner = (file: string, args: readonly string[]) => SyncToolResult;
export type AsyncRunner = (
  file: string,
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string }>;
export type RenameOp = (from: string, to: string) => void;

export type AuthorizeDeps = {
  readonly execPath?: string;
  readonly uid?: number | null;
  readonly runSync?: SyncRunner;
};

export type ApplyDeps = {
  readonly readIdentity?: (pid: number) => Promise<ProcessIdentity>;
  readonly run?: AsyncRunner;
  readonly rename?: RenameOp;
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly uid?: number | null;
  readonly pid?: number;
  readonly requireDeveloperId?: boolean;
  /** Real program file of a process (`lsof`), or null when it cannot be told (then nothing is confirmed). */
  readonly programOf?: (pid: number) => string | null;
  /** Sends a signal (only ever to the new app's own verified processes). */
  readonly signal?: (pid: number, sig: "SIGTERM" | "SIGKILL") => void;
  readonly stopWaitMs?: number;
  readonly killWaitMs?: number;
};

export type ApplyOutcome = "updated" | "rolled-back" | "rollback-failed" | "rollback-blocked" | "aborted";

export function isStrictlyNewer(a: string, b: string): boolean;
export function isExecutableName(name: unknown): name is string;
export function validatePlan(plan: unknown, planPath: string): ApplyPlan;
export function programOfPid(runSync: SyncRunner, pid: number): string | null;
export function authorizePlan(planPath: string, deps?: AuthorizeDeps): AuthorizedPlan;
export function ackPathOf(plan: ApplyPlan): string;
export function readyPathOf(plan: ApplyPlan): string;
/** This helper's lease: its process and the token of the lease it took over from the old app. */
export type HelperLease = LockOwner & { readonly token: string };
export function acknowledgePlan(authorized: AuthorizedPlan, deps?: ApplyDeps): Promise<HelperLease>;
export function readProcessIdentity(pid: number): Promise<ProcessIdentity>;
export function waitForProcessExit(options: {
  readonly pid: number;
  readonly identity: string;
  readonly timeoutMs: number;
  readonly pollMs?: number;
  readonly readIdentity?: (pid: number) => Promise<ProcessIdentity>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<boolean>;
export function verifyFinalCopy(options: {
  readonly prepared: string;
  readonly target: string;
  readonly expectedVersion: string;
  readonly run: AsyncRunner;
  readonly requireDeveloperId?: boolean;
}): Promise<void>;
export function atomicReplaceApp(options: {
  readonly prepared: string;
  readonly target: string;
  readonly backup: string;
  readonly ops?: { readonly rename: RenameOp };
}): string | null;
export function restoreBackup(options: {
  readonly target: string;
  readonly backup: string;
  readonly discard: string;
  readonly ops?: { readonly rename: RenameOp };
}): string;
export function readReadyReceipt(plan: ApplyPlan, uid?: number | null): boolean;
export function findProcessesOf(
  program: string,
  deps: Required<Pick<ApplyDeps, "run" | "readIdentity" | "programOf">> & Pick<ApplyDeps, "pid">,
): Promise<{ readonly pid: number; readonly identity: string }[] | null>;
export function stopNewApp(authorized: AuthorizedPlan, deps: ApplyDeps): Promise<boolean>;
export const defaultApplyDeps: Required<
  Pick<ApplyDeps, "readIdentity" | "run" | "rename" | "log" | "uid" | "programOf" | "signal">
>;
export function applyUpdate(
  authorized: AuthorizedPlan,
  owner: HelperLease | null,
  deps?: ApplyDeps,
): Promise<{ readonly outcome: ApplyOutcome }>;
export function runAuthorizedApply(authorized: AuthorizedPlan, deps?: ApplyDeps): Promise<number>;
export function runApplyFromPlan(planPath: string, deps?: AuthorizeDeps & ApplyDeps): Promise<number>;
