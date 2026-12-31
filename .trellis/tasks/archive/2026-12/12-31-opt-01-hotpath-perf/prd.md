# Campaign 1: Hot-Path Performance (HUD Incremental Refresh & CLI Lazy Loading)

## Task Contract

- **Blocked by**: `none`
- **Owned Files / Boundary**:
  - `Trellis`:
    - `packages/cli/src/cli/index.ts`
    - `packages/cli/test/commands/cli-startup.test.ts` (new)
  - `trellis-hud`:
    - `Sources/TrellisCore/Runtime/WorkspaceChangePolicy.swift` (new)
    - `Sources/TrellisCore/Scanner/ProjectScanner.swift`
    - `Sources/TrellisHUDApp/App/Services/FSEventsWatcher.swift`
    - `Sources/TrellisHUDApp/App/AppDelegate.swift`
    - `Sources/TrellisHUDApp/App/HUDStore.swift`
    - `Tests/TrellisCoreTests/WorkspaceChangeAndCacheTests.swift` (new)
- **Interfaces — Produces**:
  - `Trellis`: Lazy-loading CLI entry preserving exact command/flag/help/exit-code/error behavior and `export { VERSION, PACKAGE_NAME }`, plus pure helper `shouldLoadChannelSubtree(argv: string[]): boolean`.
  - `trellis-hud`:
    - `WorkspaceChangeScope`, `WorkspaceChangeBatch`, `WorkspaceChangeClassifier`, `WorkspaceRefreshPlan` in `TrellisCore`.
    - `ProjectScanner.scanRuntimeSessions(projectPath: String) -> [String: [String]]` (public).
    - `ProjectScanner.clearArchiveCache()` (public) with transparent stat-validated caching inside `ProjectScanner.scanArchivedTasks(projectPath: String)`.
    - `HUDStore.handleWorkspaceChange(_ batch: WorkspaceChangeBatch)`.
- **Interfaces — Consumes**:
  - Existing `Trellis` command modules (`packages/cli/src/commands/*`, `packages/cli/src/configurators/index.ts`).
  - Existing `trellis-hud` `HUDDataProvider`, `TaskHierarchy`, `WorkspaceSelectionPolicy`.
- **Observable Verification**:
  - `Trellis`: `pnpm --filter @mindfoldhq/trellis build && pnpm --filter @mindfoldhq/trellis lint && pnpm --filter @mindfoldhq/trellis typecheck && pnpm --filter @mindfoldhq/trellis test`, plus wall-clock benchmark confirming `node packages/cli/bin/trellis.js --version` runs in `< 90ms` (down from ~390ms).
  - `trellis-hud`: `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh` passing all existing and new unit tests, plus `./scripts/bundle-app.sh` succeeding cleanly.

---

## Problem & Measured Baseline

1. **Trellis CLI Eager Import Overhead**:
   - `node packages/cli/bin/trellis.js --version` currently measures **~390ms** wall-clock time.
   - Per-module import profiling in `packages/cli` shows **~341.6ms** is spent eagerly importing modules never used by `--version` or unrelated subcommands:
     - `dist/configurators/index.js`: **177.9ms**
     - `dist/commands/init.js`: **74.6ms**
     - `dist/commands/ablate.js`: **43.2ms**
     - `dist/commands/channel/index.js`: **25.1ms**
     - `dist/commands/mem.js`: **10.8ms**
     - `dist/commands/update.js`: **5.0ms**, `workflow.js`: **2.4ms**, `uninstall.js`: **1.6ms**, `upgrade.js`: **0.5ms**, `worktree-sync.js`: **0.5ms**
2. **`trellis-hud` Coarse FSEvents Rescans**:
   - `FSEventsWatcher` currently collapses all workspace changes into a coarse `ChangeKind` (`.workspace` / `.channel` / `.both`).
   - Any write under `.trellis/.runtime/sessions/*.json` (happening on every prompt/tool cycle) triggers `HUDStore.refreshAll()`, which unconditionally runs:
     - `discoverProjects(roots, dynamicProjects)` (filesystem BFS across watched roots)
     - `scanArchivedTasks(projectPath)` (full traversal and JSON/Markdown read of the ~10MB `.trellis/tasks/archive/` directory even when the History tab is closed)
     - `scanSpecsAndGit(...)` (spawning `git` subprocesses and reading spec markdown files)
     - `scanChannels()`

## Requirements

