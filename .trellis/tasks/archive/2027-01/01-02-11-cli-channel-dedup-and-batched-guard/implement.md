# Implementation Plan — `11-cli-channel-dedup-and-batched-guard`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Pull upstream contracts via `trellis channel thread perf-elevation-board contracts-channel --raw`.
2. Grep all importers of `store/watch.js` and `store/events.js` under `packages/cli/src/commands/channel/`.
3. Migrate callers to `@mindfoldhq/trellis-core/channel` and delete duplicate `store/watch.ts` + full-file reader wrapper.
4. Rewire `list.ts` to `summarizeChannelHeadTail` with `withFileTypes: true`.
5. Collapse `guard.ts:enforceSpawnBudget` to 1 bucket scan + 1 batched `ps` query.
6. Run `pnpm --filter @mindfoldhq/trellis test test/commands/channel/ && pnpm --filter @mindfoldhq/trellis lint && pnpm --filter @mindfoldhq/trellis typecheck`.
7. Benchmark 50-channel / 50k-event `list` and multi-worker `guard` (`<= 1` `ps` call); post deleted LOC + benchmarks to `perf-elevation-board`.
