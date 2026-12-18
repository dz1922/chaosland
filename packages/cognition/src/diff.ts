import { splitLines } from "./thesis.js";

export type DiffLine =
  | { readonly op: "equal"; readonly oldLine: number; readonly newLine: number; readonly text: string }
  | { readonly op: "remove"; readonly oldLine: number; readonly text: string }
  | { readonly op: "add"; readonly newLine: number; readonly text: string };

export type LineDiffSummary = { readonly added: number; readonly removed: number; readonly unchanged: number };

/** Above this many LCS cells we fall back to a coarse (prefix/suffix + replace) diff to bound memory. */
const MAX_LCS_CELLS = 4_000_000;

/**
 * Line-by-line diff between two texts (Longest Common Subsequence). Line numbers are 1-based and refer
 * to the old/new text respectively, so each line can be cited back to its revision.
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1;
  }

  const out: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) out.push({ op: "equal", oldLine: i + 1, newLine: i + 1, text: a[i] ?? "" });

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const n = aMid.length;
  const m = bMid.length;

  if (n > 0 && m > 0 && (n + 1) * (m + 1) <= MAX_LCS_CELLS) {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        table[i * width + j] =
          aMid[i] === bMid[j]
            ? (table[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (aMid[i] === bMid[j]) {
        out.push({ op: "equal", oldLine: prefix + i + 1, newLine: prefix + j + 1, text: aMid[i] ?? "" });
        i += 1;
        j += 1;
      } else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
        out.push({ op: "remove", oldLine: prefix + i + 1, text: aMid[i] ?? "" });
        i += 1;
      } else {
        out.push({ op: "add", newLine: prefix + j + 1, text: bMid[j] ?? "" });
        j += 1;
      }
    }
    for (; i < n; i += 1) out.push({ op: "remove", oldLine: prefix + i + 1, text: aMid[i] ?? "" });
    for (; j < m; j += 1) out.push({ op: "add", newLine: prefix + j + 1, text: bMid[j] ?? "" });
  } else {
    for (let i = 0; i < n; i += 1) out.push({ op: "remove", oldLine: prefix + i + 1, text: aMid[i] ?? "" });
    for (let j = 0; j < m; j += 1) out.push({ op: "add", newLine: prefix + j + 1, text: bMid[j] ?? "" });
  }

  for (let k = 0; k < suffix; k += 1) {
    const oldIdx = a.length - suffix + k;
    const newIdx = b.length - suffix + k;
    out.push({ op: "equal", oldLine: oldIdx + 1, newLine: newIdx + 1, text: a[oldIdx] ?? "" });
  }
  return out;
}

export function summarizeDiff(diff: readonly DiffLine[]): LineDiffSummary {
  let added = 0;
  let removed = 0;
  let unchanged = 0;
  for (const line of diff) {
    if (line.op === "add") added += 1;
    else if (line.op === "remove") removed += 1;
    else unchanged += 1;
  }
  return { added, removed, unchanged };
}
