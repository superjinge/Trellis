# Campaign 1 Technical Design — HUD Daemons, Mermaid Renderer & Live Session Core

> Design vocabulary follows `codebase-design`: **Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**.

---

## Dependency Category & Seam Discipline (`DEEPENING.md`)

- `MermaidRenderMachine`, `WorkspaceChangePolicy`, `SessionRegistry`, `FocusEngine`: **In-process** (pure computation, zero I/O, zero AppKit/WebKit/Dispatch). Placed in `Sources/TrellisCore/Runtime/` so `TrellisCoreTests` exercises the exact **Interface** directly.
- `HUDUnixSocketServer`, `FSEventsWatcher`, `MermaidRenderService`, `AppDelegate`: thin imperative **Adapters** sitting at the OS/WebKit **Seam**.
- `ConfigStore`, `AntigravitySummaryStore`, `MemoryReader`, `SpecAndGitAnalyzer`, `TaskActionRunner`: **Local-substitutable** (temp dirs / local SQLite / git fixture repos in `TrellisCoreTests`).

---

## Module Designs

### 1. `MermaidRenderMachine` (`Sources/TrellisCore/Runtime/MermaidRenderMachine.swift` — new)
- **Interface**:
  - `enum RendererPhase: Sendable, Equatable`: `.cold`, `.bootingScript`, `.bootingWebView`, `.warmIdle`, `.renderingJS(token: Int, key: String)`, `.settling(token: Int, key: String, size: CGSize)`, `.snapshotting(token: Int, key: String, size: CGSize)`.
  - `struct RendererState: Sendable`: `phase`, `nextToken: Int`, `queue: [RenderJob]`, `waiterCounts: [String: Int]`, `booted: Bool`.
  - `enum RendererEvent: Sendable`: `.enqueue(key:source:theme:)`, `.cancelWaiter(key:waiterId:)`, `.scriptLoaded(html:)`, `.scriptMissing`, `.webViewReady(token:)`, `.jsSize(token:size:)`, `.jsError(token:message:)`, `.jsEvaluateFailed(token:message:)`, `.settleElapsed(token:)`, `.snapshotReady(token:)`, `.snapshotFailed(token:message:)`, `.timedOut(token:)`, `.processTerminated`, `.idleTeardownFired`.
  - `enum RendererEffect: Sendable`: `.loadScript`, `.openWebView(html:)`, `.evaluateJS(token:source:theme:)`, `.scheduleSettle(token:size:)`, `.takeSnapshot(token:size:)`, `.armTimeout(token:phase:)`, `.cancelTimeout(token:)`, `.scheduleIdleTeardown`, `.destroyWebView`, `.resolveJob(key:result:)`, `.failJob(key:message:)`.
  - `static func reduce(state: inout RendererState, event: RendererEvent) -> [RendererEffect]`.
- **Implementation**:
  - Every async callback event carries `token`; any mismatch against the active phase's `token` returns `[]` (no-op).
  - `MermaidRenderSignalParser.parse` also accepts `expectedToken` for `"ready"` during rendering (still accepts initial boot `"ready"` token `0` only while `.bootingWebView`).
  - `MermaidRenderService` holds the single `RendererState`, executes returned `[RendererEffect]` values, maps `key` to `[Waiter]` with `withTaskCancellationHandler`, fails immediately if `webView == nil` when handling `.evaluateJS`/`.takeSnapshot`, and `MermaidDiagramView` replaces `(phase, diagram)` with `enum Phase { case loading, ready(NSImage), failed(String) }`.
- **Sketch-2 Comparison**:
  - *Chosen*: Pure `MermaidRenderMachine` **Module** in `TrellisCore` + thin `MermaidRenderService` **Adapter**. High **Depth** & millisecond deterministic tests for every late-callback / crash / timeout interleaving.
  - *Rejected*: Patching `if token == self.renderToken` inline across 16 mutable fields in `MermaidDiagramView.swift`. Leaves `TrellisCoreTests` blind to WebKit lifecycle races and keeps continuation safety implicit.

### 2. `HUDUnixSocketServer` & `FSEventsWatcher` (Thin Lifecycle **Adapters**)
- **`HUDUnixSocketServer`**:
  - Replace parallel arrays with `private enum ServerLifecycle { case stopped, running }` and `private struct WatchedInbox { let url: URL; let source: DispatchSourceFileSystemObject; let fd: Int32 }` keyed in `private var inboxWatchers: [String: WatchedInbox] = [:]` plus `private var boundSocketPaths: Set<String> = []`.
  - `reattachMissingVnodeWatchersLocked()` checks **only** `inboxDirs` whose path is absent from `inboxWatchers` (and exists on disk), leaving healthy watchers untouched — **zero** 3s thrashing.
  - Every `DispatchSource` (`acceptSources`, `inboxWatchers`) registers `source.setCancelHandler { Darwin.close(fd) }` — FD is closed **only** after libdispatch finishes cancelling (zero FD-reuse UB).
  - `stopLocked()` sets `lifecycle = .stopped`, unlinks only `boundSocketPaths`, and `acceptPendingConnectionsLocked` / `clientReadQueue` re-check an atomic stop flag before invoking `onEvents`.
- **`FSEventsWatcher`**:
  - Explicit `private var isStopped: Bool = false` (one-shot after `stop()` to prevent shutdown resurrection). `stopLocked()` sets `isStopped = true`, clears `watchedPaths`, clears `pendingDebounce`/`pendingBatch`, and tears down `streamRef`. `updatePaths` checks `!isStopped`. Check return value of `FSEventStreamStart(stream)` and clear `streamRef` if `false`. Clear `pendingDebounce = nil` inside work item body.

