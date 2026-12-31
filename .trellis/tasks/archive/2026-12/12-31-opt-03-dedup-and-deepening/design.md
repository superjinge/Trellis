# Campaign 3 Design: Shared-Hooks Deduplication & Monolith Deepening

## Architecture Overview (`codebase-design` Vocabulary)

All three refactors create deep **Modules** with narrow **Interfaces**, placed at existing **Seams**, maximizing **Leverage** for callers/tests and **Locality** for maintainers.

### 1. `shared-hooks` Runtime Consolidation (`_hook_runtime.py`)

**Sketch-2 Comparison (Design-It-Twice)**:

| Dimension | Design A: Co-located `_hook_runtime.py` + 5 Entrypoints *(Selected)* | Design B: Monolithic Single-Engine Dispatcher |
| --- | --- | --- |
| **Interface** | 5 existing CLI hook entrypoints (`session-start.py`, etc.) + one shared internal **Module** `_hook_runtime.py` | Single `trellis_hook.py --kind <name>` script dispatching internally |
| **Depth & Leverage** | High: all 25 duplicated helpers + Win32 UTF-8 + POSIX `select` stdin fast-path sit behind one **Interface**; each entrypoint keeps only its event-specific policy | Similar helper reuse, but merges unrelated import graphs & CLI contracts |
| **Startup Latency** | Low: `guard-workflow-write.py` and `inject-shell-session-context.py` avoid parsing the 2,953-LOC subagent engine on every tool call | Higher: every pre-tool call parses unrelated subagent/session code unless lazy-loaded manually |
| **Compatibility & Seam** | Zero breaking change to hook registrations, uninstall scrubbers, or single-hook `importlib` tests; `_hook_runtime.py` is the exact **Seam** Campaign 4 will add fast-exit guards to | Breaks every platform's `hooks/<name>.py` registration contract and every `uninstall-scrubbers` / test expectation |
| **Deletion Test** | Deleting `_hook_runtime.py` re-scatters 25 helpers across 5 files (~2,000+ LOC) — clearly earns its keep | Deleting the dispatcher re-separates unrelated concerns |

**Seam & Deployment Strategy**:
- `packages/cli/src/templates/shared-hooks/_hook_runtime.py` is distributed alongside every platform's declared hooks by `getSharedHookScriptsForPlatform(platform)` in `packages/cli/src/templates/shared-hooks/index.ts`.
- All 12 platforms flow through `collectSharedHooks` / `getSharedHookScriptsForPlatform`, so `init`, `update`, `uninstall`, and `ablate`/`restore` pick up `_hook_runtime.py` automatically with no per-platform edits.
- Each of the 5 entrypoints keeps the 2-line `TRELLIS_HOOKS=0` / `TRELLIS_DISABLE_HOOKS=1` fast-exit gate before inserting `Path(__file__).resolve().parent` onto `sys.path` and importing `_hook_runtime as _rt`.
- `load_hook_input()` unifies on the POSIX `select` fast-path with Windows/non-selectable daemon-thread fallback (preserving Kiro non-closing-stdin safety while removing thread overhead on POSIX).
- `detect_platform()` takes the superset of `script_parts` checks (adding `.codex`/`.trae` for subagent context too) and keeps `"CLAUDE_PROJECT_DIR": "claude"` strictly last in `env_map`.
- **Dogfood live-session safety**: `_hook_runtime.py` is mirrored to `.agents/hooks/` and `.claude/hooks/` *before* any of the 5 hook entrypoints are rewritten.

**AST Audit Note**:
AST analysis measured 26 duplicated top-level `def` names across the 5 scripts (`main` plus 25 helpers), totaling 2,417 LOC of non-`main` duplicated definitions out of 8,756 LOC total (~28%). Deduplicating all 25 helpers plus Win32/bootstrap boilerplate gives ~2,000–2,500 net LOC reduction with **0** cross-file duplicate helper definitions remaining (locked by a permanent AST test in `packages/cli/test/templates/shared-hooks.test.ts`).

### 2. `update.ts` Deepening (`packages/cli/src/commands/update/`)

Existing sibling helpers `update-backup.ts`, `update-diff.ts`, and `update-legacy-skills.ts` stay untouched. `packages/cli/src/commands/update.ts` (3,346 LOC) is decomposed into a strictly acyclic DAG of 6 focused **Modules**:

