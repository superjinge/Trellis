# Script Conventions — Layout, Twin Trees & Coding Standards

## Directory Structure

```
.trellis/scripts/
├── __init__.py           # Package init
├── common/               # Shared modules
│   ├── __init__.py       # Windows encoding fix (centralized)
│   ├── paths.py          # Path constants and functions
│   ├── developer.py      # Developer identity management
│   ├── io.py             # read_json / write_json
│   ├── log.py            # Colors class + log_info/log_error/log_warn/log_success
│   ├── git.py            # run_git() — git command wrapper
│   ├── types.py          # TaskData (TypedDict), TaskInfo (dataclass), AgentRecord
│   ├── tasks.py          # load_task(), iter_active_tasks() — typed task access
│   ├── active_task.py    # Session-scoped active task resolver
│   ├── task_utils.py     # resolve_task_dir(), is_within_tasks_dir(), run_task_hooks()
│   ├── task_store.py     # Task CRUD (create, archive, set-branch, etc.)
│   ├── task_context.py   # JSONL context management (add-context, validate, list-context)
│   ├── task_queue.py     # Task queue CRUD
│   ├── config.py         # Config reader (config.yaml, hooks)
│   ├── trellis_config.py # Standalone .trellis/config.yaml reader (no task/repo deps)
│   ├── workflow_phase.py # Extract Phase Index / step sections from .trellis/workflow.md (with platform filter)
│   ├── cli_adapter.py    # Multi-platform CLI abstraction
│   ├── git_context.py    # Entry shim → session_context + packages_context
│   ├── session_context.py    # Session context generation (text/json/record)
│   └── packages_context.py  # Package discovery and context
├── hooks/                # Lifecycle hook scripts (project-specific)
│   └── linear_sync.py    # Example: sync tasks to Linear
├── task.py               # Entry shim → task_store + task_context
├── get_context.py        # Session context retrieval
├── init_developer.py     # Developer initialization
├── get_developer.py      # Get current developer
└── add_session.py        # Session recording
```

---

## Two script trees, one content

### 1. Scope / Trigger

Every file above exists **twice**: `.trellis/scripts/**` is Trellis's own
dogfood copy, `packages/cli/src/templates/trellis/scripts/**` is what ships to
users. Two physical copies of one thing drift, and this pair did: PR #390
changed the `trellis upgrade` → `update` hint in the template copy only, and
the dogfood copy sat on the old wording for a month.

That is now a build failure. It is written here because until 2026-08-06 three
specs described this pair with three different rules and none named a test.

### 2. Signatures

No API — the contract is a test, `regression.test.ts` → `describe("regression:
.trellis/scripts stays byte-identical to templates/trellis/scripts")`.

```ts
function listPyFiles(root: string): string[]   // recursive, skips __pycache__, sorted
```

### 3. Contracts

- **Identical path sets.** `listPyFiles()` over both roots must produce the same array. A script added to or deleted from one tree must be mirrored in the other.
- **Byte-identical content.** One test case per `.py` file, `Buffer.equals`. Not a text diff — line endings and trailing whitespace count.
- The file list is derived from the filesystem at describe-time, so a new script is covered the moment it is added. Never hard-code it.
- Scope is **`.py` files only**, by construction: `listPyFiles` filters on the extension. *Open question, deliberately unresolved:* whether non-`.py` files under the two trees should also be required to match. Today there are none — both trees are pure Python — so nothing is being ignored. If a non-`.py` file is ever added to either tree, decide the rule then rather than assuming this test covers it.
- Direction is irrelevant to the test. `guides/code-reuse-thinking-guide.md` documents a one-way `rsync` (`.trellis/scripts/` → template) as the convenient way to restore parity; the test only cares that they end up equal.

### 4. Validation & Error Matrix

| Condition | Failure |
| --- | --- |
| A `.py` file exists in one tree only | "both trees hold the same set of .py files" — the array compare shows exactly which |
| Contents differ by any byte | "`<path>` has drifted … Edit both copies, never one." |
| `__pycache__` present in either tree | Skipped — not a failure |
| Someone edits `packages/cli/dist/**` instead | Not covered; `dist/` is generated. Never hand-edit it |

### 5. Good / Base / Bad Cases

- **Good** — a fix to `common/active_task.py` is applied to both paths in one commit; the suite stays green.
- **Base** — a new script `common/foo.py` is added to both trees. No test edit is needed; the derived list picks it up.
- **Bad** — "the dogfood copy has local drift, so I'll apply the edit surgically and keep the drift." There is no such thing as acceptable drift here any more; that instruction now breaks CI.

### 6. Tests Required

Already present and self-extending. When you touch either tree, the assertion
point is the whole-tree comparison — do not add per-file tests of your own.
Confirm locally with:

```bash
diff -rq .trellis/scripts packages/cli/src/templates/trellis/scripts -x __pycache__
```

Silent output means parity.

### 7. Wrong vs Correct

#### Wrong

```bash
# edit only the copy you happened to open
$EDITOR packages/cli/src/templates/trellis/scripts/common/session_context.py
```

#### Correct

```bash
$EDITOR .trellis/scripts/common/session_context.py
rsync -av --delete --exclude='__pycache__' \
  .trellis/scripts/ packages/cli/src/templates/trellis/scripts/
diff -rq .trellis/scripts packages/cli/src/templates/trellis/scripts -x __pycache__
```

---

## Script Types

### Library Modules (`common/*.py`)

Shared utilities imported by other scripts. **Never run directly.**

Three tiers:

