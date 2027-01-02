# Journal - tangtaizong (Part 1)

> AI development session journal
> Started: 2026-12-31

---



## Session 1: Campaign 1: Hot-Path Performance (CLI lazy loading & HUD incremental refresh)
<!-- trellis-session: v=2 fp=722d6cc99cee113c -->

**Date**: 2026-12-31
**Task**: Campaign 1: Hot-Path Performance (CLI lazy loading & HUD incremental refresh)
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed Campaign 1 across Trellis and trellis-hud: lazy-loaded CLI commands and channel subtree (234.9ms -> 50.0ms median), routed HUD FSEvents by granular WorkspaceChangeScope, added stat-validated archive cache, updated quality-guidelines.md, and reinstalled TrellisHUD.app (trellis-hud commit 74ab698).

### Main Changes

- Trellis (f10305b5): lazy-loaded CLI commands and channel subtree in packages/cli/src/cli/index.ts with 6 subprocess integration tests and spec update in .trellis/spec/cli/backend/quality-guidelines.md.
- trellis-hud (74ab698): added WorkspaceChangePolicy, stat-validated ProjectScanner archive cache, granular HUDStore routing, and 3 unit tests; reinstalled and relaunched /Applications/TrellisHUD.app.

### Git Commits

| Hash | Message |
|------|---------|
| `f10305b5` | perf(cli): lazy-load CLI commands and channel subtree on demand |

### Testing

- [OK] Trellis: pnpm --filter @mindfoldhq/trellis build/lint/typecheck/test (100 files, 2194 tests passed); --version median 234.9ms -> 50.0ms.
- [OK] trellis-hud: ./scripts/build-and-test.sh and ./scripts/bundle-app.sh passed; codesign --verify --deep --strict OK.

### Status

[OK] **Completed**

### Next Steps

- Start Campaign 2 (12-31-opt-02-property-tests-contracts) in a new session.


## Session 2: Campaign 2: Property Tests, Formal Invariants & Cross-Repo Golden Contracts
<!-- trellis-session: v=2 fp=f1cc4e298aa42912 -->

**Date**: 2026-12-31
**Task**: Campaign 2: Property Tests, Formal Invariants & Cross-Repo Golden Contracts
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed Campaign 2 across Trellis (7bdfa257) and trellis-hud (31b7215): fixed 11 invariant counterexamples (C1-C11 incl. BigInt readSignedBE discovered by fast-check), extracted gitignore-merge.ts, added 6 seeded fast-check/hypothesis property suites, added 4 versioned cross-repo golden contracts mirrored byte-for-byte, updated conventions.md, and archived 12-31-opt-02-property-tests-contracts.

### Main Changes

- Trellis (7bdfa257): fixed sqlite-readonly.ts (C1-C4, C11), extracted packages/cli/src/utils/gitignore-merge.ts, hardened task DAG/list/display_status/NUL containment across 8 mirrored Python scripts (C5-C9), added 6 PBT suites and 4 golden fixtures under contracts/golden/, updated .trellis/spec/cli/unit-test/conventions.md.
- trellis-hud (31b7215): added ProjectScanner.truncateUTF8(_:maxBytes:) (C10), mirrored golden fixtures to Tests/TrellisCoreTests/Fixtures/golden/, added GoldenContractTests.swift, and excluded Fixtures in Package.swift.

### Git Commits

| Hash | Message |
|------|---------|
| `7bdfa257` | test(core,cli): add property-based tests, fix invariant counterexamples, and add cross-repo golden contracts |

### Testing

- [OK] Trellis: diff -rq empty; pnpm build/lint/typecheck/lint:py passed; core 25/25 files (429 passed | 1 skipped), cli 103/103 files (2203 passed), hypothesis 5/5 passed (4.47s); spec-check 0 hard errors.
- [OK] trellis-hud: ./scripts/build-and-test.sh PASS (incl. GoldenContractTests & sibling byte-parity); ./scripts/bundle-app.sh & codesign --verify --deep --strict OK.

### Status

[OK] **Completed**

### Next Steps

- Start Campaign 3 (12-31-opt-03-dedup-and-deepening) in a new session.


