// Child process for the V13 SIGKILL drill. It keeps saving theses through the real NoteStore and is killed
// either at a random moment by the parent, or by itself at an exact save step (`crashStep` on save `crashOnSave`).
// With `mode: "archive"` it saves one thesis and then archives it, killing itself at archive step `crashArchiveStep`.
import { register } from "node:module";

register(new URL("./ts-source-hooks.mjs", import.meta.url));

const config = JSON.parse(process.argv[2] ?? "{}");
const { openLedgerWriter } = await import(new URL("../../../ledger/src/index.ts", import.meta.url).href);
const { NoteStore } = await import(new URL("../../src/index.ts", import.meta.url).href);

const ledger = await openLedgerWriter(config.dbPath);

if (config.mode === "archive") {
  const archiver = new NoteStore({
    notesDir: config.notesDir,
    ledger,
    onArchiveStep: (step) => {
      if (step === config.crashArchiveStep) process.kill(process.pid, "SIGKILL");
    },
  });
  const content = [
    "---",
    `instrument: ${config.instrument}`,
    "status: holding",
    "since: 2026-01-02",
    "review_by: 2027-01-02",
    "falsifiers:",
    `  - "${config.instrument} 的证伪条件"`,
    "---",
    "## 为什么买",
    `${config.instrument} 归档演练。`,
    "",
  ].join("\n");
  archiver.save({ notePath: `theses/${config.instrument}.md`, content, source: "user" });
  process.stdout.write("SAVED\n");
  archiver.archiveThesis(config.instrument);
  ledger.close();
  process.stdout.write("ARCHIVED\n");
  process.exit(0);
}

let saveCount = 0;
const store = new NoteStore({
  notesDir: config.notesDir,
  ledger,
  onSaveStep: (step) => {
    if (config.crashStep && step === config.crashStep && saveCount === config.crashOnSave) {
      process.kill(process.pid, "SIGKILL");
    }
  },
});

const padding = "这是一段用于拉长写盘时间的填充文字。".repeat(config.paddingRepeat ?? 200);
const total = config.saves ?? 1_000_000;
for (let i = 0; i < total; i += 1) {
  const instrument = config.instruments[i % config.instruments.length];
  saveCount = i + 1;
  const content = [
    "---",
    `instrument: ${instrument}`,
    "status: holding",
    "since: 2026-01-02",
    "review_by: 2027-01-02",
    "falsifiers:",
    `  - "第 ${config.round} 轮第 ${i} 次保存的证伪条件"`,
    "---",
    "## 为什么买",
    `第 ${config.round} 轮第 ${i} 次保存。`,
    padding,
    "",
  ].join("\n");
  const result = store.save({
    notePath: `theses/${instrument}.md`,
    content,
    source: "user",
    summary: `round ${config.round} save ${i}`,
  });
  process.stdout.write(`SAVED ${instrument} ${result.revision.revision}\n`);
}
ledger.close();
process.stdout.write("DONE\n");
