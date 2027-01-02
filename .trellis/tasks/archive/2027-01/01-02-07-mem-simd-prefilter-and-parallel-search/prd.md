# Child 07: Mem Search — Escape-Safe Byte Prefilter, Lazy SQLite & O(H) Excerpt Ranking

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `01-mem-byte-scanner-and-tag-stripper`, `02-sqlite-btree-seek-and-lazy-columns`
- **Owned Files / Boundary**: `packages/core/src/mem/search.ts`, `packages/core/src/mem/sessions.ts`, `packages/core/src/mem/adapters/opencode.ts`, `packages/core/src/mem/adapters/zcode.ts`, `packages/core/src/mem/adapters/devin.ts`, `packages/core/test/mem/api.test.ts`, `packages/core/test/mem/adapters-devin.test.ts`
- **Interfaces — Produces**:
  - Preserves public `searchMemSessions` / `extractMemDialogue` / `searchInDialogue` contracts with zero false negatives and `< 140 ms` corpus search.
- **Interfaces — Consumes**:
  - Contract **C-01** from `01-mem-byte-scanner-and-tag-stripper` (`packages/core/src/mem/internal/jsonl.ts`):
    - `export function fileMayContainAllTokens(file: string, asciiOrUtf8TokensLower: readonly string[]): boolean`
    - `export function readJsonlFiltered<T>(file: string, lineBytePredicate: (lineBuf: Uint8Array) => boolean, onLine: (obj: T) => unknown): void`
  - Contract **C-02** from `02-sqlite-btree-seek-and-lazy-columns` (`packages/core/src/mem/internal/sqlite-readonly.ts`):
    - `export interface SqliteScanOptions { readonly columns?: readonly string[]; readonly predicate?: (row: SqliteRow) => boolean; readonly limit?: number }`
    - `SqliteReadOnly.scanTable(tableName: string, predicateOrOptions?: ((row: SqliteRow) => boolean) | SqliteScanOptions): SqliteRow[]`
    - `SqliteReadOnly.seekRowid(tableName: string, rowid: number, columns?: readonly string[]): SqliteRow | undefined`
    - `SqliteReadOnly.scanIndexPrefix(tableName: string, indexedColumns: readonly string[], keyPrefix: readonly (string | number | null)[], columns?: readonly string[]): SqliteRow[] | null`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis-core test test/mem/api.test.ts test/mem/adapters-devin.test.ts && pnpm --filter @mindfoldhq/trellis-core typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 07-mem-simd-prefilter-and-parallel-search`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-mem --raw`
- **Publish on completion**: post 664-session zero-miss equivalence diff & before/after `searchMemSessions` timings to `contracts-mem` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (204.8 GB/s DRAM bandwidth; ~10–30 ms theoretical raw byte scan over ~150 MB of session logs).
- **Baseline (`E-07`)**: `searchMemSessions({ keyword: "trellis channel" })` = `2747.70 ms` (64 matches over 664 sessions).
- **Target**: `< 140 ms` (>19x speedup) with **100% identical** `matches`, `totalMatches`, `score`, and `excerpts`.

## Requirements

1. Gate JSONL search candidates in `sessions.ts` using `fileMayContainAllTokens(filePath, tokens)` before invoking adapter full dialogue extraction (skip for `includeChildren` parents only per-file — never skip a parent if a child file may match!).
2. Push `SqliteScanOptions` column projection and `scanIndexPrefix` (with seamless fallback when `null`) into `opencode.ts`, `zcode.ts`, and `devin.ts` so non-matching rows never trigger overflow page chain decoding.
3. Optimize `searchInDialogue` (`search.ts:55-145`): hoist token lowercasing, skip `turns.filter(...)` temporary array allocation, and compute excerpt `coverage` from already-collected `hitPositions` (two-pointer / binary range check `O(H)`) instead of calling `tokens.filter((tk) => slice.includes(tk))` repeatedly inside the candidate loop.
4. Preserve multi-token AND scoring `(3 * userCount + asstCount) / totalTurns` and marker exclusion verbatim.

## Acceptance Criteria

- Corpus-wide equivalence diff across all 664 local sessions confirms **0 mismatches** in `matches`, `totalMatches`, `score`, and `excerpts` versus un-prefiltered baseline (test at least 5 diverse queries including multi-token, uppercase, Unicode CJK, and JSON-escaped tokens).
- `searchMemSessions("trellis channel")` executes in `< 140 ms`.
- All `api.test.ts` and `adapters-devin.test.ts` tests pass.

## Out of Scope

- Modifying `jsonl.ts` / `sqlite-readonly.ts` (owned by `01`, `02`) or listing paths in `antigravity`/`pi`/`claude`/`codex`/`grok` (owned by `06`).
- Persistent search indexes or caching daemons.