### 3. `WorkspaceChangePolicy` (`Sources/TrellisCore/Runtime/WorkspaceChangePolicy.swift`)
- Add `public var scopesByProject: [String: WorkspaceChangeScope]` on `WorkspaceChangeBatch`, keeping `public var scope: WorkspaceChangeScope` as the computed/stored union (and preserving `init(scope:affectedProjectPaths:)` for compatibility).
- `planRefresh` evaluates `selected` project's own scope from `scopesByProject[selected]` independently from `otherProjects`.
- Add `public func merging(_ other: WorkspaceRefreshPlan) -> WorkspaceRefreshPlan` (consumed by Campaign 2's `HUDWorkspaceStore`).
- Allow dotted task folder names under `/.trellis/tasks/<dir>` when `<dir>` is checked via `FileManager` directory existence (or segment rules excluding temp/editor suffixes rather than rejecting every `.`).

### 4. `SessionRegistry` & `FocusEngine` (+ `session-lifecycle-v1.json`)
- **`AgentSessionState`**: Add `public var staleSince: Date? = nil` (optional Codable, backwards-compatible).
- **`SessionRegistry.prune(now:)`**:
  - When an active session exceeds `activeTimeoutSeconds`, set `status = .stale` AND `staleSince = now` (only on transition into `.stale`).
  - Retain `.stale` sessions until `now.timeIntervalSince(session.staleSince ?? session.updatedAt) > registeredTimeoutSeconds`.
- **`SessionRegistry.apply(_:)`**:
  - Add event-kind precedence helper (`SessionEventRank`) for same-second ties: explicit turn-start events (`UserPromptSubmit` / `before_agent` / `PreInvocation`) after terminal `Stop` start a new turn instead of being dropped; `SessionStart` is intentionally omitted from `turnStartEvents` so a late `SessionStart` cannot overwrite a fast `Stop` back to `.idle`, and out-of-order `PreToolUse`/`PostToolUse` at same second cannot overwrite `Stop`.
  - Check `isTerminal` BEFORE `permission`/`question` substring checks so `permission_completed` classifies as `.done`.
  - Non-terminal `isError: true` surfaces failed activity without misclassifying terminal vs active state; allow explicit `event.taskId == ""` to clear `session.taskId`.
  - Use `ConfigStore.normalizePath` consistently in `latestSession` and `activities(projectPath:)`.
- **`FocusEngine`**:
  - Introduce optional `focusAcquiredAt: Date? = nil` parameter (defaulting to `nil` to preserve signature compatibility with existing callers; updated cleanly in Campaign 2 `HUDRuntimeStore`).
  - Use strict `bestChallenger.score > current.score` for non-attention challengers (eliminates 8s equal-score ping-pong).
  - Derive `globalStatus` from the chosen `selected` candidate (or urgent session WITH matching `focusedProjectPath`/`focusedSessionId` so `FocusSnapshot` is never split-brain).
  - Check live `session.status.isAttentionRequired || session.status == .working` even when `task.isDone` so finishing/archiving sessions stay visible.
  - Lowercase `task.record.status` consistently.
- **`contracts/golden/session-lifecycle-v1.json`**: Vectors for `.stale` grace window, same-second `Stop` vs `UserPromptSubmit` vs late `PreToolUse`, `permission_completed`, focus hold clock, equal-score anti-ping-pong, and split-brain-free `FocusSnapshot`.

### 5. Tier-3 Core & Daemon Fixes
- `AppDelegate.swift`: Guard `RegisterEventHotKey` on `installStatus == noErr`; add `stalePruneTimer` to `RunLoop.main` with `.common` mode; register `reopenObserver` before first async launch work.
- `ConfigStore.swift`: Lock-guarded atomic RMW (`NSFileCoordinator` or temp-file + `rename` with flock); clamp `edgeVerticalRatio` to `0.08...0.92` on decode (reject NaN/Inf).
- `TaskActionRunner.swift`: Remove `[]` archive fallback that drops `--no-commit` (return explicit outdated-`task.py` error instead); add TTL/invalidation to `cachedPythonLock`.
- `MemoryModels.swift` & `SpecAndGitAnalyzer.swift`: Remove `min(softMaxChars, hardMaxBytes)` cross-unit clamp; strip inline `<!-- ... -->` segments before evaluating substantive lines in `isEmptySpecTemplate`; pass `LC_ALL=C` in `runGit`.
- `AntigravitySummaryStore.swift` & `MemoryReader.swift`: Remove unsafe `immutable=1` SQLite flag (always `mode=ro` with busy timeout); include `fileSize` in `antigravityHeaderCache` key.
- `UnixSocketProtocol.swift` & `HookEventParser.swift`: Use `resolvingSymlinksInPath()` in `ConfigStore.socketPath` (keep fallback check for legacy path only if different); claim inbox files via rename-to-`.processing` before read and avoid deleting on transient I/O errors; align `.runtime/sessions` before `.current-task` precedence with `ProjectScanner`.
- `HUDScreenPolicy.swift`: Keep default zero-hysteresis behavior unless caller passes hysteresis state.

## Testing Strategy (Replace, Don't Layer)

- `MermaidRenderMachineTests.swift`: Exhaustive pure transition tests (no WebKit, no sleeps).
- `SessionAndDaemonStateTests.swift`: `.stale` grace window, same-second tie-breaking, `FocusEngine` hysteresis & split-brain invariance, `SpecBudgetLimits` CJK, `isEmptySpecTemplate` inline comments, `ConfigStore` atomic RMW & `edgeVerticalRatio` clamp, `TaskActionRunner` `--no-commit` safety.
- `WorkspaceChangeAndCacheTests.swift`: Per-project `scopesByProject` isolation, `WorkspaceRefreshPlan.merging(_:)`, dotted task dir detection.
- `GoldenContractTests.swift`: Execute `session-lifecycle-v1.json` fixture.
