# Campaign 2 Implementation Plan

> Authoritative 5-field Task Contract (`Blocked by`, `Owned Files / Boundary`, `Interfaces — Produces`, `Interfaces — Consumes`, `Observable Verification`) lives in [prd.md](./prd.md). Do not duplicate it here.

## Execution Order

### Part A — Pure `TrellisCore` Reducers & `HookInstaller`
- [ ] Create `Sources/TrellisCore/Runtime/HUDPresentationMachine.swift`.
- [ ] Create `Sources/TrellisCore/Runtime/PointerGestureMachine.swift`.
- [ ] Create `Sources/TrellisCore/Runtime/WorkspacePipelinePolicy.swift`.
- [ ] Update `Sources/TrellisCore/IPC/HookInstaller.swift` (Codex `config.toml` check, binary existence check, DSH rollback, safe default executable fallback, flat-entry dedup, TOML comment/CRLF handling).

### Part B — Windowing & Store Adapters (`TrellisHUDApp`)
- [ ] Refactor `Windowing/HUDPanelController.swift` (`HUDPanelController` & `FirstMouseHostingView`) onto `HUDPresentationMachine` & `PointerGestureMachine`.
- [ ] Refactor `App/Stores/HUDWorkspaceStore.swift` (unified cancellation, merged incremental/sidebar plans, `DocumentLoadState`, project guard on `applyArchivedTasks`).
- [ ] Refactor `App/Stores/HUDHistoryStore.swift` (mutual `historyTask`↔`searchTask` cancellation, project guard, single query truth).
- [ ] Refactor `App/Stores/HUDUpgradeStore.swift` (project-scoped cancellable tasks, resettable `batchUpdateItems`, mode-switcher guard, mutual exclusion hook).
- [ ] Refactor `App/Stores/HUDRuntimeStore.swift` (sequenced `refreshChannelsOnly`, `alertedSessionTimestamps` pruning, `focusAcquiredAt` tracking).
- [ ] Update `App/HUDStore.swift` (route `ingestHookEvent` auto-follow through `workspace.selectProject(_:)`, `ProjectScopedMutationState` mutual exclusion, store-owned `showActionOutput`, cancel stale settings refreshes, error-priority toast queue).

### Part C — Tier-3 View Fixes
- [ ] Extract shared `StatusPulseIndicator` and update `NotchAmbientView.swift` & `EdgePillAmbientView.swift`.
- [ ] Update `WorkbenchContainerView.swift`, `FlowTabView.swift`, `DocsSpecTabView.swift`, `HistoryTabView.swift`, `LiveChannelTabView.swift`, `ProjectUpgradePopoverView.swift`, `MarkdownRendererView.swift`, `WorkbenchStyleHelpers.swift`, `SettingsPopoverView.swift`.

### Part D — Tests & Verification
- [ ] Create `Tests/TrellisCoreTests/HUDPresentationAndGestureTests.swift`.
- [ ] Create `Tests/TrellisCoreTests/WorkspacePipelinePolicyTests.swift`.
- [ ] Run `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh`.

## Review Gates

- Run `code-review-expert` (Headless Mode) during `trellis-check` (Phase 2.2) across modified files.
- Smoke-test key interactive flows mentally or live if available (Esc inside Upgrade popover & search field, switching projects during hook burst, batch upgrade reset, scrolling copied code blocks).

## Rollback Points

- Revert Campaign 2 commit in `trellis-hud` (all changes live inside `trellis-hud`).
