# Child 11: CLI Channel — Via Negativa Dedup, O(1) List & Single-`ps` Guard

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Contract / Via Negativa`
- **Blocked by**: `08-channel-event-driven-watch-and-incremental-reducers`
- **Owned Files / Boundary**: `packages/cli/src/commands/channel/**`, `packages/cli/test/commands/channel/**`
- **Interfaces — Produces**:
  - Preserves every `trellis channel` CLI subcommand, flag, exit code (`124` timeout), and JSON/pretty output format while removing duplicate CLI-local store/watch implementations.
- **Interfaces — Consumes**:
  - Contract **C-04** from `08-channel-event-driven-watch-and-incremental-reducers` (`@mindfoldhq/trellis-core/channel`):
    - `export interface ChannelHeadTailSummary { name: string; project: string; createdAt?: string; task?: string; type: ChannelType; title?: string; description?: string; lastEventTs?: string; lastEventKind?: ChannelEventKind; totalEvents: number; ephemeral: boolean }`
    - `export async function summarizeChannelHeadTail(opts: ChannelAddressOptions): Promise<ChannelHeadTailSummary | null>`
    - `watchChannelEvents`, `readChannelEvents`, `reduceWorkerRegistry`, `listWorkers`, `reconcileWorkerLiveness`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis test test/commands/channel/ && pnpm --filter @mindfoldhq/trellis typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 11-cli-channel-dedup-and-batched-guard`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-channel --raw`
- **Publish on completion**: post deleted LOC/files proof + 50-channel `list` & multi-worker `guard` benchmark (showing `<= 1` `ps` spawn) to `contracts-channel` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Baseline (`E-11`)**:
  - `trellis channel list --all` = `90.09 ms` (even with 0 channels!) and `list.ts:134-165` reads every channel's full `events.jsonl`.
  - Duplicate CLI `store/watch.ts` (173 lines) and full-file `store/events.ts` mirror core code and fail the Deletion Test.
  - `guard.ts:300-625` (`enforceSpawnBudget`) calls `scanLiveWorkers` **twice** (double full-bucket JSONL parse) and spawns `2 * W` serial `ps` / `powershell.exe` subprocesses.
- **Target**:
  - `trellis channel list`: `< 55 ms` across 50 channels / 50k events (within ~13 ms of 42 ms Node boot).
  - `enforceSpawnBudget`: `< 18 ms` with **1** bucket scan and **<= 1** batched `ps` invocation.
  - Net negative lines of code in `packages/cli/src/commands/channel/store/`.

## Requirements

1. Run zero-caller proof and **delete** duplicate `packages/cli/src/commands/channel/store/watch.ts` and full-file `readChannelEvents` wrapper in `store/events.ts` (plus any thin pass-through re-export files whose callers migrate cleanly to `@mindfoldhq/trellis-core/channel`).
2. Rewire `list.ts` to call `summarizeChannelHeadTail` (Contract C-04) in parallel across channels in the bucket, eliminating full-file `events.jsonl` reads; avoid unnecessary `migrateLegacyChannels()` writes when already migrated.
3. Refactor `guard.ts:enforceSpawnBudget` to:
   - Run **one** `scanLiveWorkers` pass (compute `remaining` directly by subtracting `cleanup.killed` from `initial`, avoiding the second full-bucket scan!).
   - Batch all candidate PIDs into **one** `ps -p pid1,pid2,... -o pid=,command=` subprocess call on POSIX (and one CIM `Win32_Process` filter query on Windows), returning `0` subprocess spawns when zero PIDs are alive.
4. Keep `worker` OOM guard precedence, error text, and `supervisor` teardown contracts 100% unchanged.

## Acceptance Criteria

- Zero remaining imports of deleted CLI `store/watch.ts` (static grep proof posted).
- 50-channel / 50k-event `channel list` completes in `< 55 ms`.
- Multi-worker `enforceSpawnBudget` executes `<= 1` `ps` call (spy verified) and finishes in `< 18 ms`.
- Full `packages/cli/test/commands/channel/` suite passes.

## Out of Scope

- Modifying `packages/core/src/channel/**` (owned by `03` and `08`).
- Changing CLI flags or table column formatting.
