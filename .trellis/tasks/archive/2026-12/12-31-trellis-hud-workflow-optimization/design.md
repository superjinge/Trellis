# Master Architecture & Task DAG — Trellis, HUD & Workflow Optimization Roadmap

## Design Approach

This umbrella task coordinates four sequential campaigns across two repositories (`Trellis` and `trellis-hud`). Rather than mixing horizontal rewrites, each child delivers an independently verifiable vertical outcome with explicit cross-child interfaces so later refactors inherit the fast feedback loops and safety nets built by earlier ones:

1. **Campaign 1 (`opt-01-hotpath-perf`)** eliminates the most painful runtime waste immediately with surgical **Interface**-preserving changes (`cli/index.ts` lazy imports; `TrellisCore` `WorkspaceChangePolicy` + `ProjectScanner` stat-validated archive cache).
2. **Campaign 2 (`opt-02-property-tests-contracts`)** establishes property-based tests and cross-repo golden fixtures as the safety net before large-scale structural edits.
3. **Campaign 3 (`opt-03-dedup-and-deepening`)** consolidates duplicated `shared-hooks` logic and deepens `update.ts` and `HUDStore.swift` behind the seams proven by Campaigns 1–2.
4. **Campaign 4 (`opt-04-workflow-spec-slimming`)** migrates enforceable spec rules into executable checks, adds fast-exit paths on the consolidated hook runtime, and formalizes Fast-Track vs Full-Track workflows.

## Master Task DAG

| Slug | Mode | Blocked by | Owned Boundary | Produces -> Consumes | Parent AC |
| --- | --- | --- | --- | --- | --- |
| `12-31-opt-01-hotpath-perf` | Mode A (Vertical Performance Slice) | `none` | `Trellis`: `packages/cli/src/cli/index.ts`, `packages/cli/test/commands/cli-startup.test.ts`; `trellis-hud`: `Sources/TrellisCore/Runtime/WorkspaceChangePolicy.swift`, `Sources/TrellisCore/Scanner/ProjectScanner.swift`, `Sources/TrellisHUDApp/App/Services/FSEventsWatcher.swift`, `Sources/TrellisHUDApp/App/AppDelegate.swift`, `Sources/TrellisHUDApp/App/HUDStore.swift`, `Tests/TrellisCoreTests/WorkspaceChangeAndCacheTests.swift` | Produces: `shouldLoadChannelSubtree(argv:)`, `WorkspaceChangeScope`, `WorkspaceChangeBatch`, `WorkspaceChangeClassifier`, `WorkspaceRefreshPlan`, `ProjectScanner.scanRuntimeSessions(projectPath:)`, `ProjectScanner.clearArchiveCache()`, `HUDStore.handleWorkspaceChange(_:)` -> Consumes: existing CLI command modules, `HUDDataProvider`, `TaskHierarchy`, `WorkspaceSelectionPolicy` | AC-1 |
| `12-31-opt-02-property-tests-contracts` | Mode A (Verification & Contract Slice) | `12-31-opt-01-hotpath-perf` (sequential execution order) | `Trellis`: `packages/core/test/property/**`, `packages/cli/test/property/**`, `.trellis/scripts/tests/property/**`, shared `contracts/golden/**` fixtures; `trellis-hud`: `Tests/TrellisCoreTests/GoldenContractTests.swift` | Produces: `fast-check` + `hypothesis` property test suites and versioned JSON golden contract fixtures -> Consumes: Trellis `.gitignore`/SQLite/task-store/UTF-8 modules and `trellis-hud` `ProjectScanner`/`TaskHierarchy`/`SpecAndGitAnalyzer`/`HookEventParser` | AC-2 |
| `12-31-opt-03-dedup-and-deepening` | Mode B (Deduplication & Deepening Refactor) | `12-31-opt-02-property-tests-contracts` | `Trellis`: `packages/cli/src/templates/shared-hooks/**`, `packages/cli/src/commands/update/**`, `packages/cli/src/commands/update.ts`; `trellis-hud`: `Sources/TrellisHUDApp/App/HUDStore.swift` and extracted sub-stores | Produces: single shared-hooks runtime engine (0 cross-file duplicated helpers), deepened `update` sub-modules, decomposed `HUDStore` sub-stores -> Consumes: Campaign 1 `WorkspaceChangeScope` / `WorkspaceRefreshPlan` / `HUDStore.handleWorkspaceChange(_:)` and Campaign 2 property tests & golden fixtures | AC-3 |
| `12-31-opt-04-workflow-spec-slimming` | Mode A (Governance & Hook Fast-Path Slice) | `12-31-opt-03-dedup-and-deepening` | `Trellis`: `.trellis/spec/**`, `.trellis/workflow.md`, `.trellis/workflows/**`, hook fast-path entry guards in consolidated shared-hooks runtime, `spec_check.py` / executable checks | Produces: executable spec checks, hook fast-exit paths (no-active-task / non-target-path), Fast-Track vs Full-Track workflow tier definitions -> Consumes: Campaign 2 golden fixtures/property checks and Campaign 3 consolidated shared-hooks runtime | AC-4 |