## Session 3: Campaign 3: Shared-Hooks Deduplication & Monolith Deepening
<!-- trellis-session: v=2 fp=4fe7850b2fc8d9f9 -->

**Date**: 2026-12-31
**Task**: Campaign 3: Shared-Hooks Deduplication & Monolith Deepening
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed Campaign 3 across Trellis (8241e390) and trellis-hud (b11eaee): consolidated 25 duplicated Python helpers into shared-hooks/_hook_runtime.py (8,756L -> 6,878L net -1,878L, 0 duplicate defs locked by AST test), decomposed commands/update.ts (3,346L -> 624L + 6 acyclic sub-modules with 100% export parity), decomposed trellis-hud HUDStore.swift (2,303L -> 973L + 5 Stores with handleWorkspaceChange intact), updated backend specs, and archived 12-31-opt-03-dedup-and-deepening.

### Main Changes

- Trellis (8241e390): added shared-hooks/_hook_runtime.py (912L, lazy-loaded subprocess/queue/threading, CLAUDE_PROJECT_DIR last), synced all 4 dogfood hook dirs (.agents/.claude/.cursor/.codex excl. Codex session-start.py), added AST zero-duplicate test; decomposed update.ts into 6 acyclic modules under commands/update/; isolated fetch in 2 unstubbed update() test files and added 30s timeout to 9-subprocess workflow-runtime-guardrails test; updated commands-update.md and cross-platform-and-hooks.md.
- trellis-hud (b11eaee): extracted HUDDataProvider, HUDHistoryStore, HUDRuntimeStore, HUDUpgradeStore, and HUDWorkspaceStore under Sources/TrellisHUDApp/App/Stores/, preserving 100% View/@Bindable/AppDelegate compatibility and removing 2 pre-existing force-unwraps.

### Git Commits

| Hash | Message |
|------|---------|
| `8241e390` | refactor(cli): consolidate shared-hooks runtime and deepen update command modules |

### Testing

- [OK] Trellis: diff -rq empty & 4 dogfood hook dirs synced; AST zero-duplicate {}; pnpm build/lint/typecheck/lint:py (0 errors, 78 warnings); pre-commit full vitest 103/103 files (2206/2206 passed); hypothesis 5/5 passed (4.05s); spec-check 49 soft / 0 hard; CLI --version 0.8.0-personal.8.
- [OK] trellis-hud: ./scripts/build-and-test.sh PASS (Swift 6 direct swiftc + TrellisCoreTestRunner); ./scripts/bundle-app.sh & codesign --verify --deep --strict build/TrellisHUD.app OK.

### Status

[OK] **Completed**

### Next Steps

- Start Campaign 4 (12-31-opt-04-workflow-spec-slimming) in a new session.


## Session 4: Campaign 4: Workflow, Spec & Hook Burden Reduction
<!-- trellis-session: v=2 fp=33532a1ce6a8af0d -->

**Date**: 2026-12-31
**Task**: Campaign 4: Workflow, Spec & Hook Burden Reduction
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed Campaign 4 across Trellis (0a3b6cb3) and marketplace submodule (f6647c4): eliminated all 49 spec soft warnings (963.7 KB -> 441.5 KB, 0 hard / 0 drift / 0 soft), migrated executable invariants to spec-invariants.test.ts, cut SessionStart payload (8,053 B -> 5,407 B) and warm latency (186.9ms -> 141.2ms), added main_worktree_root O(1) fast path, should_defer_global_hook fast return, and pre-import PreToolUse fast exits, unified Python/Pi/OpenCode artifact-first & task-first prompt parity, added Antigravity custom agent tools/mainAgent frontmatter, and codified Fast-Track vs Full-Track workflow tiers.

### Main Changes

