import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type Instant, parseInstant } from "@chaosland/kernel";
import { type OpenedLedgerWriter, openLedgerReader, openLedgerWriter, sha256Hex } from "@chaosland/ledger";
import type { McpToolCallContext, McpToolCallResult, McpToolDefinition } from "@chaosland/mcp";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ArchiveStep,
  COGNITION_TOOL_NAMES,
  CognitionError,
  createCognitionMcpTools,
  createProposalApprovals,
  listCaseVariantsOnDisk,
  listDueReviews,
  listNoteFilesOnDisk,
  NoteStore,
  NotesSearchIndex,
  normalizeNotePath,
  noteUri,
  ProposalStore,
  parseNoteUri,
  parseThesis,
  physicalLookup,
  resolveNoteFile,
  type SaveStep,
  serializeField,
  serializeThesis,
  type ThesisFrontmatter,
  thesisPath,
} from "../src/index.js";

const CHILD_SCRIPT = fileURLToPath(new URL("./fixtures/crash-writer.mjs", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** Words that must never reach ordinary users (CLAUDE.md: no technical terms in user-facing text). */
const TECH_WORDS = /git|github|markdown|frontmatter|yaml|sqlite|commit|json|\.md\b|命令行|数据库|SQL/i;

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function inst(v: string): Instant {
  const r = parseInstant(v);
  if (!r.ok) throw new Error(`bad instant ${v}`);
  return r.value;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chaosland-v13-"));
  tempDirs.push(dir);
  return dir;
}

type Env = {
  readonly dir: string;
  readonly dbPath: string;
  readonly notesDir: string;
  readonly ledger: OpenedLedgerWriter;
  readonly reader: DatabaseSync;
  readonly store: NoteStore;
  readonly search: NotesSearchIndex;
  readonly proposals: ProposalStore;
  readonly tools: readonly McpToolDefinition[];
  /** Fake clock: each `now()` advances one minute from `setClock`. */
  setClock(at: string): void;
  now(): Instant;
};

async function setup(): Promise<Env> {
  const dir = tempDir();
  const dbPath = join(dir, "ledger.db");
  const notesDir = join(dir, "notes");
  const ledger = await openLedgerWriter(dbPath);
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  const now = () => {
    clock += 60_000;
    return new Date(clock).toISOString() as Instant;
  };
  const store = new NoteStore({ notesDir, ledger, now });
  const reader = openLedgerReader(dbPath);
  const search = new NotesSearchIndex({ notesDir, ledgerDb: reader });
  const proposals = new ProposalStore();
  const tools = createCognitionMcpTools({ db: reader, search, proposals, now });
  cleanups.push(() => {
    search.close();
    reader.close();
    ledger.close();
  });
  return {
    dir,
    dbPath,
    notesDir,
    ledger,
    reader,
    store,
    search,
    proposals,
    tools,
    setClock(at: string) {
      clock = Date.parse(at);
    },
    now,
  };
}

function ctx(knownAt: string | null = null): McpToolCallContext {
  return {
    sessionId: "session-v13",
    knownAt,
    turnId: "turn-1",
    toolCallId: `call-${Math.random().toString(16).slice(2)}`,
    isSessionActive: () => true,
  };
}

async function call(tools: readonly McpToolDefinition[], name: string, args: Record<string, unknown>, context = ctx()) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = (await tool.handler(args, context)) as McpToolCallResult;
  const text = result.content[0]?.text ?? "";
  return { isError: result.isError === true, body: JSON.parse(text) as Record<string, unknown> & { [k: string]: never } };
}

function thesisText(opts: {
  instrument: string;
  status?: string;
  since?: string;
  reviewBy?: string | null;
  falsifiers?: string[];
  why?: string;
  sell?: string;
}): string {
  const falsifiers = opts.falsifiers ?? ["数据中心营收连续两季同比下滑", "PEG > 2"];
  return [
    "---",
    `instrument: ${opts.instrument}            # 对应账本里的证券`,
    `status: ${opts.status ?? "holding"}`,
    `since: ${opts.since ?? "2026-03-02"}`,
    `review_by: ${opts.reviewBy === undefined ? "2027-03-01" : (opts.reviewBy ?? "null")}`,
    "falsifiers:",
    ...falsifiers.map((f) => `  - "${f}"`),
    "---",
    "## 为什么买",
    opts.why ?? "两分钟独白：AI 训练需求带动 data center revenue 持续增长。",
    "",
    "## 什么情况下卖",
    opts.sell ?? "增长放缓且估值过高时卖出。",
    "",
  ].join("\n");
}

function noteRows(db: DatabaseSync): Array<Record<string, unknown>> {
  return db.prepare("SELECT * FROM note_revision ORDER BY id").all() as Array<Record<string, unknown>>;
}

/** Every file under a directory (relative path → sha256 + mtime), including hidden ones. */
function treeSnapshot(root: string): Record<string, { sha: string; mtimeMs: number }> {
  const out: Record<string, { sha: string; mtimeMs: number }> = {};
  const walk = (dir: string, rel: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const name = String(e.name);
      const abs = join(dir, name);
      const r = rel === "" ? name : `${rel}/${name}`;
      if (e.isDirectory()) walk(abs, r);
      else if (e.isFile()) out[r] = { sha: sha256Hex(readFileSync(abs, "utf8")), mtimeMs: statSync(abs).mtimeMs };
    }
  };
  walk(root, "");
  return out;
}

function findTempFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const abs = join(dir, String(e.name));
      if (e.isDirectory()) walk(abs);
      else if (String(e.name).endsWith(".tmp")) out.push(abs);
    }
  };
  walk(root);
  return out;
}

function integrityOk(db: DatabaseSync): boolean {
  const rows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
  return rows.length === 1 && Object.values(rows[0] ?? {})[0] === "ok";
}

