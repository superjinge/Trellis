# Campaign 4: Unified Task Lifecycle, Session Binding, Workflow & CLI Transactions

## Task Contract

- **Blocked by**: `12-31-sm-03-channel-workers-locks`
- **Owned Files / Boundary**:
  - `Trellis`:
    - `contracts/golden/task-lifecycle-v1.json` (new)
    - `contracts/golden/task-hierarchy-v1.json` (remove `pythonOnlySkipProgress`)
    - `contracts/golden/workflow-selection-v1.json` (add frontmatter capability parity cases)
    - `packages/core/src/task/{schema,phase,records}.ts`
    - `packages/core/src/mem/internal/sqlite-adapter.ts`
    - `packages/core/src/mem/{sessions,context}.ts`
    - `packages/cli/src/templates/trellis/scripts/task.py`
    - `packages/cli/src/templates/trellis/scripts/add_session.py`
    - `packages/cli/src/templates/trellis/scripts/common/{task_store,tasks,task_utils,active_task,session_context,workflow_check}.py`
    - `packages/cli/src/templates/shared-hooks/{inject-shell-session-context,inject-workflow-state,guard-workflow-write}.py`
    - `packages/cli/src/templates/opencode/lib/trellis-context.js`
    - `packages/cli/src/commands/{init,update,ablate}.ts`
    - `packages/cli/src/commands/update/{snapshot-backup,template-collector}.ts`
    - `packages/cli/src/utils/{template-hash,file-writer,ablation-store}.ts`
    - Dogfood mirrors (`.trellis/scripts/**`, `.agents/hooks/**` where synced from templates)
    - Corresponding Python (`pytest`/`hypothesis`) and Vitest (`fast-check`) tests
  - `trellis-hud`:
    - `Sources/TrellisCore/Scanner/{WorkflowParser,ProjectScanner,SpecAndGitAnalyzer}.swift`
    - `Sources/TrellisCore/Models/TaskHierarchy.swift`
    - `Tests/TrellisCoreTests/Fixtures/golden/{task-lifecycle-v1,task-hierarchy-v1,workflow-selection-v1}.json` (mirrored byte-for-byte)
    - `Tests/TrellisCoreTests/{GoldenContractTests,WorktreeAndHierarchyTests}.swift`
- **Interfaces — Produces**:
  - `contracts/golden/task-lifecycle-v1.json` enforced identically across Python, TypeScript, and Swift.
  - Unified `children_progress` across `tasks.py`, `session_context.py`, and Swift `TaskHierarchy` (no `pythonOnlySkipProgress`).
  - Frontmatter YAML workflow capability parity (`require_context_manifests`, `require_branch_on_archive`) across TS, Python, and Swift `WorkflowParser`.
  - Atomic/consumed shell tickets + flag-order parsing + stale-session GC TTL in `active_task.py`.
  - `AblationStatus` transition table + `"conflict"` recovery in `ablation-store.ts`.
  - Safe scoped `file-writer.ts` write mode/recorder and re-entrant scoped SQLite store handles in `packages/core/src/mem/`.
- **Interfaces — Consumes**:
  - Campaign 3 shared atomic advisory lock (`lock.ts`) already wired into `ablation-store.ts`.
  - Campaigns 1–3 golden contract harness across Python, Vitest, and XCTest.
- **Observable Verification**:
  - `Trellis`: `pnpm build && pnpm lint && pnpm typecheck && pnpm test` plus `pytest` across `.trellis/scripts/tests` / `packages/cli/test/property/python`.
  - `trellis-hud`: `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh`.
  - Verify all golden fixtures in `Trellis/contracts/golden/` match `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/` byte-for-byte.

---

## Problem & Root Cause (Audit IDs: C4, C5, E1, E2, E3, E4, E5, E6 transitions, E8 TS SQLite, E9 `file-writer.ts`)

1. **Task Lifecycle & Cross-Language Phase/Progress Drift (E1)**:
   - 4 incompatible phase vocabularies across TS Core, TS Mem, Python, and Swift; 3-way child progress disagreement (`tasks.py:159` counts missing refs as done; `session_context.py:930` counts archived as 0; Swift counts active+archived; `task-hierarchy-v1.json:60` papers over it with `pythonOnlySkipProgress: true`).
   - `cmd_start` allows starting archived/completed tasks; `cmd_create --force` orphans children; non-transactional `cmd_archive` & DAG edits; `MY TASKS` ignores `"completed"`; Swift `record.commit` falsely promotes `in_progress -> .finish` when `isTaskBranchClean == nil`; umbrella detection diverges between `TaskHierarchy` & `WorkflowParser`; non-atomic `writeTaskRecord`.
2. **Workflow Capabilities, Parser & Health Cache (E2)**:
   - Swift `WorkflowParser` ignores YAML frontmatter capabilities (checks step `"1.3"` instead), silently falls back on unclosed `[workflow-state:...]`, and truncates raw UTF-8 bytes at 512 KB.
   - `workflow-health.json` omits validator version and file locking.