## Cross-Child Contract Matrix

| Producer Child | Exported Contract (Character-Exact) | Consumer Child(ren) | Parity Guarantee |
| --- | --- | --- | --- |
| `12-31-opt-01-hotpath-perf` | `WorkspaceChangeScope`, `WorkspaceChangeBatch`, `WorkspaceChangeClassifier`, `WorkspaceRefreshPlan`, `HUDStore.handleWorkspaceChange(_ batch: WorkspaceChangeBatch)` | `12-31-opt-03-dedup-and-deepening` | Extracted `HUDStore` sub-stores keep `handleWorkspaceChange(_:)` as the single FSEvents ingress **Seam**. |
| `12-31-opt-01-hotpath-perf` | `ProjectScanner.scanRuntimeSessions(projectPath: String) -> [String: [String]]`, `ProjectScanner.clearArchiveCache()` | `12-31-opt-03-dedup-and-deepening` | `WorkspaceStore` consumes the same stat-validated cache surface without re-implementing archive traversal. |
| `12-31-opt-02-property-tests-contracts` | Property test suites (`fast-check` + `hypothesis`) and shared JSON golden contract fixtures | `12-31-opt-03-dedup-and-deepening`, `12-31-opt-04-workflow-spec-slimming` | Refactoring `shared-hooks`, `update.ts`, `HUDStore.swift`, and specs must keep all Campaign 2 properties and golden fixtures green. |
| `12-31-opt-03-dedup-and-deepening` | Consolidated `shared-hooks` runtime module (replacing 26 duplicated helpers across 5 hook scripts) | `12-31-opt-04-workflow-spec-slimming` | Fast-exit guards for `PreToolUse` / `PreInvocation` are added once in the consolidated runtime rather than copy-pasted across 5 scripts. |

## Top-3 Cross-Slice Failure Modes

1. **Stale archive/session UI state in `trellis-hud` after incremental FSEvents routing**
   - **Owning child**: `12-31-opt-01-hotpath-perf`
   - **Mitigation**: Stat-validated `ArchiveTaskSignature` covering `(mtime, size)` of `task.json`, `prd.md`, `design.md`, `implement.md`, `implement.jsonl`, `check.jsonl`, directory mtime, and `research/` `.md` entries (handles in-place APFS edits); explicit `ProjectScanner.clearArchiveCache()` on manual force refresh; unit tests in `WorkspaceChangeAndCacheTests.swift`.
2. **CLI regression on `trellis channel --help`, `trellis help channel`, or `WorkflowCommandError` handling after lazy imports**
   - **Owning child**: `12-31-opt-01-hotpath-perf`
   - **Mitigation**: Pure `shouldLoadChannelSubtree(argv:)` helper loading `channel/index.js` when `"channel"` is the target command (including `help channel`), lightweight stub command otherwise so `--help` matches; dynamic `WorkflowCommandError` import inside every `workflow` action handler; `cli-startup.test.ts` validating help, version, flag parity, and error exit codes.
3. **Cross-repo semantic drift between Trellis (TS/Python) and `trellis-hud` (Swift) during refactors**
   - **Owning child**: `12-31-opt-02-property-tests-contracts` (enforced throughout `12-31-opt-03-dedup-and-deepening` and `12-31-opt-04-workflow-spec-slimming`)
   - **Mitigation**: Versioned JSON golden fixtures executed identically by Trellis tests and `trellis-hud` `GoldenContractTests.swift`.
