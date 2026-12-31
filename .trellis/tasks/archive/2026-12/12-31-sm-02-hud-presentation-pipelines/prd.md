# Campaign 2: HUD Presentation, Pointer Gestures & Multi-Store Pipelines

## Task Contract

- **Blocked by**: `12-31-sm-01-hud-daemons-session-core`
- **Owned Files / Boundary**:
  - `trellis-hud`:
    - `Sources/TrellisCore/Runtime/HUDPresentationMachine.swift` (new)
    - `Sources/TrellisCore/Runtime/PointerGestureMachine.swift` (new)
    - `Sources/TrellisCore/Runtime/WorkspacePipelinePolicy.swift` (new)
    - `Sources/TrellisCore/IPC/HookInstaller.swift`
    - `Sources/TrellisHUDApp/Windowing/HUDPanelController.swift`
    - `Sources/TrellisHUDApp/App/HUDStore.swift`
    - `Sources/TrellisHUDApp/App/Stores/HUDWorkspaceStore.swift`
    - `Sources/TrellisHUDApp/App/Stores/HUDHistoryStore.swift`
    - `Sources/TrellisHUDApp/App/Stores/HUDUpgradeStore.swift`
    - `Sources/TrellisHUDApp/App/Stores/HUDRuntimeStore.swift`
    - `Sources/TrellisHUDApp/Views/Workbench/{WorkbenchContainerView,FlowTabView,DocsSpecTabView,HistoryTabView,LiveChannelTabView,ProjectUpgradePopoverView,MarkdownRendererView,WorkbenchStyleHelpers}.swift`
    - `Sources/TrellisHUDApp/Views/Ambient/{NotchAmbientView,EdgePillAmbientView}.swift`
    - `Sources/TrellisHUDApp/Views/Settings/SettingsPopoverView.swift`
    - `Tests/TrellisCoreTests/HUDPresentationAndGestureTests.swift` (new)
    - `Tests/TrellisCoreTests/WorkspacePipelinePolicyTests.swift` (new)
- **Interfaces — Produces**:
  - `HUDPresentationMachine` (`PresentationState`, `HUDOverlay`, `PresentationEvent`, `PresentationEffect`, `reduce`) in `TrellisCore`.
  - `PointerGestureMachine` (`PointerGesture`, `PointerEvent`, `PointerEffect`, `reduce`) in `TrellisCore`.
  - `WorkspacePipelinePolicy` (`DocumentLoadState`, `PendingIncrementalRefresh`, `RefreshCancellationPlan`) in `TrellisCore`.
  - Richer `HookInstallStatus` detecting Codex `config.toml`, binary existence, and partial/degraded DSH installs.
- **Interfaces — Consumes**:
  - Campaign 1 `WorkspaceChangeBatch.scopesByProject`, `WorkspaceRefreshPlan.merging(_:)`, `SessionRegistry`, and `FocusEngine` (`focusAcquiredAt`).
  - Existing `HUDStore` forwarded property surface (100% preserved for Views & callers).
- **Observable Verification**:
  - `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh` passing all existing + new `HUDPresentationAndGestureTests` and `WorkspacePipelinePolicyTests`.

---

## Problem & Root Cause (Audit IDs: A1, A2, A3, A5, A7, B3–B13, C1 store/view)

1. **Windowing & Pointer Gestures (A1, A2, A3)**: `isUpgradePopoverOpen` is ignored by `collapse()`, click-outside, and `Esc`; simultaneous Settings + Upgrade popovers possible; overlapping `updatePanelFrame(animated: true)` clears `isProgrammaticFrameUpdate` early and corrupts persisted `workbenchSize`; `isHovered` stuck `true` after hover-expand; triple `Esc` collision hijacks `TextField`s; re-entrant `NSOpenPanel`; hotkeys mid-drag fail to cancel `FirstMouseHostingView` gestures; `NSCursor.set()` fights `DraggableSplitView`'s `push()`/`pop()` and collapsing sidebar leaks `resizeLeftRight`.
2. **Cross-Store Auto-Follow & Async Pipeline Races (B3–B5, B6, B7)**:
   - **Critical**: `HUDStore.ingestHookEvent` (`:833-841`) assigns `workspace.selectedProjectPath` directly, bypassing `selectProject(_:)` and leaving Project A's tasks/specs/docs/history/upgrades alive under Project B.
   - Asymmetric 6-task cancellation in `HUDWorkspaceStore` (`refreshSelectedProjectDetails` & `refreshSelectedProjectIncremental` fail to cancel `refreshTask`); rapid FSEvents drop active-task/sidebar refreshes; `applyArchivedTasks` lacks project guard.
   - `isLoadingDoc` permanently stuck `true` when switching to a doc-less task/project mid-load; A→B→A load race; `nil` collapsed to `""`.
   - `HUDHistoryStore` `historyTask`↔`searchTask` race clobbers search results; duplicate `searchText`/`historyQuery`; missing `ensureValidSelection()`; `HistoryTabView` preview loader resets toggle on keystroke.