function runChild(config: Record<string, unknown>, killAfterSaves?: { saves: number; extraDelayMs: number }) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolvePromise, reject) => {
      const child: ChildProcess = spawn(
        process.execPath,
        ["--conditions=source", "--no-warnings", CHILD_SCRIPT, JSON.stringify(config)],
        { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      let killScheduled = false;
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (killAfterSaves && !killScheduled) {
          const saved = stdout.split("\n").filter((l) => l.startsWith("SAVED ")).length;
          if (saved >= killAfterSaves.saves) {
            killScheduled = true;
            setTimeout(() => child.kill("SIGKILL"), killAfterSaves.extraDelayMs);
          }
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const guard = setTimeout(() => child.kill("SIGKILL"), 30_000);
      child.on("error", reject);
      child.on("exit", (code, signal) => {
        clearTimeout(guard);
        resolvePromise({ code, signal, stdout, stderr });
      });
    },
  );
}

/** Deterministic pseudo-random sequence so failures are reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe("[V13] AI cannot directly change theses: note_propose boundary, crash-safe history & search", () => {
  it("exposes only read-only tools; note_propose writes nothing, rejection changes nothing, confirmation appends exactly one revision, and stale baseRevision is refused", async () => {
    const env = await setup();
    const { store, tools, reader, notesDir } = env;
    const approvals = createProposalApprovals({ store, proposals: env.proposals, now: env.now });

    // 1. Tool list: exactly three tools, none of them a write tool, all flagged read-only / non-destructive.
    expect(tools.map((t) => t.name)).toEqual([...COGNITION_TOOL_NAMES]);
    expect(tools.map((t) => t.name)).toEqual(["thesis_get", "notes_search", "note_propose"]);
    for (const tool of tools) {
      expect(tool.name).not.toMatch(/write|save|update|delete|remove|put|set|apply|commit|confirm|accept|reject|edit|create/i);
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(Object.keys(tool).sort()).toEqual(["annotations", "description", "handler", "inputSchema", "name"]);
      expect(tool.description).not.toMatch(TECH_WORDS);
    }
    // The AI side reads through a query_only connection: even a bug could not write the ledger.
    expect(() => reader.exec("INSERT INTO setting (key, value) VALUES ('x', 'y')")).toThrow();

    const nvda = thesisPath("NVDA");
    const first = store.save({ notePath: nvda, content: thesisText({ instrument: "NVDA" }), source: "user" });
    expect(first.revision.revision).toBe(1);

    const got = await call(tools, "thesis_get", { instrument: "nvda" });
    expect(got.isError).toBe(false);
    expect(got.body.found).toBe(true);
    expect(got.body.revision).toBe(1);
    const falsifiers = got.body.falsifiers as unknown as Array<{ text: string; line: number; noteUri: string }>;
    const gotLines = got.body.lines as unknown as Array<{ line: number; text: string }>;
    expect(falsifiers.map((f) => f.noteUri)).toEqual(["note://theses/NVDA.md@1#L7", "note://theses/NVDA.md@1#L8"]);
    for (const f of falsifiers) expect(gotLines[f.line - 1]?.text).toContain(f.text);

    const before = { tree: treeSnapshot(notesDir), rows: noteRows(env.ledger.db) };

    // 2. note_propose returns a comparison only: zero change on disk and in note_revision.
    const p1 = await call(tools, "note_propose", {
      path: nvda,
      patch: {
        kind: "frontmatter",
        set: { review_by: "2027-06-30", falsifiers: ["数据中心营收连续两季同比下滑", "毛利率跌破 60%"] },
      },
    });
    expect(p1.isError).toBe(false);
    expect(p1.body.persisted).toBe(false);
    expect(p1.body.baseRevision).toBe(1);
    expect(p1.body.before).toBe(thesisText({ instrument: "NVDA" }));
    expect(String(p1.body.after)).toContain("review_by: 2027-06-30");
    expect(String(p1.body.after)).toContain("instrument: NVDA            # 对应账本里的证券"); // untouched lines kept verbatim
    const p1Diff = p1.body.diffLines as unknown as Array<{ op: string; text: string }>;
    expect(p1Diff.filter((d) => d.op === "add").map((d) => d.text)).toEqual(["review_by: 2027-06-30", '  - "毛利率跌破 60%"']);
    expect(p1Diff.filter((d) => d.op === "remove").map((d) => d.text)).toEqual(["review_by: 2027-03-01", '  - "PEG > 2"']);
    expect(String(p1.body.message)).not.toMatch(TECH_WORDS);

    const p2 = await call(tools, "note_propose", {
      path: nvda,
      patch: { kind: "section", heading: "什么情况下卖", content: "连续两季营收下滑，或 PEG 高于 2 时卖出。" },
    });
    expect(p2.isError).toBe(false);
    expect(String(p2.body.after)).toContain("## 什么情况下卖\n连续两季营收下滑，或 PEG 高于 2 时卖出。\n");
    expect(String(p2.body.after)).toContain("## 为什么买\n两分钟独白");

    // Malformed / escaping proposals are refused with plain-language errors and also change nothing.
    for (const bad of [
      { path: nvda, patch: { kind: "write_file", content: "x" } },
      { path: nvda, patch: { kind: "frontmatter", set: { instrument: "AAPL" } } },
      { path: "theses/../../outside.md", patch: { kind: "section", heading: "x", content: "y" } },
      { path: "/etc/passwd.md", patch: { kind: "section", heading: "x", content: "y" } },
      { path: "archive/theses/NVDA.md", patch: { kind: "section", heading: "x", content: "y" } },
      { path: nvda, patch: { kind: "section", heading: "x", content: "---\nstatus: exited\n---" } },
      { path: nvda, patch: { kind: "create", frontmatter: { status: "holding", since: "2026-01-01" }, body: "dup" } },
      { path: nvda, patch: { kind: "frontmatter", set: { review_by: "2027-03-01" } } }, // no-op
    ]) {
      const res = await call(tools, "note_propose", bad);
      expect(res.isError, JSON.stringify(bad)).toBe(true);
      const error = res.body.error as unknown as { message: string };
      expect(error.message).not.toMatch(TECH_WORDS);
    }
    expect(treeSnapshot(notesDir)).toEqual(before.tree);
    expect(noteRows(env.ledger.db)).toEqual(before.rows);
    expect(env.proposals.size).toBe(2);

    // 3. Reject: discarded, zero change to file and note_revision; it cannot be confirmed afterwards.
    expect(approvals.rejectProposal(String(p1.body.proposalId))).toEqual({ proposalId: p1.body.proposalId, rejected: true });
    expect(treeSnapshot(notesDir)).toEqual(before.tree);
    expect(noteRows(env.ledger.db)).toEqual(before.rows);
    expect(() => approvals.confirmProposal(String(p1.body.proposalId))).toThrow(CognitionError);
    expect(() => approvals.rejectProposal(String(p1.body.proposalId))).toThrow(/已经不存在/);

    // 4. Confirm: atomic write + exactly one new revision with source proposal_accepted.
    const confirmed = approvals.confirmProposal(String(p2.body.proposalId));
    const afterConfirm = noteRows(env.ledger.db);
    expect(afterConfirm).toHaveLength(before.rows.length + 1);
    expect(afterConfirm.slice(0, before.rows.length)).toEqual(before.rows);
    expect(confirmed.revision).toMatchObject({ notePath: nvda, revision: 2, source: "proposal_accepted" });
    expect(readFileSync(join(notesDir, "theses", "NVDA.md"), "utf8")).toBe(p2.body.after);
    expect(confirmed.preserved).toEqual([]);
    expect(findTempFiles(notesDir)).toEqual([]);
    expect(existsSync(join(notesDir, ".state", "pending")) ? readdirSync(join(notesDir, ".state", "pending")) : []).toEqual([]);

    // 5. Concurrency: two suggestions on the same base; the second one is refused after the first is saved.
    const p3 = await call(tools, "note_propose", { path: nvda, patch: { kind: "frontmatter", set: { status: "watching" } } });
    const p4 = await call(tools, "note_propose", { path: nvda, patch: { kind: "frontmatter", set: { review_by: null } } });
    expect([p3.body.baseRevision, p4.body.baseRevision]).toEqual([2, 2]);
    approvals.confirmProposal(String(p3.body.proposalId));
    const rowsAfterP3 = noteRows(env.ledger.db);
    expect(() => approvals.confirmProposal(String(p4.body.proposalId))).toThrow(
      expect.objectContaining({ code: "STALE_BASE_REVISION" }),
    );
    expect(noteRows(env.ledger.db)).toEqual(rowsAfterP3);
    expect(readFileSync(join(notesDir, "theses", "NVDA.md"), "utf8")).toBe(p3.body.after);

    // 6. Stale because of an outside edit: the outside text is preserved as its own revision, never overwritten.
    const p5 = await call(tools, "note_propose", { path: nvda, patch: { kind: "frontmatter", set: { status: "holding" } } });
    const outside = `${String(p3.body.after)}在别的编辑器里加了一行。\n`;
    writeFileSync(join(notesDir, "theses", "NVDA.md"), outside);
    expect(() => approvals.confirmProposal(String(p5.body.proposalId))).toThrow(
      expect.objectContaining({ code: "STALE_BASE_REVISION" }),
    );
    expect(readFileSync(join(notesDir, "theses", "NVDA.md"), "utf8")).toBe(outside);
    const latest = store.latest(nvda);
    expect(latest).toMatchObject({ revision: 4, source: "external_edit", content: outside });

    // 7. A brand-new thesis can only be created through a confirmed suggestion (base 0).
    const p6 = await call(tools, "note_propose", {
      path: "theses/AAPL.md",
      patch: {
        kind: "create",
        frontmatter: { status: "watching", since: "2026-12-01", review_by: "2027-01-15", falsifiers: ["服务业务增速低于 5%"] },
        body: "## 为什么关注\n服务业务占比提升。\n",
      },
    });
    expect(p6.body).toMatchObject({ baseRevision: 0, before: null, persisted: false });
    expect(existsSync(join(notesDir, "theses", "AAPL.md"))).toBe(false);
    const created = approvals.confirmProposal(String(p6.body.proposalId));
    expect(created.revision).toMatchObject({ notePath: "theses/AAPL.md", revision: 1, source: "proposal_accepted" });
    const parsed = parseThesis(readFileSync(join(notesDir, "theses", "AAPL.md"), "utf8"));
    expect(parsed.ok && parsed.value.frontmatter).toEqual({
      instrument: "AAPL",
      status: "watching",
      since: "2026-12-01",
      reviewBy: "2027-01-15",
      falsifiers: ["服务业务增速低于 5%"],
    });
    expect(approvals.pending()).toEqual([]);
  });

  it("survives repeated real SIGKILLs mid-save: integrity_check ok, zero lost revisions, startup check recovers, and later saves succeed", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "ledger.db");
    const notesDir = join(dir, "notes");
    const instruments = ["NVDA", "AAPL", "2318.HK"];
    let knownRows: Array<Record<string, unknown>> = [];

    const verifyAfterKill = async (label: string) => {
      const ledger = await openLedgerWriter(dbPath);
      try {
        expect(integrityOk(ledger.db), `${label}: integrity_check`).toBe(true);
        const rowsBefore = noteRows(ledger.db);
        // Zero loss: every revision seen before is still there, byte for byte.
        expect(rowsBefore.slice(0, knownRows.length), `${label}: history preserved`).toEqual(knownRows);
        const store = new NoteStore({ notesDir, ledger });
        const report = store.startupCheck();
        expect(findTempFiles(notesDir), `${label}: no orphan temp files`).toEqual([]);
        for (const instrument of instruments) {
          const path = thesisPath(instrument);
          const file = join(notesDir, "theses", `${instrument}.md`);
          if (!existsSync(file)) continue;
          const latest = store.latest(path);
          expect(latest?.contentSha256, `${label}: ${path} matches its latest revision`).toBe(
            sha256Hex(readFileSync(file, "utf8")),
          );
        }
        // History stays strictly contiguous per note (1..n, no gaps).
        for (const instrument of instruments) {
          const revs = store.history(thesisPath(instrument)).map((r) => r.revision);
          expect(revs).toEqual(revs.map((_, i) => i + 1));
        }
        // A later save always succeeds and appends exactly one revision.
        const countBefore = noteRows(ledger.db).length;
        const followUp = store.save({
          notePath: thesisPath("NVDA"),
          content: `${thesisText({ instrument: "NVDA", why: `${label} 之后的正常保存` })}`,
          source: "user",
        });
        expect(followUp.unchanged).toBe(false);
        expect(noteRows(ledger.db)).toHaveLength(countBefore + 1);
        expect(integrityOk(ledger.db)).toBe(true);
        knownRows = noteRows(ledger.db);
        return report;
      } finally {
        ledger.close();
      }
    };

    // Seed: one clean round so every note has history.
    const seed = await runChild({ dbPath, notesDir, instruments, round: 0, saves: 3, paddingRepeat: 20 });
    expect(seed.code, seed.stderr).toBe(0);
    await verifyAfterKill("seed");

    // A. Deterministic kills at every step of a save.
    const expectations: Record<SaveStep, { fileChanged: boolean; recovered: boolean }> = {
      "after-temp-write": { fileChanged: false, recovered: false },
      "after-temp-fsync": { fileChanged: false, recovered: false },
      "after-intent": { fileChanged: false, recovered: false },
      "after-rename": { fileChanged: true, recovered: true },
      "after-dir-fsync": { fileChanged: true, recovered: true },
      "after-revision": { fileChanged: true, recovered: false },
    };
    let round = 1;
    for (const [step, expected] of Object.entries(expectations) as Array<[SaveStep, (typeof expectations)[SaveStep]]>) {
      const target = join(notesDir, "theses", "AAPL.md");
      const fileBefore = readFileSync(target, "utf8");
      const rowsBefore = knownRows.length;
      // Save #2 in this child targets AAPL (instruments[1]).
      const res = await runChild({ dbPath, notesDir, instruments, round, crashStep: step, crashOnSave: 2, paddingRepeat: 50 });
      expect(res.signal, `${step}: child must die by SIGKILL (${res.stderr})`).toBe("SIGKILL");
      const fileAfterKill = readFileSync(target, "utf8");
      expect(fileAfterKill !== fileBefore, `${step}: file changed`).toBe(expected.fileChanged);
      const report = await verifyAfterKill(step);
      const recoveredForAapl = report.recorded.filter((r) => r.notePath === "theses/AAPL.md");
      if (expected.recovered) {
        // The interrupted save is recorded with its real source (from the pending marker), not as an outside edit.
        expect(
          recoveredForAapl.map((r) => r.source),
          step,
        ).toEqual(["user"]);
        expect(recoveredForAapl[0]?.content).toBe(fileAfterKill);
      } else {
        expect(recoveredForAapl, step).toEqual([]);
      }
      if (!expected.fileChanged) {
        expect(report.removedTempFiles.length, `${step}: orphan temp removed`).toBeGreaterThanOrEqual(1);
      }
      // NVDA save #1 + (AAPL save #2 if it reached the ledger or was recovered) + follow-up save.
      const aaplRecorded = expected.fileChanged ? 1 : 0;
      expect(knownRows.length, step).toBe(rowsBefore + 1 + aaplRecorded + 1);
      round += 1;
    }

    // B. Random-moment kills while the child saves in a tight loop.
    const random = rng(20261218);
    let interruptedMidSave = 0;
    let totalChildSaves = 0;
    for (let i = 0; i < 12; i += 1) {
      const res = await runChild(
        { dbPath, notesDir, instruments, round, paddingRepeat: 30 + Math.floor(random() * 400) },
        { saves: 1 + Math.floor(random() * 6), extraDelayMs: Math.floor(random() * 12) },
      );
      expect(res.signal, `random round ${i}: ${res.stderr}`).toBe("SIGKILL");
      totalChildSaves += res.stdout.split("\n").filter((l) => l.startsWith("SAVED ")).length;
      const report = await verifyAfterKill(`random-${i}`);
      if (report.removedTempFiles.length > 0 || report.recorded.length > 0 || report.clearedPendingMarkers > 0) {
        interruptedMidSave += 1;
      }
      round += 1;
    }
    // The drill must really interrupt saves in flight (not only kill an idle process).
    expect(totalChildSaves).toBeGreaterThan(12);
    expect(interruptedMidSave).toBeGreaterThanOrEqual(3);

    // Final: a fresh writer sees a healthy ledger and consistent files.
    const finalLedger = await openLedgerWriter(dbPath);
    try {
      expect(integrityOk(finalLedger.db)).toBe(true);
      const store = new NoteStore({ notesDir, ledger: finalLedger });
      expect(store.startupCheck().recorded).toEqual([]);
      expect(noteRows(finalLedger.db)).toEqual(knownRows);
    } finally {
      finalLedger.close();
    }
  }, 180_000);

  it("records outside edits on startup as external_edit, restores any revision by number or knownAt, and diffs any two revisions line by line", async () => {
    const env = await setup();
    const { store, notesDir, tools } = env;
    const nvda = thesisPath("NVDA");
    const file = join(notesDir, "theses", "NVDA.md");

    env.setClock("2026-12-01T00:00:00.000Z");
    const r1 = store.save({ notePath: nvda, content: thesisText({ instrument: "NVDA" }), source: "user" }).revision;
    env.setClock("2026-12-05T00:00:00.000Z");
    const r2 = store.save({
      notePath: nvda,
      content: thesisText({ instrument: "NVDA", why: "两分钟独白：推理需求也在增长。" }),
      source: "user",
    }).revision;
    expect([r1.recordedAt, r2.recordedAt]).toEqual(["2026-12-01T00:01:00.000Z", "2026-12-05T00:01:00.000Z"]);

    // Outside editor changes the file, adds a new thesis and removes another while the app is closed.
    store.save({ notePath: "theses/TSLA.md", content: thesisText({ instrument: "TSLA" }), source: "user" });
    const outside = thesisText({ instrument: "NVDA", why: "两分钟独白：推理需求也在增长。", sell: "跌破关键假设就卖。" });
    writeFileSync(file, outside);
    writeFileSync(join(notesDir, "theses", "MSFT.md"), thesisText({ instrument: "MSFT", status: "watching" }));
    rmSync(join(notesDir, "theses", "TSLA.md"));
    writeFileSync(join(notesDir, "theses", "readme.txt"), "not a note");

    env.setClock("2026-12-10T00:00:00.000Z");
    const restarted = new NoteStore({ notesDir, ledger: env.ledger, now: env.now });
    const report = restarted.startupCheck();
    expect(report.recorded.map((r) => [r.notePath, r.revision, r.source])).toEqual([
      ["theses/MSFT.md", 1, "external_edit"],
      ["theses/NVDA.md", 3, "external_edit"],
      ["theses/TSLA.md", 2, "external_edit"],
    ]);
    expect(restarted.latest("theses/TSLA.md")).toMatchObject({ content: "", eventKind: "deleted" }); // removal recorded, earlier text kept in history
    expect(restarted.revisionAt("theses/TSLA.md", { revision: 1 })?.content).toContain("instrument: TSLA");
    expect(report.ignoredFiles).toEqual(["theses/readme.txt"]);
    // Running the check again is a no-op.
    expect(restarted.startupCheck().recorded).toEqual([]);

    // Restore by revision number and by knownAt (bitemporal, recorded_at <= knownAt).
    expect(restarted.revisionAt(nvda, { revision: 1 })?.content).toBe(thesisText({ instrument: "NVDA" }));
    expect(restarted.revisionAt(nvda, { knownAt: inst("2026-11-30T00:00:00.000Z") })).toBeNull();
    expect(restarted.revisionAt(nvda, { knownAt: inst("2026-12-01T00:01:00.000Z") })?.revision).toBe(1);
    expect(restarted.revisionAt(nvda, { knownAt: inst("2026-12-05T00:00:59.999Z") })?.revision).toBe(1);
    expect(restarted.revisionAt(nvda, { knownAt: inst("2026-12-05T00:01:00.000Z") })?.revision).toBe(2);
    expect(restarted.revisionAt(nvda, { knownAt: inst("2026-12-31T00:00:00.000Z") })?.content).toBe(outside);
    expect(restarted.history(nvda).map((h) => h.source)).toEqual(["user", "user", "external_edit"]);

    // thesis_get honours knownAt (explicit or the turn's), and never looks past the turn's cut-off.
    const atR1 = await call(tools, "thesis_get", { instrument: "NVDA", knownAt: "2026-12-02T00:00:00.000Z" });
    expect(atR1.body).toMatchObject({ found: true, revision: 1, knownAt: "2026-12-02T00:00:00.000Z" });
    const turnBound = await call(tools, "thesis_get", { instrument: "NVDA" }, ctx("2026-12-06T00:00:00.000Z"));
    expect(turnBound.body).toMatchObject({ revision: 2 });
    const future = await call(
      tools,
      "thesis_get",
      { instrument: "NVDA", knownAt: "2026-12-31T00:00:00.000Z" },
      ctx("2026-12-06T00:00:00.000Z"),
    );
    expect(future.isError).toBe(true);
    const before = await call(tools, "thesis_get", { instrument: "NVDA", knownAt: "2026-11-01T00:00:00.000Z" });
    expect(before.body).toMatchObject({ found: false });
    expect(String(before.body.message)).not.toMatch(TECH_WORDS);
    const removed = await call(tools, "thesis_get", { instrument: "TSLA" });
    expect(removed.body).toMatchObject({ found: false });
    const removedThen = await call(tools, "thesis_get", { instrument: "TSLA", knownAt: "2026-12-06T00:00:00.000Z" });
    expect(removedThen.body).toMatchObject({ found: true, revision: 1 });

    // Line-by-line comparison between any two revisions.
    const d13 = restarted.diff(nvda, 1, 3);
    expect(d13.summary).toEqual({ added: 2, removed: 2, unchanged: d13.lines.length - 4 });
    expect(d13.lines.filter((l) => l.op !== "equal")).toEqual([
      { op: "remove", oldLine: 11, text: "两分钟独白：AI 训练需求带动 data center revenue 持续增长。" },
      { op: "add", newLine: 11, text: "两分钟独白：推理需求也在增长。" },
      { op: "remove", oldLine: 14, text: "增长放缓且估值过高时卖出。" },
      { op: "add", newLine: 14, text: "跌破关键假设就卖。" },
    ]);
    const d32 = restarted.diff(nvda, 3, 2);
    expect(d32.lines.filter((l) => l.op !== "equal").map((l) => l.op)).toEqual(["remove", "add"]);
    expect(() => restarted.diff(nvda, 1, 9)).toThrow(CognitionError);

    // Citations: note://<path>@<rev>#L<line>, line numbers mapped exactly onto the saved text.
    const p = parseThesis(outside);
    if (!p.ok) throw new Error("expected valid thesis");
    expect(p.value.falsifierLines).toEqual([7, 8]);
    expect(p.value.fields.review_by).toEqual({ startLine: 5, endLine: 5 });
    expect(p.value.sections.map((s) => [s.heading, s.line, s.endLine])).toEqual([
      ["为什么买", 10, 12],
      ["什么情况下卖", 13, 14],
    ]);
    const uri = noteUri(nvda, 3, 14);
    expect(uri).toBe("note://theses/NVDA.md@3#L14");
    expect(parseNoteUri(uri)).toEqual({ notePath: nvda, revision: 3, line: 14 });
    expect(parseNoteUri("note://theses/NVDA.md@2")).toEqual({ notePath: nvda, revision: 2, line: null });
    for (const bad of ["note://theses/../x.md@1#L1", "note://theses/NVDA.md@0", "http://x@1", "note://theses/NVDA.md@1#L0"]) {
      expect(() => parseNoteUri(bad)).toThrow(CognitionError);
    }
  });

  it("searches Chinese and English with FTS5 trigram, falls back to a line scan for 1–2 character queries, and rebuilds the index after deletion", async () => {
    const env = await setup();
    const { store, search, notesDir, tools, ledger } = env;
    env.setClock("2026-12-01T00:00:00.000Z");
    store.save({ notePath: thesisPath("NVDA"), content: thesisText({ instrument: "NVDA" }), source: "user" });
    store.save({
      notePath: thesisPath("AAPL"),
      content: thesisText({
        instrument: "AAPL",
        falsifiers: ["服务业务增速低于 5%"],
        why: "Services revenue keeps compounding.",
      }),
      source: "user",
    });
    store.save({
      notePath: thesisPath("XOM"),
      content: thesisText({ instrument: "XOM", falsifiers: ["原油价格长期低于 50 美元"], why: "油价周期见底。" }),
      source: "user",
    });
    store.archiveThesis("XOM");
    const cutoffBeforeUpdate = env.now();

    // >= 3 characters → trigram index (Chinese and English, case-insensitive)
    const zh = search.search("数据中心营收");
    expect(zh.mode).toBe("index");
    expect(zh.hits.map((h) => h.noteUri)).toEqual(["note://theses/NVDA.md@1#L7"]);
    expect(zh.hits[0]?.snippet).toContain("数据中心营收连续两季同比下滑");
    const en = search.search("REVENUE");
    expect(en.mode).toBe("index");
    expect(en.hits.map((h) => [h.notePath, h.line])).toEqual([
      ["theses/AAPL.md", 10],
      ["theses/NVDA.md", 11],
    ]);
    expect(existsSync(join(notesDir, ".index", "notes-search.sqlite"))).toBe(true);
    // The index lives outside the append-only ledger.
    const ledgerFts = ledger.db.prepare("SELECT name FROM sqlite_master WHERE sql LIKE '%fts5%'").all();
    expect(ledgerFts).toEqual([]);

    // < 3 characters → exact line scan
    const short = search.search("营收");
    expect(short.mode).toBe("scan");
    expect(short.hits.map((h) => h.noteUri)).toEqual(["note://theses/NVDA.md@1#L7"]);
    const one = search.search("卖");
    expect(one.mode).toBe("scan");
    expect(one.hits.map((h) => `${h.notePath}#${h.line}`)).toEqual([
      "theses/AAPL.md#12",
      "theses/AAPL.md#13",
      "theses/NVDA.md#13",
      "theses/NVDA.md#14",
    ]);
    expect(search.search("5%").hits.map((h) => h.notePath)).toEqual(["theses/AAPL.md"]);

    // Archived (exited) theses are excluded by default and found with includeArchived, in both modes.
    expect(search.search("原油价格").hits).toEqual([]);
    expect(search.search("油价").hits).toEqual([]);
    const archivedHits = search.search("原油价格", { includeArchived: true });
    expect(archivedHits.hits.map((h) => [h.notePath, h.archived, h.instrument])).toEqual([
      ["archive/theses/XOM.md", true, "XOM"],
    ]);
    expect(search.search("油价", { includeArchived: true }).hits.map((h) => h.notePath)).toEqual([
      "archive/theses/XOM.md",
      "archive/theses/XOM.md",
    ]);

    // The AI-side search never writes: a deleted index is not recreated by searching (line scan, same results);
    // the host rebuilds it. A damaged index is left as it is by searching and replaced by the host.
    rmSync(join(notesDir, ".index"), { recursive: true, force: true });
    const noIndex = search.search("数据中心营收");
    expect([noIndex.mode, noIndex.fallback]).toEqual(["scan", "index_missing"]);
    expect(noIndex.hits.map((h) => h.noteUri)).toEqual(["note://theses/NVDA.md@1#L7"]);
    expect(existsSync(join(notesDir, ".index"))).toBe(false);
    expect(store.refreshSearchIndex().indexedNotes).toBe(3);
    expect(search.search("数据中心营收").mode).toBe("index");
    writeFileSync(join(notesDir, ".index", "notes-search.sqlite"), "garbage, not a database");
    const damaged = search.search("revenue");
    expect([damaged.mode, damaged.fallback, damaged.hits.length]).toEqual(["scan", "index_unavailable", 2]);
    expect(readFileSync(join(notesDir, ".index", "notes-search.sqlite"), "utf8")).toBe("garbage, not a database");
    expect(store.refreshSearchIndex({ rebuild: true }).indexedNotes).toBe(3);
    expect(search.search("revenue").mode).toBe("index");

    // Index follows new revisions; knownAt searches the history and cites the old revision.
    store.save({
      notePath: thesisPath("NVDA"),
      content: thesisText({ instrument: "NVDA", falsifiers: ["数据中心营收连续三季同比下滑"] }),
      source: "user",
    });
    expect(search.search("数据中心营收").hits.map((h) => h.noteUri)).toEqual(["note://theses/NVDA.md@2#L7"]);
    const past = search.search("连续两季", { knownAt: cutoffBeforeUpdate });
    expect(past.mode).toBe("scan");
    expect(past.hits.map((h) => h.noteUri)).toEqual(["note://theses/NVDA.md@1#L7"]);
    expect(search.search("连续两季").hits).toEqual([]);

    // notes_search tool returns the same citations
    const viaTool = await call(tools, "notes_search", { query: "服务业务" });
    expect(viaTool.isError).toBe(false);
    const hits = viaTool.body.hits as unknown as Array<{ noteUri: string }>;
    expect(hits.map((h) => h.noteUri)).toEqual(["note://theses/AAPL.md@1#L7"]);
    const viaToolArchived = await call(tools, "notes_search", { query: "油价", includeArchived: true });
    expect((viaToolArchived.body.hits as unknown as unknown[]).length).toBe(2);
    expect((await call(tools, "notes_search", { query: "  " })).isError).toBe(true);
  });

  it("reminds about due review_by dates for holding theses only, in plain language, and keeps exited/archived theses out", async () => {
    const env = await setup();
    const { store, reader, notesDir, tools } = env;
    const save = (instrument: string, status: string, reviewBy: string | null) =>
      store.save({ notePath: thesisPath(instrument), content: thesisText({ instrument, status, reviewBy }), source: "user" });
    save("AAA", "holding", "2026-12-15"); // overdue by 3 days
    save("BBB", "holding", "2026-12-18"); // due today
    save("CCC", "holding", "2026-12-23"); // in 5 days
    save("DDD", "holding", "2027-01-30"); // far away
    save("EEE", "watching", "2026-12-01"); // watching → no reminder
    save("FFF", "exited", "2026-12-01"); // exited → no reminder
    save("GGG", "holding", null); // no review date
    save("HHH", "holding", "2026-12-10");
    store.archiveThesis("HHH"); // archived → no reminder

    const due = listDueReviews({ db: reader, notesDir, today: "2026-12-18", leadDays: 7 });
    expect(due.map((d) => [d.instrument, d.state, d.daysLeft])).toEqual([
      ["AAA", "overdue", -3],
      ["BBB", "due_today", 0],
      ["CCC", "upcoming", 5],
    ]);
    expect(due[0]?.noteUri).toBe("note://theses/AAA.md@1#L5");
    for (const d of due) {
      expect(d.message).toContain(d.instrument);
      expect(d.message).toMatch(/持仓逻辑/);
      expect(d.message).not.toMatch(TECH_WORDS);
    }
    expect(listDueReviews({ db: reader, notesDir, today: "2026-12-18", leadDays: 0 }).map((d) => d.instrument)).toEqual([
      "AAA",
      "BBB",
    ]);
    expect(() => listDueReviews({ db: reader, notesDir, today: "2026-13-01" })).toThrow(CognitionError);

    // Archive isolation: the archived thesis keeps its history, is marked exited, and is only searchable on request.
    const archived = readFileSync(join(notesDir, "archive", "theses", "HHH.md"), "utf8");
    const parsed = parseThesis(archived);
    expect(parsed.ok && parsed.value.frontmatter.status).toBe("exited");
    expect(existsSync(join(notesDir, "theses", "HHH.md"))).toBe(false);
    expect(store.history("theses/HHH.md").map((h) => h.eventKind)).toEqual(["upsert", "archived"]);
    expect(store.history("archive/theses/HHH.md").map((h) => h.eventKind)).toEqual(["upsert"]);
    const got = await call(tools, "thesis_get", { instrument: "HHH" });
    expect(got.body).toMatchObject({ found: true, archived: true, status: "exited", notePath: "archive/theses/HHH.md" });
    expect(String(got.body.notice)).not.toMatch(TECH_WORDS);
    const exitedGot = await call(tools, "thesis_get", { instrument: "FFF" });
    expect(exitedGot.body).toMatchObject({ archived: false, status: "exited" });
    expect(env.search.search("数据中心营收").hits.map((h) => h.instrument)).not.toContain("HHH");
    expect(env.search.search("数据中心营收", { includeArchived: true }).hits.map((h) => h.instrument)).toContain("HHH");
  });

  it("rejects path traversal, absolute/hidden paths and symlink escapes at every entry point", async () => {
    const env = await setup();
    const { store, notesDir, tools, ledger } = env;
    for (const bad of [
      "../x.md",
      "theses/../../x.md",
      "/theses/NVDA.md",
      "theses/./NVDA.md",
      "theses//NVDA.md",
      "theses\\NVDA.md",
      "theses/NV\u0000DA.md",
      ".index/notes-search.md",
      "theses/nvda.md", // not canonical (instrument keys are upper-case)
      "theses/sub/NVDA.md",
      "secrets/NVDA.md",
      "theses/NVDA.txt",
    ]) {
      expect(() => normalizeNotePath(bad), bad).toThrow(CognitionError);
      expect(() => store.save({ notePath: bad, content: "x", source: "user" }), bad).toThrow(CognitionError);
    }
    for (const bad of ["../NVDA", "NV/DA", ".", "..", "", "NVDA\u0000"]) {
      expect(() => thesisPath(bad), bad).toThrow(CognitionError);
    }
    expect((await call(tools, "thesis_get", { instrument: "../../etc" })).isError).toBe(true);
    expect((await call(tools, "thesis_get", { instrument: "NVDA", extra: 1 })).isError).toBe(true);

    // Symlinked folder pointing outside notes/ is refused and the outside folder is untouched.
    const outside = join(env.dir, "outside");
    mkdirSync(outside);
    rmSync(join(notesDir, "theses"), { recursive: true, force: true });
    symlinkSync(outside, join(notesDir, "theses"));
    expect(() => store.save({ notePath: "theses/NVDA.md", content: "x", source: "user" })).toThrow(
      expect.objectContaining({ code: "PATH_ESCAPE" }),
    );
    expect(readdirSync(outside)).toEqual([]);
    rmSync(join(notesDir, "theses"));

    // A note file that is itself a symlink is refused, and the startup scan ignores it.
    mkdirSync(join(notesDir, "theses"));
    writeFileSync(join(outside, "secret.md"), "outside secret");
    symlinkSync(join(outside, "secret.md"), join(notesDir, "theses", "NVDA.md"));
    expect(() => resolveNoteFile(notesDir, "theses/NVDA.md")).toThrow(expect.objectContaining({ code: "PATH_ESCAPE" }));
    expect(store.startupCheck().recorded).toEqual([]);
    expect(noteRows(ledger.db)).toEqual([]);
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("outside secret");
  });

  it("archives as one recoverable move: real SIGKILLs at every archive step converge to exactly one archived file and complete history", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "ledger.db");
    const notesDir = join(dir, "notes");
    const plan: Array<[ArchiveStep, string]> = [
      ["archive-after-intent", "XOM"],
      // archived copy written, original not yet removed
      ["archive-after-write", "CVX"],
      // original removed, history not yet written
      ["archive-after-unlink", "BP"],
      ["archive-after-revision", "SHEL"],
    ];
    for (const [step, instrument] of plan) {
      const res = await runChild({ mode: "archive", dbPath, notesDir, instrument, crashArchiveStep: step });
      expect(res.signal, `${step}: child must die by SIGKILL (${res.stderr})`).toBe("SIGKILL");
      expect(res.stdout, step).toContain("SAVED");
      expect(res.stdout, step).not.toContain("ARCHIVED");
      const fromFile = join(notesDir, "theses", `${instrument}.md`);
      const toFile = join(notesDir, "archive", "theses", `${instrument}.md`);
      // The kill really happened in the middle of the move.
      if (step === "archive-after-intent") expect([existsSync(fromFile), existsSync(toFile)], step).toEqual([true, false]);
      if (step === "archive-after-write") expect([existsSync(fromFile), existsSync(toFile)], step).toEqual([true, true]);
      if (step === "archive-after-unlink") expect([existsSync(fromFile), existsSync(toFile)], step).toEqual([false, true]);
      expect(
        readdirSync(join(notesDir, ".state", "pending")).filter((n) => n.endsWith(".json")),
        `${step}: durable move marker`,
      ).toHaveLength(1);

      const ledger = await openLedgerWriter(dbPath);
      try {
        expect(integrityOk(ledger.db), `${step}: integrity_check`).toBe(true);
        const store = new NoteStore({ notesDir, ledger });
        const report = store.startupCheck();
        expect(report.recoveredArchives, step).toEqual([
          { fromPath: `theses/${instrument}.md`, toPath: `archive/theses/${instrument}.md` },
        ]);
        // Never both, never neither.
        expect([existsSync(fromFile), existsSync(toFile)], step).toEqual([false, true]);
        const archivedText = readFileSync(toFile, "utf8");
        const parsed = parseThesis(archivedText);
        expect(parsed.ok && parsed.value.frontmatter.status, step).toBe("exited");
        const fromHistory = store.history(`theses/${instrument}.md`);
        const toHistory = store.history(`archive/theses/${instrument}.md`);
        expect(
          fromHistory.map((h) => [h.revision, h.eventKind, h.source]),
          step,
        ).toEqual([
          [1, "upsert", "user"],
          [2, "archived", "user"],
        ]);
        expect(
          toHistory.map((h) => [h.revision, h.eventKind, h.source]),
          step,
        ).toEqual([[1, "upsert", "user"]]);
        expect(toHistory[0]?.contentSha256).toBe(sha256Hex(archivedText));
        // Both records of the move share one instant: any known-at read sees all of it or none of it.
        expect(fromHistory[1]?.recordedAt).toBe(toHistory[0]?.recordedAt);
        expect(findTempFiles(notesDir), step).toEqual([]);
        expect(readdirSync(join(notesDir, ".state", "pending")), step).toEqual([]);
        // Converged: running the check again changes nothing.
        const again = store.startupCheck();
        expect([again.recorded, again.recoveredArchives], step).toEqual([[], []]);
      } finally {
        ledger.close();
      }
    }

    // Truncated primary archive intent recovers from its mirror; post-commit external recreate of original is preserved.
    const extraDir = tempDir();
    const extraNotes = join(extraDir, "notes");
    const extraDb = join(extraDir, "ledger.db");
    const pendingDir = join(extraNotes, ".state", "pending");

    const kill1 = await runChild({
      mode: "archive",
      dbPath: extraDb,
      notesDir: extraNotes,
      instrument: "COP",
      crashArchiveStep: "archive-after-write",
    });
    expect(kill1.signal).toBe("SIGKILL");
    const primaryIntent = readdirSync(pendingDir).find((n) => n.endsWith(".json"));
    if (!primaryIntent) throw new Error("expected pending archive intent");
    writeFileSync(join(pendingDir, primaryIntent), '{"kind":"archive"');
    const rec1 = await openLedgerWriter(extraDb);
    try {
      const s = new NoteStore({ notesDir: extraNotes, ledger: rec1 });
      const rep = s.startupCheck();
      expect(rep.recoveredArchives).toEqual([{ fromPath: "theses/COP.md", toPath: "archive/theses/COP.md" }]);
      expect([
        existsSync(join(extraNotes, "theses", "COP.md")),
        existsSync(join(extraNotes, "archive", "theses", "COP.md")),
      ]).toEqual([false, true]);
    } finally {
      rec1.close();
    }

    const kill2 = await runChild({
      mode: "archive",
      dbPath: extraDb,
      notesDir: extraNotes,
      instrument: "EOG",
      crashArchiveStep: "archive-after-revision",
    });
    expect(kill2.signal).toBe("SIGKILL");
    const recreated = thesisText({ instrument: "EOG", why: "归档后新建的原件。" });
    writeFileSync(join(extraNotes, "theses", "EOG.md"), recreated);
    const rec2 = await openLedgerWriter(extraDb);
    try {
      const s = new NoteStore({ notesDir: extraNotes, ledger: rec2 });
      s.startupCheck();
      expect(readFileSync(join(extraNotes, "theses", "EOG.md"), "utf8")).toBe(recreated);
      expect(s.latest(thesisPath("EOG"))).toMatchObject({ revision: 3, source: "external_edit", content: recreated });
    } finally {
      rec2.close();
    }

    // Archive committed with a later timestamp (after an in-flight outside edit): recovery still sees it as committed and keeps a recreated original.
    const rec3 = await openLedgerWriter(extraDb);
    try {
      let tick = Date.parse("2026-12-10T00:00:00.000Z");
      const steppingStore = new NoteStore({
        notesDir: extraNotes,
        ledger: rec3,
        now: () => {
          tick += 1_000;
          return new Date(tick).toISOString() as Instant;
        },
        onArchiveStep: (step) => {
          if (step === "archive-after-write") {
            writeFileSync(join(extraNotes, "theses", "OXY.md"), thesisText({ instrument: "OXY", why: "归档中途的外部改写。" }));
          }
          if (step === "archive-after-revision") {
            throw new Error("simulated crash before dropIntent");
          }
        },
      });
      steppingStore.save({
        notePath: thesisPath("OXY"),
        content: thesisText({ instrument: "OXY", why: "原版。" }),
        source: "user",
      });
      expect(() => steppingStore.archiveThesis("OXY")).toThrow("simulated crash before dropIntent");
      const freshOriginal = thesisText({ instrument: "OXY", why: "归档提交后新建的新原件。" });
      writeFileSync(join(extraNotes, "theses", "OXY.md"), freshOriginal);
      const plainStore = new NoteStore({
        notesDir: extraNotes,
        ledger: rec3,
        now: () => new Date(tick + 10_000).toISOString() as Instant,
      });
      plainStore.startupCheck();
      expect(readFileSync(join(extraNotes, "theses", "OXY.md"), "utf8")).toBe(freshOriginal);
      expect(plainStore.latest(thesisPath("OXY"))).toMatchObject({ source: "external_edit", content: freshOriginal });
    } finally {
      rec3.close();
    }
  }, 120_000);

  it("expires suggestions after their lifetime and never silently overwrites an outside edit made before or during confirmation", async () => {
    const env = await setup();
    const { notesDir } = env;
    let clockMs = Date.parse("2026-12-01T00:00:00.000Z");
    const clock = () => new Date(clockMs).toISOString() as Instant;
    const tools = createCognitionMcpTools({
      db: env.reader,
      search: env.search,
      proposals: env.proposals,
      now: clock,
      proposalTtlMs: 10 * 60_000,
    });
    const approvals = createProposalApprovals({ store: env.store, proposals: env.proposals, now: clock });
    const nvda = thesisPath("NVDA");
    const file = join(notesDir, "theses", "NVDA.md");
    env.store.save({ notePath: nvda, content: thesisText({ instrument: "NVDA" }), source: "user" });
    const propose = async (set: Record<string, unknown>) => {
      const res = await call(tools, "note_propose", { path: nvda, patch: { kind: "frontmatter", set } });
      expect(res.isError, JSON.stringify(res.body)).toBe(false);
      return String(res.body.proposalId);
    };

    // 1. Lifetime: refused after it, nothing written; expired ones leave the pending list.
    const p1 = await call(tools, "note_propose", { path: nvda, patch: { kind: "frontmatter", set: { status: "watching" } } });
    expect(p1.body).toMatchObject({ expiresAt: "2026-12-01T00:10:00.000Z", persisted: false });
    clockMs += 10 * 60_000 + 1;
    const rows = noteRows(env.ledger.db);
    const fileBefore = readFileSync(file, "utf8");
    expect(() => approvals.confirmProposal(String(p1.body.proposalId))).toThrow(
      expect.objectContaining({ code: "PROPOSAL_EXPIRED" }),
    );
    expect(noteRows(env.ledger.db)).toEqual(rows);
    expect(readFileSync(file, "utf8")).toBe(fileBefore);
    await propose({ status: "watching" });
    clockMs += 11 * 60_000;
    expect(approvals.pending()).toEqual([]);
    const p3 = await propose({ status: "watching" });
    clockMs += 9 * 60_000;
    expect(approvals.confirmProposal(p3).revision).toMatchObject({ revision: 2, source: "proposal_accepted" });

    // 2. Outside edit after the suggestion, before confirmation: kept as its own version, suggestion refused.
    const p4 = await propose({ review_by: null });
    const outside1 = `${readFileSync(file, "utf8")}在别的编辑器里加了一行。\n`;
    writeFileSync(file, outside1);
    expect(() => approvals.confirmProposal(p4)).toThrow(expect.objectContaining({ code: "STALE_BASE_REVISION" }));
    expect(readFileSync(file, "utf8")).toBe(outside1);
    expect(env.store.latest(nvda)).toMatchObject({ revision: 3, source: "external_edit", content: outside1 });

    // 3. Outside edit landing inside the confirmation window, right before the file would be replaced.
    const outside2 = `${outside1}确认的一瞬间又改了一行。\n`;
    let armed = false;
    const raceStore = new NoteStore({
      notesDir,
      ledger: env.ledger,
      now: clock,
      onSaveStep: (step) => {
        if (step === "after-intent" && armed) {
          armed = false;
          writeFileSync(file, outside2);
        }
      },
    });
    const raceApprovals = createProposalApprovals({ store: raceStore, proposals: env.proposals, now: clock });
    const p5 = await propose({ since: "2026-04-01" });
    armed = true;
    expect(() => raceApprovals.confirmProposal(p5)).toThrow(expect.objectContaining({ code: "STALE_BASE_REVISION" }));
    expect(armed).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(outside2);
    expect(env.store.latest(nvda)).toMatchObject({ revision: 4, source: "external_edit", content: outside2 });
    expect(findTempFiles(notesDir)).toEqual([]);
    expect(readdirSync(join(notesDir, ".state", "pending"))).toEqual([]);

    // A fresh suggestion based on the kept text goes through and keeps the outside lines.
    const p6 = await propose({ since: "2026-04-01" });
    expect(raceApprovals.confirmProposal(p6).revision).toMatchObject({ revision: 5, source: "proposal_accepted" });
    expect(readFileSync(file, "utf8")).toContain("确认的一瞬间又改了一行。");
  });

  it("note_propose only sees what was saved up to the turn's knownAt, and such a suggestion is refused once newer content exists", async () => {
    const env = await setup();
    const { store, tools, notesDir } = env;
    const nvda = thesisPath("NVDA");
    const file = join(notesDir, "theses", "NVDA.md");
    const approvals = createProposalApprovals({ store, proposals: env.proposals, now: env.now });
    env.setClock("2026-12-01T00:00:00.000Z");
    const v1 = thesisText({ instrument: "NVDA", why: "第一版的理由。" });
    store.save({ notePath: nvda, content: v1, source: "user" });
    env.setClock("2026-12-05T00:00:00.000Z");
    const v2 = thesisText({ instrument: "NVDA", why: "第二版：之后才写下的新理由。" });
    store.save({ notePath: nvda, content: v2, source: "user" });
    env.setClock("2026-12-05T00:00:00.000Z");
    store.save({ notePath: thesisPath("AAPL"), content: thesisText({ instrument: "AAPL" }), source: "user" });

    const patch = { kind: "section", heading: "什么情况下卖", content: "跌破关键假设就卖。" };
    const past = await call(tools, "note_propose", { path: nvda, patch }, ctx("2026-12-02T00:00:00.000Z"));
    expect(past.isError).toBe(false);
    expect(past.body).toMatchObject({ baseRevision: 1, knownAt: "2026-12-02T00:00:00.000Z", before: v1 });
    expect(JSON.stringify(past.body)).not.toContain("之后才写下的新理由");
    expect(String(past.body.after)).toContain("第一版的理由。");
    // A thesis created after the cut-off does not exist for that turn.
    const createPast = await call(
      tools,
      "note_propose",
      {
        path: thesisPath("AAPL"),
        patch: { kind: "create", frontmatter: { status: "watching", since: "2026-12-01" }, body: "## 为什么关注\n还没想好。\n" },
      },
      ctx("2026-12-02T00:00:00.000Z"),
    );
    expect(createPast.body).toMatchObject({ baseRevision: 0, before: null });

    const rows = noteRows(env.ledger.db);
    for (const id of [past.body.proposalId, createPast.body.proposalId]) {
      expect(() => approvals.confirmProposal(String(id))).toThrow(expect.objectContaining({ code: "STALE_BASE_REVISION" }));
    }
    expect(noteRows(env.ledger.db)).toEqual(rows);
    expect(readFileSync(file, "utf8")).toBe(v2);

    // With a cut-off after the latest save the suggestion uses it and can be confirmed.
    const now = await call(tools, "note_propose", { path: nvda, patch }, ctx("2026-12-06T00:00:00.000Z"));
    expect(now.body).toMatchObject({ baseRevision: 2, before: v2 });
    expect(approvals.confirmProposal(String(now.body.proposalId)).revision.revision).toBe(3);
  });

  it("notes_search never writes: read-only folders, a missing, stale, damaged or redirected index and a writer holding the index lock all fall back to a line scan", async () => {
    const env = await setup();
    const { store, tools, notesDir } = env;
    const indexDir = join(notesDir, ".index");
    const indexFile = join(indexDir, "notes-search.sqlite");
    store.save({ notePath: thesisPath("NVDA"), content: thesisText({ instrument: "NVDA" }), source: "user" });
    store.save({
      notePath: thesisPath("AAPL"),
      content: thesisText({ instrument: "AAPL", falsifiers: ["服务业务增速低于 5%"] }),
      source: "user",
    });
    const search = async (query: string) => {
      const res = await call(tools, "notes_search", { query });
      expect(res.isError, JSON.stringify(res.body)).toBe(false);
      const hits = res.body.hits as unknown as Array<{ noteUri: string }>;
      return { mode: res.body.mode, fallback: res.body.fallback, uris: hits.map((h) => h.noteUri) };
    };
    const zeroWrites = async (label: string, query: string, expected: { mode: string; fallback: unknown; uris: string[] }) => {
      const before = treeSnapshot(notesDir);
      expect(await search(query), label).toEqual(expected);
      expect(treeSnapshot(notesDir), `${label}: nothing written`).toEqual(before);
    };
    const nvdaHit = ["note://theses/NVDA.md@1#L7"];
    await zeroWrites("fresh index", "数据中心营收", { mode: "index", fallback: null, uris: nvdaHit });
    await zeroWrites("short query", "营收", { mode: "scan", fallback: "short_query", uris: nvdaHit });

    // A writer holds an exclusive lock on the index.
    const locker = new DatabaseSync(indexFile);
    locker.exec("BEGIN EXCLUSIVE;");
    try {
      await zeroWrites("locked index", "数据中心营收", { mode: "scan", fallback: "index_unavailable", uris: nvdaHit });
    } finally {
      locker.exec("ROLLBACK;");
      locker.close();
    }

    // The index is behind: a host that does not maintain it saved a newer version.
    const quiet = new NoteStore({ notesDir, ledger: env.ledger, now: env.now, maintainSearchIndex: false });
    quiet.save({
      notePath: thesisPath("NVDA"),
      content: thesisText({ instrument: "NVDA", falsifiers: ["数据中心营收连续三季同比下滑"] }),
      source: "user",
    });
    await zeroWrites("stale index", "数据中心营收", {
      mode: "scan",
      fallback: "index_stale",
      uris: ["note://theses/NVDA.md@2#L7"],
    });

    // Damaged index file: left exactly as it is.
    store.refreshSearchIndex();
    writeFileSync(indexFile, "garbage, not a database");
    await zeroWrites("damaged index", "数据中心营收", {
      mode: "scan",
      fallback: "index_unavailable",
      uris: ["note://theses/NVDA.md@2#L7"],
    });

    // The index folder points outside notes/: never followed by the search, replaced by a real folder by the host.
    rmSync(indexDir, { recursive: true, force: true });
    const outside = join(env.dir, "outside-index");
    mkdirSync(outside);
    writeFileSync(join(outside, "notes-search.sqlite"), "outside");
    symlinkSync(outside, indexDir);
    await zeroWrites("redirected index", "数据中心营收", {
      mode: "scan",
      fallback: "index_unavailable",
      uris: ["note://theses/NVDA.md@2#L7"],
    });
    store.refreshSearchIndex();
    expect([lstatSync(indexDir).isSymbolicLink(), lstatSync(indexDir).isDirectory()]).toEqual([false, true]);
    expect(readdirSync(outside)).toEqual(["notes-search.sqlite"]);
    expect(readFileSync(join(outside, "notes-search.sqlite"), "utf8")).toBe("outside");

    // Read-only folders, no index at all: still works, creates nothing.
    rmSync(indexDir, { recursive: true, force: true });
    cleanups.push(() => {
      chmodSync(notesDir, 0o700);
      chmodSync(join(notesDir, "theses"), 0o700);
      if (existsSync(indexDir)) chmodSync(indexDir, 0o700);
    });
    chmodSync(join(notesDir, "theses"), 0o500);
    chmodSync(notesDir, 0o500);
    await zeroWrites("read-only folders", "数据中心营收", {
      mode: "scan",
      fallback: "index_missing",
      uris: ["note://theses/NVDA.md@2#L7"],
    });
    expect(existsSync(indexDir)).toBe(false);

    // Read-only folders with a fresh index: used read-only.
    chmodSync(notesDir, 0o700);
    store.refreshSearchIndex();
    chmodSync(indexFile, 0o400);
    chmodSync(indexDir, 0o500);
    chmodSync(notesDir, 0o500);
    await zeroWrites("read-only index", "数据中心营收", {
      mode: "index",
      fallback: null,
      uris: ["note://theses/NVDA.md@2#L7"],
    });
  });

  it("matches note files by their exact name on case-insensitive disks: a case-only outside rename is put back and recorded the same way for reading, the startup check and search", async () => {
    const env = await setup();
    const { notesDir, tools } = env;
    const caseInsensitive = existsSync(join(env.dir, "NOTES"));
    const nvda = thesisPath("NVDA");
    const thesesDir = join(notesDir, "theses");
    const c1 = thesisText({ instrument: "NVDA" });
    env.store.save({ notePath: nvda, content: c1, source: "user" });

    // Renamed outside the app, only the case differs: never read as the managed note.
    renameSync(join(thesesDir, "NVDA.md"), join(thesesDir, "nvda.md"));
    expect(readdirSync(thesesDir)).toEqual(["nvda.md"]);
    expect(listNoteFilesOnDisk(notesDir)).toEqual([]);
    expect(listCaseVariantsOnDisk(notesDir)).toEqual([{ found: "theses/nvda.md", expected: nvda }]);
    expect(physicalLookup(notesDir, nvda)).toEqual({ status: "variant", index: 1, variants: ["nvda.md"] });
    expect(env.store.exists(nvda)).toBe(false);

    // Startup check: put back under the managed name; the content change is an outside edit, not a removal.
    const c2 = thesisText({ instrument: "NVDA", why: "改名的同时也改了内容。" });
    writeFileSync(join(thesesDir, "nvda.md"), c2);
    const store = new NoteStore({ notesDir, ledger: env.ledger, now: env.now });
    const report = store.startupCheck();
    expect(report.caseFixes).toEqual([{ from: "theses/nvda.md", to: nvda }]);
    expect(report.caseConflicts).toEqual([]);
    expect(readdirSync(thesesDir)).toEqual(["NVDA.md"]);
    expect(report.recorded.map((r) => [r.notePath, r.revision, r.source, r.eventKind])).toEqual([
      [nvda, 2, "external_edit", "upsert"],
    ]);

    // Single read: renamed again, the read puts it back and answers exactly like the startup check and search.
    renameSync(join(thesesDir, "NVDA.md"), join(thesesDir, "Nvda.md"));
    const current = store.readCurrent(nvda);
    expect(current).toMatchObject({ content: c2, revision: { revision: 2 } });
    expect(readdirSync(thesesDir)).toEqual(["NVDA.md"]);
    expect(store.history(nvda).map((h) => h.eventKind)).toEqual(["upsert", "upsert"]);
    const found = await call(tools, "notes_search", { query: "改名的同时" });
    expect((found.body.hits as unknown as Array<{ noteUri: string }>).map((h) => h.noteUri)).toEqual([
      "note://theses/NVDA.md@2#L11",
    ]);

    // A case-only rename that cannot be put back (read-only folder): reported, never read as the note, never
    // mistaken for a removal, and a single read refuses instead of answering from the wrong file.
    renameSync(join(thesesDir, "NVDA.md"), join(thesesDir, "nvda.md"));
    cleanups.push(() => chmodSync(thesesDir, 0o700));
    chmodSync(thesesDir, 0o500);
    const stuck = store.startupCheck();
    expect(stuck.caseFixes).toEqual([]);
    expect(stuck.caseConflicts).toEqual([{ found: "theses/nvda.md", expected: nvda }]);
    expect(stuck.recorded).toEqual([]);
    expect(() => store.readCurrent(nvda)).toThrow(expect.objectContaining({ code: "NAME_CONFLICT" }));
    expect(() => store.save({ notePath: nvda, content: c1, source: "user" })).toThrow(
      expect.objectContaining({ code: "NAME_CONFLICT" }),
    );
    expect(store.history(nvda)).toHaveLength(2);
    chmodSync(thesesDir, 0o700);
    expect(store.startupCheck().caseFixes).toEqual([{ from: "theses/nvda.md", to: nvda }]);

    // A folder renamed only by case is put back too.
    renameSync(thesesDir, join(notesDir, "Theses"));
    const folderReport = store.startupCheck();
    expect(folderReport.caseFixes).toEqual([{ from: "Theses", to: "theses" }]);
    expect(folderReport.recorded).toEqual([]);
    expect(readdirSync(notesDir).filter((n) => !n.startsWith("."))).toEqual(["theses"]);

    if (!caseInsensitive) {
      // Both spellings side by side (only possible on a case-sensitive disk): reported, nothing renamed or overwritten.
      writeFileSync(join(thesesDir, "nvda.md"), "另一份文件");
      const conflict = store.startupCheck();
      expect(conflict.caseConflicts).toEqual([{ found: "theses/nvda.md", expected: nvda }]);
      expect(readFileSync(join(thesesDir, "nvda.md"), "utf8")).toBe("另一份文件");
      expect(readFileSync(join(thesesDir, "NVDA.md"), "utf8")).toBe(c2);
    }
  });

  it("records an emptied (0-byte) file as an empty version, never as a deletion, and only a missing file as a removal", async () => {
    const env = await setup();
    const { store, tools, notesDir } = env;
    const nvda = thesisPath("NVDA");
    const file = join(notesDir, "theses", "NVDA.md");
    store.save({ notePath: nvda, content: thesisText({ instrument: "NVDA" }), source: "user" });

    writeFileSync(file, "");
    const emptied = store.startupCheck();
    expect(emptied.recorded.map((r) => [r.revision, r.source, r.eventKind, r.content])).toEqual([
      [2, "external_edit", "upsert", ""],
    ]);
    expect(store.exists(nvda)).toBe(true);
    expect(store.readCurrent(nvda)).toMatchObject({ content: "", revision: { revision: 2, eventKind: "upsert" } });
    const got = await call(tools, "thesis_get", { instrument: "NVDA" });
    expect(got.body).toMatchObject({ found: true, empty: true, revision: 2 });
    expect(String(got.body.message)).not.toMatch(TECH_WORDS);
    expect(store.startupCheck().recorded).toEqual([]);

    rmSync(file);
    const removed = store.startupCheck();
    expect(removed.recorded.map((r) => [r.revision, r.eventKind])).toEqual([[3, "deleted"]]);
    expect((await call(tools, "thesis_get", { instrument: "NVDA" })).body).toMatchObject({ found: false });

    writeFileSync(file, "");
    expect(store.startupCheck().recorded.map((r) => [r.revision, r.eventKind])).toEqual([[4, "upsert"]]);
    expect(store.history(nvda).map((h) => h.eventKind)).toEqual(["upsert", "upsert", "deleted", "upsert"]);
    const dbKinds = env.ledger.db
      .prepare("SELECT revision, event_kind, length(content) AS len FROM note_revision WHERE note_path = ? ORDER BY revision")
      .all(nvda);
    expect(dbKinds).toEqual([
      { revision: 1, event_kind: "upsert", len: thesisText({ instrument: "NVDA" }).length },
      { revision: 2, event_kind: "upsert", len: 0 },
      { revision: 3, event_kind: "deleted", len: 0 },
      { revision: 4, event_kind: "upsert", len: 0 },
    ]);

    // An emptied thesis can be filled again through a confirmed suggestion.
    const approvals = createProposalApprovals({ store, proposals: env.proposals, now: env.now });
    const refill = await call(tools, "note_propose", {
      path: nvda,
      patch: { kind: "create", frontmatter: { status: "holding", since: "2026-12-01" }, body: "## 为什么买\n重新写。\n" },
    });
    expect(refill.body).toMatchObject({ baseRevision: 4, before: "" });
    expect(approvals.confirmProposal(String(refill.body.proposalId)).revision.revision).toBe(5);
  });

  it("keeps two saves within the same millisecond at the real time and makes the second one visible immediately", async () => {
    const dir = tempDir();
    const dbPath = join(dir, "ledger.db");
    const notesDir = join(dir, "notes");
    const ledger = await openLedgerWriter(dbPath);
    const reader = openLedgerReader(dbPath);
    cleanups.push(() => {
      reader.close();
      ledger.close();
    });
    const fixed = "2026-12-01T00:00:00.000Z" as Instant;
    const store = new NoteStore({ notesDir, ledger, now: () => fixed });
    const nvda = thesisPath("NVDA");
    const r1 = store.save({ notePath: nvda, content: thesisText({ instrument: "NVDA", why: "第一次。" }), source: "user" });
    const r2 = store.save({
      notePath: nvda,
      content: thesisText({ instrument: "NVDA", why: "同一毫秒的第二次。" }),
      source: "user",
    });
    expect([r1.revision.recordedAt, r2.revision.recordedAt]).toEqual([fixed, fixed]);
    expect([r1.revision.revision, r2.revision.revision]).toEqual([1, 2]);
    expect(store.revisionAt(nvda, { knownAt: fixed })?.revision).toBe(2);
    const tools = createCognitionMcpTools({
      db: reader,
      search: new NotesSearchIndex({ notesDir, ledgerDb: reader }),
      proposals: new ProposalStore(),
      now: () => fixed,
    });
    expect((await call(tools, "thesis_get", { instrument: "NVDA" }, ctx(fixed))).body).toMatchObject({ revision: 2 });
    const hits = (await call(tools, "notes_search", { query: "同一毫秒" }, ctx(fixed))).body.hits as unknown as Array<{
      noteUri: string;
    }>;
    expect(hits.map((h) => h.noteUri)).toEqual(["note://theses/NVDA.md@2#L11"]);

    // An archive move in the same millisecond: both records share it and the move is visible at once.
    const moved = store.archiveThesis("NVDA");
    expect([moved.archived.recordedAt, moved.removed.recordedAt]).toEqual([fixed, fixed]);
    expect(store.revisionAt(nvda, { knownAt: fixed })?.eventKind).toBe("archived");

    // A clock that steps backwards is rejected before touching disk (even with an outside edit) or appending to the ledger.
    store.save({ notePath: nvda, content: thesisText({ instrument: "NVDA", why: "正常版本。" }), source: "user" });
    const preRows = noteRows(ledger.db);
    const outsideClock = thesisText({ instrument: "NVDA", why: "外部改写但时钟回拨。" });
    writeFileSync(join(notesDir, "theses", "NVDA.md"), outsideClock);
    const behind = new NoteStore({ notesDir, ledger, now: () => "2026-11-30T00:00:00.000Z" as Instant });
    expect(() =>
      behind.save({ notePath: nvda, content: thesisText({ instrument: "NVDA", why: "时钟回拨。" }), source: "user" }),
    ).toThrow(expect.objectContaining({ code: "CLOCK_SKEW" }));
    expect(() => behind.archiveThesis("NVDA")).toThrow(expect.objectContaining({ code: "CLOCK_SKEW" }));
    expect(readFileSync(join(notesDir, "theses", "NVDA.md"), "utf8")).toBe(outsideClock);
    expect(noteRows(ledger.db)).toEqual(preRows);
    const latestInstant = ledger.db.prepare("SELECT MAX(recorded_at) AS m FROM note_revision").get() as { m: string };
    expect(latestInstant.m).toBe(fixed);

    // An advancing (monotonic) clock still succeeds on save & archiveThesis even when an outside edit is reconciled first.
    let tickMs = Date.parse("2026-12-01T12:00:00.000Z");
    const advancingStore = new NoteStore({
      notesDir,
      ledger,
      now: () => {
        tickMs += 1;
        return new Date(tickMs).toISOString() as Instant;
      },
    });
    const afterOutsideSave = advancingStore.save({
      notePath: nvda,
      content: thesisText({ instrument: "NVDA", why: "递增时钟保存。" }),
      source: "user",
    });
    expect(afterOutsideSave.preserved).toHaveLength(1);
    expect(afterOutsideSave.preserved[0]?.source).toBe("external_edit");
    writeFileSync(join(notesDir, "theses", "NVDA.md"), thesisText({ instrument: "NVDA", why: "归档前外部改写。" }));
    const archivedAdvancing = advancingStore.archiveThesis("NVDA");
    expect(archivedAdvancing.archived.recordedAt).toBe(archivedAdvancing.removed.recordedAt);
    expect(archivedAdvancing.archived.content).toContain("归档前外部改写。");

    // Re-archiving identical content on a later day writes a new pair of revisions in one transaction with the new instant.
    const nextDay = "2026-12-02T00:00:00.000Z" as Instant;
    const dayTwoStore = new NoteStore({ notesDir, ledger, now: () => nextDay });
    dayTwoStore.save({ notePath: nvda, content: thesisText({ instrument: "NVDA", why: "同一毫秒的第二次。" }), source: "user" });
    const reMoved = dayTwoStore.archiveThesis("NVDA");
    expect(reMoved.archived.revision).toBe(archivedAdvancing.archived.revision + 1);
    expect([reMoved.archived.recordedAt, reMoved.removed.recordedAt]).toEqual([nextDay, nextDay]);

    // WAL-mode search index: read-only search refuses to touch it and creates zero -wal/-shm sidecars;
    // simple case-folding matches FTS5 trigram on Greek final sigma (αοσ vs ΑΟΣ).
    dayTwoStore.save({
      notePath: thesisPath("GRK"),
      content: thesisText({ instrument: "GRK", why: "样本 αοσ 校验。" }),
      source: "user",
    });
    const idxFile = join(notesDir, ".index", "notes-search.sqlite");
    const ftsHit = new NotesSearchIndex({ notesDir, ledgerDb: reader }).search("ΑΟΣ");
    expect(ftsHit.mode).toBe("index");
    expect(ftsHit.hits.map((h) => h.instrument)).toEqual(["GRK"]);
    const walDb = new DatabaseSync(idxFile);
    walDb.exec("PRAGMA journal_mode = WAL;");
    walDb.close();
    rmSync(`${idxFile}-wal`, { force: true });
    rmSync(`${idxFile}-shm`, { force: true });
    const scanHit = new NotesSearchIndex({ notesDir, ledgerDb: reader }).search("ΑΟΣ");
    expect(scanHit.mode).toBe("scan");
    expect(scanHit.fallback).toBe("index_unavailable");
    expect(scanHit.hits.map((h) => h.instrument)).toEqual(["GRK"]);
    expect(existsSync(`${idxFile}-wal`)).toBe(false);
    expect(existsSync(`${idxFile}-shm`)).toBe(false);

    // Proposal expires at the exact expiresAt millisecond; non-ASCII Kelvin sign path is rejected identically to SQL.
    expect(() => normalizeNotePath("journal/\u212a.md")).toThrow(CognitionError);
    let exactMs = Date.parse("2026-12-03T00:00:00.000Z");
    const exactClock = () => new Date(exactMs).toISOString() as Instant;
    const exactProposals = new ProposalStore();
    const exactTools = createCognitionMcpTools({
      db: reader,
      search: new NotesSearchIndex({ notesDir, ledgerDb: reader }),
      proposals: exactProposals,
      now: exactClock,
      proposalTtlMs: 60_000,
    });
    const exactApprovals = createProposalApprovals({ store: dayTwoStore, proposals: exactProposals, now: exactClock });
    const exp = await call(exactTools, "note_propose", {
      path: thesisPath("GRK"),
      patch: { kind: "frontmatter", set: { review_by: "2027-06-01" } },
    });
    expect(exp.isError).toBe(false);
    exactMs += 60_000;
    expect(() => exactApprovals.confirmProposal(String(exp.body.proposalId))).toThrow(
      expect.objectContaining({ code: "PROPOSAL_EXPIRED" }),
    );
  });

  it("parses inline lists with '#' inside quotes, explains format problems in plain language, and refuses to write an unreadable header", () => {
    const header = (falsifiersLine: string, extra: string[] = []) =>
      [
        "---",
        "instrument: NVDA",
        "status: holding",
        "since: 2026-03-02",
        "review_by: null",
        falsifiersLine,
        ...extra,
        "---",
        "## 为什么买",
        "x",
        "",
      ].join("\n");
    const ok = parseThesis(header('falsifiers: ["第 #1 条：营收下滑", "PEG > 2 # 不是注释"]  # 这才是注释'));
    expect(ok.ok && ok.value.frontmatter.falsifiers).toEqual(["第 #1 条：营收下滑", "PEG > 2 # 不是注释"]);
    const listed = parseThesis(header("falsifiers:", ['  - "A # 1"  # 注释', "  - 'B ''#'' 2'"]));
    expect(listed.ok && listed.value.frontmatter.falsifiers).toEqual(["A # 1", "B '#' 2"]);

    const FIELD_WORDS = /instrument|review_by|falsifiers|\bsince\b|\bstatus\b/;
    const broken = [
      "instrument: NVDA\n",
      header('falsifiers: ["没有结束的引号]'),
      header("falsifiers: [1, 2]"),
      header("falsifiers: []").replace("status: holding", "status: sold"),
      header("falsifiers: []").replace("since: 2026-03-02", "since: 2026-02-30"),
      header("falsifiers: []").replace("review_by: null", "review_by: someday"),
      header("falsifiers: []", ["status: watching"]),
      header("falsifiers: []", ["  stray indented line"]),
      header("falsifiers: []").replace("instrument: NVDA\n", ""),
      "---\ninstrument: NVDA\n",
    ];
    for (const text of broken) {
      const res = parseThesis(text);
      expect(res.ok, text).toBe(false);
      if (!res.ok) {
        expect(res.error.message, text).not.toMatch(TECH_WORDS);
        expect(res.error.message, text).not.toMatch(FIELD_WORDS);
      }
    }

    const fm: ThesisFrontmatter = {
      instrument: "NVDA",
      status: "holding",
      since: "2026-03-02",
      reviewBy: null,
      falsifiers: ["正常的一条"],
    };
    for (const [key, bad] of [
      ["falsifiers", { ...fm, falsifiers: ["两行\nstatus: exited"] }],
      ["falsifiers", { ...fm, falsifiers: ["  "] }],
      ["status", { ...fm, status: "sold" as unknown as "holding" }],
      ["since", { ...fm, since: "2026-13-01" }],
      ["instrument", { ...fm, instrument: "NV DA\nstatus: exited" }],
    ] as const) {
      expect(() => serializeField(key, bad), key).toThrow(CognitionError);
      try {
        serializeField(key, bad);
      } catch (error) {
        expect((error as Error).message).not.toMatch(TECH_WORDS);
        expect((error as Error).message).not.toMatch(FIELD_WORDS);
      }
    }
    expect(() => serializeThesis(fm, "正文\n---\nstatus: exited\n")).toThrow(CognitionError);
    expect(parseThesis(serializeThesis(fm, "## 为什么买\n正文\n")).ok).toBe(true);
  });
});
