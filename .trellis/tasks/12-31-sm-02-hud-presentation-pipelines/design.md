# Campaign 2 Technical Design — HUD Presentation, Pointer Gestures & Multi-Store Pipelines

> Design vocabulary follows `codebase-design`: **Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**.

---

## Dependency Category & Seam Discipline (`DEEPENING.md`)

- `HUDPresentationMachine`, `PointerGestureMachine`, `WorkspacePipelinePolicy`: **In-process** pure **Modules** in `Sources/TrellisCore/Runtime/` (Foundation-only, `Sendable`).
- `HUDPanelController`, `FirstMouseHostingView`, `HUDStore`, sub-stores, and SwiftUI views: thin **Adapters** crossing that **Seam**.
- `HookInstaller`: **Local-substitutable** (temp HOME directories in tests).

---

## Module Designs

### 1. `HUDPresentationMachine` (`Sources/TrellisCore/Runtime/HUDPresentationMachine.swift` — new)
- **Interface**:
  - `enum HUDOverlay: Sendable, Equatable { case settings, upgrade, systemModal(depth: Int) }`
  - `struct PresentationState: Sendable, Equatable`: `isExpanded: Bool`, `isHovered: Bool`, `activeOverlay: HUDOverlay?`, `presentationMode: PresentationMode`, `animationGeneration: Int`, `isLiveResizing: Bool`, `hoverExpandPending: Bool`.
  - `enum PresentationEvent: Sendable`: `.hoverChanged(Bool)`, `.hoverDelayElapsed`, `.expandRequested`, `.collapseRequested`, `.toggleExpanded`, `.setOverlay(HUDOverlay?)`, `.openSystemModal`, `.closeSystemModal`, `.escapePressed(inTextField: Bool)`, `.outsideClick`, `.presentationModeChanged(PresentationMode)`, `.beginAnimation`, `.animationCompleted(generation: Int)`, `.liveResizeChanged(Bool)`.
  - `enum PresentationEffect: Sendable`: `.scheduleHoverExpand`, `.cancelHoverExpand`, `.updatePanelFrame(animated: Bool, generation: Int)`, `.updateKeyFocus(Bool)`, `.cancelActiveGesture`, `.setModalSuppressed(Bool)`, `.refreshSettingsStatus`.
  - `static func reduce(state: inout PresentationState, event: PresentationEvent) -> [PresentationEffect]`.
- **Key Invariants**:
  - `activeOverlay` is mutually exclusive (`.settings` and `.upgrade` can never both be open; `.systemModal(depth:)` ref-counts concurrent `NSOpenPanel`s).
  - `collapseRequested` clears `activeOverlay = nil` and `isHovered = false` and emits `.cancelActiveGesture`.
  - `escapePressed(inTextField: true)` lets AppKit/SwiftUI clear/defocus the field first; otherwise dismisses `activeOverlay` (including `.upgrade`!) before collapsing workbench.
  - `outsideClick` is ignored when `activeOverlay != nil || isLiveResizing`.
  - `isProgrammaticFrameUpdate` is derived as `activeAnimationGeneration != nil`: only `.animationCompleted(generation:)` matching the latest `animationGeneration` clears the guard.

### 2. `PointerGestureMachine` (`Sources/TrellisCore/Runtime/PointerGestureMachine.swift` — new)
- **Interface**:
  - `enum PointerGesture: Sendable, Equatable`: `.idle`, `.pillPressPending(startMouse: Point, startOrigin: Point)`, `.pillDragging(startMouse: Point, startOrigin: Point)`, `.windowResizing(edges: Int, startMouse: Point, startFrame: Rect)`.
  - Pure reducer handling `.mouseDown`, `.mouseDragged`, `.mouseUp`, `.cancel` (fired on any mode/expansion change from `HUDPresentationMachine`).
  - Eliminates dual-active drag+resize states and adds symmetric top-corner grab zones when `allowTopEdgeResize` is `true`.
- **Cursor Coordination**: Unified `NSCursor` ownership rule between `FirstMouseHostingView` and `DraggableSplitView` (prefer `NSCursor.push()`/`pop()` or SwiftUI `pointerStyle`/reset on divider unmount).

### 3. `WorkspacePipelinePolicy` (`Sources/TrellisCore/Runtime/WorkspacePipelinePolicy.swift` — new)
- **Interface**:
  - `enum DocumentLoadState: Sendable, Equatable`: `.idle`, `.loading(path: String, taskDir: String, generation: Int)`, `.loaded(path: String, taskDir: String, content: String)`, `.missing(path: String, taskDir: String)`.
  - `struct PendingIncrementalRefresh: Sendable, Equatable`: wraps Campaign 1's `WorkspaceRefreshPlan` with `merging(_:)` so rapid FSEvents accumulate flags (`refreshActiveTasks`, `refreshArchivedTasks`, `refreshSpecsAndGit`, `markHistoryDirty`, `refreshHistory`, `refreshSidebarProjectPaths`) rather than cancelling and dropping earlier work.
  - `struct ProjectScopedMutationState: Sendable, Equatable`: tracks a single active project-level mutation (`.idle`, `.taskAction(ActionKind, projectPath: String, taskId: String)`, `.specCheck(projectPath: String)`, `.singleUpgrade(TrellisUpdateMode, projectPath: String)`, `.batchUpgrade(projectPaths: [String])`), enforcing mutual exclusion between `task.py archive` and `trellis update` across `HUDStore` + `HUDUpgradeStore`.

