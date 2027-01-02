# Child 02: SQLite Reader — O(log N) B-Tree Seek & Lazy Column Projection

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Foundation`
- **Blocked by**: `none`
- **Owned Files / Boundary**: `packages/core/src/mem/internal/sqlite-readonly.ts`, `packages/core/src/mem/internal/sqlite-adapter.ts`, `packages/core/test/mem/sqlite-readonly.test.ts`, `packages/core/test/property/sqlite-readonly.property.test.ts`
- **Interfaces — Produces**:
  - `packages/core/src/mem/internal/sqlite-readonly.ts`:
    - `export interface SqliteScanOptions { readonly columns?: readonly string[]; readonly predicate?: (row: SqliteRow) => boolean; readonly limit?: number }`
    - `SqliteReadOnly.scanTable(tableName: string, predicateOrOptions?: ((row: SqliteRow) => boolean) | SqliteScanOptions): SqliteRow[]`
    - `SqliteReadOnly.seekRowid(tableName: string, rowid: number, columns?: readonly string[]): SqliteRow | undefined`
    - `SqliteReadOnly.scanIndexPrefix(tableName: string, indexedColumns: readonly string[], keyPrefix: readonly (string | number | null)[], columns?: readonly string[]): SqliteRow[] | null`
- **Interfaces — Consumes**: `none`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis-core test test/mem/sqlite-readonly.test.ts test/property/sqlite-readonly.property.test.ts && pnpm --filter @mindfoldhq/trellis-core typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 02-sqlite-btree-seek-and-lazy-columns`
- **Forum threads**: `contracts-mem`, `benchmarks-ledger` on `perf-elevation-board`
- **Publish on completion**: post verified Contract C-02 signatures & page-read benchmark table to `contracts-mem` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (~20 µs NVMe 4KB `pread`).
- **Baseline (`E-02`)**: `scanTable` rescans `sqlite_master` on every call, traverses every B-tree page, assembles every overflow page chain even for unrequested columns, and provides zero rowid/index lookup.
- **Target**:
  - `seekRowid` on a 10k-row DB: `<= 4` page reads (`< 100 µs`).
  - Projected `scanTable(..., { columns })`: skips overflow page `pread`s whenever all projected columns sit inside the local cell payload.
  - `scanIndexPrefix`: returns exact matching rows via auxiliary index B-tree (`0x02`/`0x0a`), or `null` when no matching index exists.

## Requirements

1. Cache parsed `sqlite_master` table AND index metadata (`type='table'|'index'`, `tbl_name`, `rootPgno`, `sql`) once per opened reader (snapshot-immutable).
2. Extend `scanTable` with backwards-compatible `SqliteScanOptions` (`columns`, `predicate`, `limit`) decoding only projected columns and skipping overflow page chains whose trailing bytes are not needed for any requested column.
3. Implement `O(log N)` interior B-tree binary search `seekRowid(tableName, rowid, columns?)` respecting SQLite's table-leaf/interior key semantics (returning `undefined` on missing rowid or `WITHOUT ROWID` tables if unsupported).
4. Implement `scanIndexPrefix(tableName, indexedColumns, keyPrefix, columns?)` matching SQLite index declarations (`CREATE [UNIQUE] INDEX ... ON table(col1, col2, ...)`), binary searching interior index pages (`0x02`) and fetching rows by trailing rowid via `seekRowid`; return `null` when no matching index exists so callers fall back cleanly.
5. Keep WAL snapshot stability validation (`assertMainSnapshotStable`) and `SqliteSnapshotUnstableError` invariants strictly intact.

## Acceptance Criteria

- Existing `scanTable(name, predicate)` callers work unchanged.
- `fast-check` property tests prove `seekRowid`, `scanIndexPrefix`, and projected `scanTable` match full unprojected `scanTable` identically across normal, overflow, `NULL`, `INTEGER PRIMARY KEY`, `WITHOUT ROWID`, and WAL-backed fixtures.
- Benchmark + `fs.readSync` call-count assertion proves `<= 4` page reads on `seekRowid` and `0` overflow reads when projected columns fit locally.

## Out of Scope

- SQL parsing / arbitrary `WHERE` execution.
- Adapter call-site migrations (owned by `06` and `07`).
