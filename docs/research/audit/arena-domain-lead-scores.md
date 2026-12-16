# Lead scores before reading the cross-judge (1-5)

| criterion | c1 | c2 | c3 |
|---|---|---|---|
| invariants | 5 (AliasBinding.by has no AI arm; unpriced arm; ReviewedDraft) | 4 (manual lines typed resolved; API lines may be unresolved; restatement revisions add surface) | 4 (failed has no lines; provisional instrument placeholder; mvUsd frozen at commit bakes a wrong FX/price into an immutable row) |
| coverage C2-C10 | 5 (manual account repriced daily without inventing a qty observation) | 5 (carried marks with fresh quotes) | 4 (open q1: manual accounts get no daily revaluation, so C5 totals go stale) |
| ownership/simplicity | 5 (3 fact kinds, all views derived) | 3 (runs, marks, mark revisions, restatement) | 4 (change_cache, capture_fx, redirect) |
| performance | 5 (measured p95 2.4 ms, in-memory) | 4 (inferred two lookups) | 4 (NOT EXISTS per account, inferred) |
| extension model | 4 | 4 (two target kinds) | 5 (Extension x Trigger = Routine, native actions through the same Run path) |
| security/privacy | 4 | 5 (query_only, lineage, Figure validator with toolCallId) | 5 (Untrusted<T>, KNOWN_AT pinned per MCP session) |

Base pick: c1. Caveat: c1 saw the rubric row in decisions.tsv.
Grafts: c2 Ref URI + Figure validator + lineage tool + query_only + richer DraftEdit ops + account.hidden; c3 Untrusted<T> + KNOWN_AT per MCP session + partial capture status + persisted waived checks + instrument_redirect; spike 2b Cell(legible, origin) + validation rules + guarded patch.
Topology: single writer host (c1, c2); reject c3's window-also-ticks.
