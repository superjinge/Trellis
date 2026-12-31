# Master Architecture & Task DAG — State Machine Elevation

> Design vocabulary follows `codebase-design`: **Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**.

## Architectural Strategy: Pure Reducer Core + Contracted Cross-Repo Machines + Thin Shell Adapters

Rather than pulling in an external FSM framework (TCA / XState) or wrapping trivial 2-state flags in boilerplate that fails the **Deletion Test**, we elevate UX, DX, and AX through three surgical tiers:

1. **Tier 1 — Deep Pure Reducer Modules (`In-Process`, Zero I/O)**:
   - Critical insight from `trellis-hud/Package.swift`: `TrellisCoreTests` links **only** `TrellisCore` (not `TrellisHUDApp`). Therefore, every pure Swift state-machine **Module** (`MermaidRenderMachine`, `HUDPresentationMachine`, `PointerGestureMachine`, `WorkspacePipelinePolicy`, `WorkspaceChangePolicy`, `SessionRegistry`, `FocusEngine`) MUST reside in `Sources/TrellisCore/Runtime/` (Foundation-only, `Sendable`, zero AppKit/SwiftUI/WebKit imports).
   - `TrellisHUDApp` components (`HUDPanelController`, `FirstMouseHostingView`, `HUDWorkspaceStore`, `MermaidRenderService`, `HUDUnixSocketServer`, `FSEventsWatcher`) become thin imperative **Adapters** sitting at that **Seam**, translating OS/UI/WebKit callbacks into events and executing returned `[Effect]` values.
   - In `Trellis`, the shared atomic advisory lock (`temp + linkSync`, `EPERM`-safe) becomes a single deep **Module** inside `packages/core` reused across channel and ablation callers.
2. **Tier 2 — Contract-Unify Cross-Language State Machines (`contracts/golden/`)**:
   - Extend the existing golden-fixture harness with transition-table contracts executed identically in `pytest`/`hypothesis`, `vitest`/`fast-check`, and `swift test`:
     - `contracts/golden/session-lifecycle-v1.json` (Campaign 1)
     - `contracts/golden/channel-worker-v1.json` (Campaign 3)
     - `contracts/golden/task-lifecycle-v1.json` + tightened `task-hierarchy-v1.json` & `workflow-selection-v1.json` (Campaign 4)
3. **Tier 3 — Surgical In-Place Fixes**:
   - Isolated bugs and 2-state UI flags that fail the **Deletion Test** for a full reducer (e.g., `Copied` badge reset on `.onDisappear`, `DraggableSplitView` divider `.onDisappear`, `MarkdownRendererView` `Equatable`, `LC_ALL=C` git invocation, CJK spec budget clamping, `process.env` mutation removal, sticky `file-writer.ts` globals) are fixed directly where **Locality** is highest.

## Master Task DAG

| Slug | Mode | Blocked by | Owned Boundary | Produces -> Consumes | Parent AC |
| --- | --- | --- | --- | --- | --- |
| `12-31-sm-01-hud-daemons-session-core` | Mode B (Pure Reducer + Daemon/Core Hardening) | `none` | `trellis-hud`: `TrellisCore/Runtime/{MermaidRenderMachine,WorkspaceChangePolicy,SessionRegistry,FocusEngine,TaskActionRunner}.swift`, `TrellisCore/Models/{RuntimeModels,MemoryModels}.swift`, `TrellisCore/Scanner/{SpecAndGitAnalyzer,AntigravitySummaryStore,MemoryReader}.swift`, `TrellisCore/IPC/ConfigStore.swift`, `TrellisHUDApp/App/Services/{UnixSocketServer,FSEventsWatcher}.swift`, `AppDelegate.swift`, `MermaidDiagramView.swift`, tests; `Trellis`: `contracts/golden/session-lifecycle-v1.json` | Produces: `MermaidRenderMachine`, per-project `WorkspaceChangeBatch`, `SessionRegistry` `staleSince` grace window, decoupled `FocusEngine` hold clock, `session-lifecycle-v1.json` -> Consumes: existing `TrellisCore` models & `HUDDataProvider` | AC-1 |
| `12-31-sm-02-hud-presentation-pipelines` | Mode B (Pure Reducer + Multi-Store Refactor) | `12-31-sm-01-hud-daemons-session-core` | `trellis-hud`: `TrellisCore/Runtime/{HUDPresentationMachine,PointerGestureMachine,WorkspacePipelinePolicy}.swift`, `TrellisCore/IPC/HookInstaller.swift`, `TrellisHUDApp/Windowing/HUDPanelController.swift`, `HUDStore.swift`, `Stores/{HUDWorkspaceStore,HUDHistoryStore,HUDUpgradeStore,HUDRuntimeStore}.swift`, Views & Ambient views, tests | Produces: `HUDPresentationMachine`, `PointerGestureMachine`, `WorkspacePipelinePolicy` (`DocumentLoadState`, merged incremental plan accumulator), richer `HookInstallStatus` -> Consumes: Campaign 1 per-project `WorkspaceChangeBatch`, `SessionRegistry`, `FocusEngine` | AC-2 |
| `12-31-sm-03-channel-workers-locks` | Mode B (Cross-Repo Runtime + Atomic Lock Consolidation) | `12-31-sm-02-hud-presentation-pipelines` | `Trellis`: `packages/core/src/channel/**`, `packages/cli/src/commands/channel/**`, `packages/cli/src/utils/ablation-store.ts` (lock reuse only), `contracts/golden/channel-worker-v1.json`, tests; `trellis-hud`: `Sources/TrellisCore/Scanner/ChannelReader.swift`, golden fixture & tests | Produces: shared atomic `lock.ts` (`temp + linkSync`, `EPERM`-safe), Turn-2-safe supervisor & terminal-absorbing worker reducers (TS + Swift), side-effect-free `resolveExistingChannelRef`, `channel-worker-v1.json` -> Consumes: existing channel event schema & `GoldenContractTests` harness | AC-3 |
| `12-31-sm-04-task-workflow-cli-contracts` | Mode B (Cross-Language Contract Unification + CLI Transactions) | `12-31-sm-03-channel-workers-locks` | `Trellis`: `contracts/golden/{task-lifecycle-v1,task-hierarchy-v1,workflow-selection-v1}.json`, `packages/core/src/{task,mem}/**`, `packages/cli/src/templates/trellis/scripts/**`, `shared-hooks/*`, `opencode/lib/trellis-context.js`, `packages/cli/src/commands/{init,update,ablate}.ts`, `update/*`, `utils/{template-hash,file-writer,ablation-store}.ts`, dogfood mirror sync, tests; `trellis-hud`: `TrellisCore/Scanner/{WorkflowParser,ProjectScanner,SpecAndGitAnalyzer}.swift`, `Models/TaskHierarchy.swift`, golden fixtures & tests | Produces: `task-lifecycle-v1.json`, unified `children_progress`, frontmatter workflow capability parity (TS/Python/Swift), atomic/consumed shell tickets, `update.ts` hashes-before-version, `AblationStatus` transition table & `"conflict"` recovery -> Consumes: Campaign 3 shared atomic lock (`lock.ts`) & Campaign 1–3 golden contract runners | AC-4 |

