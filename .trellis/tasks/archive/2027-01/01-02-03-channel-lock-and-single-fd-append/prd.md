# Child 03: Channel Store — Sub-ms Lock Backoff, Single-FD Append & O(page) Cursor Reads

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Foundation`
- **Blocked by**: `none`
- **Owned Files / Boundary**: `packages/core/src/channel/internal/store/lock.ts`, `packages/core/src/channel/internal/store/seq.ts`, `packages/core/src/channel/internal/store/events.ts`, `packages/core/test/channel/lock.test.ts`, `packages/core/test/channel/seq.test.ts`, `packages/core/test/channel/idempotency.test.ts`
- **Interfaces — Produces**:
  - `packages/core/src/channel/internal/store/events.ts`:
    - `export async function readChannelEvents(name: string, project?: string, pagination?: ReadChannelEventsPagination): Promise<ChannelEvent[]>`
    - `export async function readChannelHeadAndTailEvents(name: string, project?: string, opts?: { tailLimit?: number }): Promise<{ first: ChannelEvent | null; tail: ChannelEvent[]; lastSeq: number; fileBytes: number }>`
    - `export async function appendEventWithGuard(name: string, partial: AppendablePartial, project: string | undefined, guard?: (events: ChannelEvent[]) => void): Promise<ChannelEvent>`
    - `export async function appendEventFast(name: string, partial: AppendablePartial, project?: string): Promise<ChannelEvent>`
- **Interfaces — Consumes**: `none`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis-core test test/channel/lock.test.ts test/channel/seq.test.ts test/channel/idempotency.test.ts && pnpm --filter @mindfoldhq/trellis-core typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 03-channel-lock-and-single-fd-append`
- **Forum threads**: `contracts-channel`, `benchmarks-ledger` on `perf-elevation-board`
- **Publish on completion**: post verified Contract C-03 signatures & 8-writer throughput benchmark to `contracts-channel` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (NVMe ~20 µs `pread`/append, atomic `linkSync`).
- **Baseline (`E-03`)**:
  - `lock.ts:14` sleeps a fixed `25 ms` on contention (hard ceiling `< 40 ops/s`).
  - `events.ts:409-437` invokes ~32 syscalls per append and runs `readAllEvents(jsonl)` (`O(N)` full-file `readFileSync` + `JSON.parse`, `O(N^2)` over `N` appends) inside the exclusive lock whenever `idempotencyKey` or `guard` is set.
  - `events.ts:515-568` parses the entire JSONL file even when `limit`, `beforeSeq`, or `afterSeq` asks for 20 events.
- **Target**:
  - Uncontended append: `< 0.4 ms`.
  - 8 contended writers: `> 800 events/s` (>20x).
  - `readChannelEvents(..., { limit: 20 })` on a 50k-event log: `< 0.5 ms` (`O(page_bytes)`).

## Requirements

1. Replace fixed `25 ms` polling in `acquireLock` with adaptive sub-ms exponential backoff with jitter (`0.25 ms` -> `0.5 ms` -> `1 ms` -> `2 ms` -> capped `8 ms`) while preserving atomic `linkSync` + `stealStaleLockSync` safety and stale-lock race protection.
2. Open `events.jsonl` once inside `appendEventWithGuard` / `appendEventFast` (`r+` / `a+` create) to perform torn-tail check, tail seq reconciliation, and serialized JSONL append on one FD (avoiding redundant `existsSync`/`stat`/`open`/`close` storms). Only run `writeSidecar` when sidecar is absent/repaired or keep `.seq` atomic write minimal via `writeSidecar` without `mkdir` on every append.
3. Add `appendEventFast` (no full-file `readAllEvents` scan when caller requires no guard/idempotency check) and keep `appendEventWithGuard` 100% safe for `idempotencyKey` conflicts and custom `guard` callbacks.
4. Implement `O(page_bytes)` backward chunked reading for `limit`-only and `beforeSeq` queries, and forward/tail-skipping binary-or-backward-locate for `afterSeq` queries in `readChannelEvents`.
5. Implement `readChannelHeadAndTailEvents` reading only the first event line and the bounded tail chunk (`tailLimit`, default `16`) directly from `events.jsonl`.

## Acceptance Criteria

- Existing lock, seq recovery (torn tail, stale/ahead sidecar, corrupt sidecar), and idempotency tests pass unchanged.
- New concurrency stress test (8 competing writers appending 200+ events total) verifies monotonic gap-free `seq`, 0 torn lines, and `> 800 events/s` throughput.
- 50k-event pagination benchmark verifies `limit: 20` and `beforeSeq` finish in `< 0.5 ms`.

## Out of Scope

- Replacing `events.jsonl` with SQLite or a daemon.
- Changing event schema or CLI wrappers (owned by `08` and `11`).
