# Implementation Plan — `07-mem-simd-prefilter-and-parallel-search`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Pull upstream contracts via `trellis channel thread perf-elevation-board contracts-mem --raw`.
2. Snapshot baseline `searchMemSessions` outputs across 5 representative queries (incl. `"trellis channel"`, CJK, escaped quotes, uppercase) and timing (`2747.70 ms`).
3. Optimize `search.ts` (`O(H)` excerpt scoring, zero extra `dialogue` filter array).
4. Add escape-safe prefilter gate in `sessions.ts` (handling `antigravity` `transcript_full.jsonl` and `includeChildren` cross-file token unions cleanly).
5. Push `SqliteScanOptions` / `scanIndexPrefix` into `opencode.ts`, `zcode.ts`, and `devin.ts`.
6. Verify 0 mismatches vs baseline snapshot and `< 140 ms` latency for `"trellis channel"`; run `pnpm --filter @mindfoldhq/trellis-core test test/mem/api.test.ts test/mem/adapters-devin.test.ts && pnpm --filter @mindfoldhq/trellis-core lint && pnpm --filter @mindfoldhq/trellis-core typecheck`.
7. Publish results to `perf-elevation-board` (`contracts-mem`, `benchmarks-ledger`).
