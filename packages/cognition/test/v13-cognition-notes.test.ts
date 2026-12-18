import { type ChildProcess, spawn } from "node:child_process";
import {
  type Dirent,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { type Instant, parseInstant } from "@chaosland/kernel";
import { type OpenedLedgerWriter, openLedgerReader, openLedgerWriter, sha256Hex } from "@chaosland/ledger";
import type { McpToolCallContext, McpToolCallResult, McpToolDefinition } from "@chaosland/mcp";
import { afterEach, describe, expect, it } from "vitest";
import {
  COGNITION_TOOL_NAMES,
  CognitionError,
  createCognitionMcpTools,
  createProposalApprovals,
  listDueReviews,
  NoteStore,
  NotesSearchIndex,
  normalizeNotePath,
  noteUri,
  ProposalStore,
  parseNoteUri,
  parseThesis,
  resolveNoteFile,
  type SaveStep,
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
    const approvals = createProposalApprovals({ store, proposals: env.proposals });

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
    expect(restarted.latest("theses/TSLA.md")?.content).toBe(""); // removal recorded, earlier text kept in history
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

    // Delete the index file → rebuilt transparently from the notes; corrupt it → also rebuilt.
    search.close();
    rmSync(join(notesDir, ".index"), { recursive: true, force: true });
    expect(search.search("数据中心营收").hits.map((h) => h.noteUri)).toEqual(["note://theses/NVDA.md@1#L7"]);
    search.close();
    writeFileSync(join(notesDir, ".index", "notes-search.sqlite"), "garbage, not a database");
    expect(search.search("revenue").hits).toHaveLength(2);
    expect(search.rebuild()).toBe(3);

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
    expect(store.history("theses/HHH.md").map((h) => h.contentSha256 === sha256Hex(""))).toEqual([false, true]);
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
});
