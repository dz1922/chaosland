# Interrogate: lead verification (rerun of each command)

## sonnet
- S1 REPLACE via secondary UNIQUE erases failed capture: RERUN OK, reproduced. KEEP.
- S2 KNOWN_AT pinned per session hides capture confirmed mid-chat: RERUN OK. KEEP.
- S3 catch-up capture at 09:30 invisible in D view (cutoff D 07:00), no gap: RERUN OK. KEEP.
- S4 display-currency FX effect missing from Change: RERUN OK. KEEP.
- S5 per-row rounding != rounded total (157/200): RERUN OK. KEEP.
- S6 Claude subscription auth vs Anthropic policy: lead refetched https://code.claude.com/docs/en/legal-and-compliance.
  Verbatim confirms: developers using Agent SDK "should use API key authentication"; no offering Claude.ai login or routing
  plan credentials "on behalf of their users"; must not collect/store/intermediate Claude.ai credentials.
  Permitted: "an end user signing in to the unmodified Claude Code binary with their own Claude subscription", and a product
  that runs Claude Code must not "remove, disable, or restrict any authentication method built into it".
  => our spike's --hide-claude-auth would itself be non-compliant in the subscription path. KEEP (product/legal risk).
- S7 SnapTrade syncs once/day at varying times; capture lacks source data time: doc quote only, not run with real key. KEEP as doc-backed.

## opus (all rerun by lead)
- O1 today's 07:00 capture (as_of 07:00:0x) excluded from D view (cutoff D 07:00:00): reproduced. MERGE with S3 (root: cutoff compares fetch time to slot time).
- O2 purge leaves 257 rows in free pages under node:sqlite (secure_delete=0) and all rows in backups: reproduced (python build has secure_delete on; backup hits 200 reproduced in clean dir). KEEP.
- O3 = S1 (REPLACE via secondary UNIQUE). recursive_triggers=ON blocks it: reproduced. MERGE.
- O4 = S2 (KNOWN_AT hides mid-chat import). MERGE.
- O5 RunAsNode fuse off -> MCP stub can't run as node: reproduced on a copy with @electron/fuses (GUI init error). KEEP.
- O6 Lynch derived metrics rejected by literal citation rule: reproduced (5 of 9 rejected; model PEG 0.53 vs correct 0.52). KEEP.
- O7 valuation source switch (reported->quoted) labelled as price change: reproduced. KEEP.
- O8 07:00 local not after-US-close/before-Asia-open outside Asia: reproduced table. KEEP.
- O9 diagram vs N1 contradiction (update check + code-table download): grep confirmed. KEEP (doc fix).

## fable (rerun by lead)
- FA1 split on manual account silent -90%; adjusted backfill x10 error: reproduced. KEEP -> 04 §8 O.
- FA2 multi-screen import overwrites: reproduced. KEEP -> P.
- FA3 isomorphic-git non-atomic, kill test: reproduced 7/60 broken. KEEP -> Q (switch to SQLite revisions).
- FA4 utilityProcess has no stdin: reproduced on Electron 45.7.0. KEEP -> R (bundle signed Node).
- FA5 session known_at stale across days: reproduced. KEEP -> B revised (per-turn known_at).
- FA6 validator token scope; spike 2a transcripts fail on date '16' (3/6): reproduced. KEEP -> T; spike 2a table corrected.
- Fable independently reproduced 7 items already in §8 (A,B,C,E,G,H,L).
Totals: sonnet 7, opus 9, fable 6 new + 7 confirmations. Unique root causes after merge: 19. Dropped: 0.