### 4. Sub-Store & View Hardening
- **`HUDStore`**: Forwarded properties stay 100% intact for zero breaking changes. `ingestHookEvent` calls `workspace.selectProject(outcome.normalizedProject)` instead of assigning `selectedProjectPath` directly, then selects `event.taskId` once matching tasks are loaded. Own `showActionOutput: Bool` + `lastActionGeneration: Int` so tab switches never drop completed action drawers. Cancel prior `refreshLaunchAtLoginStatus()` / `refreshHookStatuses()` tasks before starting toggles/refreshes. Upgrade `statusToast` to keep error toasts from being clobbered by lower-priority info toasts and defer auto-dismiss while collapsed.
- **`HUDWorkspaceStore`**: Always cancel `refreshTask` on project switch / incremental override; accumulate pending incremental plans & sidebar paths using `WorkspacePipelinePolicy`; replace `selectedDocContent`/`isLoadingDoc` backing with `DocumentLoadState` + stored `docLoadTask` cancellation; guard `applyArchivedTasks(for:tasks:)` by `selectedProjectPath == projectPath`.
- **`HUDHistoryStore`**: Mutual cancellation between `historyTask` and `searchTask`; project-match guard on completions; single query source of truth (`historyQuery`); clear `isLoadingHistory` inside `applyLoadedSnapshot`.
- **`HUDUpgradeStore`**: Cancel & scope upgrade/spec-check tasks by project; clear `batchUpdateItems` via explicit "Done / Reset" or when re-opening batch mode after completion so checkboxes never disappear permanently; guard `upgradePopoverMode` when `showModeSwitcher` hides.
- **`HUDRuntimeStore`**: Cancel/sequence `refreshChannelsOnly()`; prune `alertedSessionTimestamps` when sessions expire; track `focusAcquiredAt` per `focusedTaskKey` and pass to Campaign 1's `FocusEngine`.
- **`HookInstaller`**: Extend `HookInstallStatus` with optional diagnostic fields (e.g., `health: HookHealth` — `.installed`, `.missing`, `.degraded(reason: String)`) keeping `installed`/`configExists`/`configPath` intact. Check Codex `config.toml`, verify executable exists on disk, roll back DSH files on `dsh plugin add` failure, and never fall back to GUI `TrellisHUD` binary in `resolveDefaultHookExecutable`.
- **Tier-3 View Fixes**:
  - Shared `StatusPulseIndicator` replacing duplicated 20ms `Task.sleep` loops in `NotchAmbientView` / `EdgePillAmbientView`.
  - `FlowTabView`: local `enum StepDisplayMode { case current, all, pinned(phaseId: String) }` reset on `selectedTask?.id` change.
  - `MarkdownCodeBlockView` & `MermaidDiagramView`: reset `copied = false` inside `.onDisappear`.
  - `DraggableSplitView`: attach `.onDisappear { popCursorIfNeeded() }` to `splitDivider` and reset drag state on cancel.
  - `MarkdownRendererView`: include `baseFilePath` / `taskId` identity in `==` so `onOpenURL` never binds a stale document.
  - `DocsSpecTabView`: clear `specFilterQuery` and expand matching groups on `openSpecInDocsTab`.
  - `LiveChannelTabView`: reset `selectedThreadFilter` when `selectedChannelId` changes or filtered thread vanishes.
  - `HistoryTabView`: fix `ArchivedTaskPreviewPane` `.document` → `.overview` stuck `isLoading`; remove `hasSearchQuery` from `MemorySessionPreviewPane` `.task(id:)`; call `ensureValidSelection()` on search/platform filter changes.

## Sketch-2 Comparison (`HUDPanelController` & `HUDStore`)
- *Chosen*: Pure `HUDPresentationMachine` + `PointerGestureMachine` + `WorkspacePipelinePolicy` in `TrellisCore/Runtime/`, keeping `HUDStore`'s forwarded API intact. High **Locality**, zero new dependencies, directly unit-testable via `swift test`.
- *Rejected*: Adopting TCA (massive churn, breaks SwiftUI ergonomics & `HUDStore` compatibility) or adding more boolean guards inside `HUDPanelController` (fails to eliminate representable illegal states).

## Testing Strategy
- `HUDPresentationAndGestureTests.swift`: Full transition matrix for overlays, Esc precedence, TextField safety, animation generation overlap, hover reset, modal ref-count, and mid-drag cancellation.
- `WorkspacePipelinePolicyTests.swift`: Merged incremental refresh plans, `DocumentLoadState` A→B→A & doc-less task transitions, `ProjectScopedMutationState` mutual exclusion.
