# Campaign 1: HUD Daemons, Mermaid Renderer & Live Session Core

## Task Contract

- **Blocked by**: `none`
- **Owned Files / Boundary**:
  - `trellis-hud`:
    - `Sources/TrellisCore/Runtime/MermaidRenderMachine.swift` (new)
    - `Sources/TrellisCore/Runtime/WorkspaceChangePolicy.swift`
    - `Sources/TrellisCore/Runtime/SessionRegistry.swift`
    - `Sources/TrellisCore/Runtime/FocusEngine.swift`
    - `Sources/TrellisCore/Models/RuntimeModels.swift`
    - `Sources/TrellisCore/Models/MemoryModels.swift`
    - `Sources/TrellisCore/Scanner/SpecAndGitAnalyzer.swift`
    - `Sources/TrellisCore/Scanner/AntigravitySummaryStore.swift`
    - `Sources/TrellisCore/Scanner/MemoryReader.swift`
    - `Sources/TrellisCore/IPC/ConfigStore.swift`
    - `Sources/TrellisCore/Runtime/TaskActionRunner.swift`
    - `Sources/TrellisHUDApp/App/Services/UnixSocketServer.swift`
    - `Sources/TrellisHUDApp/App/Services/FSEventsWatcher.swift`
    - `Sources/TrellisHUDApp/App/AppDelegate.swift`
    - `Sources/TrellisHUDApp/Views/Workbench/MermaidDiagramView.swift`
    - `Tests/TrellisCoreTests/SessionAndDaemonStateTests.swift` (new)
    - `Tests/TrellisCoreTests/MermaidRenderMachineTests.swift` (new)
    - `Tests/TrellisCoreTests/WorkspaceChangeAndCacheTests.swift`
    - `Tests/TrellisCoreTests/WorktreeAndHierarchyTests.swift`
    - `Tests/TrellisCoreTests/GoldenContractTests.swift`
    - `Tests/TrellisCoreTests/Fixtures/golden/session-lifecycle-v1.json` (new)
  - `Trellis`:
    - `contracts/golden/session-lifecycle-v1.json` (new canonical fixture mirrored to `trellis-hud`)
- **Interfaces — Produces**:
  - `MermaidRenderMachine` (`RendererState`, `RendererEvent`, `RendererEffect`, `reduce`) in `TrellisCore` (Foundation-only, `Sendable`).
  - Per-project `WorkspaceChangeBatch.scopesByProject: [String: WorkspaceChangeScope]` (preserving computed union `scope` + existing convenience init) and `WorkspaceRefreshPlan.merging(_:)`.
  - `AgentSessionState.staleSince: Date? = nil` (optional, backwards-compatible decoding), `SessionRegistry` `.stale` grace window & same-second ordering, clearable `taskId`.
  - `FocusEngine` decoupled `focusAcquiredAt` hold clock, strict `>` anti-ping-pong, consistent `FocusSnapshot`.
  - `contracts/golden/session-lifecycle-v1.json` canonical contract.
- **Interfaces — Consumes**:
  - Existing `TrellisCore` models (`HookEvent`, `AgentSessionState`, `FocusSnapshot`, `TaskSnapshot`, `SpecBudgetLimits`), `HUDDataProvider`, and `GoldenContractTests` harness.
- **Observable Verification**:
  - `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh` (all existing + new `SessionAndDaemonStateTests`, `MermaidRenderMachineTests`, `WorkspaceChangeAndCacheTests`, and `GoldenContractTests` green).
  - Verify `contracts/golden/session-lifecycle-v1.json` matches byte-for-byte between `Trellis` and `trellis-hud`.

---

## Problem & Root Cause (Audit IDs: A4, A6, B1, B2, B14, B15, C1 core, C2, C3, E7, E8 Swift)

1. **`HUDUnixSocketServer` (B1 — Critical + UB)**: Only 1 of 2 `defaultInboxDirs()` exists on normal macOS installs, so `inboxWatchSources.count < inboxDirs.count` (`UnixSocketServer.swift:244`) is permanently `true`, tearing down and reopening ALL vnode watchers every 3 seconds forever. Both `stopLocked()` (`:103-121`) and `reattachMissingVnodeWatchersLocked()` (`:271-274`) call `Darwin.close(fd)` immediately after async `source.cancel()` without `setCancelHandler` (libdispatch FD-reuse UB). `stopLocked()` unlinks sockets even if `start()` never ran or `bind()` failed; untracked `clientReadQueue.async` can deliver after `stop()`.
2. **`FSEventsWatcher` & `WorkspaceChangePolicy` (B2)**: `stopLocked()` leaves `watchedPaths` populated (same-path restart stays silently dead; different-path update during shutdown resurrects stopped stream). `WorkspaceChangeBatch` conflates a single flat `scope` across all `affectedProjectPaths`, forcing unselected Project A's `.activeTasks` to trigger Project B's reload. `isLikelyDirectoryPath` drops dotted task folders (`12-31-v0.8-fix`).
3. **`MermaidRenderService` & `MermaidRenderSignalParser` (A6)**: 16 mutable fields + 3 continuations. `evaluateJavaScript` (`:386-391`) and `takeSnapshot` (`:433-444`) omit `token == self.renderToken` checks (late callback from timed-out Job 1 corrupts/kills Job 2); `"ready"` bypasses token guard (`TrellisModels.swift:967-969`); `webView == nil` hangs 12s silently; no Swift `Task` cancellation; `MermaidDiagramView.Phase.ready` lacks `NSImage`.
4. **`SessionRegistry` & `FocusEngine` (C1, C2)**:
   - Ghost `.stale`: `prune()` sets `.stale` at `age > 300s` without recording `staleSince`; next tick checks `age > 90s` (`300 > 90`) and deletes immediately.
   - Same-second `timestamp` drops `UserPromptSubmit` after `Stop` and lets out-of-order events overwrite; `permission`/`question` checked before `isTerminal`; `taskId` can never clear; symlink lookup misses.
   - Split-brain `FocusSnapshot` (`status` from Session B while `focusedTaskKey`/`focusedProjectPath` point to Project A); hysteresis uses `lastChangedAt` instead of focus-acquisition time; non-strict `>=` ping-pongs equal-score tasks; `task.isDone` hides live sessions.
