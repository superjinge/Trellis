# Child 08: Channel Runtime — Persistent-FD Watcher, O(N+W) Reducers & O(1) Summary

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `03-channel-lock-and-single-fd-append`
- **Owned Files / Boundary**: `packages/core/src/channel/internal/store/watch.ts`, `packages/core/src/channel/internal/store/thread-state.ts`, `packages/core/src/channel/internal/store/worker-state.ts`, `packages/core/src/channel/internal/store/channel-metadata.ts`, `packages/core/src/channel/api/watch.ts`, `packages/core/src/channel/api/watch-channels.ts`, `packages/core/src/channel/api/workers.ts`, `packages/core/src/channel/api/read.ts`, `packages/core/src/channel/api/assert.ts`, `packages/core/src/channel/api/post-thread.ts`, `packages/core/src/channel/api/send.ts`, `packages/core/src/channel/index.ts`, `packages/core/test/channel/watch.test.ts`, `packages/core/test/channel/threads.test.ts`, `packages/core/test/channel/worker-state.test.ts`, `packages/core/test/channel/metadata.test.ts`, `packages/core/test/channel/channel-runtime.test.ts`
- **Interfaces — Produces**:
  - `packages/core/src/channel/index.ts` (`@mindfoldhq/trellis-core/channel`):
    - `export interface ChannelHeadTailSummary { name: string; project: string; createdAt?: string; task?: string; type: ChannelType; title?: string; description?: string; lastEventTs?: string; lastEventKind?: ChannelEventKind; totalEvents: number; ephemeral: boolean }`
    - `export async function summarizeChannelHeadTail(opts: ChannelAddressOptions): Promise<ChannelHeadTailSummary | null>`
    - Preserves `watchChannelEvents`, `readChannelEvents`, `reduceWorkerRegistry`, `listWorkers`, `reconcileWorkerLiveness`
- **Interfaces — Consumes**:
  - Contract **C-03** from `03-channel-lock-and-single-fd-append` (`packages/core/src/channel/internal/store/events.ts`):
    - `export async function readChannelEvents(name: string, project?: string, pagination?: ReadChannelEventsPagination): Promise<ChannelEvent[]>`
    - `export async function readChannelHeadAndTailEvents(name: string, project?: string, opts?: { tailLimit?: number }): Promise<{ first: ChannelEvent | null; tail: ChannelEvent[]; lastSeq: number; fileBytes: number }>`
    - `export async function appendEventWithGuard(name: string, partial: AppendablePartial, project: string | undefined, guard?: (events: ChannelEvent[]) => void): Promise<ChannelEvent>`
    - `export async function appendEventFast(name: string, partial: AppendablePartial, project?: string): Promise<ChannelEvent>`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis-core test test/channel/ && pnpm --filter @mindfoldhq/trellis-core build && pnpm --filter @mindfoldhq/trellis-core typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 08-channel-event-driven-watch-and-incremental-reducers`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-channel --raw`
- **Publish on completion**: post verified Contract C-04 export signatures & 50k-event reducer / `fs.watch` latency numbers to `contracts-channel` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Baseline (`E-08`)**:
  - `watchEvents` polls with `setInterval(wake, 200)` and executes `existsSync` + `stat` + `open` + `read` + `close` on every wake.
  - `reduceWorkerRegistry` (`worker-state.ts:300-313`) executes a second `O(W * N)` loop over all events to count `pendingMessageCount`.
  - No `summarizeChannelHeadTail` API exists, forcing CLI `channel list` to parse full `events.jsonl`.
- **Target**:
  - `watchEvents` wake-to-yield latency `< 10 ms` under `fs.watch`, zero polling timer when `fs.watch` is healthy (fallback poll only if `fs.watch` throws/errors).
  - `reduceWorkerRegistry` strictly `O(N + W)` single-pass-equivalent scaling on 50k events.
  - `summarizeChannelHeadTail` executes in `O(1)` bounded head+tail I/O (`< 0.5 ms` per channel).

## Requirements

1. Upgrade `watchEvents` to hold a persistent `FileHandle` across reads, detect file replacement/inode change (`ino`) and truncation (`size < byteOffset`) cleanly, wake directly via `fs.watch`, and keep a fallback timer *only* when `fs.watch` is unavailable or emits an error.
2. Eliminate the `O(W * N)` second pass in `reduceWorkerRegistry`: track deliverable `message` seqs in a compact single pass (or sorted `messageSeqs` array + binary search per worker `consumedInputSeq`, plus `O(1)` fast path when `ev.kind !== "message"`).
3. Streamline `thread-state.ts` (`currentFor` path compression + lazy alias resolution) and `channel-metadata.ts`.
4. Implement and export `summarizeChannelHeadTail` and `ChannelHeadTailSummary` from `@mindfoldhq/trellis-core/channel` using `readChannelHeadAndTailEvents` (Contract C-03); handle title/description overrides accurately (scan metadata/title events via fast byte filter only when `fileBytes > head+tail` so `title set`/`clear` is never missed!).
5. Use `appendEventFast` inside `api/send.ts` when `idempotencyKey` is absent and delivery mode allows it, keeping `appendEventWithGuard` whenever guard/idempotency is required.

## Acceptance Criteria

- Live `watchEvents` test delivers appended events in `< 10 ms` and recovers cleanly across unlink/recreate (`--force`) and truncation.
- 50k-event / 32-worker `reduceWorkerRegistry` benchmark proves linear scaling with exact parity vs legacy nested loop.
- `summarizeChannelHeadTail` matches `reduceChannelMetadata` across channels with `title set/clear`, `ephemeral`, `forum`, and 50k events in `< 0.5 ms`.
- All `packages/core/test/channel/` tests and core build pass.

## Out of Scope

- Deleting CLI `commands/channel/store/watch.ts` (owned by `11`).
- Editing `lock.ts`, `seq.ts`, or `events.ts` (owned by `03`).