- Trellis (0a3b6cb3): added O(1) .git-dir fast path in common/git.py:main_worktree_root(), workspace fast return in _hook_runtime.py:should_defer_global_hook(), pre-import POSIX-select fast exits in guard-workflow-write/inject-shell-session-context/inject-subagent-context, marker-first Antigravity repeat exit in inject-workflow-state.py, and single-git concurrent status probe in session-start.py; synced all 4 dogfood hook dirs (excl. Codex session-start.py).
- Trellis (0a3b6cb3): switched Python/Pi/OpenCode subagent injection to artifact-first budget (prd/design/implement -> jsonl) and task-first prompt order; added mainAgent: false and verified tools allowlists to Antigravity trellis-{implement,check,research}.md.
- Trellis (0a3b6cb3) & marketplace (f6647c4): added Fast-Track vs Full-Track triage matrix and slimmed Phase Index in workflow.md (3-way twin synced); added packages/cli/test/contracts/spec-invariants.test.ts and hook-fast-path.test.ts; slimmed all 49 soft-oversized specs (74 files, 18,946L -> 7,801L, 963.7 KB -> 441.5 KB).

### Git Commits

| Hash | Message |
|------|---------|
| `0a3b6cb3` | feat(hooks,workflow,spec): optimize hooks/git hot paths, fix Antigravity subagents, add Fast-Track/Full-Track tiers, and slim all 49 spec warnings |

### Testing

- [OK] spec-check --drift: 74 files | 7,801 lines | 441.5 KB | 0 hard, 0 drift, 0 soft; workflow-check & workflow validate --all OK.
- [OK] pnpm build, lint, typecheck, basedpyright (0 errors), pre-commit full Vitest (core 25/25, cli 105/105, 2220/2220 passed), hypothesis 5/5 (5.01s), CLI --version 51.5ms.
- [OK] Benchmarks: session-start 8,053 B -> 5,407 B & 186.9ms -> 141.2ms; iws inv=0 105.5ms -> 75.3ms & inv=3 57.9ms -> 44.0ms; PreToolUse 33.4–38.9ms.

### Status

[OK] **Completed**

### Next Steps

- All 4/4 campaigns in 12-31-trellis-hud-workflow-optimization are archived; decide whether to archive the parent umbrella task.


## Session 5: State Machine Elevation — Campaign 2: HUD Presentation, Pointer Gestures & Multi-Store Pipelines
<!-- trellis-session: v=2 fp=cded69dee85a6ebd -->

**Date**: 2026-12-31
**Task**: State Machine Elevation — Campaign 2: HUD Presentation, Pointer Gestures & Multi-Store Pipelines
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed Campaign 2 in trellis-hud (commit 91619ac): extracted HUDPresentationMachine, PointerGestureMachine, and WorkspacePipelinePolicy in TrellisCore; hardened HookInstaller and LaunchAtLoginManager; adapted HUDPanelController, HUDStore, and all 5 sub-stores; fixed 11 Tier-3 views; passed trellis-check Headless code-review-expert audit (3 P1 + 2 P2 fixed); and archived 12-31-sm-02-hud-presentation-pipelines.

### Main Changes

- trellis-hud (91619ac): added pure Foundation-only TrellisCore modules HUDPresentationMachine.swift, PointerGestureMachine.swift, and WorkspacePipelinePolicy.swift (DocumentLoaderState, PendingIncrementalRefresh, RefreshCancellationSet, ProjectScopedMutationState, ToastQueueState).
- trellis-hud (91619ac): hardened HookInstaller.swift (HookInstallHealth, diagnostics, Codex TOML CRLF/comment handling, DSH new-dir rollback, flat-entry dedup, safe default executable) and LaunchAtLoginManager.swift (dangling executable check, repair-on-sync, lexical normalizePath + pathsEquivalent, stderr logging on launchctl failure).
- trellis-hud (91619ac): adapted HUDPanelController.swift (presentation effects, pointer gestures, synchronous editable-only Escape routing, isApplyingImmediateFrame guard) and HUDStore + 5 sub-stores (selectProject auto-follow routing, cancellation matrix, merged incremental/sidebar plans, hold-until-exit mutation locks, resettable batchUpdateItems, store-owned showActionOutput, cancelled stale settings refreshes, error-priority toast queue, channel cancellation, focusAcquiredAt tracking).
- trellis-hud (91619ac): fixed 11 views incl. shared TimelineView StatusPulseIndicator, coordinated HUDCursorStack for DraggableSplitView + FirstMouseHostingView, StepDisplayMode, specDeepLinkGeneration filter/tree reset, HistoryTabView single historyQuery & preview fixes, LiveChannelTabView thread reset & openSettings(), MarkdownRendererView linkContextId equality, and copied reset on .onDisappear.