3. **Active-Task Session Tickets & Hook Guards (C4, C5, E3)**:
   - Shell tickets are written non-atomically, never consumed on match (2 windows within 30s both degrade to unbound), and naive `tokens[index + 2]` breaks on `task.py start --switch <dir>`.
   - Closed session files are never GC'd (silently killing single-session fallback); OpenCode unconditionally steals tasks across worktrees without `code_root` check.
   - AGY `PreInvocation` dedup fast-exit runs before child-session & skip-keyword checks; `guard-workflow-write.py` fast-path checks `".trellis"` case-sensitively (bypass on macOS/Windows).
   - `SpecAndGitAnalyzer` falls back to main-repo git on missing worktree (contradicting `ProjectScanner`) and misclassifies submodules as worktrees.
4. **CLI Transactions, Journal & Ambient Globals (E4, E5, E6, E8, E9)**:
   - `update.ts` stamps `.version` (`:551`) BEFORE `commitUpdatedHashes` (`:552`); 1s backup dir collision; `userDeletedFiles` leak in hashes; corrupt vs missing hashes both silently return `{}`.
   - `init.ts` `tasksEmptyEarly` misclassifies mature repos with 0 active tasks (all archived) as aborted init.
   - `ablation-store.ts` `transitionAblationState` validates zero transitions and traps `"conflict"` during `restore`.
   - `add_session.py` no-ops uncommitted identical payloads (`while state == STATE_COMMITTED`) and consumes branch hint before preflight validation.
   - `file-writer.ts` leaves `globalWriteMode` sticky and clobbers nested `writeRecorder`s; `mem/internal/sqlite-adapter.ts` module-global `slot` is non-reentrant across concurrent searches.

## Requirements

1. Author `contracts/golden/task-lifecycle-v1.json`, remove `pythonOnlySkipProgress` from `task-hierarchy-v1.json`, and expand `workflow-selection-v1.json` with frontmatter capability cases — all green across Python, TS, and Swift.
2. Harden `task.py` / `task_store.py` / `tasks.py` / `session_context.py` / `packages/core/src/task/*` (`cmd_start` rejects archived/completed, `cmd_create --force` guards children, rollback on DAG edits, atomic `writeTaskRecord`, unified `children_progress` using active + archived maps, `"completed"` filtered from `MY TASKS`).
3. Harden `active_task.py` & hooks (atomic consume-on-match shell tickets, flag-aware `task_ref` extraction, TTL GC for stale closed sessions, OpenCode `code_root` fallback guard, AGY dedup check ordering, case-insensitive `guard-workflow-write.py` fast-path, versioned atomic `workflow-health.json`).
4. Align Swift `WorkflowParser`, `ProjectScanner`, `TaskHierarchy`, and `SpecAndGitAnalyzer` (frontmatter capability parsing, unclosed-tag warning, UTF-8 safe truncation, unified umbrella check, fix `record.commit` false `.finish`, align missing-worktree & submodule checks).
5. Fix CLI transactions & globals: `update.ts` (commit hashes before `.version`, unique ms backup dir, prune `userDeletedFiles`, distinct corrupt hash error), `init.ts` (aborted-init check uses sentinel/hashes instead of empty `tasks/`), `ablation-store.ts` (`AblationStatus` transition table + `"conflict"` recovery), `add_session.py` (uncommitted identical payload + branch hint consumed after preflight), `file-writer.ts` (scoped write mode/recorder stack), `mem/internal/sqlite-adapter.ts` (scoped re-entrant prepared store handle).
6. Sync dogfood mirrors in `Trellis` after template updates.

## Acceptance Criteria

- **AC-4.1**: All 3 golden contracts (`task-lifecycle-v1.json`, `task-hierarchy-v1.json` with zero `pythonOnlySkipProgress`, `workflow-selection-v1.json` with capability parity) pass in Python, TS, and Swift; byte-for-byte identical across repos.
- **AC-4.2**: `cmd_start` rejects archived/completed tasks; `cmd_create --force` refuses orphaning children; concurrent/flag-ordered shell tickets resolve cleanly without self-degrading; OpenCode rejects cross-worktree single-session fallback.
- **AC-4.3**: `update.ts` writes hashes before `.version` and handles corrupt `.template-hashes.json` explicitly without silent wipe; `ablation-store.ts` rejects invalid transitions and recovers manually-restored `"conflict"` files; `init.ts` never misclassifies an all-archived repo as aborted init.
- **AC-4.4**: `file-writer.ts` and `mem/internal/sqlite-adapter.ts` pass isolation/concurrency tests with zero cross-call state leakage.
- **AC-4.5**: Full `Trellis` build/lint/typecheck/test + `pytest` and `trellis-hud` `./scripts/build-and-test.sh && ./scripts/bundle-app.sh` pass cleanly.

## Non-Goals

- Do **not** remove backwards compatibility for existing `task.json` files containing legacy/custom statuses.
- Do **not** break `task.py` CLI flags or JSON output shape for healthy tasks.
- Leave unrelated untracked files (`.idea/`, `pi-agy-workflow-review.md`) untouched.
