# Implementation Plan — `01-02-03-channel-lock-and-single-fd-append`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Run GitNexus `impact` on `acquireLock`, `appendEventWithGuard`, `reconcileSeq`, and `readChannelEvents`.
2. Capture baseline single-writer latency, 8-writer throughput (`events/s`), and 50k-event `--last 20` read latency.
3. Update `packages/core/src/channel/internal/store/lock.ts` with adaptive sub-ms jitter backoff and `mkdirSync`-on-`ENOENT` fast path.
4. Add FD-reusing helpers in `seq.ts` and implement single-FD `appendEventWithGuard`, `appendEventFast`, `readChannelHeadAndTailEvents`, and `O(page_bytes)` pagination in `events.ts`.
5. Add concurrency + torn-tail + 50k-event pagination tests in `packages/core/test/channel/{lock,seq,idempotency}.test.ts`.
6. Run `pnpm --filter @mindfoldhq/trellis-core test test/channel/lock.test.ts test/channel/seq.test.ts test/channel/idempotency.test.ts && pnpm --filter @mindfoldhq/trellis-core lint && pnpm --filter @mindfoldhq/trellis-core typecheck`.
7. Run `GitNexus detect_changes()`, `trellis-check` Headless audit, and post Contract C-03 + throughput benchmark table to `perf-elevation-board` (`contracts-channel`, `benchmarks-ledger`).
