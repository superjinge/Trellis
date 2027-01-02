# Child 06: Mem Listing — O(1) Head+Tail Metadata Extraction Across Session Adapters

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `01-mem-byte-scanner-and-tag-stripper`, `02-sqlite-btree-seek-and-lazy-columns`
- **Owned Files / Boundary**: `packages/core/src/mem/adapters/antigravity.ts`, `packages/core/src/mem/adapters/pi.ts`, `packages/core/src/mem/adapters/claude.ts`, `packages/core/src/mem/adapters/codex.ts`, `packages/core/src/mem/adapters/grok.ts`, `packages/core/src/mem/projects.ts`, `packages/core/test/mem/adapters-antigravity.test.ts`, `packages/core/test/mem/adapters.test.ts`, `packages/core/test/mem/cross-day.test.ts`
- **Interfaces — Produces**:
  - Preserves public `listMemSessions` / `listMemProjects` metadata contracts (`id`, `title`, `cwd`, `created`, `updated`, `filePath`) with `O(1)` bounded head+tail I/O per session file.
- **Interfaces — Consumes**:
  - Contract **C-01** from `01-mem-byte-scanner-and-tag-stripper` (`packages/core/src/mem/internal/jsonl.ts`):
    - `export function readJsonlTail<T>(file: string, onLineFromEnd: (obj: T) => unknown, maxScanBytes?: number): void`
    - `export function readJsonlFiltered<T>(file: string, lineBytePredicate: (lineBuf: Uint8Array) => boolean, onLine: (obj: T) => unknown): void`
  - Contract **C-02** from `02-sqlite-btree-seek-and-lazy-columns` (`packages/core/src/mem/internal/sqlite-readonly.ts`):
    - `export interface SqliteScanOptions { readonly columns?: readonly string[]; readonly predicate?: (row: SqliteRow) => boolean; readonly limit?: number }`
    - `SqliteReadOnly.scanTable(tableName: string, predicateOrOptions?: ((row: SqliteRow) => boolean) | SqliteScanOptions): SqliteRow[]`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis-core test test/mem/adapters-antigravity.test.ts test/mem/adapters.test.ts test/mem/cross-day.test.ts && pnpm --filter @mindfoldhq/trellis-core typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 06-mem-metadata-head-tail-listing`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-mem --raw`
- **Publish on completion**: post 664-session parity diff & before/after `listMemSessions` / `trellis mem projects` benchmark to `contracts-mem` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (~20 µs 4KB `pread`, ~13 ms physics I/O floor for 664 head+tail 32KB `pread`s).
- **Baseline (`E-06`)**: `list pi` (219 sessions) = `453.67 ms`; `list antigravity` (445 sessions) = `475.66 ms`; `trellis mem projects` CLI = `1672.11 ms` (77% CPU in full-file EOF `readJsonl`).
- **Target**: `listMemSessions` across all 664 local sessions `< 35 ms` (>25x); `trellis mem projects` CLI `< 110 ms` (incl. 42 ms Node boot).

## Requirements

1. **`antigravity.ts`**: Project only needed catalog columns via `SqliteScanOptions` (`conversation_id`, `workspace_uris`, `parent_conversation_id`, `nesting_depth`, `title`); recover `created`, `firstUserText`, and fallback `cwd` from head scan (stopping immediately once found); recover `updated` from `readJsonlTail` (first `USER_INPUT`/`PLANNER_RESPONSE` timestamp from EOF); eliminate full-file EOF scanning in `antigravityListSessions`.
2. **`pi.ts`**: Read `header` via `readJsonlFirst`; recover `fallbackTitle` + `hasDialogue` from head scan (stopping once both are found) and `lastActivityMs` from `readJsonlTail` (plus bounded tail scan for `session_info` rename when needed; fall back cleanly only if `session_info` cannot be confirmed in tail).
3. **`claude.ts`, `codex.ts`, `grok.ts`**: Reuse `readJsonlTail` / byte-filtered head scan wherever listing checks timestamps or dialogue presence, removing redundant `readJsonlFirst` double-opens (`claude.ts:127`).
4. **`projects.ts`**: Pre-check `s.cwd` and accumulate without extra temporary arrays/string sorts (compare ISO timestamps cleanly).
5. Preserve **stateless** design (zero cache files, zero indexes on disk).

## Acceptance Criteria

- Field-for-field parity diff across all 664 local sessions (`id`, `cwd`, `created`, `updated`, `title`, `sessions`, `by_platform`) matches baseline with zero regressions.
- `listMemSessions` `< 35 ms` and `trellis mem projects` `< 110 ms` on Apple M1 Pro.
- All adapter unit tests and cross-day tests pass.

## Out of Scope

- Modifying `search.ts` / `sessions.ts` (owned by `07`).
- Modifying `jsonl.ts` / `sqlite-readonly.ts` (owned by `01`, `02`).