### Part A — Trellis CLI Lazy Command Loading
1. Defer loading heavy command and configurator modules (`init`, `update`, `upgrade`, `uninstall`, `ablate`/`restore`, `mem`, `workflow`, `worktree-sync`, `configurators/index.js`, `channel/index.js`) until the invoked command actually requires them.
2. Preserve byte-for-byte CLI surface compatibility:
   - `export { VERSION, PACKAGE_NAME }` remains exported from `packages/cli/src/cli/index.ts`.
   - `trellis --help`, `trellis --version`, `trellis channel --help`, `trellis help channel`, `trellis platforms`, and all other command flags, descriptions, exit codes, and error messages behave identically.
   - `WorkflowCommandError` handling remains exact (no leaking generic stack trace formatting for expected workflow command errors).
   - `--windsurf` deprecation alias for `--devin` remains intact.
   - Update-check banner (`checkForUpdates`) continues to behave identically.

### Part B — `trellis-hud` Incremental FSEvents Routing & Stat-Validated Archive Cache
1. Classify FSEvents paths into granular scopes (`WorkspaceChangeScope`) paired with affected normalized project root paths (`WorkspaceChangeBatch`).
2. Route each coalesced batch through a pure refresh planner (`WorkspaceChangeClassifier.planRefresh`) so:
   - `.channels`-only batches refresh channels only.
   - `.runtimeSession`-only batches targeting the selected project update only runtime session focus/bindings (skipping `discoverProjects`, active task markdown scans, archive scans, `git`, `specs`, and `channels`).
   - `.specs`-only batches targeting the selected project refresh specs and git only.
   - `.journals`-only batches mark history dirty (and refresh history only when the History tab is active).
   - `.archivedTasks` batches targeting the selected project rescan archives (using the cache), mark history dirty, re-apply `TaskHierarchy` onto active tasks, and refresh the affected sidebar project count.
   - `.activeTasks` batches targeting the selected project refresh active tasks, specs/git, and sidebar counts while reusing cached/in-memory archived tasks unless `.archivedTasks` is also set.
   - Events affecting only non-selected projects ignore `.runtimeSession`/`.specs`/`.journals` and refresh only the affected sidebar project summary entries for `.activeTasks`/`.archivedTasks`.
   - `.discovery` triggers full project rediscovery.
3. Cache scanned archived task snapshots inside `ProjectScanner.scanArchivedTasks` using stat-only signatures so unchanged archived tasks incur zero file opens/reads on cache hit, while any modification (including in-place APFS markdown edits that leave directory `mtime` unchanged), addition, deletion, or workflow definition change invalidates cleanly.
4. Provide explicit `ProjectScanner.clearArchiveCache()` and invoke it on manual force refresh (`HUDStore.refreshAll(forceVersionProbe: true)`).

## Acceptance Criteria

- **AC-1.1**: `node packages/cli/bin/trellis.js --version` finishes in `< 90ms` (median of 5 runs on this machine).
- **AC-1.2**: Automated tests verify CLI help output includes `channel`, `trellis channel --help` and `trellis help channel` expose full channel subcommands, `trellis platforms --json` works via lazy import, and `WorkflowCommandError` exits with status `1` without unexpected crash output.
- **AC-1.3**: Unit tests verify `WorkspaceChangeClassifier.classify` and `WorkspaceChangeClassifier.planRefresh` cover every single scope, multi-scope debounce coalescing, selected vs non-selected project filtering, and archive/research/session path edge cases.
- **AC-1.4**: Unit tests verify `ProjectScanner.scanArchivedTasks` returns cached identical snapshots when untouched, invalidates on in-place `prd.md`/`task.json`/`research/*.md` edits (same-dir mtime edge case), invalidates on workflow definition change, evicts deleted archive directories, and resets cleanly via `ProjectScanner.clearArchiveCache()`.
- **AC-1.5**: Existing `Trellis` CLI tests/lint/typecheck/build and `trellis-hud` `./scripts/build-and-test.sh` + `./scripts/bundle-app.sh` all pass.

## Non-Goals

- Do **not** alter `trellis-card-hook` CLI flags, Unix socket path, or inbox JSON wire protocol.
- Do **not** split `packages/cli/src/cli/index.ts` into per-command descriptor wrapper files.
- Do **not** split `HUDStore.swift` into multiple sub-stores yet (deferred to Campaign 3 `12-31-opt-03-dedup-and-deepening`).
- Do **not** modify `shared-hooks/*.py` or add property-based testing libraries (Campaigns 2–3).
