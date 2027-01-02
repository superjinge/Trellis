# Implementation Plan — `14-mem-filtered-extract-and-simd-prefilter`

Authoritative contract lives in [prd.md](./prd.md) and architecture in [design.md](./design.md).

## Steps

1. Pull upstream `contracts-mem` thread via `trellis channel thread perf-elevation-board contracts-mem --raw --cwd /Users/superjinge/Documents/doc/Github/Trellis`.
2. Capture a clean Frontier 1 baseline snapshot of all 669 local sessions (`extractDialogue` hashes/turns + `searchMemSessions` results & timings for 6 queries: `"trellis channel"`, `"sqlite"`, `"worktree"`, `"UnicodeEncodeError"`, `"compaction"`, `"antigravity"`, plus `fileMayContainAllTokens` standalone timing) to `/tmp/mem-baseline-14.json`.
3. Update `packages/core/src/mem/internal/jsonl.ts`:
   - 2-byte `pairVariants` + `lowerBuf` fast-path in `chunkMatchesByteToken`.
   - Re-entrancy-safe `SHARED_SCAN_BUF`.
   - Export `filesMayContainAllTokens`.
4. Update `packages/core/src/mem/sessions.ts` to route `sessionMayContainAllTokens` and `familyMayContainAllTokens` through `filesMayContainAllTokens`.
5. Update `pi.ts` (`isMaybeUserOrAssistantMessage` guard + `piActivePath` noop stub fast-path), `antigravity.ts`, `claude.ts`, `codex.ts`, and `grok.ts` to skip non-dialogue `JSON.parse` via `readJsonlFiltered` (with `\u` and non-canonical bailouts).
6. Add edge-case unit tests in `helpers.test.ts`, `api.test.ts`, `adapters-antigravity.test.ts`, and `adapters.test.ts`.
7. Build `@mindfoldhq/trellis-core`, run `pnpm --filter @mindfoldhq/trellis-core test test/mem/`, `pnpm lint`, `pnpm typecheck`, AND run the full 669-session differential parity check against the baseline snapshot (must report **0 mismatches**!). Remove `/tmp/mem-baseline-14.json` when done.
8. Commit ONLY owned files on the task branch (never stage `.trellis/tasks/`), and post verified parity proof + benchmark table to `contracts-mem`, `benchmarks-ledger`, and `perf-elevation-bus`.
