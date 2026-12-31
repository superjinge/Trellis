# Campaign 1 Technical Design — Hot-Path Performance

> Design vocabulary follows `codebase-design`: **Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**.

---

## Part A — Trellis CLI Lazy Command Loading

### Module & Seam

- **Owning Module**: `packages/cli/src/cli/index.ts` (the single CLI dispatch **Seam** invoked by `packages/cli/bin/trellis.js`).
- **Interface** (unchanged external contract + one pure internal/exported helper):
  - Keeps `export { VERSION, PACKAGE_NAME }`.
  - Keeps all top-level command names, options, descriptions, aliases, error formatting, exit codes, and `checkForUpdates(cwd)`.
  - Pure helper: `shouldLoadChannelSubtree(argv: string[]): boolean`
    - Scans `argv.slice(2)` to find the first positional command token (skipping leading options like `-v`/`--version`), and handles `help <subcommand>` by inspecting the token immediately after `help`.
    - Returns `true` iff that command token is `"channel"`.
- **Implementation**:
  - Top-level runtime imports shrink to lightweight essentials only: `node:fs`, `node:path`, `chalk`, `commander`, `../constants/paths.js`, `../constants/version.js`, `../utils/compare-versions.js`.
  - Type-only import: `import type { WorkflowProfile } from "../commands/workflow.js";` (erased at runtime).
  - Move dynamic `await import(...)` inside each `.action(...)` handler:
    - `init` → `../commands/init.js`
    - `update` → `../commands/update.js`
    - `upgrade` → `../commands/upgrade.js`
    - `uninstall` → `../commands/uninstall.js`
    - `ablate` / `restore` → `../commands/ablate.js`
    - `mem` → `../commands/mem.js`
    - `workflow` (root, `create`, `validate`) → `../commands/workflow.js` (importing `WorkflowCommandError` dynamically alongside the command function in each handler)
    - `platforms` → `../configurators/index.js` and `../types/ai-tools.js`
    - `worktree-sync` → `../commands/worktree-sync.js`
  - **Channel subtree lazy registration**:
    - Inside `async function runCli()`:
      - If `shouldLoadChannelSubtree(process.argv)`: dynamically import `../commands/channel/index.js` and call `registerChannelCommand(program)`.
      - Otherwise: register a lightweight stub `program.command("channel").description("Multi-agent collaboration runtime — spawn / coordinate / interrupt worker agents through a shared event log")` so `trellis --help` remains byte-for-byte identical without paying the 25.1ms import cost of `channel/index.js`.
      - Call `await program.parseAsync()`.
  - Wrap `runCli()` cleanly so top-level `await` is not required; preserve rejection behavior via `.catch(...)` setting `process.exit(1)`.

### Sketch-2 Comparison (Part A)

- **Sketch A (Chosen): In-place lazy `await import()` + `shouldLoadChannelSubtree(argv)` gate in `packages/cli/src/cli/index.ts`.**
  - High **Locality**: all CLI option wiring stays in one place; saves ~341ms on cold non-channel invocations with minimal diff.
  - Passes **Deletion Test**: removing `shouldLoadChannelSubtree` would force either eager loading of `channel/index.js` (25.1ms penalty) or losing `channel` from `trellis --help`.
- **Sketch B (Rejected): Split every command into a separate `cli/commands/<name>-descriptor.ts` file.**
  - Shallow pass-through wrappers with a single caller (`cli/index.ts`) — fails the **Deletion Test** and fragments command option definitions across 10+ files.

### Compatibility & Error Modes

