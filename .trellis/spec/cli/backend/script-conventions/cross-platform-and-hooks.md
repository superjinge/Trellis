# Script Conventions — Cross-Platform Compatibility & Task Lifecycle Hooks

## Cross-Platform Compatibility

### CRITICAL: Windows stdio Encoding (stdout + stdin)

On Windows, Python's stdout AND stdin default to the system code page (e.g., GBK/CP936 in China, CP1252 in Western locales). This causes:
- `UnicodeEncodeError` when **printing** non-ASCII characters (stdout)
- `UnicodeDecodeError` when **reading piped** UTF-8 content (stdin), e.g. Chinese text via `cat << EOF | python3 script.py`

**The Problem Chain (stdout)**:

```
Windows code page = GBK (936)
    ↓
Python stdout defaults to GBK encoding
    ↓
Subprocess output contains special chars → replaced with \ufffd (replacement char)
    ↓
json.dumps(ensure_ascii=False) → print()
    ↓
GBK cannot encode \ufffd → UnicodeEncodeError: 'gbk' codec can't encode character
```

**The Problem Chain (stdin)**:

```
AI agent pipes UTF-8 content via heredoc: cat << 'EOF' | python3 add_session.py ...
    ↓
Python stdin defaults to GBK encoding (PowerShell default code page)
    ↓
sys.stdin.read() decodes bytes as GBK, not UTF-8
    ↓
Chinese text garbled or UnicodeDecodeError
```

**Root Cause**: Even if you set `PYTHONIOENCODING` in subprocess calls, the **parent process's stdio** still uses the system code page.

---

#### GOOD: Centralize encoding fix in `common/__init__.py`

All stdio encoding is handled in one place. Scripts that `from common import ...` automatically get the fix:

```python
# common/__init__.py
import io
import sys

def _configure_stream(stream):
    """Configure a stream for UTF-8 encoding on Windows."""
    if hasattr(stream, "reconfigure"):
        stream.reconfigure(encoding="utf-8", errors="replace")
        return stream
    elif hasattr(stream, "detach"):
        return io.TextIOWrapper(stream.detach(), encoding="utf-8", errors="replace")
    return stream

if sys.platform == "win32":
    sys.stdout = _configure_stream(sys.stdout)
    sys.stderr = _configure_stream(sys.stderr)
    sys.stdin = _configure_stream(sys.stdin)    # Don't forget stdin!
```

---

#### DON'T: Inline encoding code in individual scripts

```python
# BAD - Duplicated in every script, easy to forget stdin
import sys
if sys.platform == "win32":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    # Forgot stdin! Piped Chinese text will break.
```

**Why this is bad**:
1. **Easy to forget streams**: stdout was fixed but stdin was missed in multiple scripts, causing real user bugs
2. **Duplicated code**: Same logic copy-pasted across `add_session.py`, `git_context.py`, etc.
3. **Inconsistent coverage**: Some scripts fix stdout only, others fix stdout+stderr, none fixed stdin

**Real-world failure**: Users on Windows reported garbled Chinese text when using `cat << EOF | python3 add_session.py`. Root cause: stdin was never reconfigured to UTF-8.

---

#### Summary

| Method | Works? | Reason |
|--------|--------|--------|
| `common/__init__.py` centralized fix | ✅ Yes | All streams, all scripts, one place |
| `sys.stdout.reconfigure(encoding="utf-8")` | ⚠️ Partial | Only stdout; easy to forget stdin/stderr |
| `io.TextIOWrapper(sys.stdout.buffer, ...)` | ❌ No | Creates wrapper, doesn't fix underlying encoding |
| `PYTHONIOENCODING=utf-8` env var | ⚠️ Partial | Only works if set **before** Python starts |

### CRITICAL: PEP 604 Annotations Require `from __future__ import annotations`

Any distributed Python template file (`templates/**/*.py` — both hooks and scripts) that uses PEP 604 union syntax (`str | None`, `dict | None`, etc.) in annotations **must** start with:

```python
from __future__ import annotations
```

