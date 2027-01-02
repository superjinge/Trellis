# Implementation Plan — `13-python-common-lazy-init`

Authoritative contract lives in [prd.md](./prd.md) and architecture in [design.md](./design.md).

## Steps

1. Pull upstream `contracts-python-hooks` thread via `trellis channel thread perf-elevation-board contracts-python-hooks --raw --cwd /Users/superjinge/Documents/doc/Github/Trellis`.
2. Measure baseline timings (median of 9 runs) in the assigned worktree for:
   - `python3 -c "import common"`
   - `python3 .trellis/scripts/task.py --help`
   - `python3 .trellis/scripts/task.py list` (and synthetic 50-active + 500-archived fixture)
   - `python3 .trellis/scripts/get_context.py`
   - `inject-workflow-state.py`
3. Update `.trellis/scripts/common/__init__.py` with verbatim lines 1–56 + `TYPE_CHECKING = False` hints + `_PATHS_EXPORTS` + `_ACTIVE_TASK_EXPORTS` + `__all__` + PEP 562 `__getattr__` / `__dir__` (zero `import typing` at runtime).
4. Update `.trellis/scripts/task.py`:
   - Keep `from common.log import Colors, colored` at top-level.
   - Defer heavy submodule imports via `_LAZY_EXPORTS` + `__getattr__` + `__dir__` for external importers and lazy local imports / `_load_export` inside internal command handlers & `main()`.
   - Update `cmd_list` to use `build_task_snapshot(tasks_dir)` with `snapshot.tasks_by_name`, `snapshot.display_status(t)`, and `snapshot.children_progress(t.children)`.
5. Copy both modified files byte-for-byte to `packages/cli/src/templates/trellis/scripts/`.
6. Add `packages/cli/test/scripts/python-lazy-import.test.ts` covering lazy import isolation, full re-export parity, `AttributeError` behavior, `task_cli` external attribute access, and `cmd_list` snapshot archive-skip behavior.
7. Run verification tests, twin `cmp` checks, and post-change benchmarks; commit ONLY owned files on the task branch (never stage `.trellis/tasks/`).
8. Post verified numbers and summary to `contracts-python-hooks`, `benchmarks-ledger`, and `perf-elevation-bus`.
