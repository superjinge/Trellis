# Campaign 4 Implementation Plan

> Authoritative 5-field Task Contract (`Blocked by`, `Owned Files / Boundary`, `Interfaces — Produces`, `Interfaces — Consumes`, `Observable Verification`) lives in [prd.md](./prd.md). Do not duplicate it here.

## Execution Order

### Gate 0 — Impact Analysis
- [ ] Run GitNexus `impact` on `writeTaskRecord`, `inferTaskPhase`, `transitionAblationState`, `loadHashes`, `commitUpdatedHashes`, `createSqlitePreparedStore`, `setWriteMode`, `startRecordingWrites`.

### Part A — Golden Contracts & Core TS (`Trellis/packages/core`)
- [ ] Create `contracts/golden/task-lifecycle-v1.json`; remove `pythonOnlySkipProgress` from `task-hierarchy-v1.json`; add frontmatter capability parity cases to `workflow-selection-v1.json`.
- [ ] Update `packages/core/src/task/{schema,phase,records}.ts` (explicit status helpers, atomic `writeTaskRecord`).
- [ ] Update `packages/core/src/mem/internal/sqlite-adapter.ts` & `packages/core/src/mem/{sessions,context}.ts` (scoped re-entrant prepared store handles).

### Part B — Python Scripts, Shared Hooks & Platform Hooks
- [ ] Update `packages/cli/src/templates/trellis/scripts/task.py` & `common/{task_store,tasks,task_utils,session_context}.py` (reject `cmd_start` on archived/completed, guard `cmd_create --force`, transactional `cmd_archive`/DAG edits, unified `children_progress`, filter `"completed"` from `MY TASKS`).
- [ ] Update `packages/cli/src/templates/trellis/scripts/common/{active_task,workflow_check}.py` & `add_session.py` (atomic/consumed shell tickets, session GC TTL, versioned atomic `workflow-health.json`, uncommitted identical payload & branch-hint ordering).
- [ ] Update `packages/cli/src/templates/shared-hooks/{inject-shell-session-context,inject-workflow-state,guard-workflow-write}.py` & `opencode/lib/trellis-context.js`.
- [ ] Sync dogfood mirrors under `.trellis/scripts/**` and `.agents/hooks/**` if applicable.

### Part C — CLI Transactions & Ambient Globals
- [ ] Update `packages/cli/src/commands/update.ts`, `update/{snapshot-backup,template-collector}.ts`, `utils/template-hash.ts` (hashes before `.version`, ms unique backup dir, prune `userDeletedFiles`, distinct corrupt hash error).
- [ ] Update `packages/cli/src/commands/init.ts` (fix `tasksEmptyEarly` aborted-init check).
- [ ] Update `packages/cli/src/utils/ablation-store.ts` & `commands/ablate.ts` (`AblationStatus` transition table + `"conflict"` recovery).
- [ ] Update `packages/cli/src/utils/file-writer.ts` (scoped write mode & stack-safe recorder).

### Part D — Swift Mirror & Cross-Repo Verification
- [ ] Mirror `contracts/golden/{task-lifecycle-v1,task-hierarchy-v1,workflow-selection-v1}.json` into `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/`.
- [ ] Update `trellis-hud/Sources/TrellisCore/Scanner/{WorkflowParser,ProjectScanner,SpecAndGitAnalyzer}.swift` & `Models/TaskHierarchy.swift`.
- [ ] Update Python, Vitest/property, and Swift `GoldenContractTests` / `WorktreeAndHierarchyTests`.

### Part E — Verification
- [ ] `cd /Users/superjinge/Documents/doc/Github/Trellis && pnpm build && pnpm lint && pnpm typecheck && pnpm test`
- [ ] Run Python tests (`pytest`) for `.trellis/scripts/tests` and `packages/cli/test/property/python`.
- [ ] `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh`
- [ ] Verify byte-for-byte parity of all golden fixtures across both repos.

## Review Gates

- Run `code-review-expert` (Headless Mode) during `trellis-check` (Phase 2.2).
- Run GitNexus `detect_changes()` in `Trellis` before committing.

## Rollback Points

- **`Trellis`**: Revert Campaign 4 commit (keep Campaign 3 atomic lock intact).
- **`trellis-hud`**: Revert Campaign 4 commit across Swift scanners, `TaskHierarchy`, golden fixtures, and tests.
