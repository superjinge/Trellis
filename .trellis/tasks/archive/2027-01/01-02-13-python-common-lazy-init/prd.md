# Child 13: Python Common & Task CLI — PEP 562 Lazy Submodule Loading & Snapshot List

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `10-task-store-and-queue-linear-scan-elimination`
- **Owned Files / Boundary**: `.trellis/scripts/common/__init__.py`, `.trellis/scripts/task.py`, `packages/cli/src/templates/trellis/scripts/common/__init__.py`, `packages/cli/src/templates/trellis/scripts/task.py`, `packages/cli/test/scripts/python-lazy-import.test.ts` (excludes `active_task.py`)
- **Interfaces — Produces**:
  - Preserves every public export of `common` (`_PATHS_EXPORTS` + `_ACTIVE_TASK_EXPORTS`, plus `configure_encoding` / `_configure_stream`) via PEP 562 lazy `__getattr__` / `__dir__`.
  - Preserves every public symbol and CLI subcommand of `task.py` (including external `import task as task_cli; task_cli.cmd_start(...)` / `task_cli.cmd_create(...)` access) while deferring command-specific submodule imports until invoked.
  - Wires `task.py:cmd_list` to `TaskDirectorySnapshot` (`build_task_snapshot`, `snapshot.display_status`, `snapshot.children_progress`).
- **Interfaces — Consumes**:
  - Contract **C-05** from `04-python-git-and-session-context-pipeline` (`.trellis/scripts/common/git.py`, `session_context.py`).
  - `TaskDirectorySnapshot` / `build_task_snapshot` from `10-task-store-and-queue-linear-scan-elimination` (`.trellis/scripts/common/tasks.py`).
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis test test/scripts/python-lazy-import.test.ts test/regression.test.ts -t "beta\.10|beta\.16|issue #190|task-hierarchy"` + `python3 -m pytest packages/cli/test/property/python/test_task_hierarchy_pbt.py` (when pytest available) + dogfood twin byte-parity check.

## Trellis Channel Coordination

- **Worker handle**: `--as 13-python-common-lazy-init`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-python-hooks --raw`
- **Publish on completion**: post import-time & `task.py` CLI before/after benchmarks plus twin parity proof to `contracts-python-hooks` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (Python 3.9.6 bare boot `python3 -c pass` = `20.02 ms`).
- **Baseline**:
  - `import common` takes `51.24 ms` (`+31.22 ms` tax over bare Python) because `common/__init__.py:58-99` eagerly imports `.paths` (`-> .git`, `subprocess`, `urllib.parse`, `dataclasses`) and `.active_task` (`-> .io`, `tempfile`).
  - `python3 .trellis/scripts/task.py --help` takes `69.78 ms` because `task.py` eagerly imports every command handler (`spec_check`, `workflow_check`, `workflow_selection`, `task_store`, `task_context`, `task_utils`, `git`, `active_task`).
  - `task.py:cmd_list` still calls `iter_active_tasks(tasks_dir)` + eager `get_archived_task_names(tasks_dir)` instead of `build_task_snapshot(tasks_dir)`.
- **Target**:
  - `import common`: `< 28 ms` (saving `~23–30 ms` across every hook and script importing `common`).
  - `python3 .trellis/scripts/task.py --help`: `< 36 ms`.
  - `task.py list` and `inject-workflow-state.py`: cut `+20–31 ms` import overhead while preserving 100% output/export parity.

## Requirements

1. In `common/__init__.py` (and template twin), keep lines 1–56 (`io`, `sys`, `_configure_stream`, `if sys.platform == "win32": ...`, `configure_encoding`) verbatim for `[beta.10]` / `[beta.16]` / `[issue #190]` static and runtime regression assertions.
2. Replace lines 58–99 eager imports with Python 3.9+ compatible PEP 562 lazy loading:
   - Use `TYPE_CHECKING = False` (do NOT `import typing` at runtime!) to keep static type-checker visibility.
   - Define `_PATHS_EXPORTS`, `_ACTIVE_TASK_EXPORTS`, `__all__`, `def __getattr__(name: str) -> object:`, and `def __dir__() -> list[str]:`.
   - On first access to any name in `_PATHS_EXPORTS` / `_ACTIVE_TASK_EXPORTS`, call `importlib.import_module(".paths" | ".active_task", __name__)`, populate `globals()` for that group, and return the attribute; otherwise raise `AttributeError` so submodule imports (`from common import task_store`) never trigger `.paths` or `.active_task`.
3. In `task.py` (and template twin):
   - Keep `from common.log import Colors, colored` at top level (`common.log` only imports `os, sys`, and satisfies `expect(taskScript).toContain("from common")`).
   - Defer heavy command-specific imports (`common.spec_check`, `common.workflow_check`, `common.workflow_selection`, `common.task_store`, `common.task_context`, `common.task_utils`, `common.git`, `common.active_task`, `common.io`, `common.paths`, `common.tasks`) out of module top level using a PEP 562 `__getattr__` symbol table (`_LAZY_EXPORTS`) for external `task_cli.<symbol>` callers plus local imports (or `_load_export`) inside `task.py` functions and `main()` command dispatch (since intra-module global lookups do not fire module `__getattr__`).
   - Wire `cmd_list` to `snapshot = build_task_snapshot(tasks_dir)`, `all_tasks = snapshot.tasks_by_name`, `snapshot.display_status(t)`, and `snapshot.children_progress(t.children)`.
4. Keep `.trellis/scripts/**` and `packages/cli/src/templates/trellis/scripts/**` byte-identical, and preserve Python 3.9 compatibility (no runtime `A | B` type unions).
5. Add focused tests in `packages/cli/test/scripts/python-lazy-import.test.ts` verifying lazy submodule isolation (`"common.paths" not in sys.modules` after `import common` and `from common import log`), full symbol parity against `_PATHS_EXPORTS` / `_ACTIVE_TASK_EXPORTS` / `task_cli.*`, `AttributeError` on unknown attribute, and `cmd_list` skipping archive scan when no active task references an archived child.

## Acceptance Criteria

- `import common` does NOT load `common.paths`, `common.active_task`, `subprocess`, or `tempfile`, and runs `< 28 ms`.
- `task.py --help` does NOT load `common.spec_check`, `common.workflow_check`, `common.task_store`, or `common.git`, and runs `< 36 ms`.
- All existing `[beta.10]`, `[beta.16]`, `[issue #190]`, `golden-contracts.test.ts`, `task-hierarchy` PBT, and `cmd_list` parity checks pass.
- Dogfood twin byte-parity between `.trellis/scripts/**` and `packages/cli/src/templates/trellis/scripts/**` holds verbatim.

## Out of Scope

- Modifying `common/active_task.py` or its template twin.
- Modifying any `shared-hooks/*.py` files (owned by `09`).
- Changing `task.py` CLI flags, stdout/stderr formatting, or exit codes.
