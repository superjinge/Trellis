# State Machine Elevation Across Trellis & HUD (UX / DX / AX)

## Goal

Eliminate all **39 implicit (or partially-explicit) state machines** across `/Users/superjinge/Documents/doc/Github/Trellis` and `/Users/superjinge/Documents/doc/Github/trellis-hud` through pure reducer **Modules**, cross-repo golden transition contracts, and thin shell **Adapters** — delivered sequentially as four independently verifiable campaigns (`#1 -> #2 -> #3 -> #4`) to elevate **UX**, **DX**, and **AX** simultaneously with zero breaking changes.

## Problem Statement

An exhaustive line-numbered audit ([state-machine-audit.md](./research/state-machine-audit.md)) across 54 Swift files in `trellis-hud` and the core/CLI/script/hook surface of `Trellis` identified concrete failure modes across all three experience axes:

1. **User Experience (UX)**:
   - `HUDUnixSocketServer` tears down and reopens all vnode watchers every 3 seconds forever on normal macOS installs (only 1 of 2 `defaultInboxDirs()` exists) and calls `Darwin.close(fd)` immediately after async `source.cancel()` (libdispatch FD-reuse UB).
   - `MermaidRenderService` omits `renderToken` checks on `evaluateJavaScript` and `takeSnapshot` callbacks (late callbacks from timed-out Job 1 corrupt/kill Job 2) and hangs silently for 12s if `webView == nil`.
   - `HUDPanelController` / `HUDStore` leave `isUpgradePopoverOpen` invisible to `collapse()`, click-outside, and `Esc`; overlapping `updatePanelFrame(animated: true)` calls clear `isProgrammaticFrameUpdate` early and persist intermediate frame sizes to `UserDefaults`; `isHovered` stays stuck after hover-expand.
   - `HUDStore.ingestHookEvent` bypasses `workspace.selectProject(_:)`, leaving Project A's tasks/specs/docs/history/upgrades alive under Project B; `isLoadingDoc` gets stuck `true` forever; `Copied` badges stay stuck in `LazyVStack`; batch upgrade checkboxes disappear permanently after run #1; `SessionRegistry`'s `.stale` state deletes itself one prune tick later.
2. **Developer Experience (DX)**:
   - ~65 scattered booleans, 6 asymmetric `Task?` handles, 16 mutable WebKit fields, and 3 duplicated buggy PID lockfiles (`openSync("wx")` 0-byte TOCTOU + `EPERM` lock theft) make transitions untestable without AppKit windows, sleeps, or flaky timing harnesses.
   - `trellis-hud` tests (`TrellisCoreTests`) link only `TrellisCore`, so state logic trapped in `TrellisHUDApp` cannot be unit-tested at all.
3. **Agent Experience (AX)**:
   - 4 incompatible task phase vocabularies and 3-way parent/child progress disagreement (`pythonOnlySkipProgress: true`) mean Python, TypeScript, and Swift report conflicting state for the same repository.
   - Channel supervisor's `terminalEmitted` stays permanently `true` after Turn 1 (Turn-2 crashes leave dead workers `"running"` forever), neither TS nor Swift guards terminal workers against late `turn_started`, and Swift's >2 MiB log tail truncation drops early `spawned` events.
   - Read-only `@mindfoldhq/trellis-core` `resolveExistingChannelRef` silently mutates `process.env.TRELLIS_CHANNEL_PROJECT`.
   - Unconsumed shell tickets degrade concurrent windows to unbound; OpenCode unconditionally steals tasks across worktrees; `cmd_start` permits starting archived/completed tasks; `update.ts` stamps `.version` before committing `.template-hashes.json`.

## Child Task Map (Sequential Execution: `#1 -> #2 -> #3 -> #4`)

| Order | Child Directory | Campaign | Priority | Status |
| :---: | --- | --- | :---: | --- |
| 1 | `12-31-sm-01-hud-daemons-session-core` | Campaign 1: HUD Daemons, Mermaid Renderer & Live Session Core | P0 | planning (first to start) |
| 2 | `12-31-sm-02-hud-presentation-pipelines` | Campaign 2: HUD Presentation, Pointer Gestures & Multi-Store Pipelines | P1 | planning |
| 3 | `12-31-sm-03-channel-workers-locks` | Campaign 3: Channel Worker Lifecycle, Supervisor Integrity & Atomic Locks | P1 | planning |
| 4 | `12-31-sm-04-task-workflow-cli-contracts` | Campaign 4: Unified Task Lifecycle, Session Binding, Workflow & CLI Transactions | P2 | planning |

## Cross-Child Acceptance Criteria

- **AC-1 (Campaign 1 — owned by `12-31-sm-01-hud-daemons-session-core`)**:
  - Zero libdispatch FD-close UB and zero 3-second vnode watcher thrashing in `HUDUnixSocketServer`; explicit `ServerLifecycle`, bound-socket tracking before `unlink`, and stop-gated `clientReadQueue` delivery.
  - Explicit `WatcherState` in `FSEventsWatcher` and per-project `[String: WorkspaceChangeScope]` inside `WorkspaceChangeBatch` (+ dotted task folder support).
  - Pure `MermaidRenderMachine` **Module** in `TrellisCore` with `token` guards on JS, snapshot, and `"ready"` signals plus Swift `Task` cancellation; `MermaidDiagramView` acts as a thin **Adapter**.
  - `SessionRegistry` `.stale` grace window (`staleSince`), same-second ordering/tie-breaking, clearable `taskId`, decoupled `FocusEngine` hold clock (`focusAcquiredAt`), strict `>` anti-ping-pong, and consistent `FocusSnapshot`.
  - `contracts/golden/session-lifecycle-v1.json` (mirrored to `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/`) passes in `TrellisCoreTests`; `trellis-hud` `./scripts/build-and-test.sh` and `./scripts/bundle-app.sh` pass.