- `cli/index.ts` is invoked directly by `bin/trellis.js`; no internal caller imports `program` directly.
- Running `node packages/cli/bin/trellis.js` directly with `init`, `update`, `workflow`, `platforms`, `channel`, `help channel`, `--help`, and `--version` continues through the exact same Commander parse tree and error handlers.
- Guard edge case in `shouldLoadChannelSubtree(argv)`: if someone runs `trellis --help channel` or `trellis help channel`, `help` followed by `"channel"` still returns `true` so full subcommand help renders. For `trellis -h`, returns `false` (stub description suffices for root help). Note: verify Commander allows calling `runCli()` safely when imported as a module in unit tests (or export `shouldLoadChannelSubtree` from a small testable guard—avoid running `runCli()` during test import unless guarded or test via subprocess + direct import only if safe). **Decision**: to keep testability spotless without risking side effects on import, keep `cli-startup.test.ts` focused on real subprocess CLI execution (measuring real cold startup latency and verifying actual stdout/stderr/exit codes) and add a tiny pure unit check only if needed. Wait—check if exporting `shouldLoadChannelSubtree` causes `runCli()` to execute on import: yes, `cli/index.ts` runs `program.parse()` at module load today! So testing `cli/index.ts` via subprocess (`node dist/cli/index.js ...`) exercises the exact production **Seam** without introducing side-effect guards or altering import semantics.

---

## Part B — `trellis-hud` Granular FSEvents Routing & Stat-Validated Archive Cache

### Module 1: `Sources/TrellisCore/Runtime/WorkspaceChangePolicy.swift` (new)

- **Seam**: Pure policy **Module** inside `TrellisCore` (directly testable from `TrellisCoreTests`, which links `TrellisCore` rather than `TrellisHUDApp`).
- **Interface**:
  - `public struct WorkspaceChangeScope: OptionSet, Sendable, Equatable, Hashable`
    - `.runtimeSession` (`1 << 0`)
    - `.activeTasks` (`1 << 1`)
    - `.archivedTasks` (`1 << 2`)
    - `.specs` (`1 << 3`)
    - `.journals` (`1 << 4`)
    - `.channels` (`1 << 5`)
    - `.discovery` (`1 << 6`)
  - `public struct WorkspaceChangeBatch: Sendable, Equatable`
    - `public var scope: WorkspaceChangeScope`
    - `public var affectedProjectPaths: Set<String>`
    - `public func merging(_ other: WorkspaceChangeBatch) -> WorkspaceChangeBatch`
  - `public struct WorkspaceRefreshPlan: Sendable, Equatable`
    - `public var refreshProjects: Bool`
    - `public var refreshChannels: Bool`
    - `public var refreshRuntimeSessionOnly: Bool`
    - `public var refreshActiveTasks: Bool`
    - `public var refreshArchivedTasks: Bool`
    - `public var refreshSpecsAndGit: Bool`
    - `public var markHistoryDirty: Bool`
    - `public var refreshHistory: Bool`
    - `public var refreshSidebarProjectPaths: Set<String>`
    - Convenience `public var isEmpty: Bool`
  - `public enum WorkspaceChangeClassifier: Sendable`
    - `public static func classify(paths: [String], channelsRoot: String) -> WorkspaceChangeBatch`
      - Normalizes paths consistently (`ConfigStore.normalizePath`).
      - Channel rule: `path.hasPrefix(channelsRoot) || path.contains("/.trellis/channels/")` and suffix `.jsonl`/`.json` or `/channels` → inserts `.channels`.
      - Extracts normalized project root prefix before `"/.trellis/"` when present.
      - Classification rules (matching existing FSEvents relevance filters, tightened with exact scope):
        - `/.trellis/.runtime/sessions/*.json` or suffix `/.trellis/.current-task` → `.runtimeSession` + project root.
        - `/.trellis/tasks/archive/` (any `.json`, `.jsonl`, `.md`, or directory change inside archive) → `.archivedTasks` + project root.
        - `/.trellis/tasks/` (`task.json`, `implement.jsonl`, `check.jsonl`, `*.md`) or suffix `/.trellis/config.yaml`, `/.trellis/workflow.md`, `/.trellis/.developer`, `/.trellis/.version`, or `/.trellis/workflows/*.md` → `.activeTasks` + project root.
        - `/.trellis/spec/*.md` (anywhere under `/.trellis/spec/`) → `.specs` + project root.
        - `/.trellis/workspace/*.md` (anywhere under `/.trellis/workspace/`) → `.journals` + project root.
      - Unrecognized/irrelevant paths are ignored (empty batch).
    - `public static func planRefresh(batch: WorkspaceChangeBatch, selectedProjectPath: String?, selectedTabIsHistory: Bool) -> WorkspaceRefreshPlan`
      - Evaluates `.discovery`, `.channels`, selected-project scopes, and non-selected-project scopes cleanly:
        - If `.discovery` is set → `refreshProjects = true` (and `refreshChannels = batch.scope.contains(.channels)`).
        - If `.channels` is set → `refreshChannels = true`.
        - Normalizes `selectedProjectPath` when present; splits `batch.affectedProjectPaths` into `affectsSelected` and `otherProjects`.
        - If `batch.scope` has workspace flags and `batch.affectedProjectPaths.isEmpty` (defensive fallback) → treat as `refreshProjects = true`.
        - For `affectsSelected`:
          - `.activeTasks` → `refreshActiveTasks = true`, `refreshSpecsAndGit = true`, `refreshSidebarProjectPaths.insert(selected)`.
          - `.archivedTasks` → `refreshArchivedTasks = true`, `markHistoryDirty = true`, `refreshHistory = selectedTabIsHistory`, `refreshSidebarProjectPaths.insert(selected)`.
          - `.specs` → `refreshSpecsAndGit = true`.
          - `.journals` → `markHistoryDirty = true`, `refreshHistory = selectedTabIsHistory`.
          - `.runtimeSession` → set `refreshRuntimeSessionOnly = true` ONLY when no heavier selected-project refresh (`refreshActiveTasks`, `refreshArchivedTasks`, `refreshSpecsAndGit`, `refreshProjects`) is already scheduled.
        - For `otherProjects`:
          - If `batch.scope` contains `.activeTasks` or `.archivedTasks`, insert `otherProjects` into `refreshSidebarProjectPaths`.
          - Non-selected `.runtimeSession`, `.specs`, and `.journals` events are ignored.
        - When `refreshActiveTasks` or `refreshArchivedTasks` is true for `selectedProjectPath`, `refreshHistory` is set when `markHistoryDirty && selectedTabIsHistory`.
