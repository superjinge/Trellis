# Script Conventions — Error Handling, Splits & Metadata Flags

## Error Handling

### Exit Codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | General error |
| 2 | Usage error (wrong arguments) |

### Error Messages

Print errors to stderr with context:

```python
import sys

def error(msg: str) -> None:
    """Print error message to stderr."""
    print(f"Error: {msg}", file=sys.stderr)

# Usage
if not repo_root:
    error("Not in a Trellis project (no .trellis directory found)")
    sys.exit(1)
```

---

## Argument Parsing

Use `argparse` for consistent CLI interface:

```python
import argparse


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Task management",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python3 task.py create "Add login" --description "Email + password sign-in" --slug add-login
  python3 task.py list --mine --status in_progress
"""
    )

    subparsers = parser.add_subparsers(dest="command", required=True)

    # create command
    create_parser = subparsers.add_parser("create", help="Create new task")
    create_parser.add_argument("title", help="Task title")
    create_parser.add_argument("--description", help="One-line summary")
    create_parser.add_argument("--slug", help="URL-friendly name")

    # list command
    list_parser = subparsers.add_parser("list", help="List tasks")
    list_parser.add_argument("--mine", "-m", action="store_true")
    list_parser.add_argument("--status", "-s", choices=["planning", "in_progress", "review", "completed"])

    args = parser.parse_args()

    if args.command == "create":
        return cmd_create(args)
    elif args.command == "list":
        return cmd_list(args)

    return 0
```

---

## Import Conventions

### Relative Imports Within Package

```python
# In task.py (root level)
from common.paths import get_repo_root, DIR_WORKFLOW
from common.developer import get_developer

# In common/developer.py
from .paths import get_repo_root, DIR_WORKFLOW
```

### Standard Library Imports

Group and order imports:

```python
# 1. Future imports
from __future__ import annotations

# 2. Standard library
import argparse
import json
import os
import subprocess
import sys
from datetime import datetime
from pathlib import Path

# 3. Local imports
from common.paths import get_repo_root
from common.developer import get_developer
```

---

## Module Split Patterns

When a script grows too large (300+ lines of logic), split it into focused modules. These patterns were established during the v0.4.0 refactoring of `task.py` (1375→456 lines), `git_context.py` (724→80 lines), and `status.py` (783→79 lines).

### Pattern: Entry Shim

Keep the original filename as a thin dispatcher that imports from new modules. This preserves all external references (`.md` templates, other scripts doing `from task import cmd_create`).

```python
# task.py — entry shim (argparse + dispatch only)
from __future__ import annotations

import argparse
import sys

from common.task_store import cmd_create, cmd_archive   # CRUD operations
from common.task_context import cmd_init_context         # JSONL management

def main() -> int:
    parser = argparse.ArgumentParser(...)
    args = parser.parse_args()
    if args.command == "create":
        return cmd_create(args)
    # ... dispatch table
    return 0

if __name__ == "__main__":
    sys.exit(main())
```

**Key rules**:
- Original file path stays stable (e.g., `python3 .trellis/scripts/task.py`)
- Imported names become re-exports for backward compatibility
- Display-only commands (like `cmd_list`) can stay in the shim if they don't warrant a new module

### Pattern: Lazy Import for Circular Dependencies

When two split modules need each other (A imports from B, B imports from A), use a lazy import inside the function body:

```python
# status_display.py — imports status_monitor at call time, not module load time
def cmd_summary(repo_root: Path, filter_assignee: str | None = None) -> int:
    # Lazy import: status_monitor imports find_agent from this module
    from .status_monitor import get_last_tool, get_last_message

    # ... use get_last_tool, get_last_message
```

**When to use**: Only when a true circular dependency exists. If you can restructure imports to avoid it, do that first.

### Pattern: Internal Helpers to Avoid Redundant File Reads

When multiple public functions read the same file and call each other, extract private helpers that operate on a pre-loaded `data: dict`:

```python
# BAD — get_phase_info reads task.json 3 times
def get_phase_info(task_json: Path) -> str:
    data = read_json(task_json)              # read 1
    total = get_total_phases(task_json)      # read 2 (inside)
    action = get_phase_action(task_json, p)  # read 3 (inside)

# GOOD — read once, pass data to private helpers
def _total_phases(data: dict) -> int:
    next_action = data.get("next_action", [])
    return len(next_action) if isinstance(next_action, list) else 0

def _phase_action(data: dict, phase: int) -> str:
    # ... operate on data dict directly

def get_phase_info(task_json: Path) -> str:
    data = read_json(task_json)              # read once
    total = _total_phases(data)              # no file I/O
    action = _phase_action(data, phase)      # no file I/O
```

**When to use**: Any module where public functions compose by calling other public functions that each read the same file (e.g., `task_store.py`, `config.py`).

---

## DO / DON'T

### DO

- Use `pathlib.Path` for all path operations
- Use type hints (Python 3.10+ syntax)
- Return exit codes from `main()`
- Print errors to stderr
- Keep user-facing Python commands platform-aware
- Use `encoding="utf-8"` for all file operations

### DON'T

- Don't use string path concatenation
- Don't use `os.path` when `pathlib` works
- Don't rely on shebang for invocation documentation
- Don't use `print()` for errors (use stderr)
- Don't hardcode paths - use constants from `common/paths.py`
- Don't use external dependencies (stdlib only)

---

## Example: Complete Script

See `.trellis/scripts/task.py` for a comprehensive example with:
- Multiple subcommands
- Argument parsing
- JSON file operations
- Error handling
- Cross-platform path handling

---

## Migration Note

> **Historical Context**: Scripts were migrated from Bash to Python in v0.3.0 for cross-platform compatibility. In v0.5.0, the `multi_agent/` pipeline directory (`plan.py`, `start.py`, `status.py`, etc.) was removed along with `phase.py`, `registry.py`, and `worktree.py` from `common/`. The `_bootstrap.py` shim is no longer needed.

## Structured Session & Task Metadata Flags (2026-07-22)

Contracts added by task `07-22-script-qol-batch` (#394, #402, meta access):

- `add_session.py` accepts repeatable `--change` / `--test` / `--next-step`;
  each value renders as one bullet (Testing bullets get the `[OK] ` prefix).
  **Sections with zero values are omitted entirely — never render placeholder
  text** (`(Add details)` / `(Add test results)` are banned strings; a test
  greps for them). `--content-file`/`--stdin` remain an alternate Main Changes
  source when `--change` is absent.
- `task.py list` renders children indented under their parent; a dangling
  `parent` ref falls back to flat display (never crash, never hide the task).
  `--mine` and `--status` filter individual tasks, not entire subtrees: keep
  visiting descendants of a nonmatching task without adding indentation for
  that hidden ancestor. Count only printed tasks; the matching task set must
  agree with `--json`. Regression coverage lives in
  `test/scripts/task-list-tree.integration.test.ts`.
- `task.py create --meta key=value` (repeatable) populates `task.json`'s `meta`
  object; validation runs BEFORE `mkdir` so malformed input leaves no
  half-created directory. `task.py set-meta <dir> <key> <value>` sets/overwrites
  one key on an existing task via the same `resolve_task_dir()` path validation
  as other subcommands. Values are plain strings (no nesting/coercion).