immediately after the module docstring.

**Why it matters**: The `{{PYTHON_CMD}}` placeholder resolves to `python` on
Windows and `python3` on macOS/Linux. `trellis init` probes that same
platform-selected command and soft-warns if it resolves to Python < 3.9, while
hooks are invoked by the host AI CLI (Claude Code, Cursor, enterprise-forked CC
distributions, etc.) in a subprocess whose **PATH may differ from the user's
shell PATH**. Concrete failure mode observed in the field:

- User's terminal `python3 --version` → 3.11.12 (homebrew / pyenv)
- The AI CLI's hook subprocess inherits a minimal PATH (no `/opt/homebrew/bin`), so `python3` resolves to `/usr/bin/python3` → macOS system 3.9
- `def f(x: str | None)` evaluates `str | None` at def-time on 3.9 → `TypeError: unsupported operand type(s) for |: 'type' and 'NoneType'`
- Hook crashes silently; user sees `SessionStart hook error` in debug log with no actionable hint

`from __future__ import annotations` makes all annotations lazy strings (PEP 563), so PEP 604 syntax in annotations works on Python 3.7+. Runtime union usage (e.g. `isinstance(x, int | str)`) is **not** rescued by this import — avoid it in distributed templates.

**Real-world incident**: `shared-hooks/session-start.py` and `shared-hooks/inject-subagent-context.py` lacked this import while `statusline.py` and the copilot/codex copies had it. The inconsistency went undetected until a user on an enterprise-forked Claude Code distribution hit the PEP 604 crash on SessionStart. Fix commit: `7e58432` (2026-04).

#### DO

```python
#!/usr/bin/env python3
"""Hook description."""
from __future__ import annotations

import sys
from pathlib import Path

def handler(x: str | None) -> dict | None:  # lazy annotation — safe on 3.9
    ...
```

#### DON'T

```python
# BAD — annotations evaluated eagerly, crashes on Python < 3.10
def handler(x: str | None) -> dict | None:
    ...
```

```python
# BAD — __future__ import does NOT rescue runtime union
def check(x):
    if isinstance(x, int | str):  # still crashes on 3.9
        ...
```

#### Audit Check

Run this before releasing any change that adds a new `.py` file to `templates/`:

```bash
cd packages/cli/src/templates
for f in $(find . -name "*.py"); do
    if grep -qE '^[^#]*: [A-Za-z_].*\|.*(None|[A-Z])|->.*\|' "$f" \
       && ! grep -q "from __future__ import annotations" "$f"; then
        echo "MISSING: $f"
    fi
done
```

Exit with 0 matches means all PEP 604 users have the future import.

---

### CRITICAL: Keep User-Facing Python Commands Platform-Aware

Windows does not support shebang (`#!/usr/bin/env python3`). For any
user-facing invocation string (docstrings, help text, error messages), either:

- describe the rule explicitly: `python` on Windows, `python3` elsewhere
- or render the command via the same placeholder / helper used at init time

Do not hardcode `python3` into docs and then run `python` internally on
Windows; that drift causes misleading bootstrap instructions.

```python
# In docstrings
"""
Usage:
    python task.py create "My Task" -d "What it delivers"      # Windows
    python3 task.py create "My Task" -d "What it delivers"     # macOS/Linux
"""

# In error messages
print("Usage: python on Windows, python3 elsewhere")
print("Run: {{PYTHON_CMD}} ./.trellis/scripts/init_developer.py <name>")

# In help text
print("Next steps:")
print("  {{PYTHON_CMD}} task.py start <dir>")
```

### Path Separators

Use `pathlib.Path` - it handles separators automatically:

```python
# Good - works on all platforms
path = Path(".trellis") / "scripts" / "task.py"

# Bad - Unix-only
path = ".trellis/scripts/task.py"
```

### Shared Hooks Co-Located Runtime (`_hook_runtime.py`)