- **Thin Adapter**: `Sources/TrellisHUDApp/App/Services/FSEventsWatcher.swift`
  - Delegates path classification to `WorkspaceChangeClassifier.classify(paths:channelsRoot:)` and coalesces pending events with `WorkspaceChangeBatch.merging(_:)`.
  - Delivers `WorkspaceChangeBatch` via callback (removes duplicated `isRelevantWorkspacePath` logic from `FSEventsWatcher`).
  - `AppDelegate.swift` forwards the batch directly to `store.handleWorkspaceChange(batch)`.

### Module 2: Stat-Validated Archive Cache in `Sources/TrellisCore/Scanner/ProjectScanner.swift`

- **Seam**: Transparent cache inside `ProjectScanner.scanArchivedTasks(projectPath:)`, backed by `OSAllocatedUnfairLock` (matching `MemoryReader.swift`'s exact concurrency pattern).
- **Interface additions**:
  - `public static func clearArchiveCache()`
  - `public static func scanRuntimeSessions(projectPath: String) -> [String: [String]]` (promoting existing private helper so `HUDStore` refreshes session bindings without rescanning task markdown).
- **Implementation**:
  - `private struct FileStatSignature: Equatable, Sendable { let mtime: Date; let size: UInt64 }` (using `stat` via `FileManager.attributesOfItem(atPath:)` — zero file contents opened).
  - `private struct ArchiveTaskSignature: Equatable, Sendable`:
    - `taskDirMtime: Date?`
    - `trackedFiles: [String: FileStatSignature]` covering `task.json`, `prd.md`, `design.md`, `implement.md`, `implement.jsonl`, `check.jsonl`, and any `*.md` in `taskDir` (capturing in-place edits even when APFS doesn't bump directory `mtime`).
    - `researchDirMtime: Date?`
    - `researchFiles: [String: FileStatSignature]` covering all `*.md` entries in `research/`.
  - `private struct CachedArchiveTask: Sendable { let signature: ArchiveTaskSignature; let workflowCacheKey: String; let snapshot: TaskSnapshot }`.
  - `workflowCacheKey = "\(defaultResolvedWorkflow.id)|\(defaultResolvedWorkflow.warning ?? "")|\(defaultResolvedWorkflow.requiresContextCuration)"` (plus checking `task.json` hasn't changed via `trackedFiles["task.json"]`).
  - Per-project cache map: `[String: [String: CachedArchiveTask]]` keyed by normalized `projectPath`, then `fullTaskDir`.
  - On each `scanArchivedTasks(projectPath:)`:
    1. Walk archive directories to find folders containing `task.json`.
    2. Compute `ArchiveTaskSignature` using `attributesOfItem` + directory listings only (zero `Data(contentsOf:)` / `String(contentsOfFile:)` calls on hit).
    3. On cache hit (matching `signature` and `workflowCacheKey`), reuse the cached `TaskSnapshot` directly.
    4. On cache miss, call `scanTaskDirectory(...)` and store the new entry.
    5. Evict cached entries whose `fullTaskDir` was not seen in the current walk (handles deleted/unarchived tasks).
    6. Sort and return snapshots identically to before.

### Module 3: Single Event Ingress Seam in `Sources/TrellisHUDApp/App/HUDStore.swift`

- **New public Seam**: `public func handleWorkspaceChange(_ batch: WorkspaceChangeBatch)`
  - Calls `WorkspaceChangeClassifier.planRefresh(batch: batch, selectedProjectPath: selectedProjectPath, selectedTabIsHistory: selectedTab == .history)`.
  - Dispatches only the planned slices:
    - `refreshProjects` → `refreshAll()` (manual `refreshAll(forceVersionProbe: true)` also calls `ProjectScanner.clearArchiveCache()`).
    - `refreshChannels` → `refreshChannelsOnly()`.
    - `refreshRuntimeSessionOnly` → `refreshRuntimeSessionsOnly()` (new lightweight async task reading only `.runtime/sessions/*.json` + `.current-task`, updating `activeSessionIds`, `runtimeCurrentTaskId`, and `autoFollowFocus` selection without touching tasks markdown, archives, git, or specs).
    - `refreshActiveTasks` / `refreshArchivedTasks` → targeted reload reusing in-memory `archivedTasks` when `!plan.refreshArchivedTasks` (or calling stat-cached `scanArchivedTasks` when `plan.refreshArchivedTasks`), re-applying `TaskHierarchy.applyHierarchySignals`, and refreshing specs/git only when `plan.refreshSpecsAndGit`.
    - `refreshSpecsAndGit` (without active task reload) → `refreshSpecsAndGitForSelectedTaskIfNeeded(force: true)` or targeted spec/git refresh task.
    - `markHistoryDirty` → sets `historyDirty = true`, calling `refreshHistory()` only if `plan.refreshHistory`.
    - `refreshSidebarProjectPaths` (non-selected projects) → `refreshSidebarProjects(paths:)` updating only those `ProjectInfo` rows in `self.projects`.
- **Concurrency & Cancellation**:
  - Add `private var runtimeSessionTask: Task<Void, Never>?` and `private var sidebarRefreshTask: Task<Void, Never>?` and `private var incrementalWorkspaceTask: Task<Void, Never>?`.
  - Cancel them in `refreshAll()`, `refreshSelectedProjectDetails()`, and `selectProject(_:)`.
  - Guard every async apply with `!Task.isCancelled` and `self.selectedProjectPath == targetProject`.

### Sketch-2 Comparison (Part B)

- **Sketch A (Chosen): Pure `WorkspaceChangePolicy` in `TrellisCore` + thin `FSEventsWatcher` Adapter + single `HUDStore.handleWorkspaceChange(_:)` Seam.**
  - High **Depth**: callers (`FSEventsWatcher`, `AppDelegate`, `HUDStore`) don't duplicate path matching rules.
  - Strong **Locality**: path classification and routing rules live in one pure, dependency-free `TrellisCore` file testable in `TrellisCoreTests`.
- **Sketch B (Rejected): Expand `switch` statements inside `AppDelegate.startFileWatcher()` and keep `isRelevantWorkspacePath` inside `FSEventsWatcher`.**
  - Leaks routing rules across two `TrellisHUDApp` files that `TrellisCoreTests` cannot even import, forcing manual UI testing for every edge case.

### Rollback & Data Safety

- No persistent disk format changes in either repository.
- Independent commits per repo (`Trellis` and `trellis-hud`), each revertable standalone.
