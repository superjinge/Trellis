# Campaign 3: Channel Worker Lifecycle, Supervisor Integrity & Atomic Locks

## Task Contract

- **Blocked by**: `12-31-sm-02-hud-presentation-pipelines`
- **Owned Files / Boundary**:
  - `Trellis`:
    - `packages/core/src/channel/internal/store/lock.ts`
    - `packages/core/src/channel/internal/store/worker-state.ts`
    - `packages/core/src/channel/internal/store/thread-state.ts`
    - `packages/core/src/channel/internal/store/paths.ts`
    - `packages/core/src/channel/index.ts` (export internal/shared atomic lock only if needed for CLI reuse without breaking public API)
    - `packages/core/src/channel/api/{post-thread,spawn,workers}.ts`
    - `packages/cli/src/commands/channel/store/lock.ts`
    - `packages/cli/src/utils/ablation-store.ts` (lock helper reuse only — transition table belongs to Campaign 4)
    - `packages/cli/src/commands/channel/supervisor/{shutdown,stdout,inbox,turns,warning}.ts`
    - `packages/cli/src/commands/channel/{kill,rm,run,guard}.ts`
    - `contracts/golden/channel-worker-v1.json` (new)
    - `packages/core/test/channel/{worker-state,lock,paths,threads}.test.ts`
    - `packages/cli/test/commands/channel*.test.ts`
    - `packages/cli/test/property/golden-contracts.test.ts`
  - `trellis-hud`:
    - `Sources/TrellisCore/Scanner/ChannelReader.swift`
    - `Tests/TrellisCoreTests/Fixtures/golden/channel-worker-v1.json` (new, mirrored byte-for-byte)
    - `Tests/TrellisCoreTests/GoldenContractTests.swift`
- **Interfaces — Produces**:
  - Single atomic advisory lock (`temp + linkSync`, `EPERM`-safe `pidAlive`) in `packages/core/src/channel/internal/store/lock.ts`, reused by `packages/cli/src/commands/channel/store/lock.ts` and `packages/cli/src/utils/ablation-store.ts`.
  - Terminal-absorbing `reduceWorkerRegistry` (TS) and `ChannelReader.reduceWorkers` (Swift) with respawn `consumedInputSeq` reset and `interrupted.outcome` fidelity.
  - Multi-turn-safe `ShutdownController` separating per-turn completion from process-exit terminal synthesis.
  - Side-effect-free `resolveExistingChannelRef` (zero `process.env.TRELLIS_CHANNEL_PROJECT` mutation).
  - `contracts/golden/channel-worker-v1.json`.
- **Interfaces — Consumes**:
  - Existing `ChannelEvent` schema (`@mindfoldhq/trellis-core`), supervisor adapters, and cross-repo `GoldenContractTests` harness.
- **Observable Verification**:
  - `Trellis`: `pnpm build && pnpm lint && pnpm typecheck && pnpm test` (plus targeted lock-race, Turn-2 crash, `channelKill`/`channelRm`/`channelRun`, `paths`, and `golden-contracts` tests).
  - `trellis-hud`: `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh`.
  - Verify `cmp contracts/golden/channel-worker-v1.json ../trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/channel-worker-v1.json`.

---

## Problem & Root Cause (Audit IDs: D1, D2, D3, E6 lock, E9 `paths.ts`)

1. **3 Duplicated Buggy Advisory PID Locks (D3, E6)**: `packages/core/src/channel/internal/store/lock.ts:45-107`, `packages/cli/src/commands/channel/store/lock.ts:81-106`, and `packages/cli/src/utils/ablation-store.ts:598-629` all create lockfiles via `openSync("wx")` followed by `writeSync(fd, pid)`. During that 0-byte window, concurrent `checkAndStealStale` reads `""` → `holderPid = 0` → steals the live lock immediately. All three also treat `EPERM` from `process.kill(pid, 0)` as dead.
2. **Channel Worker Turn-2 Zombie & Reducer Bugs (D1)**:
   - `terminalEmitted` stays permanently `true` after Turn 1 (`stdout.ts:179`, `shutdown.ts:194`, `warning.ts:74`): Turn-2 crashes never synthesize terminal `error`, leaving dead workers `"running"` forever and silencing Turn-2 timeout warnings.
   - Neither TS `worker-state.ts:193-250` nor Swift `ChannelReader.swift:549-650` guards terminal workers against late `turn_started`/`turn_finished`/`interrupted` (dead workers flip to `"mid-turn"`).
   - Respawn (`spawned`) keeps stale `consumedInputSeq`; `interrupted` forces `"idle"` even when `outcome` is `"failed" | "unsupported" | "queued"`.
   - `channelKill` dead-supervisor fallback (`kill.ts:52`) omits `synthesized: true` / `supervisor:*` (leaves dead worker `"running"`).
   - `channelRm` (`rm.ts:223-243`) and `create --force` kill `.pid` without killing `.worker-pid` (leaks orphan inner CLI processes).
   - `channelRun` (`run.ts:118-137`) watches EOF after `channelSend` (lost wakeup) and filters `from: [workerName]` (misses `supervisor:<workerName>`).
   - Interrupt + trailing frame corrupts `TurnTracker` stack; 60s readiness timeout silently drops inbox messages; `reconcileWorkerLiveness` misses missing `.pid` or dead `.worker-pid`; `spawnWorker` lacks locking & rollback; Windows `isSupervisorProcess` returns `false`.
   - Swift `ChannelReader.swift:234-269` truncates logs >2 MiB to line 1 + tail, dropping early `spawned`/`rename` events so live workers disappear, and omits symlink resolution in `projectKey(for:)`.
