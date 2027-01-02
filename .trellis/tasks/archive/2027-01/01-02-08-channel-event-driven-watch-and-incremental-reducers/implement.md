# Implementation Plan — `08-channel-event-driven-watch-and-incremental-reducers`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Pull upstream contracts via `trellis channel thread perf-elevation-board contracts-channel --raw`.
2. Upgrade `watch.ts` to persistent-FD `fs.watch` delivery with inode/truncation recovery and error-only fallback polling.
3. Convert `reduceWorkerRegistry` to `O(N + W)` pending counting; optimize `thread-state.ts` path compression.
4. Implement and export `ChannelHeadTailSummary` and `summarizeChannelHeadTail` from `packages/core/src/channel/index.ts`; wire `appendEventFast` in `api/send.ts` where guard/idempotency is unneeded.
5. Add latency/scaling/truncation tests across `packages/core/test/channel/{watch,threads,worker-state,metadata,channel-runtime}.test.ts`.
6. Run `pnpm --filter @mindfoldhq/trellis-core test test/channel/ && pnpm --filter @mindfoldhq/trellis-core build && pnpm --filter @mindfoldhq/trellis-core lint && pnpm --filter @mindfoldhq/trellis-core typecheck`.
7. Publish Contract C-04 export list & benchmarks to `perf-elevation-board` (`contracts-channel`, `benchmarks-ledger`).
