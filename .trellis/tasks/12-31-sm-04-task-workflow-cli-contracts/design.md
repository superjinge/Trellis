# Campaign 4 Technical Design — Unified Task Lifecycle, Session Binding, Workflow & CLI Transactions

> Design vocabulary follows `codebase-design`: **Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**.

---

## Dependency Category & Seam Discipline (`DEEPENING.md`)

- `task-lifecycle-v1.json` / `task-hierarchy-v1.json` / `workflow-selection-v1.json`: **In-process** pure contract **Seam** shared identically by Python, TS, and Swift test suites.
- `active_task.py`, `task_store.py`, `add_session.py`, `update.ts`, `ablation-store.ts`, `sqlite-adapter.ts`: **Local-substitutable** (temp git repos, temp `.trellis/`, temp SQLite DBs).

---

## Key Designs

### 1. Canonical Task Lifecycle & Progress (`contracts/golden/task-lifecycle-v1.json`)
- Preserve `task.json.status` wire compatibility while centralizing known lifecycle status helpers (`planning`, `in_progress`, `review`, `completed`, `done`, `blocked`, `failed`) and allowed transitions:
  - `cmd_create`: creates `"planning"` (refuses `--force` when existing `task.json` has active children unless explicitly unlinked).
  - `cmd_start`: calls `is_within_tasks_dir` and rejects `status in ("completed", "done", "archived")`; keeps degraded-mode warning explicit without silently claiming session binding.
  - `cmd_archive`: writes rollback snapshot for `task.json` + child `parent` links before mutating so move/write failures restore prior state cleanly.
  - `children_progress`: Python `tasks.py`, `session_context.py`, and Swift `TaskHierarchy` ALL take `(active_statuses, archived_names)` — archived children count done, missing/typoed child refs count **incomplete** (removes `pythonOnlySkipProgress`).
  - `writeTaskRecord` (`packages/core/src/task/records.ts`): atomic temp-file + `renameSync`.
  - Swift `ProjectScanner.inferWorkflowPhase`: require `isTaskBranchClean == true` (not `!= false`) when promoting `in_progress -> .finish` via `record.commit`.
  - Unify umbrella check between `TaskHierarchy` and `WorkflowParser` (both check trimmed declared `children` + reverse `parent` links).

### 2. Frontmatter Workflow Capabilities Parity & Health Cache
- Swift `WorkflowParser` parses YAML frontmatter keys (`require_context_manifests`, `require_branch_on_archive`) matching `workflow_syntax.py` and `workflow-validator.ts` (falling back to step `"1.3"` only if frontmatter omits the key); emits a warning on unclosed `[workflow-state:...]` / `[trellis-continuation]`; switches `readLimitedUTF8` to safe UTF-8 boundary slicing.
- `workflow-health.json` includes validator schema/Trellis `.version` in cache key and writes atomically (temp + replace) to avoid lost sibling entries.

### 3. Atomic Session Tickets, GC & Hook Guards
- `inject-shell-session-context.py`: write tickets via temp + `os.replace` and parse flags cleanly (`--switch` etc.) so `task_ref` is always the positional arg.
- `active_task.py`: consume matched ticket atomically upon use so concurrent windows don't keep matching each other's 30s ticket; add bounded opportunistic GC for stale `.runtime/sessions/*.json` (>TTL pointing to missing/archived task or inactive).
- `opencode/lib/trellis-context.js`: require `code_root` worktree match on `_resolveSingleSessionFallback` matching Python `active_task.py`.
- `inject-workflow-state.py`: run `is_antigravity_child_session` and `prompt_has_skip_keyword` before AGY dedup fast-exit, and include `workflow-health.json` stat in fingerprint.
- `guard-workflow-write.py`: lowercase pre-filter check (`".trellis" not in _pre_raw.lower()`).

### 4. CLI Transaction Safety & Removal of Ambient Globals
- **`update.ts` / `snapshot-backup.ts` / `template-collector.ts` / `template-hash.ts`**:
  - Backup dir timestamp includes milliseconds + collision suffix.
  - Prune `userDeletedFiles` on `commitUpdatedHashes`.
  - Stamp `.trellis/.version` **after** `commitUpdatedHashes` succeeds (write both atomically so version never jumps ahead of hashes).
  - `loadHashes` distinguishes `ENOENT` (absent/fresh) from corrupt JSON / unsupported schema (explicit typed error instead of silent `{}`).
- **`init.ts`**: Replace `tasksEmptyEarly` with reliable sentinel check (`.trellis/.version` + `.template-hashes.json` existence) so mature projects whose tasks are all archived are never misclassified as aborted init.
- **`ablation-store.ts`**: Add explicit `ALLOWED_ABLATION_TRANSITIONS` map enforced by `transitionAblationState`; allow `restore` on `"conflict"` to treat files already matching `pre` hash as restored.
- **`add_session.py`**: Advance generation when matching entry exists even if uncommitted (or require explicit idempotency key for retry dedup); move consume-once branch-hint consumption after preflight validation; guard journal rotation so failed append rolls back empty file.
- **`file-writer.ts`**: Replace sticky module-global `globalWriteMode` / single `writeRecorder` with scoped session context (stack-safe `withWriteScope` / explicit reset in `finally`, preserving backwards-compatible signatures).
- **`packages/core/src/mem/internal/sqlite-adapter.ts`**: Replace module-global `slot` with a per-call scoped prepared-store map passed through `searchMemSessions` and `readMemContext`.

### 5. `SpecAndGitAnalyzer` Alignment
- Align missing-worktree handling in `SpecAndGitAnalyzer.analyzeGovernance` with `ProjectScanner.applyGitSignals` (no silent main-repo fallback when task declares a missing/invalid worktree).
- Reuse `WorktreeResolver` submodule rejection inside `SpecAndGitAnalyzer.detectWorktree`.

## Testing Strategy
- Gate 0: Run GitNexus `impact` on edited TS symbols (`writeTaskRecord`, `inferTaskPhase`, `transitionAblationState`, `loadHashes`, `createSqlitePreparedStore`, `setWriteMode`, `startRecordingWrites`).
- Property + golden tests: `task-lifecycle-v1.json`, `task-hierarchy-v1.json`, `workflow-selection-v1.json` executed in `pytest`/`hypothesis`, `vitest`/`fast-check`, and `swift test`.
- Regression tests for `cmd_start` archive rejection, `cmd_create --force`, concurrent/flag-ordered shell tickets, OpenCode cross-worktree isolation, `update.ts` hash-before-version, `ablation-store.ts` `"conflict"` recovery, `file-writer.ts` scoping, and concurrent SQLite searches.
