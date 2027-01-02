# Implementation Plan — `12-cli-parallel-template-io-and-hash-pipeline`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Pull upstream confirmation via `trellis channel thread perf-elevation-board contracts-python-hooks --raw`.
2. Benchmark baseline full-corpus temp-repo `collectTemplateFiles` + `applyTemplateWrites` + `createFullBackup` + `computeHash`.
3. Add zero-copy LF fast path in `template-hash.ts` and preserve single-write atomic commits.
4. Add `Set<string>` `mkdir` deduplication + bounded-concurrency async I/O in `file-writer.ts`, `extract.ts`, `template-collector.ts`, `snapshot-backup.ts`, and `apply-and-reporting.ts`.
5. Run `pnpm --filter @mindfoldhq/trellis test test/commands/update test/utils/template-hash && pnpm --filter @mindfoldhq/trellis lint && pnpm --filter @mindfoldhq/trellis typecheck`.
6. Measure before/after speedup (`3x–6x` target), verify exact SHA-256 parity and single-write manifest spy, and publish results to `perf-elevation-board`.
