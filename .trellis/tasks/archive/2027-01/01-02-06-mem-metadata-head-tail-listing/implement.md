# Implementation Plan — `06-mem-metadata-head-tail-listing`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Pull upstream contracts via `trellis channel thread perf-elevation-board contracts-mem --raw`.
2. Capture full JSON snapshot of `listMemSessions({ limit: 100000 })` and `listMemProjects()` across all local sessions as parity oracle.
3. Update `antigravity.ts`, `pi.ts`, `claude.ts`, `codex.ts`, `grok.ts`, and `projects.ts` to use `readJsonlTail`, `readJsonlFiltered`, and projected `SqliteScanOptions`.
4. Diff output field-for-field against baseline snapshot across all 664 sessions (must have 0 mismatches).
5. Run `pnpm --filter @mindfoldhq/trellis-core test test/mem/adapters-antigravity.test.ts test/mem/adapters.test.ts test/mem/cross-day.test.ts && pnpm --filter @mindfoldhq/trellis-core lint && pnpm --filter @mindfoldhq/trellis-core typecheck`.
6. Measure `listMemSessions` and `trellis mem projects` wall clock + V8 CPU profile, run `trellis-check` Headless audit, and post results to `perf-elevation-board`.