All cross-hook helpers shared across `packages/cli/src/templates/shared-hooks/*.py` (`configure_windows_utf8`, `detect_platform`, `load_hook_input`, `is_usable_trellis_dir`, root/worktree discovery, `bootstrap_trellis_roots`, `resolve_active_task`, workflow health/selection checks) live in the single co-located module `_hook_runtime.py`:

- **Automatic distribution**: `SHARED_HOOK_RUNTIME_FILE` (`_hook_runtime.py`) is shipped automatically alongside every platform's declared shared hooks by `getSharedHookScriptsForPlatform` whenever a platform declares at least one hook.
- **Fast-path lean imports**: Keep `TRELLIS_HOOKS=0` / `TRELLIS_DISABLE_HOOKS=1` early-exit checks inside each hook entrypoint *before* importing `_hook_runtime`. Inside `_hook_runtime.py`, keep heavy stdlib modules (`subprocess`, `queue`, `threading`) lazily imported inside the functions that need them so non-trellis fast paths stay lean.
- **Platform detection order**: `CLAUDE_PROJECT_DIR` must remain the final key in `env_map` inside `detect_platform` (enforced by `test/regression.test.ts`).
- **Zero-duplicate invariant**: Hook scripts must not duplicate top-level helper `def` definitions across files (excluding `main`). Enforced permanently by an AST audit test in `packages/cli/test/templates/shared-hooks.test.ts`.
- **Dogfood parity**: Keep all 4 dogfood hook dirs synced with `packages/cli/src/templates/shared-hooks/` — `.agents/hooks/`, `.claude/hooks/`, `.cursor/hooks/`, and `.codex/hooks/` (never overwrite the Codex-specific `.codex/hooks/session-start.py`).

---

## Task Lifecycle Hooks

### Scope / Trigger

Task lifecycle events (`after_create`, `after_start`, `after_finish`, `after_archive`) execute user-defined shell commands configured in `config.yaml`.

### Signatures

```python
# config.py — read hook commands from config
def get_hooks(event: str, repo_root: Path | None = None) -> list[str]

# task_utils.py — execute hooks (never blocks main operation)
HOOK_TIMEOUT_SECONDS = 60
HOOK_KILL_GRACE_SECONDS = 5
def run_task_hooks(event: str, task_json_path: Path, repo_root: Path) -> None
def _kill_hook_tree(proc: subprocess.Popen[str]) -> None
```

### Trust boundary

**`.trellis/config.yaml` is a repo-committed file whose `hooks:` entries are
shell commands, executed with `shell=True` from the repo root with the caller's
full environment.** Cloning a repository and running `task.py create` in it runs
whatever that repository's `config.yaml` declares for `after_create` — no
prompt, no allow-list. This is inherent to the feature (a hook is a shell
command by definition), and it is stated here because it was not stated
anywhere before: reviewers of a pull request that touches `config.yaml` are
reviewing executable code, and `config.yaml` deserves the same scrutiny as a
CI workflow file.

Consequences for implementers:

- Never widen the hook surface to a file that is *not* already reviewed like
  code (a fetched template, a cache, a `.local` override sourced from a remote).
- Never add a hook event that fires from a *read-only* command. Today every
  event follows an explicit mutation the user asked for (`create`, `start`,
  `finish`, `archive`); a hook on `list` or `current` would turn inspecting a
  cloned repo into executing it.
- The bounded timeout below is a liveness guarantee, not a security boundary.
  It does not contain what a hook can do. The tree-kill on timeout is part of
  that same liveness guarantee: a hook that calls `setsid` itself leaves the
  process group and survives the kill. That is accepted and out of scope —
  arbitrary code cannot be contained by the code that launches it.

### Contracts

**Config format** (`config.yaml`):
```yaml
hooks:
  after_create:
    - "python3 .trellis/scripts/hooks/my_hook.py create"
  after_start:
    - "python3 .trellis/scripts/hooks/my_hook.py start"
  after_archive:
    - "python3 .trellis/scripts/hooks/my_hook.py archive"
```

**Environment variables passed to hooks**:

| Key | Type | Description |
|-----|------|-------------|
| `TASK_JSON_PATH` | Absolute path string | Path to the task's `task.json` |

- `cwd` is set to `repo_root`
- Hooks inherit the parent process environment + `TASK_JSON_PATH`

### Subprocess Execution

```python
import os
import subprocess

env = {**os.environ, "TASK_JSON_PATH": str(task_json_path)}

# POSIX: a fresh session puts the shell and every descendant in one process
# group, which is what makes the timeout able to kill the whole tree.
popen_kwargs: dict = {}
if os.name == "posix":
    popen_kwargs["start_new_session"] = True

with subprocess.Popen(
    cmd,
    shell=True,
    cwd=repo_root,
    env=env,
    stdout=subprocess.PIPE,
    stderr=subprocess.PIPE,
    text=True,
    encoding="utf-8",              # REQUIRED: cross-platform
    errors="replace",              # REQUIRED: cross-platform
    **popen_kwargs,
) as proc:
    try:
        stdout, stderr = proc.communicate(  # REQUIRED: output is captured, so
            timeout=HOOK_TIMEOUT_SECONDS,   # an unbounded hook wedges the
        )                                   # lifecycle command silently
    except subprocess.TimeoutExpired:
        _kill_hook_tree(proc)               # whole tree, not just the shell
        ...
```

`capture_output` (here, explicit `PIPE`s) is what makes a missing `timeout=`
unacceptable rather than merely untidy: a hook waiting on stdin, a network call,
or an auth prompt produces *no output at all* while it blocks, so the user sees
`task.py create` hang with an empty terminal and no way to tell what it is
waiting for. The timeout is a module constant, not a config key — a hook slow
enough to need more than a minute belongs in a background job, not on a
lifecycle event.

#### Timeout kills the process tree, not the direct child

`shell=True` means the direct child is the shell; the hook's actual work runs in
its children. `subprocess.run(..., timeout=...)` kills only that shell, which
leaves two defects:

1. Grandchildren survive the timeout and keep running after the lifecycle
   command has returned — they also still hold the inherited stdout/stderr
   pipes.
2. Anything that collects output after the kill blocks until those orphans
   release the pipes. That is the "command that never returns" the timeout
   exists to prevent, reintroduced by the timeout handler itself.

So hooks run through `Popen` + `communicate(timeout=...)`, and the timeout path
kills the tree via `_kill_hook_tree(proc)`:

| Platform | Mechanism | Fallback |
|----------|-----------|----------|
| POSIX | `start_new_session=True` at spawn, then `os.killpg(os.getpgid(proc.pid), SIGKILL)`, guarded against `ProcessLookupError` / `PermissionError` | `proc.kill()` |
| Windows | `taskkill /F /T /PID <pid>` (best effort) | `proc.kill()` |

Output is then collected under a **bounded** grace —
`proc.communicate(timeout=HOOK_KILL_GRACE_SECONDS)`. If that also times out, the
partial output already carried on the `TimeoutExpired` is printed and the pipes
are abandoned. Never collect post-kill output unbounded: an orphan that escaped
the kill would hang the lifecycle command forever.

**Known limitation:** a hook that calls `setsid` itself (or otherwise leaves the
group) escapes the kill and survives. Accepted and out of scope — see the trust
boundary above.

### Diagnostics

A hook whose only symptom is "nothing happened" is undebuggable. Every failure
path names, at minimum, the **event**, the **command**, and **why it failed**:

| Failure | Must report |
|---------|-------------|
| Non-zero exit | event, command, exit status, cwd, captured stdout **and** stderr |
| Timeout | event, command, the timeout value, cwd, whatever was captured before the kill |
| Exception | event, command, exception **type** and message |

Captured streams are truncated (`HOOK_OUTPUT_LIMIT`) so a chatty hook cannot
bury the lifecycle command's own output. Discarding stdout is not acceptable:
a script that reports its errors on stdout is common, and a hook that prints
its diagnosis and exits 1 would otherwise show the exit code with no reason.

