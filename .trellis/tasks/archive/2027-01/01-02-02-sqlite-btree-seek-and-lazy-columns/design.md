# Design — `02-sqlite-btree-seek-and-lazy-columns`

- **Owning Modules & Locality**: `packages/core/src/mem/internal/sqlite-readonly.ts` (format/B-tree internals) and `packages/core/src/mem/internal/sqlite-adapter.ts` (shared helper wiring).
- **Depth & Deletion Test**: Hides SQLite page headers, varint comparisons, overflow boundaries, and `sqlite_master` index parsing inside the existing `SqliteReadOnly` **Interface**. Callers specify *what* (`columns`, `rowid`, `keyPrefix`) instead of *how*.
- **Sketch-2**: Rejected exposing raw B-tree cursors/page iterators (leaks SQLite file format across mem adapters); extended `SqliteReadOnly` with 3 small methods (`scanTable` options overload, `seekRowid`, `scanIndexPrefix`).

## Technical Approach

1. **Master Catalog Cache**: On first `readSqliteMaster()`, parse both tables and indexes (extracting indexed column list via existing quote/comment-aware SQL tokenizer).
2. **Projected Lazy Payload Decode**:
   - Compute exact `requiredMaxColIdx` from requested `columns` (plus `aliasIdx` when `INTEGER PRIMARY KEY` is projected, plus any columns needed by `predicate`).
   - Parse serial types inside the record header up to `requiredMaxColIdx`; compute `neededEndOffset = headerLen + sum(byteLen(serialType[0..requiredMaxColIdx]))`.
   - Only follow overflow page chains when `neededEndOffset > localBytes`! This eliminates multi-page overflow `pread`s on huge JSON message blobs during metadata/filter scans.
   - Apply `limit` early inside `walk` to stop traversal as soon as enough matching rows are collected.
3. **`seekRowid`**:
   - Binary search interior table page (`0x05`) cell pointers using each cell's `key >= rowid` rule (descend rightmost pointer if `rowid > lastCellKey`).
   - Binary search leaf table page (`0x0d`) cell rowids and decode only requested `columns`.
4. **`scanIndexPrefix`**:
   - Match an existing non-partial index whose leading columns match `indexedColumns` in order and whose length covers `keyPrefix`.
   - Descend `0x02`/`0x0a` using SQLite type-aware comparison (`NULL < numeric < TEXT < BLOB`), collect matching `(trailingRowid)`, deduplicate/sort by rowid for sequential disk access, and resolve via `seekRowid`. Return `null` for unsupported collations, partial indexes (`WHERE`), expression indexes, or `WITHOUT ROWID` tables so callers fall back safely.
