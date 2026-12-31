# Campaign 1 Implementation Plan

> Authoritative 5-field Task Contract (`Blocked by`, `Owned Files / Boundary`, `Interfaces — Produces`, `Interfaces — Consumes`, `Observable Verification`) lives in [prd.md](./prd.md). Do not duplicate it here.

## Execution Order

### Gate 0 — Impact Analysis (Before Editing `Trellis` Symbols)
- [ ] Run GitNexus `impact` on `packages/cli/src/cli/index.ts` symbols (`checkForUpdates`, `runCli` target) if indexed, and review direct callers (only `bin/trellis.js`).

### Part A — Trellis CLI Lazy Command Loading (`/Users/superjinge/Documents/doc/Github/Trellis`)
- [x] Measure and record pre-change baseline latency (`5` runs of `node packages/cli/bin/trellis.js --version`).
- [x] Refactor `packages/cli/src/cli/index.ts`:
  - Keep lightweight top-level imports (`node:fs`, `node:path`, `chalk`, `commander`, `paths.js`, `version.js`, `compare-versions.js`) and `import type { WorkflowProfile }`.
  - Keep `export { VERSION, PACKAGE_NAME }` and `checkForUpdates(cwd)`.
  - Add pure `shouldLoadChannelSubtree(argv: string[]): boolean` helper.
  - Wrap execution in `async function runCli()` calling `await program.parseAsync()`.
  - Load `../commands/channel/index.js` only when `shouldLoadChannelSubtree(process.argv)` is `true`; otherwise register the description-only stub command for `channel`.
  - Convert every command `.action(...)` handler (`init`, `update`, `upgrade`, `uninstall`, `ablate`, `restore`, `mem`, `workflow`, `workflow create`, `workflow validate`, `platforms`, `worktree-sync`) to dynamically `await import(...)` its implementation module (and `WorkflowCommandError` for workflow handlers).
- [x] Add `packages/cli/test/commands/cli-startup.test.ts` testing:
  - `--version` output and exit code `0`.
  - Root `--help` lists all expected commands including `channel`.
  - `channel --help` and `help channel` expose full channel subcommands via lazy registration.
  - `platforms --json` succeeds via lazy import.
  - `workflow validate <missing-id>` exits with status `1` via `WorkflowCommandError` formatting (no uncaught stack trace).
  - `--windsurf` deprecation warning wiring / unknown command error exit code.
- [x] Rebuild and verify `Trellis`:
  - `pnpm --filter @mindfoldhq/trellis build && pnpm --filter @mindfoldhq/trellis lint && pnpm --filter @mindfoldhq/trellis typecheck && pnpm --filter @mindfoldhq/trellis test`
  - Re-benchmark `node packages/cli/bin/trellis.js --version` (5 runs, median `< 90ms`).

### Part B — `trellis-hud` Incremental FSEvents Routing & Archive Cache (`/Users/superjinge/Documents/doc/Github/trellis-hud`)
- [x] Create `Sources/TrellisCore/Runtime/WorkspaceChangePolicy.swift` implementing:
  - `WorkspaceChangeScope` (`OptionSet`)
  - `WorkspaceChangeBatch` (with `merging(_:)`)
  - `WorkspaceRefreshPlan` (with `isEmpty`)
  - `WorkspaceChangeClassifier.classify(paths:channelsRoot:)` and `planRefresh(batch:selectedProjectPath:selectedTabIsHistory:)`
- [x] Update `Sources/TrellisCore/Scanner/ProjectScanner.swift`:
  - Promote `scanRuntimeSessions(projectPath:)` to `public static`.
  - Add `public static func clearArchiveCache()`.
  - Implement stat-only `ArchiveTaskSignature` + `OSAllocatedUnfairLock` per-project cache inside `scanArchivedTasks(projectPath:)` with directory eviction and workflow cache key validation.
- [x] Update `Sources/TrellisHUDApp/App/Services/FSEventsWatcher.swift`:
  - Delegate path classification to `WorkspaceChangeClassifier.classify(paths:channelsRoot:)`.
  - Coalesce debounced batches via `WorkspaceChangeBatch.merging(_:)` and deliver `WorkspaceChangeBatch` to `onChange`.
- [x] Update `Sources/TrellisHUDApp/App/AppDelegate.swift`:
  - Route `FSEventsWatcher` batches to `self.store.handleWorkspaceChange(batch)`.
- [x] Update `Sources/TrellisHUDApp/App/HUDStore.swift`:
  - Add `public func handleWorkspaceChange(_ batch: WorkspaceChangeBatch)`.
  - Add `runtimeSessionTask`, `incrementalWorkspaceTask`, `sidebarRefreshTask` cancellation handling inside `refreshAll()`, `refreshSelectedProjectDetails()`, and `selectProject(_:)`.
  - Implement lightweight `refreshRuntimeSessionsOnly()`, targeted active/archive/spec-git incremental reload (reusing in-memory `archivedTasks` when `!plan.refreshArchivedTasks`), and `refreshSidebarProjects(paths:)`.
  - Call `ProjectScanner.clearArchiveCache()` inside `refreshAll(forceVersionProbe: true)`.
  - Confirm `HUDDataProvider.live` / mock providers remain clean (check whether `scanRuntimeSessions` needs a provider hook or direct call via `ProjectScanner.scanRuntimeSessions`).
- [x] Create `Tests/TrellisCoreTests/WorkspaceChangeAndCacheTests.swift` covering:
  - Every `WorkspaceChangeScope` classification rule and multi-scope batch merging.
  - `planRefresh` routing for selected vs non-selected projects, History tab open vs closed, and `.runtimeSession`-only isolation.
  - `ProjectScanner.scanArchivedTasks` cache hit, in-place file edit invalidation (`prd.md`, `task.json`, `research/*.md`), workflow change invalidation, deleted task eviction, and `clearArchiveCache()`.
- [x] Build, test, and package `trellis-hud`:
  - `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh`
  - `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/bundle-app.sh`

## Review Gates

- Run `code-review-expert` (Headless Mode) during `trellis-check` (Phase 2.2) across modified files in both repositories.
- Verify no unintended files were modified (especially untouched untracked files in `Trellis`).
- Verify `gitnexus` `detect_changes()` in `Trellis` before committing (Phase 3.4).

## Rollback Points

- **Trellis**: Revert single change commit touching `packages/cli/src/cli/index.ts` and `packages/cli/test/commands/cli-startup.test.ts`.
- **`trellis-hud`**: Revert single change commit touching `WorkspaceChangePolicy.swift`, `ProjectScanner.swift`, `FSEventsWatcher.swift`, `AppDelegate.swift`, `HUDStore.swift`, and `WorkspaceChangeAndCacheTests.swift`.