### Validation & Error Matrix

| Condition | Behavior |
|-----------|----------|
| No `hooks` key in config | No-op (empty list) |
| `hooks` is present but not a mapping | `[WARN]` naming the value, no-op |
| Event key missing | No-op (empty list) |
| Event value is a scalar, not a list (`after_create: echo hi`) | `[WARN]` naming the event and showing the list form — it parses fine and would otherwise register nothing |
| Hook command exits non-zero | `[WARN]` with exit status + both streams, continues to next hook |
| Hook command exceeds `HOOK_TIMEOUT_SECONDS` | Whole process tree killed; `[WARN]` naming the timeout, continues to next hook |
| Hook spawned a grandchild that outlives the shell | Killed with the group (POSIX) / tree (Windows); a `setsid`-escaping hook survives |
| Post-kill output collection still blocked | Abandoned after `HOOK_KILL_GRACE_SECONDS`; whatever partial output exists is printed |
| Hook command throws exception | `[WARN]` with exception type, continues to next hook |
| `linearis` not installed | Hook fails with warning, task operation succeeds |

### Wrong vs Correct

#### Wrong — blocking on hook failure
```python
result = subprocess.run(cmd, shell=True, check=True)  # Raises on failure!
```

#### Wrong — unbounded, and silent about why it failed
```python
result = subprocess.run(cmd, shell=True, capture_output=True, text=True)
if result.returncode != 0:
    print(f"[WARN] Hook failed: {cmd}", file=sys.stderr)  # which exit code?
    if result.stderr.strip():                             # stdout dropped
        print(f"  {result.stderr.strip()}", file=sys.stderr)
```

#### Wrong — timeout that kills only the shell
```python
# The shell dies; `sleep 300 &` does not. The orphan keeps the captured pipes
# open, so any post-kill collect blocks on it.
result = subprocess.run(cmd, shell=True, capture_output=True,
                        timeout=HOOK_TIMEOUT_SECONDS)
```

#### Correct — warn and continue, bounded, diagnosable
```python
try:
    with subprocess.Popen(cmd, shell=True, ..., **popen_kwargs) as proc:
        try:
            stdout, stderr = proc.communicate(timeout=HOOK_TIMEOUT_SECONDS)
        except subprocess.TimeoutExpired as e:
            _kill_hook_tree(proc)                  # process group / tree
            stdout = _decode_hook_output(e.stdout)  # bytes on some paths
            stderr = _decode_hook_output(e.stderr)
            try:
                rest_out, rest_err = proc.communicate(
                    timeout=HOOK_KILL_GRACE_SECONDS  # bounded, never unbounded
                )
                stdout = rest_out or stdout
                stderr = rest_err or stderr
            except (subprocess.TimeoutExpired, OSError, ValueError):
                pass
            print(
                f"[WARN] Hook timed out ({event}) after "
                f"{HOOK_TIMEOUT_SECONDS}s: {cmd}",
                file=sys.stderr,
            )
            ...
            continue
        if proc.returncode != 0:
            print(
                f"[WARN] Hook failed ({event}): exit {proc.returncode}: {cmd}",
                file=sys.stderr,
            )
            print(f"  cwd: {repo_root}", file=sys.stderr)
            _print_hook_stream("stdout", stdout or "")
            _print_hook_stream("stderr", stderr or "")
except Exception as e:
    print(
        f"[WARN] Hook error ({event}): {cmd} — {type(e).__name__}: {e}",
        file=sys.stderr,
    )
```

### Hook Script Pattern

Hook scripts that need project-specific config (API keys, user IDs) should:
1. Store config in a **gitignored** local file (e.g., `.trellis/hooks.local.json`)
2. Read config at startup, fail with clear message if missing
3. Keep the script itself committable (no hardcoded secrets)

```python
# .trellis/scripts/hooks/my_hook.py — committable, no secrets
CONFIG = _load_config()  # reads from .trellis/hooks.local.json (gitignored)
TEAM = CONFIG.get("linear", {}).get("team", "")
```

---
