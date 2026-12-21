export const PLAN_VERSION: 1;

export class ApplyError extends Error {
  readonly code: string;
  constructor(code: string);
}

export type ApplyPlan = {
  readonly v: 1;
  readonly pid: number;
  readonly identity: string;
  readonly updatesDir: string;
  readonly stageDir: string;
  readonly stagedApp: string;
  readonly target: string;
  readonly version: string;
  readonly relaunchEnv: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
};

export type RenameOp = (from: string, to: string) => void;

export type ApplyDeps = {
  readonly readIdentity?: (pid: number) => Promise<string | null>;
  readonly run?: (file: string, args: readonly string[]) => Promise<string>;
  readonly rename?: RenameOp;
  readonly log?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
  /** The running program (default `process.execPath`); decides whether the work folder can be removed. */
  readonly execPath?: string;
};

export function readPlan(planPath: string): ApplyPlan;
export function validatePlan(plan: unknown, planPath: string): ApplyPlan;
export function readProcessIdentity(pid: number): Promise<string | null>;
export function waitForProcessExit(options: {
  readonly pid: number;
  readonly identity: string;
  readonly timeoutMs: number;
  readonly pollMs?: number;
  readonly readIdentity?: (pid: number) => Promise<string | null>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<boolean>;
export function atomicReplaceApp(options: {
  readonly prepared: string;
  readonly target: string;
  readonly backup: string;
  readonly ops?: { readonly rename: RenameOp };
}): string | null;
export const defaultApplyDeps: Required<Omit<ApplyDeps, "sleep" | "execPath">>;
export function applyUpdate(
  plan: ApplyPlan,
  deps?: ApplyDeps,
): Promise<{ readonly outcome: "updated" | "rolled-back" | "aborted" }>;
export function runApplyFromPlan(planPath: string, deps?: ApplyDeps): Promise<number>;