### Git Commits

(No commits - planning session)

### Testing

- [OK] trellis-check Headless Deep Stack Audit: PASS (27/27 files reviewed; fixed 3 P1 bugs: isApplyingImmediateFrame guard, HUDCursorStack single-frame coordination, projectsCatalogTask cancellation; fixed 2 P2 bugs: editable-only NSTextView Escape check, DocumentLoaderState.setLoadingOverride activeGeneration sync).
- [OK] trellis-hud: ./scripts/build-and-test.sh (direct swiftc -swift-version 6 across 4 targets, all 9 new Campaign 2 tests registered in TrellisCoreTestRunner.runAll()), ./scripts/bundle-app.sh, and codesign --verify --deep --strict build/TrellisHUD.app all exited 0.

### Status

[OK] **Completed**

### Next Steps

- Start Campaign 3 (12-31-sm-03-channel-workers-locks) under 12-31-state-machine-elevation (2/4 done).


## Session 6: State Machine Elevation Campaign 3: Channel Worker Lifecycle, Supervisor Integrity & Atomic Locks
<!-- trellis-session: v=2 fp=94520cc9345e1cb0 -->

**Date**: 2026-12-31
**Task**: State Machine Elevation Campaign 3: Channel Worker Lifecycle, Supervisor Integrity & Atomic Locks
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed Campaign 3 across Trellis (4bf58c85) and trellis-hud (46c40e4): consolidated all 3 advisory PID locks into core temp+linkSync with .steal mutex and EPERM-safe pidAlive, hardened worker-state.ts and ChannelReader.swift with terminal absorption/respawn reset/interrupted.outcome fidelity/stale turnId guard, added byte-identical contracts/golden/channel-worker-v1.json, removed all TRELLIS_CHANNEL_PROJECT mutations from resolveExistingChannelRef, locked renameThread via appendEventWithGuard, hardened supervisor multi-turn/TurnTracker/inbox readiness timeout and kill/rm/run/guard (incl. Win32 PID check), preserved >2 MiB prefix control events with chunk/EOF boundary tests, updated specs (0 hard/drift/soft), and archived 12-31-sm-03-channel-workers-locks.

### Git Commits

| Hash | Message |
|------|---------|
| `4bf58c85` | fix(core,cli): consolidate atomic advisory locks and harden channel worker lifecycle |

### Status

[OK] **Completed**


## Session 7: State Machine Elevation Campaign 4: Unified Task Lifecycle, Session Binding, Workflow & CLI Transactions
<!-- trellis-session: v=2 fp=312a70b127bd9968 -->

**Date**: 2026-12-31
**Task**: State Machine Elevation Campaign 4: Unified Task Lifecycle, Session Binding, Workflow & CLI Transactions
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed Campaign 4 across Trellis (c961ed00) and trellis-hud (c1692b2): added task-lifecycle-v1.json, removed pythonOnlySkipProgress from task-hierarchy-v1.json, added workflow-selection-v1.json capabilityCases, unified children_progress and cmd_start/cmd_create --force/cmd_archive/DAG rollback invariants, hardened consume-on-match shell tickets (with chained subcommand pop) and stale session GC, fixed update.ts hash-before-version + loadHashesChecked + userDeleted preservation across all manifest writers, fixed init.ts isAbortedInit and ablation conflict recovery, scoped mem SQLite stores and file-writer recorder stack, aligned Swift WorkflowParser/ProjectScanner/SpecAndGitAnalyzer, passed trellis-check Headless Deep Stack Audit (3 fixes), updated 4 specs (0 hard/drift/soft), and archived 12-31-sm-04-task-workflow-cli-contracts.

### Main Changes