5. **Supporting Core/Daemon Hardening (A4, B14, B15, C3, E7, E8)**:
   - `AppDelegate`: hotkey registration runs despite failed `InstallEventHandler`; `stalePruneTimer` uses `.default` RunLoop mode; startup reopen race.
   - `ConfigStore`: unlocked RMW lost updates; unvalidated `edgeVerticalRatio`.
   - `TaskActionRunner`: archive fallback #3 (`[]`) silently drops `--no-commit` and commits; `cachedPythonLock` caches startup timeout forever.
   - `SpecAndGitAnalyzer` / `MemoryModels`: CJK byte-vs-char clamp on `softMaxChars`; inline HTML comment drops substantive lines; missing `LC_ALL=C` breaks `isValidRepository` on unborn repos.
   - `AntigravitySummaryStore` / `MemoryReader`: unsafe `immutable=1` WAL bypass; `antigravityHeaderCache` omits `fileSize`.
   - `UnixSocketProtocol` / `HookEventParser`: `drainQueue` deletes files on transient decode errors; FNV-1a socket hash lacks symlink resolution; reversed `.current-task` vs `.runtime/sessions` precedence vs `ProjectScanner`.
   - `HUDScreenPolicy`: optional hysteresis parameter for `.notch` display boundary crossings.

## Requirements

1. Eliminate FD-reuse UB and 3-second watcher thrashing in `HUDUnixSocketServer`, and guard `unlink`/`clientReadQueue` with explicit lifecycle state.
2. Add explicit `WatcherState` to `FSEventsWatcher` and per-project `scopesByProject` + `WorkspaceRefreshPlan.merging(_:)` to `WorkspaceChangePolicy` (plus dotted task dir support).
3. Extract pure `MermaidRenderMachine` into `TrellisCore/Runtime/`, enforcing token guards on JS, snapshot, and `"ready"`, handling `webView == nil` immediately, supporting Swift `Task` cancellation, and carrying `NSImage` in `MermaidDiagramView.Phase.ready(NSImage)`.
4. Fix `SessionRegistry` `.stale` grace window (`staleSince`), same-second precedence/tie-breaking, terminal check order, clearable `taskId`, and symlink lookup; fix `FocusEngine` decoupled `focusAcquiredAt` hold clock, strict `>` anti-ping-pong, consistent `FocusSnapshot`, live session priority over `task.isDone`, and case-insensitive `record.status`.
5. Lock C1 core session/focus rules in `contracts/golden/session-lifecycle-v1.json` (mirrored identically in both repos).
6. Apply targeted fixes across `AppDelegate`, `ConfigStore`, `TaskActionRunner`, `SpecAndGitAnalyzer`, `MemoryModels`, `AntigravitySummaryStore`, `MemoryReader`, `UnixSocketProtocol`, `HookEventParser`, and `HUDScreenPolicy`.

## Acceptance Criteria

- **AC-1.1**: `HUDUnixSocketServer` tracks attached vnode watchers per directory (never tears down healthy watchers when a second default dir is absent), closes FDs exclusively inside `setCancelHandler`, unlinks only sockets it actually bound, and suppresses post-`stop()` callbacks.
- **AC-1.2**: `FSEventsWatcher` never silently stays dead or resurrects after `stop()`; `WorkspaceChangeBatch` isolates scopes per project (Project A `.activeTasks` + Project B `.runtimeSession` plans `.runtimeSession`-only for selected Project B) and recognizes dotted task directories.
- **AC-1.3**: `MermaidRenderMachineTests` deterministically verifies late `jsError`/`snapshot`/stale `"ready"` callbacks with mismatched tokens are ignored, `webView == nil` fails immediately without 12s hang, cancelled waiters are removed from `queue`, and `MermaidDiagramView.Phase.ready(NSImage)` eliminates theme drift.
- **AC-1.4**: `SessionAndDaemonStateTests` + `GoldenContractTests` (`session-lifecycle-v1.json`) verify `.stale` survives for `registeredTimeoutSeconds` after entering `.stale`, same-second `UserPromptSubmit` after `Stop` is accepted (while stale non-terminal does not overwrite terminal), `FocusEngine` holds for `focusAcquiredAt` duration without ping-pong, and `FocusSnapshot` has no split-brain.
- **AC-1.5**: `TaskActionRunner` never drops `--no-commit` on archive fallback; `SpecBudgetLimits` preserves CJK `softMaxChars` independently from `hardMaxBytes`; `git` runs with `LC_ALL=C`; `ConfigStore` uses atomic locked RMW; `AntigravitySummaryStore` drops unsafe `immutable=1` WAL bypass.
- **AC-1.6**: `./scripts/build-and-test.sh` and `./scripts/bundle-app.sh` both pass cleanly.

## Non-Goals

- Do **not** modify `HUDPanelController`, `HUDStore`, `HUDWorkspaceStore`, `HUDHistoryStore`, `HUDUpgradeStore`, or `HUDRuntimeStore` (owned by Campaign 2).
- Do **not** modify `ChannelReader.swift` or any `Trellis` TS/Python runtime code (owned by Campaigns 3–4).
- Do **not** change `HookEvent` NDJSON / Unix socket wire schema or `trellis-card-hook` CLI flags.