3. **Forum Thread Races (D2)**: `renameThread` checks collisions outside `appendEvent` lock (concurrent renames silently merge two threads); Swift rename pre-pass conflates reused names; `postThread` auto-vivifies typoed threads while `addThreadContext` drops/throws.
4. **SDK Ambient Env Mutation (E9)**: Read-only `resolveExistingChannelRef` (`paths.ts:253-315`) silently mutates global `process.env.TRELLIS_CHANNEL_PROJECT`, poisoning subsequent calls in multi-project processes/daemons.

## Requirements

1. Replace all 3 duplicated PID lock implementations with one atomic `temp + linkSync` lock helper (`EPERM`-safe `pidAlive`) inside `packages/core/src/channel/internal/store/lock.ts`.
2. Fix `ShutdownController` / `stdout.ts` / `warning.ts` so per-turn `done`/`error` never permanently disables Turn-2+ timeout warnings or cold-exit crash synthesis.
3. Enforce terminal-state absorption, respawn `consumedInputSeq` reset, and `interrupted.outcome` fidelity identically in TS `worker-state.ts` and Swift `ChannelReader.swift`, verified by `contracts/golden/channel-worker-v1.json`.
4. Fix `channelKill` (terminal dead-supervisor event), `channelRm` (clean `.worker-pid`), `channelRun` (watch before send + `supervisor:` filter), `TurnTracker` (tag/id-matched completion preventing stale-frame pops), inbox 60s timeout (emit `undeliverable`/`error` instead of silent drop), `reconcileWorkerLiveness`, and `spawnWorker` locking/rollback.
5. Remove `process.env.TRELLIS_CHANNEL_PROJECT` mutation from `resolveExistingChannelRef` (preserve caller behavior via explicit returned `ChannelRef`).
6. Lock `renameThread` collision checks inside the channel lock; align Swift `ChannelReader` >2 MiB scanning (preserve `spawned`/`rename`/`thread:opened` header facts) and symlink-normalized `projectKey(for:)`.

## Acceptance Criteria

- **AC-3.1**: Concurrency test proves zero lock theft across competing acquisitions and `EPERM` treated as alive; `cli/src/commands/channel/store/lock.ts` and `ablation-store.ts` share the single core lock helper.
- **AC-3.2**: Multi-turn supervisor test proves Turn-1 `done` followed by Turn-2 non-zero exit synthesizes terminal `error{synthesized: true}` and Turn-2 timeout warning fires normally.
- **AC-3.3**: `contracts/golden/channel-worker-v1.json` passes identically in `Trellis` Vitest and `trellis-hud` XCTest (terminal absorption, respawn reset, interrupt outcomes, >2 MiB header preservation).
- **AC-3.4**: `resolveExistingChannelRef` never mutates `process.env.TRELLIS_CHANNEL_PROJECT` (verified by unit test).
- **AC-3.5**: `channelKill`, `channelRm`, `channelRun`, `TurnTracker`, `renameThread`, `spawnWorker`, and `reconcileWorkerLiveness` regression tests pass; `pnpm build && pnpm lint && pnpm typecheck && pnpm test` and `trellis-hud` `./scripts/build-and-test.sh && ./scripts/bundle-app.sh` all succeed.

## Non-Goals

- Do **not** alter `events.jsonl` on-disk line format or drop backwards compatibility for existing channel logs.
- Do **not** implement Campaign 4's `AblationStatus` transition table or `"conflict"` recovery yet (Campaign 3 changes only `ablation-store.ts`'s lock acquisition).
