export type PsRow = {
  readonly pid: number;
  readonly ppid: number;
  readonly stat: string;
  readonly lstart: string;
  readonly command: string;
};

export type ChildHandle = {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  kill(signal?: string): boolean;
};

export type TrackedEntry =
  | { readonly lstart: string; readonly command: string }
  | { readonly child: ChildHandle; readonly lstart?: string; readonly command?: string };

export type ProcessTrackerDeps = {
  readonly ps?: (pids?: number[]) => PsRow[] | null;
  readonly kill?: (pid: number, signal: string) => void;
  readonly selfPid?: number;
  readonly sleep?: (ms: number) => Promise<void>;
};

export type ProcessTracker = {
  readonly tracked: Map<number, TrackedEntry>;
  trackChild(child: ChildHandle | null | undefined): void;
  trackTree(rootPid: number | undefined): void;
  adoptDescendants(roots: readonly number[]): boolean;
  check(pids: readonly number[]): { alive: number[]; unknown: number[] };
  signal(pids: readonly number[], signal: string): number;
  waitGone(pids: readonly number[], timeoutMs: number): Promise<number[]>;
  untrack(pid: number): void;
  reap(options?: { termWaitMs?: number; killWaitMs?: number }): Promise<number[]>;
};

export function parsePsRows(text: string): PsRow[];
export function realPs(pids?: number[]): PsRow[] | null;
export function createProcessTracker(deps?: ProcessTrackerDeps): ProcessTracker;

type SignalProcess = {
  listeners(event: string): ((...args: never[]) => unknown)[];
  removeListener(event: string, listener: (...args: never[]) => unknown): unknown;
  on(event: string, listener: (...args: never[]) => unknown): unknown;
};

export function takeOverSignals<S extends string>(proc: SignalProcess, handlers: Record<S, () => void>): () => void;
