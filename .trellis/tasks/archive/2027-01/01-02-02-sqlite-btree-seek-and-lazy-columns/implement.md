# Implementation Plan — `02-sqlite-btree-seek-and-lazy-columns`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Run GitNexus `impact({target: "openSqliteReadOnly", direction: "upstream"})`.
2. Add master catalog cache (tables + indexes) and `SqliteScanOptions` overload on `scanTable` with lazy column projection + overflow short-circuiting + `limit` early stop in `packages/core/src/mem/internal/sqlite-readonly.ts`.
3. Implement `seekRowid` and `scanIndexPrefix` (returning `null` on partial/expression/collated/missing indexes).
4. Update `packages/core/src/mem/internal/sqlite-adapter.ts` helpers only as needed to expose `SqliteScanOptions` cleanly without breaking existing adapters.
5. Expand `packages/core/test/mem/sqlite-readonly.test.ts` and `packages/core/test/property/sqlite-readonly.property.test.ts` with overflow-skip `pread` spies, 10k-row `seekRowid` page-count assertion (`<= 4` reads), index-prefix equivalence tests, and `fast-check` randomized column/rowid checks.
6. Run `pnpm --filter @mindfoldhq/trellis-core test test/mem/sqlite-readonly.test.ts test/property/sqlite-readonly.property.test.ts && pnpm --filter @mindfoldhq/trellis-core lint && pnpm --filter @mindfoldhq/trellis-core typecheck`.
7. Run `GitNexus detect_changes()`, `trellis-check` Headless audit, and publish Contract C-02 + page-read benchmark results to `perf-elevation-board` (`contracts-mem`, `benchmarks-ledger`).