## Cross-Child Contract Matrix

| Producer Child | Exported Contract (Character-Exact) | Consumer Child(ren) | Parity Guarantee |
| --- | --- | --- | --- |
| `12-31-sm-01-hud-daemons-session-core` | `WorkspaceChangeBatch.scopesByProject: [String: WorkspaceChangeScope]` (+ compatibility `scope` union), `WorkspaceRefreshPlan.merging(_:)` | `12-31-sm-02-hud-presentation-pipelines` | `HUDWorkspaceStore` merges coalesced incremental FSEvents plans without dropping in-flight active-task or sidebar reloads. |
| `12-31-sm-01-hud-daemons-session-core` | Pure Foundation-only reducer pattern in `Sources/TrellisCore/Runtime/*.swift` (`State`, `Event`, `Effect`, `reduce`) | `12-31-sm-02-hud-presentation-pipelines` | `HUDPresentationMachine`, `PointerGestureMachine`, and `WorkspacePipelinePolicy` follow the identical testable **Seam**. |
| `12-31-sm-03-channel-workers-locks` | Shared atomic advisory lock (`withLock` / `acquireLock` / `releaseLock` using `temp + linkSync` + `EPERM`-safe `pidAlive`) in `packages/core/src/channel/internal/store/lock.ts` (re-exported cleanly for CLI internal use) | `12-31-sm-04-task-workflow-cli-contracts` | `ablation-store.ts` already delegates its project lock to the shared atomic lock in C3; C4 builds `AblationStatus` transitions on top without re-introducing lock duplication. |
| `12-31-sm-03-channel-workers-locks` | `contracts/golden/channel-worker-v1.json` | Ongoing cross-repo CI/verification | Both Vitest (`Trellis`) and XCTest (`trellis-hud`) execute identical transition vectors. |

## Top-4 Cross-Slice Failure Modes

1. **Backwards-incompatible changes to `WorkspaceChangeBatch` or `HookEvent` / `AgentSessionState` decoding**
   - **Owning child**: `12-31-sm-01-hud-daemons-session-core`
   - **Mitigation**: Keep `staleSince: Date? = nil` optional with default `nil`; preserve `WorkspaceChangeBatch(scope:affectedProjectPaths:)` convenience initializer and computed union `scope` while adding `scopesByProject`.
2. **Focus/project auto-follow regression or cross-store state bleed after routing through `selectProject(_:)`**
   - **Owning child**: `12-31-sm-02-hud-presentation-pipelines`
   - **Mitigation**: Ensure `selectProject(_:)` atomically resets task/doc/spec/history/upgrade sub-stores and cancels stale tasks before starting the new scan; follow up with `event.taskId` selection once the target project scan completes (or from cache if already selected).
3. **Channel worker shutdown race or `channel/store/lock.ts` import breakage in bundled CLI**
   - **Owning child**: `12-31-sm-03-channel-workers-locks`
   - **Mitigation**: Verify `@mindfoldhq/trellis-core` build precedes `@mindfoldhq/trellis` build/test; separate `turnCompleted` from `processExited` in `ShutdownController` so Turn-1 `done` never disables Turn-2 crash synthesis; run full `channel*.test.ts` + `channel-worker-v1.json`.
4. **Template/dogfood drift after editing `packages/cli/src/templates/**` in Campaign 4**
   - **Owning child**: `12-31-sm-04-task-workflow-cli-contracts`
   - **Mitigation**: Sync dogfood mirrors (`.trellis/scripts/`, `.agents/hooks/` where applicable) and verify `contracts/golden/task-lifecycle-v1.json`, `task-hierarchy-v1.json`, and `workflow-selection-v1.json` pass across Python, TS, and Swift in lockstep.
