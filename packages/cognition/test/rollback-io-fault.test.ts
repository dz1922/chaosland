import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Instant } from "@chaosland/kernel";
import { openLedgerWriter } from "@chaosland/ledger";
import { afterEach, describe, expect, it, vi } from "vitest";

const fault = vi.hoisted(() => ({
  failBakRead: false,
  failBakRename: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync(
      path: Parameters<typeof actual.openSync>[0],
      flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2],
    ) {
      if (fault.failBakRead && typeof path === "string" && path.endsWith(".bak")) {
        throw Object.assign(new Error("EIO: i/o error, open"), { code: "EIO" });
      }
      return mode === undefined ? actual.openSync(path, flags) : actual.openSync(path, flags, mode);
    },
    renameSync(oldPath: Parameters<typeof actual.renameSync>[0], newPath: Parameters<typeof actual.renameSync>[1]) {
      if (fault.failBakRename && typeof oldPath === "string" && oldPath.endsWith(".bak")) {
        throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
      }
      return actual.renameSync(oldPath, newPath);
    },
  };
});

import { NoteStore } from "../src/store.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  fault.failBakRead = false;
  fault.failBakRename = false;
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("NoteStore double-fault rollback recovery", () => {
  it("preserves the original hardlink and restores it on startupCheck when both hash read and rollback rename fail", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chaosland-p6a-io-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "ledger.db");
    const notesDir = join(dir, "notes");
    const ledger = await openLedgerWriter(dbPath);
    cleanups.push(() => ledger.close());

    const now = () => "2026-12-01T00:00:00.000Z" as Instant;
    const store = new NoteStore({ notesDir, ledger, now });
    const notePath = "theses/NVDA.md";
    const original = "---\nstatus: holding\nsince: 2026-12-01\n---\n\n## 为什么买\n原版持仓逻辑。\n";
    const proposal = "---\nstatus: watching\nsince: 2026-12-01\n---\n\n## 为什么买\n提案新内容。\n";
    const saved = store.save({ notePath, content: original, source: "user" });

    // Inject EIO on reading the preserved .bak hardlink AND EIO on the rollback rename.
    fault.failBakRead = true;
    fault.failBakRename = true;
    expect(() =>
      store.save({
        notePath,
        content: proposal,
        source: "proposal_accepted",
        expectedBaseRevision: saved.revision.revision,
        expectedBaseSha256: saved.revision.contentSha256,
      }),
    ).toThrow(/EIO/);

    // Original hardlink MUST NOT have been unlinked by finally, and the ledger has no proposal_accepted row.
    const thesesDir = join(notesDir, "theses");
    const baks = readdirSync(thesesDir).filter((n) => n.endsWith(".bak"));
    expect(baks).toHaveLength(1);
    fault.failBakRead = false;
    fault.failBakRename = false;
    expect(readFileSync(join(thesesDir, baks[0] ?? ""), "utf8")).toBe(original);
    expect(store.latest(notePath)?.revision).toBe(1);

    // Once I/O recovers, startupCheck() atomically restores the original inode over the unverified proposal.
    const report = store.startupCheck();
    expect(report.recorded).toEqual([]);
    expect(readFileSync(join(thesesDir, "NVDA.md"), "utf8")).toBe(original);
    expect(readdirSync(thesesDir).filter((n) => n.endsWith(".bak"))).toEqual([]);
    expect(store.latest(notePath)).toMatchObject({ revision: 1, source: "user", content: original });

    // And if an outside edit already replaced the target before recovery, startupCheck() keeps the outside edit.
    const p2 = store.save({ notePath, content: original, source: "user" });
    expect(p2.unchanged).toBe(true);
    fault.failBakRead = true;
    fault.failBakRename = true;
    expect(() =>
      store.save({
        notePath,
        content: proposal,
        source: "proposal_accepted",
        expectedBaseRevision: 1,
        expectedBaseSha256: saved.revision.contentSha256,
      }),
    ).toThrow(/EIO/);
    fault.failBakRead = false;
    fault.failBakRename = false;
    const userManual = "---\nstatus: holding\nsince: 2026-12-01\n---\n\n## 为什么买\n用户手动改写的新内容。\n";
    writeFileSync(join(thesesDir, "NVDA.md"), userManual);
    const rep2 = store.startupCheck();
    expect(readFileSync(join(thesesDir, "NVDA.md"), "utf8")).toBe(userManual);
    expect(rep2.recorded.map((r) => [r.source, r.content])).toEqual([["external_edit", userManual]]);
  });
});