- Trellis (c961ed00): added contracts/golden/task-lifecycle-v1.json, updated task-hierarchy-v1.json and workflow-selection-v1.json; added core task status predicates and atomic writeTaskRecord; replaced mem SQLite global slot with MemPreparedStoreScope + LIFO refcount fallback + readMemContext(includeChildren: true) scope reuse; added loadHashesChecked/userDeleted preservation across template-hash.ts, update.ts, manifest-prune.ts, update-legacy-skills.ts, migrations-runner.ts, ablate.ts, with hash-before-version ordering and ms+suffix backup dirs; fixed init.ts isAbortedInit and withWriteMode, ablation-store.ts ALLOWED_ABLATION_TRANSITIONS + conflict recovery, file-writer.ts recorderStack; hardened Python task/session/ticket/health/add_session/hooks and OpenCode code_root fallback; synced all 14 dogfood mirrors; updated 4 backend specs.
- trellis-hud (c1692b2): mirrored 3 golden contracts byte-for-byte; added WorkflowFrontmatterCapabilities and frontmatter parsing parity, unclosed block warnings, UTF-8 safe 512 KiB truncation; required isTaskBranchClean == true for record.commit promotion; unified umbrella check via TaskHierarchy.isUmbrellaParent; aligned SpecAndGitAnalyzer missing-worktree non-fallback and submodule rejection.

### Git Commits

| Hash | Message |
|------|---------|
| `c961ed00` | feat(core,cli,hooks): unify task lifecycle contracts, harden session tickets, and fix CLI transactions |

### Testing

- [OK] Trellis pre-commit: core 27/27 files (452 passed | 1 skipped), cli 107/107 files (2258/2258 passed); pytest packages/cli/test/property/python 6/6 passed; spec-check --drift 74 files | 7807 lines | 446.2 KB (0 hard/0 drift/0 soft); workflow-check --all OK.
- [OK] trellis-hud: ./scripts/build-and-test.sh, ./scripts/bundle-app.sh, and codesign --verify --deep --strict build/TrellisHUD.app passed; diff -rq golden parity clean.
- [OK] trellis-check Headless Deep Stack Audit: 78 files (73 reviewed + 5 test-verified); fixed P1 userDeleted/corrupt manifest gaps, P2 status normalization, P3 BaseException temp cleanup.

### Status

[OK] **Completed**

### Next Steps

- All 4/4 child campaigns under 12-31-state-machine-elevation are archived; decide whether to archive the parent umbrella task and reinstall /Applications/TrellisHUD.app.


## Session 8: High-Conviction & Craft Prompt Elevation (Layers A/B/C)
<!-- trellis-session: v=2 fp=4904de8c3d5b5df8 -->

**Date**: 2026-12-31
**Task**: High-Conviction & Craft Prompt Elevation (Layers A/B/C)
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Integrated 9 linux.do/3454118 craft prompts and verbatim High-Conviction gate across Layer A workflow skills & 19+19 agent templates (slimmed: one-way-door/final-pass scoped, zero extra report headings, +6 net lines in brainstorm.md), Layer B global companion skills (frontend-design UI slop audit & code-review-expert 14-vuln business-logic/UI rules), and Layer C bundled trellis-elevate skill across 21 platforms.

### Git Commits

| Hash | Message |
|------|---------|
| `3aa7307e` | feat(templates,skills,spec): add high-conviction craft gates and bundled trellis-elevate skill |
| `9a12e33e` | chore(omp): resync stale .omp dogfood mirrors and add trellis-elevate |

### Status

[OK] **Completed**


## Session 9: Physics-Limit Trellis Performance & Root-Cause Elevation (14 child tasks)
<!-- trellis-session: v=2 fp=476a8fc863067c6c -->

**Date**: 2027-01-02
**Task**: Physics-Limit Trellis Performance & Root-Cause Elevation (14 child tasks)
**Package**: cli
**Branch**: `feat/personal-agy-pi-cursor`

### Summary

Completed 14 root-cause performance optimization child tasks coordinated via trellis channel, verified on Apple M1 Pro with 0 parity drift, full trellis-check audit, and 100% green core (27/27) + cli (110/110, 2285/2285) test suites.

### Git Commits

| Hash | Message |
|------|---------|
| `bf88bb52` | fix(perf): resolve final audit P1/P2 findings and wire async full backup |
| `627f5b4b` | docs(spec): update commands-channel boundary and stabilize date/timer tests |

### Status

[OK] **Completed**