```
types.ts
  ↑
config-and-managed.ts        snapshot-backup.ts
  ↑                               ↑
template-collector.ts             |
  ↑                               |
migrations-runner.ts              |
  ↑                               |
apply-and-reporting.ts            |
  ↑                               |
update.ts (thin orchestrator & re-export seam)
```

- **External Seam**: `packages/cli/src/commands/update.ts` retains 100% of public and `@internal` exports so callers (`cli/index.ts`, integration tests, `update-internals.test.ts`) see zero **Interface** breakage.
- **Locality**: Managed-block merges and `update.skip` live in `config-and-managed.ts`; backup exclusion and version probes in `snapshot-backup.ts`; template collection, Codex legacy upgrade detection, symlink alias dedup, and change bucketing in `template-collector.ts`; `safe-file-delete`, orphan detection, and migration classification/execution in `migrations-runner.ts`; conflict prompting, file writes, breaking banners, and migration task creation (with strict `.developer` regex) in `apply-and-reporting.ts`.
- **Deletion Test**: Removing any sub-module forces unrelated phases back into a 3,346-LOC monolith; each sub-module owns one cohesive phase with clean inputs and results.

### 3. `HUDStore.swift` Decomposition (`Sources/TrellisHUDApp/App/Stores/`)

`HUDStore.swift` (2,303 LOC) is decomposed into 4 `@Observable @MainActor` sub-store **Modules** plus `HUDDataProvider.swift`:

- `HUDDataProvider.swift`: UI contracts (`WorkbenchTab`, `DocsSubMode`, `UpgradePopoverMode`, `StatusToast`, `AgentHookStatusInfo`) and `HUDDataProvider` + `.live()`.
- `HUDWorkspaceStore.swift`: projects, active/archived tasks, specs, git status, active doc reader, `ProjectWorkspaceScanResult`, `scanProjectWorkspace(...)`, Campaign 1 incremental refresh tasks, and `handleMarkdownLink(...)`. Consumes `ProjectScanner.scanRuntimeSessions(projectPath:)` and `ProjectScanner.clearArchiveCache()` directly.
- `HUDHistoryStore.swift`: journals, memory sessions, debounced search, lazy dirty/loaded tracking, and `loadMemorySession`.
- `HUDUpgradeStore.swift`: CLI version drift, spec check, single/batch project upgrades, merge prompt builders, and popover state. Communicates upward solely through narrow closures (`onToast`, `onRefreshAll`, `onSpecsAndGitUpdated`).
- `HUDRuntimeStore.swift`: focus snapshot, active sessions, activities, channels, `SessionRegistry`, notification dedup, `pruneStaleSessions`, and `ingestHookEvent(_:context:)` returning structured follow-up instructions rather than holding a back-reference to `HUDStore`.
- `HUDStore.swift` (~450–550 LOC): root **Facade/Coordinator** owning presentation/window/settings/hook-config/action/toast state, the 4 sub-stores, and preserving `public func handleWorkspaceChange(_ batch: WorkspaceChangeBatch)` as the single FSEvents ingress **Seam**. All existing SwiftUI properties/methods and `@Bindable` get/set properties forward cleanly so zero views need edits.

## Dependency Categories & Testing Strategy

- `shared-hooks/_hook_runtime.py`: **Local-substitutable** (temp dirs, git repos, synthetic stdin). Tested directly through existing hook integration tests, Campaign 2 `utf8-truncation.property.test.ts`, `golden-contracts.test.ts`, `test_utf8_and_containment_pbt.py`, plus the new AST zero-duplicate test.
- `commands/update/*`: **Local-substitutable** (temp project dirs; only `figlet`/`inquirer`/`execSync`/`fetch`/`giget` mocked as before). Tested through existing `update-internals.test.ts`, `update.integration.test.ts`, and Campaign 2 `gitignore-merge.property.test.ts`.
- `HUDStore` + `Stores/*`: **Local-substitutable** (`HUDDataProvider` **Adapter** seam). Verified via `scripts/build-and-test.sh` (Swift 6 strict compilation + `TrellisCoreTestRunner` incl. `WorkspaceChangeAndCacheTests` & `GoldenContractTests`), `scripts/bundle-app.sh`, and `codesign --verify --deep --strict`.

## Rollback Strategy

- One clean commit per repo (`trellis-hud` and `Trellis`); rolling back reverts the single Campaign 3 commit in each repository.
- Zero changes to wire protocols, CLI flags, golden fixture schemas, or `packages/core` runtime dependencies.