3. **Upgrades, Actions, Settings & Runtime Store (B8–B13, C1)**:
   - `batchUpdateItems` never cleared → checkboxes permanently disappear after batch run #1; uncancelled upgrade/spec-check tasks bleed spinners and overwrite clipboard; no mutual exclusion with `HUDStore.runningAction`.
   - `runAction(_:)` lacks project/task guard; `@State showActionOutput` dies on tab switch.
   - Uncancelled `refreshLaunchAtLoginStatus()` & double `refreshHookStatuses()` snap user toggles back; `HookInstaller` hides Codex half-install & DSH unrolled-back failures.
   - Single-slot toast lets info toasts drop 4.5s error toasts and hides collapsed toasts.
   - Uncancelled `refreshChannelsOnly()`, unbounded `alertedSessionTimestamps`, orphaned `selectedThreadFilter`.
4. **Tier-3 View Fixes (A5, A7)**: Copy-pasted 20ms breathing LED animation race; `FlowTabView` `(showAllWorkflowSteps, inspectedPhaseId)` contradiction; `Copied` badge stuck forever in `LazyVStack`; `MarkdownRendererView.==` ignores `onOpenURL`; `DocsSpecTabView` stale `specFilterQuery` hides deep-linked specs.

## Requirements

1. Extract pure `HUDPresentationMachine`, `PointerGestureMachine`, and `WorkspacePipelinePolicy` into `TrellisCore/Runtime/` with exhaustive tests in `TrellisCoreTests`.
2. Wire `HUDPanelController` and `FirstMouseHostingView` as thin **Adapters** over those machines (single animation generation counter, mutually exclusive `HUDOverlay`, Upgrade popover Esc/click-outside handling, TextField-safe Esc, gesture cancellation on hotkey/mode/collapse, hover clear on expand/collapse, modal ref-count).
3. Route `HUDStore.ingestHookEvent` auto-follow strictly through `workspace.selectProject(_:)` and follow up with target `event.taskId` selection.
4. Eliminate all async race conditions across `HUDWorkspaceStore`, `HUDHistoryStore`, `HUDUpgradeStore`, `HUDRuntimeStore`, and `HUDStore` (merged incremental/sidebar refresh plans, `DocumentLoadState`, `historyTask`↔`searchTask` cancellation, resettable `batchUpdateItems`, project-scoped action/upgrade/spec-check mutual exclusion, store-owned `showActionOutput`, cancelled stale settings refreshes, error-priority toast queue).
5. Upgrade `HookInstaller.HookInstallStatus` (Codex `config.toml` + binary existence + DSH rollback + safe executable resolution) and apply all Tier-3 view fixes (`StatusPulseIndicator`, `StepDisplayMode`, `Copied` reset, `DraggableSplitView` cursor cleanup, `MarkdownRendererView` `Equatable`, deep-link filter resets, `LiveChannelTabView` thread filter reset, `HistoryTabView` `.task(id:)`).

## Acceptance Criteria

- **AC-2.1**: `HUDPresentationAndGestureTests` proves mutually exclusive overlays (`.settings`/`.upgrade`/`.systemModal`), `Esc` & click-outside dismiss `.upgrade` without collapsing workbench, overlapping frame animations keep programmatic guard until the **latest** generation finishes, `isHovered` resets on expand/collapse, and mid-drag hotkeys cancel pointer gestures cleanly.
- **AC-2.2**: `WorkspacePipelinePolicyTests` proves rapid incremental FSEvents merge flags (never drop active-task or sidebar reloads), `DocumentLoadState` never sticks `.loading` and rejects stale A→B→A completions, and `missing` is distinct from empty.
- **AC-2.3**: `HUDStore.ingestHookEvent` auto-follow resets sub-stores identically to manual `selectProject(_:)`; `batchUpdateItems` can be reset/re-selected after a batch run; `runAction` ignores stale completions from prior project/task and coordinates mutual exclusion with upgrades.
- **AC-2.4**: All Tier-3 view bugs fixed (no stuck `Copied` badge, no leaked split cursor, shared `StatusPulseIndicator` without 20ms sleep race, `MarkdownRendererView` preserves `onOpenURL` base identity, `HistoryTabView` avoids transcript reload on keystroke).
- **AC-2.5**: `./scripts/build-and-test.sh` and `./scripts/bundle-app.sh` pass with zero regressions and 100% preserved `HUDStore` public API.

## Non-Goals

- Do **not** adopt TCA or any external Swift architecture dependency.
- Do **not** alter `Trellis` TS/Python files or `ChannelReader.swift` (owned by Campaigns 3–4).
