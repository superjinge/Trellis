# Child 10: Task Store — Single-Pass `os.scandir` Snapshot Eliminating O(T^2) Tree Scans

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `04-python-git-and-session-context-pipeline`
- **Owned Files / Boundary**: `.trellis/scripts/common/tasks.py`, `.trellis/scripts/common/task_store.py`, `.trellis/scripts/common/task_queue.py`, `.trellis/scripts/common/task_utils.py`, `packages/cli/src/templates/trellis/scripts/common/tasks.py`, `packages/cli/src/templates/trellis/scripts/common/task_store.py`, `packages/cli/src/templates/trellis/scripts/common/task_queue.py`, `packages/cli/src/templates/trellis/scripts/common/task_utils.py` (explicitly excludes `active_task.py`)
- **Interfaces — Produces**:
  - Single-pass `TaskDirectorySnapshot` inside `common/tasks.py` preserving existing `iter_active_tasks`, `load_task`, `children_progress`, and `get_archived_task_names` public contracts.
- **Interfaces — Consumes**:
  - Contract **C-05** from `04-python-git-and-session-context-pipeline` (reuses `collect_git_status_and_branch` read-only if needed; does NOT edit `git.py` or `session_context.py`).
- **Observable Verification**:
  - `python3 ./.trellis/scripts/task.py list && pnpm --filter @mindfoldhq/trellis test test/contracts/spec-invariants.test.ts`

## Trellis Channel Coordination

- **Worker handle**: `--as 10-task-store-and-queue-linear-scan-elimination`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-python-hooks --raw`
- **Publish on completion**: post synthetic 50-active + 500-archived `task.py list` benchmark & parity check to `contracts-python-hooks` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (`python3 -c pass` = `27.27 ms`).
- **Baseline (`E-10`)**: `task.py list` = `70.13 ms` on 12 active tasks; `_find_active_children` (`task_store.py:255-295`) and tree rendering repeatedly scan `tasks/` and re-parse every sibling's `task.json` (`O(T^2)` reads and `stat` syscalls).
- **Target**: `task.py list` `< 40 ms` on a synthetic 50-active + 500-archived task fixture (within ~13 ms of Python boot floor).

## Requirements

1. Add a single-pass `os.scandir`-based `TaskDirectorySnapshot` (in-memory per invocation, NOT persisted to disk) in `common/tasks.py` scanning active task dirs and archive month buckets once and parsing each `task.json` at most once.
2. Refactor `children_progress`, parent/child tree rendering, `_find_active_children`, and `task_queue` helpers to consume the snapshot instead of re-reading `task.json` per parent/child edge.
3. Preserve all atomic write, rollback (`_restore_child_links`, `_rollback_parent_json`), and path containment (`is_within_tasks_dir`) safety invariants untouched.
4. Explicitly **do NOT modify `active_task.py`** (avoids conflicts with pre-existing `08-05-session-identity-*` and `09-09-codex-session-fallback-isolation` tasks).
5. Keep dogfood `.trellis/scripts/common/*` byte-identical to `packages/cli/src/templates/trellis/scripts/common/*`.

## Acceptance Criteria

- Synthetic 50-active + 500-archived benchmark shows `task.py list` `< 40 ms` and verifies each `task.json` is opened `<= 1` time.
- Exact `task.py list` and `task.py list --mine` output equivalence on current repository and synthetic tree fixtures (incl. nested children, orphan parents, corrupt `task.json`).
- `spec-invariants.test.ts` passes and `git diff --name-only` contains zero changes to `active_task.py`.

## Out of Scope

- Persistent task index files or daemons.
- Modifying `active_task.py` or `session_context.py`.
