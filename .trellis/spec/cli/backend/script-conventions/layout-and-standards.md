# Script Conventions — Layout, Twin Trees & Coding Standards

## Directory Structure

```text
.trellis/scripts/
├── common/               # Shared library modules (never run directly)
│   ├── __init__.py       # Centralized Windows UTF-8 stdio fix
│   ├── paths.py          # Path constants & helpers
│   ├── developer.py      # Developer identity
│   ├── io.py             # read_json / read_json_checked / write_json / write_text_atomic
│   ├── log.py            # Colors + log_info / log_success / log_warn / log_error
│   ├── git.py            # run_git(), branch/remote/worktree helpers
│   ├── types.py          # TaskData, TaskInfo, AgentRecord
│   ├── tasks.py          # load_task(), iter_active_tasks()
│   ├── active_task.py    # Session-scoped active task resolver
│   ├── task_utils.py     # resolve_task_dir(), is_within_tasks_dir(), run_task_hooks()
│   ├── task_store.py     # Task CRUD (create, archive, set-branch, ...)
│   ├── task_context.py   # JSONL context management
│   ├── task_queue.py     # Task queue CRUD
│   ├── config.py         # Config reader (config.yaml, hooks)
│   ├── trellis_config.py # Standalone YAML reader (zero internal deps)
│   ├── workflow_phase.py # Extract Phase Index / step sections from workflow.md
│   ├── cli_adapter.py    # Multi-platform CLI abstraction
│   ├── git_context.py    # Entry shim → session_context + packages_context
│   ├── session_context.py   # Session context (text/json/record)
│   └── packages_context.py  # Package discovery and context
├── hooks/                # Project-specific lifecycle hooks
├── task.py               # Entry shim → task_store + task_context
├── get_context.py        # Session context retrieval
├── init_developer.py     # Developer initialization
├── get_developer.py      # Current developer lookup
└── add_session.py        # Session recording
```

Library tiers: **Foundation** (`io.py`, `log.py`, `git.py`, `paths.py` — zero internal deps) · **Domain** (`types.py`, `tasks.py`, `task_store.py`, `task_context.py`, `task_utils.py`) · **Infra** (`config.py`, `cli_adapter.py`) · **Context** (`session_context.py`, `packages_context.py`, `git_context.py`). Entry scripts use `#!/usr/bin/env python3`, docstring, `from __future__ import annotations`, `argparse`, and `sys.exit(main())`.

## Two script trees, one content

`.trellis/scripts/**` (dogfood) and `packages/cli/src/templates/trellis/scripts/**` (shipped) MUST hold the exact same file set with byte-identical content (`Buffer.equals`, skipping `__pycache__`/`.DS_Store`/`.pyc`).

- Enforced by `packages/cli/test/contracts/spec-invariants.test.ts` (and `regression.test.ts`). Never edit only one tree, and never hand-edit `packages/cli/dist/**`.
- Sync with:
  ```bash
  rsync -av --delete --exclude='__pycache__' \
    .trellis/scripts/ packages/cli/src/templates/trellis/scripts/
  diff -rq .trellis/scripts packages/cli/src/templates/trellis/scripts -x __pycache__
  ```
- Keep Python test files out of `.trellis/scripts/`; place them under `packages/cli/test/property/python/`.

## Coding Standards

- **Python 3.9 compatibility + modern annotations**: start every distributed `.py` file with `from __future__ import annotations` immediately after the module docstring, then use `str | None`, `list[dict]`, `dict[str, str]` in annotations (never `Optional`/`List`/`Dict`). Do NOT use runtime PEP 604 unions such as `isinstance(x, A | B)` — `__future__` does not rescue them on macOS system Python 3.9.
- **Paths**: always use `pathlib.Path`; avoid `/` or `\` string concatenation.
- **JSON & atomic writes**: always delegate to `common/io.py` (`read_json`, `read_json_checked`, `write_json`, `write_text_atomic`) with `encoding="utf-8"` and `ensure_ascii=False`. Never call raw `path.write_text()` on state files.
- **Subprocess**: prefer `common/git.py:run_git` for git; for other commands pass `encoding="utf-8"`, `errors="replace"`, and a bounded `timeout` when output is captured.

## Optional Advisory Checks in Session Scripts

Applies to non-blocking advisory checks during session/hook context generation (currently `session_context.py:get_update_hint`, called from `get_context.py` text mode and `shared-hooks/session-start.py`):

- Reuse existing local CLI commands (e.g. `trellis --version`) with captured output, `encoding="utf-8"`, `errors="replace"`, and short `timeout` instead of duplicating network/registry logic.
- Store once-per-session markers under `.trellis/.runtime/` keyed by Trellis session identity. Callers that already resolved session identity (hooks reading stdin) **pass `context_key` in** — falling back to `TERM_SESSION_ID` identifies a terminal window and would mute future sessions in that window.
- **Never burn the marker before resolving a usable value**: if the probe fails/times out, print nothing and do NOT write the marker (transient sandbox/network failures must not silence later checks). Marker writes are best-effort.
- Text-mode CLI caller skips the advisory check in non-default modes (`--json`, `record`, `packages`, `phase`).
