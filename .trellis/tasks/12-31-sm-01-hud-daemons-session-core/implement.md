# Campaign 1 Implementation Plan

> Authoritative 5-field Task Contract (`Blocked by`, `Owned Files / Boundary`, `Interfaces — Produces`, `Interfaces — Consumes`, `Observable Verification`) lives in [prd.md](./prd.md). Do not duplicate it here.

## Execution Order

### Gate 0 — Impact Analysis & Pre-Check
- [x] Confirm `Trellis` and `trellis-hud` working trees are clean except scoped changes.
- [x] Note: Campaign 1 edits only `contracts/golden/session-lifecycle-v1.json` (plus `packages/cli/test/property/golden-contracts.test.ts` schema validation) in `Trellis` (no TS/Python runtime symbols edited).

### Part A — Pure Core Reducers & Policies (`trellis-hud/Sources/TrellisCore`)
- [x] Create `Sources/TrellisCore/Runtime/MermaidRenderMachine.swift` (`RendererPhase`, `RendererState`, `RendererEvent`, `RendererEffect`, `reduce`).
- [x] Update `Sources/TrellisCore/Models/RuntimeModels.swift` (`AgentSessionState.staleSince: Date? = nil`, tolerant `init(from:)`).
- [x] Update `Sources/TrellisCore/Runtime/WorkspaceChangePolicy.swift` (`scopesByProject`, `WorkspaceRefreshPlan.merging(_:)`, dotted task folder support).
- [x] Update `Sources/TrellisCore/Runtime/SessionRegistry.swift` (`staleSince` grace window, same-second tie-breaking, `isTerminal` before substring checks, clearable `taskId`, normalized symlink lookup).
- [x] Update `Sources/TrellisCore/Runtime/FocusEngine.swift` (decoupled `focusAcquiredAt`, strict `>` anti-ping-pong, consistent `FocusSnapshot`, live session priority over `task.isDone`, case-insensitive status).
- [x] Update `Sources/TrellisCore/Models/MemoryModels.swift` & `Sources/TrellisCore/Scanner/SpecAndGitAnalyzer.swift` (CJK `softMaxChars` clamp removal, inline HTML comment handling, `LC_ALL=C` in `runGit`).
- [x] Update `Sources/TrellisCore/Scanner/AntigravitySummaryStore.swift` & `Sources/TrellisCore/Scanner/MemoryReader.swift` (remove `immutable=1`, add `fileSize` to `antigravityHeaderCache`).
- [x] Update `Sources/TrellisCore/IPC/ConfigStore.swift` (locked atomic RMW, `edgeVerticalRatio` clamp, preserving raw `socketPath` wire compatibility).
- [x] Update `Sources/TrellisCore/IPC/UnixSocketProtocol.swift` & `HookEventParser.swift` (atomic inbox claim, preserve on transient error, align `.runtime/sessions` before `.current-task` precedence, delimiter-safe session stem match, bare task ID support in runtime session files).
- [x] Update `Sources/TrellisCore/Runtime/TaskActionRunner.swift` (remove `--no-commit`-dropping archive fallback, TTL/invalidation for `cachedPythonLock`).

### Part B — Thin Shell Adapters (`trellis-hud/Sources/TrellisHUDApp`)
- [x] Refactor `Sources/TrellisHUDApp/App/Services/UnixSocketServer.swift` (explicit lifecycle, per-dir `inboxWatchers`, `setCancelHandler` FD close, `boundSocketPaths` unlink guard, stop-gated `clientReadQueue`, symlink-resolved default socket variants).
- [x] Refactor `Sources/TrellisHUDApp/App/Services/FSEventsWatcher.swift` (explicit `isStopped`, clear `watchedPaths` on stop, check `FSEventStreamStart` return, clear `pendingDebounce`).
- [x] Update `Sources/TrellisHUDApp/App/AppDelegate.swift` (skip hotkey registration on `InstallEventHandler` error, `.common` RunLoop mode for `stalePruneTimer`, early `observeReopenNotifications()`).
- [x] Refactor `Sources/TrellisHUDApp/Views/Workbench/MermaidDiagramView.swift` (delegate lifecycle to `MermaidRenderMachine`, token guard on JS & snapshot, immediate fail on `webView == nil`, `withTaskCancellationHandler`, `Phase.ready(NSImage)`).

### Part C — Golden Contract & Deterministic Tests
- [x] Create `Trellis/contracts/golden/session-lifecycle-v1.json` and mirror identically to `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/session-lifecycle-v1.json`.
- [x] Create `Tests/TrellisCoreTests/MermaidRenderMachineTests.swift`.
- [x] Create `Tests/TrellisCoreTests/SessionAndDaemonStateTests.swift`.
- [x] Update `Tests/TrellisCoreTests/WorkspaceChangeAndCacheTests.swift`, `Tests/TrellisCoreTests/GoldenContractTests.swift`, `Tests/TrellisCoreTests/WorktreeAndHierarchyTests.swift`, and `Tests/TrellisCoreTests/TrellisCoreTests.swift`.

### Part D — Verification
- [x] Run `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh`.
- [x] Verify fixture byte parity: `cmp /Users/superjinge/Documents/doc/Github/Trellis/contracts/golden/session-lifecycle-v1.json /Users/superjinge/Documents/doc/Github/trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/session-lifecycle-v1.json`.

## Review Gates

- [x] Run `code-review-expert` (Headless Mode) during `trellis-check` (Phase 2.2) across modified files in both repositories.
- [x] Verify no unintended files were modified.

## Rollback Points

- **`trellis-hud`**: Revert Campaign 1 commit touching `TrellisCore` runtime/core fixes, `UnixSocketServer`, `FSEventsWatcher`, `AppDelegate`, `MermaidDiagramView`, and tests.
- **`Trellis`**: Remove `contracts/golden/session-lifecycle-v1.json`.
