# Script Conventions

> Standards for Python scripts in the `.trellis/scripts/` directory.

---

## Overview

All workflow scripts target **Python 3.9+** for cross-platform compatibility (matches macOS system `python3`; covers Ubuntu 22.04 LTS and newer). Scripts use only the standard library (no external dependencies). PEP 604 union annotations (`str | None`) are allowed only when the file declares `from __future__ import annotations` — see the Cross-Platform Compatibility section below.

---

## Split Topic Specs

This guide is split into focused files so every file stays under the 32KB sub-agent injection cap:

- [Directory Layout, Two Script Trees & Coding Standards](./script-conventions/layout-and-standards.md)
- [Shared Modules: `io`, `log`, `git`](./script-conventions/shared-io-log-git.md)
- [`common/active_task.py` Core Resolution](./script-conventions/active-task-core.md)
- [Shell-Ticket Bridge, Session Env Vars & `common/types.py`/`tasks.py`](./script-conventions/active-task-tickets-and-env.md)
- [Cross-Platform Compatibility & Task Lifecycle Hooks](./script-conventions/cross-platform-and-hooks.md)
- [Git Interaction & Staging Safety](./script-conventions/git-safety.md)
- [CLI Mode Extensions, Output Parsing & Config Helpers](./script-conventions/cli-modes-and-config.md)
- [Error Handling, Argument Parsing, Module Splits & Metadata Flags](./script-conventions/patterns-and-errors.md)

## Quick Invariants

- `.trellis/scripts/` (dogfood) and `packages/cli/src/templates/trellis/scripts/` (template) stay byte-identical.
- Never blanket-stage (`git add -A`, `git add .`, `git add .trellis/`).
- Python 3.9+ stdlib only; PEP 604 annotations require `from __future__ import annotations`.
