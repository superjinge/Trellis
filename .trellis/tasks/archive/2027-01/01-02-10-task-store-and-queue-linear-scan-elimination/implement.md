# Implementation Plan — `10-task-store-and-queue-linear-scan-elimination`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Pull upstream context via `trellis channel thread perf-elevation-board contracts-python-hooks --raw`.
2. Benchmark baseline `task.py list` on current repo + synthetic 50-active / 500-archived temp repo.
3. Implement `TaskDirectorySnapshot` in `.trellis/scripts/common/tasks.py` and rewire `task_store.py`, `task_queue.py`, and `task_utils.py` (leaving `active_task.py` untouched).
4. Mirror all 4 edited files verbatim to `packages/cli/src/templates/trellis/scripts/common/`.
5. Run output equivalence diff, 50-active / 500-archived benchmark (`< 40 ms` + open-count assertion), rollback regression checks, and `pnpm --filter @mindfoldhq/trellis test test/contracts/spec-invariants.test.ts`.
6. Publish benchmark table to `perf-elevation-board` (`contracts-python-hooks`, `benchmarks-ledger`).
