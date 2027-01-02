# Design — `13-python-common-lazy-init`

Uses `codebase-design` exact vocabulary (**Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**).

## Problem & Root Cause

The `common` package **Module** (`__init__.py`) sits on the startup path of every Trellis script and shared hook. Its current **Implementation** eagerly re-exports 36 symbols from `.paths` and `.active_task`, forcing Python to import `subprocess`, `urllib.parse`, `dataclasses`, and `tempfile` (`+31.22 ms` over bare interpreter boot) even when callers only need `common.log` or `common.config`. Likewise, `task.py` eagerly imports every command **Module** before parsing `sys.argv`, paying startup cost for `spec_check`, `workflow_check`, `task_store`, and `git` even on `--help` or `list`.

## Chosen Interface & Seam Design

- **External Seam Unchanged**: Keep the full `common` and `task` public **Interface** intact (zero breaking changes to callers or tests).
- **PEP 562 Lazy Dispatch Behind the Same Seam**:
  - `common/__init__.py`: keeps Windows UTF-8 stream setup top-level (lines 1–56 untouched for `[beta.10]` / `[beta.16]` invariants) and routes `_PATHS_EXPORTS` / `_ACTIVE_TASK_EXPORTS` lazily through `__getattr__` + `__dir__`, populating `globals()` once per submodule group for **Leverage** across all callers and zero repeat lookup overhead.
  - `task.py`: keeps `from common.log import Colors, colored` at top-level and uses a `_LAZY_EXPORTS: dict[str, tuple[str, str]]` table backing module `__getattr__` for external `task_cli.<sym>` importers (`golden-contracts.test.ts`, `test_task_hierarchy_pbt.py`), while internal command functions and `main()` load only the submodule(s) required for the selected command.
  - `task.py:cmd_list`: delegates active/archive tree aggregation to `build_task_snapshot(tasks_dir)` (**Locality** in `common.tasks`), eliminating duplicate eager archive scans.
- **Rejected Alternative**: Splitting `common_fast.py` / `task_fast.py` entry points (fails the **Deletion Test**, duplicates entry points, and breaks callers expecting `from common import ...`).
