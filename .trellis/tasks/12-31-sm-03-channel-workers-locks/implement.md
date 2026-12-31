# Campaign 3 Implementation Plan

> Authoritative 5-field Task Contract (`Blocked by`, `Owned Files / Boundary`, `Interfaces — Produces`, `Interfaces — Consumes`, `Observable Verification`) lives in [prd.md](./prd.md). Do not duplicate it here.

## Execution Order

### Gate 0 — Impact Analysis
- [ ] Run GitNexus `impact` on `withLock`, `acquireLock`, `reduceWorkerRegistry`, `resolveExistingChannelRef`, `renameThread`, `spawnWorker`, `reconcileWorkerLiveness`, `applyParseResult`, `createShutdownController`.

### Part A — Atomic Advisory Lock Consolidation
- [ ] Upgrade `packages/core/src/channel/internal/store/lock.ts` to atomic `temp + linkSync` creation and `EPERM`-safe `pidAlive`.
- [ ] Update `packages/cli/src/commands/channel/store/lock.ts` to delegate to the core atomic lock helper.
- [ ] Update `packages/cli/src/utils/ablation-store.ts` to reuse the shared atomic lock helper (leaving `AblationStatus` transitions for Campaign 4).

### Part B — Core Channel Reducers & Side-Effect-Free `paths.ts`
- [ ] Update `packages/core/src/channel/internal/store/worker-state.ts` (terminal-state absorption, respawn `consumedInputSeq` reset, `interrupted.outcome` guard).
- [ ] Remove `process.env.TRELLIS_CHANNEL_PROJECT` mutations from `packages/core/src/channel/internal/store/paths.ts` and verify CLI callers pass `ref.project`.
- [ ] Update `packages/core/src/channel/api/post-thread.ts` (locked `renameThread` collision check), `spawn.ts` (lock + rollback), and `workers.ts` (missing `.pid` / dead `.worker-pid`).

### Part C — Supervisor & Channel CLI Fixes
- [ ] Update `packages/cli/src/commands/channel/supervisor/{shutdown,stdout,inbox,turns,warning}.ts` (separate per-turn completion from process-exit synthesis, turn-id matching, non-silent 60s readiness timeout).
- [ ] Update `packages/cli/src/commands/channel/{kill,rm,run,guard}.ts` (terminal dead-supervisor kill event, `.worker-pid` cleanup, watch-before-send & `supervisor:` filter, guard checks).

### Part D — Swift Mirror & Cross-Repo Golden Contract
- [ ] Create `Trellis/contracts/golden/channel-worker-v1.json` and mirror identically to `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/channel-worker-v1.json`.
- [ ] Update `trellis-hud/Sources/TrellisCore/Scanner/ChannelReader.swift` (terminal absorption, respawn reset, header-preserving >2 MiB scan, symlink-normalized `projectKey(for:)`).
- [ ] Update `packages/core/test/channel/*`, `packages/cli/test/commands/channel*.test.ts`, `packages/cli/test/property/golden-contracts.test.ts`, and `trellis-hud/Tests/TrellisCoreTests/GoldenContractTests.swift`.

### Part E — Verification
- [ ] `cd /Users/superjinge/Documents/doc/Github/Trellis && pnpm build && pnpm lint && pnpm typecheck && pnpm test`
- [ ] `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh`
- [ ] `cmp /Users/superjinge/Documents/doc/Github/Trellis/contracts/golden/channel-worker-v1.json /Users/superjinge/Documents/doc/Github/trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/channel-worker-v1.json`

## Review Gates

- Run `code-review-expert` (Headless Mode) during `trellis-check` (Phase 2.2).
- Run GitNexus `detect_changes()` in `Trellis` before committing.

## Rollback Points

- **`Trellis`**: Revert Campaign 3 commit across `packages/core/src/channel/**`, `packages/cli/src/commands/channel/**`, `ablation-store.ts` lock import, `channel-worker-v1.json`, and tests.
- **`trellis-hud`**: Revert Campaign 3 commit across `ChannelReader.swift`, `channel-worker-v1.json`, and `GoldenContractTests.swift`.