- **AC-2 (Campaign 2 — owned by `12-31-sm-02-hud-presentation-pipelines`)**:
  - Pure `HUDPresentationMachine`, `PointerGestureMachine`, and `WorkspacePipelinePolicy` **Modules** in `TrellisCore` enforcing mutually-exclusive `HUDOverlay`, animation generation counter, Esc/click-outside handling for Upgrade popover, gesture cancellation on hotkeys/mode switch, `DocumentLoadState`, and merged incremental refresh plans.
  - `HUDStore.ingestHookEvent` routes auto-follow exclusively through `workspace.selectProject(_:)`.
  - Coordinated `HUDHistoryStore` (`historyTask`↔`searchTask` cancellation, single query truth), resettable `batchUpdateItems` (checkboxes never permanently disappear), project-scoped action/spec-check/upgrade guards with mutual exclusion, and all Tier-3 view fixes (`StepDisplayMode`, `Copied` `.onDisappear`, `DraggableSplitView` divider `.onDisappear`, `MarkdownRendererView` `Equatable`, shared `StatusPulseIndicator`, `DocsSpecTabView` & `LiveChannelTabView` filter resets, `HistoryTabView` preview loader fixes).
  - Deterministic `TrellisCoreTests` + `./scripts/build-and-test.sh` + `./scripts/bundle-app.sh` pass.
- **AC-3 (Campaign 3 — owned by `12-31-sm-03-channel-workers-locks`)**:
  - Single atomic advisory lock (`temp + linkSync`, `EPERM`-safe) in `packages/core` reused by `packages/cli/src/commands/channel/store/lock.ts` and `packages/cli/src/utils/ablation-store.ts`.
  - Multi-turn `terminalEmitted` fix (Turn-2 crash synthesizes terminal `error`), terminal-state absorption in both TS `reduceWorkerRegistry` and Swift `ChannelReader`, respawn `consumedInputSeq` reset, `interrupted.outcome` fidelity, `channelKill` dead-supervisor terminal event, `channelRm` `.worker-pid` cleanup, `channelRun` watch-before-send & `supervisor:` filter, locked `renameThread`, `spawnWorker` rollback, and `reconcileWorkerLiveness` missing/inner PID checks.
  - Zero `process.env.TRELLIS_CHANNEL_PROJECT` mutation in `resolveExistingChannelRef`.
  - Swift >2 MiB log scan preserves `spawned`/`rename` headers and symlink-normalizes `projectKey(for:)`.
  - `contracts/golden/channel-worker-v1.json` passes identically in both `Trellis` Vitest and `trellis-hud` XCTest; full core/CLI build, lint, typecheck, and test pass.
- **AC-4 (Campaign 4 — owned by `12-31-sm-04-task-workflow-cli-contracts`)**:
  - `contracts/golden/task-lifecycle-v1.json` passes identically across Python (`pytest`/`hypothesis`), TS (`vitest`/`fast-check`), and Swift (`swift test`); `pythonOnlySkipProgress` is removed from `task-hierarchy-v1.json`; `workflow-selection-v1.json` covers frontmatter capability parity.
  - `cmd_start` rejects archived/completed tasks; `cmd_create --force` guards against orphaning children; transactional `cmd_archive` & DAG links; unified `children_progress` across `tasks.py`, `session_context.py`, and Swift `TaskHierarchy`.
  - Atomic/consumed shell tickets + flag-order parsing + stale-session GC TTL in `active_task.py`; OpenCode `code_root` single-session guard; AGY dedup ordering fix; case-insensitive `guard-workflow-write.py`.
  - `update.ts` commits hashes before stamping `.version`, uses ms/unique backup dirs, prunes `userDeletedFiles`, and distinguishes corrupt vs missing hashes; `ablation-store.ts` enforces transition table and supports `"conflict"` recovery; `add_session.py` fixes uncommitted identical payloads & branch-hint ordering; sticky `file-writer.ts` and SQLite module-singleton `slot` globals removed.

## Constraints & Out of Scope

- **Zero breaking changes**: preserve 100% compatibility for `task.json`, `events.jsonl`, `HookEvent` NDJSON/socket/inbox wire format, `trellis-card-hook` / `trellis` / `task.py` CLI flags and exit codes, `HUDStore` forwarded properties, and `@mindfoldhq/trellis-core` public exports.
- **No external FSM frameworks** (no TCA, no XState, no class-per-flag boilerplate).
- Execute campaigns strictly sequentially (`#1 -> #2 -> #3 -> #4`); do not start blocked children concurrently.
- Leave unrelated untracked files in `Trellis` (`.idea/`, `pi-agy-workflow-review.md`) untouched.