| Tier | Modules | Role |
|------|---------|------|
| **Foundation** | `io.py`, `log.py`, `git.py`, `paths.py` | Zero internal deps, used by everything |
| **Domain** | `types.py`, `tasks.py`, `task_store.py`, `task_context.py`, `task_utils.py` | Task data model and operations |
| **Infra** | `config.py`, `cli_adapter.py` | Platform abstraction and config |
| **Context** | `session_context.py`, `packages_context.py`, `git_context.py` (shim) | Output generation |

### Entry Scripts (`*.py`)

CLI tools that users run directly. Include docstring with usage.

```python
#!/usr/bin/env python3
"""Short description.

Usage:
    python3 script.py <command> [options]
"""

from __future__ import annotations

import argparse
import sys

from common.paths import get_repo_root

def main() -> int:
    parser = argparse.ArgumentParser(...)
    args = parser.parse_args()
    # ... dispatch
    return 0

if __name__ == "__main__":
    sys.exit(main())
```

---

## Coding Standards

### Type Hints

Use modern type hints (Python 3.10+ syntax):

```python
# Good
def get_tasks(status: str | None = None) -> list[dict]:
    ...

def read_json(path: Path) -> dict | None:
    ...

# Bad - old style
from typing import Optional, List, Dict
def get_tasks(status: Optional[str] = None) -> List[Dict]:
    ...
```

### Path Handling

Always use `pathlib.Path`:

```python
# Good
from pathlib import Path

def read_file(path: Path) -> str:
    return path.read_text(encoding="utf-8")

config_path = repo_root / DIR_WORKFLOW / "config.json"

# Bad - string concatenation
config_path = repo_root + "/" + DIR_WORKFLOW + "/config.json"
```

### JSON Operations

Use helper functions for consistent error handling:

```python
import json
from pathlib import Path


def read_json(path: Path) -> dict | None:
    """Read JSON file, return None on error."""
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError, UnicodeDecodeError):
        return None


def write_json(path: Path, data: dict) -> bool:
    """Write JSON file, return success status."""
    try:
        path.write_text(
            json.dumps(data, indent=2, ensure_ascii=False),
            encoding="utf-8"
        )
        return True
    except Exception:
        return False
```

### Subprocess Execution

```python
import subprocess
from pathlib import Path


def run_command(
    cmd: list[str],
    cwd: Path | None = None
) -> tuple[int, str, str]:
    """Run command and return (returncode, stdout, stderr)."""
    result = subprocess.run(
        cmd,
        cwd=cwd,
        capture_output=True,
        text=True
    )
    return result.returncode, result.stdout, result.stderr
```

### Optional Advisory Checks in Session Scripts

#### 1. Scope / Trigger

Use this contract when a generated `.trellis/scripts/` module performs an
advisory check during hook/session context generation, such as checking whether
a Trellis update is available. These checks must never block context output.

The names below are placeholders for the pattern. The one live instance is
`session_context.py:get_update_hint` — **public**, with two callers in
different layers (`get_context.py` text mode and `shared-hooks/session-start.py`),
and it takes an optional `context_key`. Its full contract, including how the
result reaches the user, is in `platform-integration.md` → "SessionStart update
reminder".

#### 2. Signatures

```python
def _fetch_tool_output() -> str | None: ...
def _extract_advisory_value(output: str) -> str | None: ...
def _resolve_advisory_value() -> str | None: ...
def _marker_path(repo_root: Path) -> Path: ...
def _mark_attempted(repo_root: Path) -> bool: ...
```

#### 3. Contracts

- Prefer reusing existing local CLI behavior over duplicating registry/API logic.
- Local advisory commands use `subprocess.run(..., capture_output=True,
  text=True, encoding="utf-8", errors="replace",
  timeout=<short timeout>)`.
- Marker files live under `.trellis/.runtime/` and are keyed by the current
  Trellis session identity when available. A caller that has already resolved
  session identity (a hook reading it from stdin) **passes it in** rather than
  letting the module re-resolve: the module's own fallback chain ends at
  `TERM_SESSION_ID`, which identifies a terminal *window*, so a
  once-per-session marker keyed on it would mute the check for every later
  session opened in that window.
- Marker writes are best-effort: failure to write must not fail context output.

#### 4. Validation & Error Matrix

| Condition | Behavior |
|-----------|----------|
| Local command returns valid value | Compare/use value and write marker |
| Local command fails | Print nothing and do not write marker |
| Value parses as invalid | Print nothing; marker may be written to avoid repeat noisy work |
| Marker already exists | Skip all probes and print nothing |

#### 5. Good / Base / Bad Cases

- Good: `trellis --version` prints an existing CLI update hint or final version,
  project `.version` is `0.5.0`, so context prints the update hint once.
- Base: `trellis --version` returns `0.5.9`; no registry parsing is needed.
- Bad: a failed local command writes the marker before any usable value is
  resolved, hiding a later successful check in the same session.

#### 6. Tests Required

- Newer value prints the hint and includes the generated context body.
- Equal/newer current project version prints no hint.
- Failed lookup prints no hint and does not burn the once-per-session marker.
- Existing `trellis --version` update output is parsed and normalized.
- Non-default modes of the *text-mode CLI caller* (`--json`, record, packages,
  phase) do not call the advisory check. This is a property of that caller, not
  of the check — a second caller (the SessionStart hook) legitimately invokes it
  outside `get_context.py` entirely.

#### 7. Wrong vs Correct

```python
# Wrong: burns the marker before knowing whether the check produced a value.
if not _mark_attempted(repo_root):
    return None
latest = _fetch_primary_value()
if not latest:
    return None
```

```python
# Correct: skip only if a previous successful/decisive attempt wrote a marker.
if _marker_path(repo_root).exists():
    return None
latest = _resolve_advisory_value()
if not latest:
    return None
_mark_attempted(repo_root)
```

---
