#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Session Start Hook - Inject structured context
"""
from __future__ import annotations

# IMPORTANT: Suppress all warnings FIRST
import warnings
warnings.filterwarnings("ignore")

import json
import os
import queue
import re
import shlex
import subprocess
import sys
import threading
from io import StringIO
from pathlib import Path


def _normalize_windows_shell_path(path_str: str) -> str:
    """Normalize Unix-style shell paths to real Windows paths.

    On Windows, shells like Git Bash / MSYS2 / Cygwin may report paths like
    `/d/Users/...` or `/cygdrive/d/Users/...`. `Path.resolve()` will misinterpret
    these as `D:/d/Users...` on drive D: (or similar), breaking repo root
    detection.

    This function is intentionally conservative: it only rewrites patterns that
    unambiguously represent a drive letter mount.
    """
    if not isinstance(path_str, str) or not path_str:
        return path_str

    # Only relevant on Windows; keep other platforms untouched.
    if not sys.platform.startswith("win"):
        return path_str

    p = path_str.strip()

    # Already a Windows drive path (C:\... or C:/...)
    if re.match(r"^[A-Za-z]:[\/]", p):
        return p

    # MSYS/Git-Bash style: /c/Users/... or /d/Work/...
    m = re.match(r"^/([A-Za-z])/(.*)", p)
    if m:
        drive, rest = m.group(1).upper(), m.group(2)
        rest = rest.replace('/', '\\')
        return f"{drive}:\\{rest}"

    # Cygwin style: /cygdrive/c/Users/...
    m = re.match(r"^/cygdrive/([A-Za-z])/(.*)", p)
    if m:
        drive, rest = m.group(1).upper(), m.group(2)
        rest = rest.replace('/', '\\')
        return f"{drive}:\\{rest}"

    # WSL mounted drive (sometimes leaked into env): /mnt/c/Users/...
    m = re.match(r"^/mnt/([A-Za-z])/(.*)", p)
    if m:
        drive, rest = m.group(1).upper(), m.group(2)
        rest = rest.replace('/', '\\')
        return f"{drive}:\\{rest}"

    return path_str


_FIRST_REPLY_NOTICE_HEAD = """<first-reply-notice>
On the first visible assistant reply in this session, briefly acknowledge that Trellis SessionStart context loaded."""

_FIRST_REPLY_NOTICE_TAIL = """Choose the acknowledgment language in this order:
1. Use the language of the user's current request (the user message that triggered this reply).
2. If that request has no clear natural language, use an explicitly established project communication language.
3. If neither provides a language, output the language-neutral fallback exactly: `Trellis SessionStart ✓`.
Continue directly with the user's request after the acknowledgment.
The acknowledgment must not alter the language used for the remainder of the response.
This notice is one-shot: do not repeat it after the first visible assistant reply in this session.
</first-reply-notice>"""

FIRST_REPLY_NOTICE = f"{_FIRST_REPLY_NOTICE_HEAD}\n{_FIRST_REPLY_NOTICE_TAIL}"


def _build_first_reply_notice(update_hint: str | None) -> str:
    """First-reply notice, carrying the Trellis update reminder when there is one.

    The reminder has to reach the *user*, not just the model's context — a line
    buried in SessionStart context is exactly how the update step kept getting
    skipped. This block is already the payload's one "say it out loud" channel,
    so the hint rides along instead of growing a second mechanism.

    With no hint the notice is byte-identical to the plain constant: no empty
    block, no placeholder line.
    """
    if not update_hint:
        return FIRST_REPLY_NOTICE
    return (
        f"{_FIRST_REPLY_NOTICE_HEAD}\n"
        f"Also relay this Trellis maintenance notice on its own line in that same reply: {update_hint}\n"
        f"{_FIRST_REPLY_NOTICE_TAIL}"
    )


# Force UTF-8 on stdin/stdout/stderr on Windows. Default codepage there is
# cp936 / cp1252 / etc. — non-ASCII content (Chinese task names, prd snippets)
# both in stdin (hook payload from host CLI) and stdout (our emitted blocks)
# raises UnicodeDecodeError / UnicodeEncodeError. Equivalent to `python -X utf8`
# but applied per-stream so we don't depend on host CLI's command wiring.
if sys.platform.startswith("win"):
    import io as _io
    for _stream_name in ("stdin", "stdout", "stderr"):
        _stream = getattr(sys, _stream_name, None)
        if _stream is None:
            continue
        if hasattr(_stream, "reconfigure"):
            try:
                _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
            except Exception:
                pass  # Optional Windows stream setup; keep hook startup non-fatal.
        elif hasattr(_stream, "detach"):
            try:
                setattr(sys, _stream_name, _io.TextIOWrapper(_stream.detach(), encoding="utf-8", errors="replace"))
            except Exception:
                pass  # Optional Windows stream setup; keep hook startup non-fatal.



def _has_curated_jsonl_entry(jsonl_path: Path) -> bool:
    """Return True iff jsonl has at least one row with a ``file`` field.

    A newly created jsonl is empty, and older tasks may still carry a
    ``{"_example": ...}`` placeholder row (no ``file`` key) — neither is
    "ready". Readiness requires at least one curated entry. Matches the
    contract used by hook-inject and pull-based sub-agent context loaders.
    """
    try:
        for line in jsonl_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(row, dict) and row.get("file"):
                return True
    except (OSError, UnicodeDecodeError):
        return False
    return False


def should_skip_injection() -> bool:
    """Check if any platform's non-interactive flag is set, or if Trellis
    hooks are explicitly disabled via TRELLIS_HOOKS=0 / TRELLIS_DISABLE_HOOKS=1.
    """
    if os.environ.get("TRELLIS_HOOKS") == "0":
        return True
    if os.environ.get("TRELLIS_DISABLE_HOOKS") == "1":
        return True
    non_interactive_vars = [
        "CLAUDE_NON_INTERACTIVE",
        "ANTIGRAVITY_NON_INTERACTIVE",
        "QODER_NON_INTERACTIVE",
        "CODEBUDDY_NON_INTERACTIVE",
        "FACTORY_NON_INTERACTIVE",
        "CURSOR_NON_INTERACTIVE",
        "GEMINI_NON_INTERACTIVE",
        "KIRO_NON_INTERACTIVE",
        "COPILOT_NON_INTERACTIVE",
        "TRAE_NON_INTERACTIVE",
        "ZCODE_NON_INTERACTIVE",
    ]
    return any(os.environ.get(var) == "1" for var in non_interactive_vars)


def read_file(path: Path, fallback: str = "") -> str:
    try:
        return path.read_text(encoding="utf-8")
    except (FileNotFoundError, PermissionError):
        return fallback


def _repo_relative(repo_root: Path, path: Path) -> str:
    try:
        return path.relative_to(repo_root).as_posix()
    except ValueError:
        return str(path)


def _run_git(repo_root: Path, args: list[str]) -> str:
    try:
        result = subprocess.run(
            ["git", *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=3,
            cwd=str(repo_root),
        )
    except (subprocess.TimeoutExpired, FileNotFoundError, PermissionError):
        return ""
    if result.returncode != 0:
        return ""
    return result.stdout.strip()


def _format_git_state(repo_root: Path) -> str:
    branch = _run_git(repo_root, ["branch", "--show-current"]) or "(detached)"
    dirty_lines = [
        line for line in _run_git(repo_root, ["status", "--porcelain"]).splitlines()
        if line.strip()
    ]
    dirty_text = "clean" if not dirty_lines else f"dirty {len(dirty_lines)} paths"
    return f"Git: branch {branch}; {dirty_text}."


def _has_gemini_config_parts(parts: tuple[str, ...]) -> bool:
    for idx in range(len(parts) - 1):
        if parts[idx] == ".gemini" and parts[idx + 1] == "config":
            return True
    return False


def _is_antigravity_script_path(argv0: str | Path | None = None) -> bool:
    raw = Path(argv0 or sys.argv[0])
    candidates = [raw]
    try:
        candidates.append(raw.resolve())
    except OSError:
        pass  # Unresolvable argv0; inspect lexical path components only.
    for candidate in candidates:
        parts = candidate.parts
        if ".agents" in parts or ".agent" in parts or _has_gemini_config_parts(parts):
            return True
    return False


def _is_antigravity_payload(input_data: dict) -> bool:
    return (
        isinstance(input_data.get("workspacePaths"), list)
        or isinstance(input_data.get("artifactDirectoryPath"), str)
        or isinstance(input_data.get("toolCall"), dict)
        or input_data.get("hookEventName") in ("PreInvocation", "PostInvocation")
    )


def _detect_platform(input_data: dict) -> str | None:
    if isinstance(input_data.get("cursor_version"), str):
        return "cursor"
    if _is_antigravity_payload(input_data):
        return "antigravity"
    # CLAUDE_PROJECT_DIR is a compatibility alias that several hosts set
    # alongside their own variable — CodeBuddy, ZCode and Trae all do. It must
    # therefore be checked LAST, or every one of them is detected as claude and
    # the context key becomes `claude_<their-session-id>`. That key does not
    # match the session file `task.py start` wrote under the host's real name,
    # so every turn reports no_task while the pointer exists on disk.
    # Observed on CodeBuddy IDE 4.10.4: session file `codebuddy_ae54840e….json`
    # alongside marker `update-check-claude_ae54840e….marker`, same id.
    env_map = {
        "ANTIGRAVITY_PROJECT_DIR": "antigravity",
        "ZCODE_PROJECT_DIR": "zcode",
        "CURSOR_PROJECT_DIR": "cursor",
        "CODEBUDDY_PROJECT_DIR": "codebuddy",
        "FACTORY_PROJECT_DIR": "droid",
        "GEMINI_PROJECT_DIR": "gemini",
        "QODER_PROJECT_DIR": "qoder",
        "KIRO_PROJECT_DIR": "kiro",
        "COPILOT_PROJECT_DIR": "copilot",
        "TRAE_PROJECT_DIR": "trae",
        # Last: the shared alias, only meaningful once no vendor key matched.
        "CLAUDE_PROJECT_DIR": "claude",
    }
    for env_name, platform in env_map.items():
        if os.environ.get(env_name):
            return platform
    if _is_antigravity_script_path():
        return "antigravity"
    script_parts = set(Path(sys.argv[0]).parts)
    if ".claude" in script_parts:
        return "claude"
    if ".cursor" in script_parts:
        return "cursor"
    if ".codex" in script_parts:
        return "codex"
    if ".gemini" in script_parts:
        return "gemini"
    if ".qoder" in script_parts:
        return "qoder"
    if ".codebuddy" in script_parts:
        return "codebuddy"
    if ".factory" in script_parts:
        return "droid"
    if ".kiro" in script_parts:
        return "kiro"
    if ".trae" in script_parts:
        return "trae"
    if ".zcode" in script_parts:
        return "zcode"
    return None


def _resolve_context_key(trellis_dir: Path, input_data: dict) -> str | None:
    scripts_dir = trellis_dir / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    from common.active_task import resolve_context_key  # type: ignore[import-not-found]

    return resolve_context_key(input_data, platform=_detect_platform(input_data))


def _persist_context_key_for_bash(context_key: str | None) -> None:
    """Expose Trellis session identity to later Claude Code Bash commands.

    Claude Code SessionStart hooks can append exports to CLAUDE_ENV_FILE; those
    variables are then available to Bash tools in the same conversation. Without
    this bridge, `task.py start` has hook stdin during SessionStart but no
    session identity when the AI later runs it as a normal shell command.

    CLAUDE_ENV_FILE is user-owned (conda init, proxy settings, ...) and the host
    shell sources it for every command, so an unconditional append grows it
    without bound — one line per SessionStart forever. Skip the write when the
    *last* existing TRELLIS_CONTEXT_ID export already assigns this value. Last
    wins in shell, so only the final assignment describes the effective state:
    "the value appears somewhere in the file" would wrongly skip after a switch
    A -> B -> A, leaving the shell on B.
    """
    if not context_key:
        return
    env_file = os.environ.get("CLAUDE_ENV_FILE")
    if not env_file:
        return
    export_line = f"export TRELLIS_CONTEXT_ID={shlex.quote(context_key)}"
    try:
        if _last_context_key_export(env_file) == export_line:
            return
        with open(env_file, "a", encoding="utf-8") as handle:
            handle.write(f"{export_line}\n")
    except OSError:
        pass  # Optional shell bridge; keep session-start non-fatal.


def _last_context_key_export(env_file: str) -> str | None:
    """Return the last `export TRELLIS_CONTEXT_ID=` line in env_file, if any.

    A missing file means "no previous export" (the caller then creates it).
    `errors="replace"` matters: a user env file with non-UTF-8 bytes would
    otherwise raise UnicodeDecodeError, which is a ValueError — not an OSError —
    and would escape the caller's non-fatal guard.
    """
    last_export = None
    try:
        with open(env_file, "r", encoding="utf-8", errors="replace") as handle:
            for raw_line in handle:
                stripped = raw_line.strip()
                if stripped.startswith("export TRELLIS_CONTEXT_ID="):
                    last_export = stripped
    except FileNotFoundError:
        return None
    return last_export


def _resolve_update_hint(trellis_dir: Path, context_key: str | None) -> str | None:
    """Ask common.session_context whether a Trellis update is available.

    Throttling lives there: the first SessionStart of a session writes a marker
    under `.trellis/.runtime/`, and later ones (clear, compact) return without
    spawning `trellis --version`. The resolved `context_key` is passed through so
    the marker is scoped to the same session identity the rest of the hook uses,
    rather than session_context's environment-only fallback.

    Best-effort: a missing scripts dir, an import error, or anything raised while
    probing versions leaves the rest of the payload untouched.
    """
    scripts_dir = trellis_dir / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.session_context import get_update_hint  # type: ignore[import-not-found]

        return get_update_hint(trellis_dir.parent, context_key)
    except Exception:
        return None  # Optional reminder; keep session-start non-fatal.


def _resolve_active_task(trellis_dir: Path, input_data: dict):
    scripts_dir = trellis_dir / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    from common.active_task import resolve_active_task  # type: ignore[import-not-found]

    return resolve_active_task(
        trellis_dir.parent,
        input_data,
        platform=_detect_platform(input_data),
    )


def run_script(script_path: Path, context_key: str | None = None) -> str:
    try:
        if script_path.suffix == ".py":
            # Add PYTHONIOENCODING to force UTF-8 in subprocess
            env = os.environ.copy()
            env["PYTHONIOENCODING"] = "utf-8"
            if context_key:
                env["TRELLIS_CONTEXT_ID"] = context_key
            cmd = [sys.executable, "-W", "ignore", str(script_path)]
        else:
            env = os.environ.copy()
            if context_key:
                env["TRELLIS_CONTEXT_ID"] = context_key
            cmd = [str(script_path)]

        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            cwd=script_path.parent.parent.parent,
            env=env,
        )
        return result.stdout if result.returncode == 0 else "No context available"
    except (subprocess.TimeoutExpired, FileNotFoundError, PermissionError):
        return "No context available"


def _normalize_task_ref(task_ref: str) -> str:
    normalized = task_ref.strip()
    if not normalized:
        return ""

    path_obj = Path(normalized)
    if path_obj.is_absolute():
        return str(path_obj)

    normalized = normalized.replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]

    if normalized.startswith("tasks/"):
        return f".trellis/{normalized}"

    return normalized


def _resolve_task_dir(trellis_dir: Path, task_ref: str) -> Path:
    normalized = _normalize_task_ref(task_ref)
    path_obj = Path(normalized)
    if path_obj.is_absolute():
        return path_obj
    if normalized.startswith(".trellis/"):
        return trellis_dir.parent / path_obj
    return trellis_dir / "tasks" / path_obj


def _format_task_next_action(
    task_status: str,
    task_title: str,
    present_line: str,
    *,
    has_prd: bool,
    has_design: bool,
    has_implement_plan: bool,
    jsonl_ready: bool,
    require_context_manifests: bool,
    require_branch_on_archive: bool,
    subagents: bool,
) -> str:
    """Format the workflow-aware Next-Action summary for an active task."""
    if task_status == "completed":
        if not require_branch_on_archive:
            return (
                f"Status: COMPLETED\nTask: {task_title}\n"
                f"Present: {present_line}\n"
                "Next-Action: Run the finish-work flow to archive the task and record the session."
            )
        return (
            f"Status: COMPLETED\nTask: {task_title}\n"
            f"Present: {present_line}\n"
            "Next-Action: Run the finish-work flow to archive and record the session. "
            "If the working tree has uncommitted task changes, commit them first per the active workflow."
        )

    if task_status == "planning" and not has_prd:
        if not require_context_manifests:
            return (
                f"Status: PLANNING\nTask: {task_title}\n"
                f"Present: {present_line}\n"
                "Next-Action: Follow the active workflow's Phase 1 steps to prepare `prd.md`. Stay in planning."
            )
        return (
            f"Status: PLANNING\nTask: {task_title}\n"
            f"Present: {present_line}\n"
            "Next-Action: Load `trellis-brainstorm` and write `prd.md`. Stay in planning."
        )

    if task_status == "planning":
        if not require_context_manifests:
            return (
                f"Status: PLANNING\nTask: {task_title}\n"
                f"Present: {present_line}\n"
                "Next-Action: Planning artifact (`prd.md`) is present; ask for review before `task.py start`. "
                "Do not enter execution until the user confirms start."
            )
        missing_complex = [
            name for name, exists in (
                ("design.md", has_design),
                ("implement.md", has_implement_plan),
            )
            if not exists
        ]
        next_bits: list[str] = []
        if missing_complex:
            next_bits.append(
                "Lightweight task can request start review with PRD-only; "
                f"complex task must add {', '.join(missing_complex)} before start"
            )
        else:
            next_bits.append("Planning artifacts are present; ask for review before `task.py start`")
        if subagents and not jsonl_ready:
            next_bits.append("curate `implement.jsonl` and `check.jsonl` before sub-agent mode start")
        return (
            f"Status: PLANNING\nTask: {task_title}\n"
            f"Present: {present_line}\n"
            f"Next-Action: {'; '.join(next_bits)}. Do not enter implementation until the user confirms start."
        )

    if not require_context_manifests:
        return (
            f"Status: {str(task_status).upper()}\nTask: {task_title}\n"
            f"Present: {present_line}\n"
            "Next-Action: Follow the matching per-turn workflow-state and active workflow steps."
        )

    return (
        f"Status: {str(task_status).upper()}\nTask: {task_title}\n"
        f"Present: {present_line}\n"
        "Next-Action: Follow the matching per-turn workflow-state. "
        "Implementation/check context order is jsonl entries -> `prd.md` -> `design.md if present` -> `implement.md if present`."
    )


def _find_worktree_matching_task(
    trellis_dir: Path,
    code_root: Path,
) -> tuple[str, str, str] | None:
    """Return (task_name, task_ref, status) when an unfinished task targets code_root."""
    try:
        target_real = code_root.resolve()
    except OSError:
        return None

    tasks_dirs: list[Path] = [trellis_dir / "tasks"]
    if (code_root / ".git").is_file():
        main_root = _probe_linked_main_worktree(code_root)
        if main_root is not None:
            main_tasks = main_root / ".trellis" / "tasks"
            if main_tasks not in tasks_dirs:
                tasks_dirs.append(main_tasks)

    for tasks_dir in tasks_dirs:
        if not tasks_dir.is_dir():
            continue
        try:
            entries = sorted(tasks_dir.iterdir())
        except OSError:
            continue
        for entry in entries:
            if not entry.is_dir() or entry.name == "archive":
                continue
            task_json = entry / "task.json"
            if not task_json.is_file():
                continue
            try:
                data = json.loads(task_json.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                continue
            if not isinstance(data, dict):
                continue
            status = str(data.get("status") or "unknown").strip()
            if status in ("completed", "archived"):
                continue
            wt = data.get("worktree_path")
            if not isinstance(wt, str) or not wt.strip():
                continue
            try:
                if Path(wt.strip()).resolve() == target_real:
                    return (entry.name, f".trellis/tasks/{entry.name}", status)
            except OSError:
                continue
    return None


def _get_task_status(
    trellis_dir: Path,
    input_data: dict,
    capabilities: tuple[bool, bool, bool] = (True, True, True),
    *,
    code_root: Path | None = None,
) -> str:
    """Return compact active-task status, artifact presence, and next action."""
    require_context_manifests, require_branch_on_archive, subagents = capabilities
    active = _resolve_active_task(trellis_dir, input_data)

    if not active.task_path:
        base_msg = (
            "Status: NO ACTIVE TASK\n"
            "Next-Action: Classify the current turn before creating any Trellis task. "
            "Simple conversation / small task asks only whether this turn should create a Trellis task. "
            "Complex task asks whether task creation and planning are allowed."
        )
        if code_root is not None:
            matched = _find_worktree_matching_task(trellis_dir, code_root)
            if matched is not None:
                task_name, task_ref, matched_status = matched
                base_msg += (
                    f"\nWorktree-Hint: Unfinished task `{task_name}` ({matched_status}) targets this worktree; "
                    f"run `python3 ./.trellis/scripts/task.py start {task_ref}` to bind it to this session."
                )
        return base_msg

    task_ref = active.task_path
    task_dir = _resolve_task_dir(trellis_dir, task_ref)
    if active.stale or not task_dir.is_dir():
        return (
            f"Status: STALE POINTER\nTask: {task_ref}\n"
            f"Next-Action: Run `python3 ./.trellis/scripts/task.py finish` to clear the stale pointer, "
            "then ask the user what to work on next."
        )

    task_json_path = task_dir / "task.json"
    task_data = {}
    if task_json_path.is_file():
        try:
            task_data = json.loads(task_json_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, PermissionError):
            pass  # Optional task metadata; fall back to generic status.

    task_title = task_data.get("title", task_ref)
    task_status = task_data.get("status", "unknown")
    artifact_names = ("prd.md", "design.md", "implement.md", "implement.jsonl", "check.jsonl")
    present = [name for name in artifact_names if (task_dir / name).is_file()]
    if (task_dir / "research").is_dir():
        present.append("research/")
    present_line = ", ".join(present) if present else "(none)"

    has_prd = (task_dir / "prd.md").is_file()
    has_design = (task_dir / "design.md").is_file()
    has_implement_plan = (task_dir / "implement.md").is_file()
    implement_jsonl = task_dir / "implement.jsonl"
    check_jsonl = task_dir / "check.jsonl"
    jsonl_ready = (
        (not implement_jsonl.is_file() or _has_curated_jsonl_entry(implement_jsonl))
        and (not check_jsonl.is_file() or _has_curated_jsonl_entry(check_jsonl))
    )
    return _format_task_next_action(
        task_status,
        task_title,
        present_line,
        has_prd=has_prd,
        has_design=has_design,
        has_implement_plan=has_implement_plan,
        jsonl_ready=jsonl_ready,
        require_context_manifests=require_context_manifests,
        require_branch_on_archive=require_branch_on_archive,
        subagents=subagents,
    )


def _load_trellis_config(trellis_dir: Path, input_data: dict) -> tuple:
    """Load Trellis config for session-start decisions.

    Returns:
        (is_mono, packages_dict, spec_scope, task_pkg, default_pkg)
    """
    scripts_dir = trellis_dir / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))

    try:
        from common.config import get_default_package, get_packages, get_spec_scope, is_monorepo  # type: ignore[import-not-found]
        from common.paths import get_current_task  # type: ignore[import-not-found]

        repo_root = trellis_dir.parent
        is_mono = is_monorepo(repo_root)
        packages = get_packages(repo_root) or {}
        scope = get_spec_scope(repo_root)

        # Get active task's package
        task_pkg = None
        current = get_current_task(
            repo_root,
            input_data,
            platform=_detect_platform(input_data),
        )
        if current:
            task_json = repo_root / current / "task.json"
            if task_json.is_file():
                try:
                    data = json.loads(task_json.read_text(encoding="utf-8"))
                    if isinstance(data, dict):
                        tp = data.get("package")
                        if isinstance(tp, str) and tp:
                            task_pkg = tp
                except (json.JSONDecodeError, OSError):
                    pass  # Optional package metadata; fall back to default scope.

        default_pkg = get_default_package(repo_root)
        return is_mono, packages, scope, task_pkg, default_pkg
    except Exception:
        return False, {}, None, None, None


def _check_legacy_spec(trellis_dir: Path, is_mono: bool, packages: dict) -> str | None:
    """Check for legacy spec directory structure in monorepo.

    Returns warning message if legacy structure detected, None otherwise.
    """
    if not is_mono or not packages:
        return None

    spec_dir = trellis_dir / "spec"
    if not spec_dir.is_dir():
        return None

    # Check for legacy flat spec dirs (spec/backend/, spec/frontend/ with index.md)
    has_legacy = False
    for legacy_name in ("backend", "frontend"):
        legacy_dir = spec_dir / legacy_name
        if legacy_dir.is_dir() and (legacy_dir / "index.md").is_file():
            has_legacy = True
            break

    if not has_legacy:
        return None

    # Check which packages are missing spec/<pkg>/ directory
    missing = [
        name for name in sorted(packages.keys())
        if not (spec_dir / name).is_dir()
    ]

    if not missing:
        return None  # All packages have spec dirs

    if len(missing) == len(packages):
        return (
            f"[!] Legacy spec structure detected: found `spec/backend/` or `spec/frontend/` "
            f"but no package-scoped `spec/<package>/` directories.\n"
            f"Monorepo packages: {', '.join(sorted(packages.keys()))}\n"
            f"Please reorganize: `spec/backend/` -> `spec/<package>/backend/`"
        )
    return (
        f"[!] Partial spec migration detected: packages {', '.join(missing)} "
        f"still missing `spec/<pkg>/` directory.\n"
        f"Please complete migration for all packages."
    )


def _resolve_spec_scope(
    is_mono: bool,
    packages: dict,
    scope,
    task_pkg: str | None,
    default_pkg: str | None,
) -> set | None:
    """Resolve which packages should have their specs injected.

    Returns:
        Set of package names to include, or None for full scan.
    """
    if not is_mono or not packages:
        return None  # Single-repo: full scan

    if scope is None:
        return None  # No scope configured: full scan

    if isinstance(scope, str) and scope == "active_task":
        if task_pkg and task_pkg in packages:
            return {task_pkg}
        if default_pkg and default_pkg in packages:
            return {default_pkg}
        return None  # Fallback to full scan

    if isinstance(scope, list):
        valid = set()
        for entry in scope:
            if entry in packages:
                valid.add(entry)
            else:
                print(
                    f"Warning: spec_scope contains unknown package: {entry}, ignoring",
                    file=sys.stderr,
                )

        if valid:
            # Warn if active task is out of scope
            if task_pkg and task_pkg not in valid:
                print(
                    f"Warning: active task package '{task_pkg}' is out of configured spec_scope",
                    file=sys.stderr,
                )
            return valid

        # All entries invalid: fallback chain
        print(
            "Warning: all spec_scope entries invalid, falling back to task/default/full",
            file=sys.stderr,
        )
        if task_pkg and task_pkg in packages:
            return {task_pkg}
        if default_pkg and default_pkg in packages:
            return {default_pkg}
        return None  # Full scan

    return None  # Unknown scope type: full scan


def _collect_spec_index_paths(trellis_dir: Path, allowed_pkgs: set | None) -> list[str]:
    paths: list[str] = []
    guides_index = trellis_dir / "spec" / "guides" / "index.md"
    if guides_index.is_file():
        paths.append(".trellis/spec/guides/index.md")

    spec_dir = trellis_dir / "spec"
    if not spec_dir.is_dir():
        return paths

    for sub in sorted(spec_dir.iterdir()):
        if not sub.is_dir() or sub.name.startswith(".") or sub.name == "guides":
            continue

        index_file = sub / "index.md"
        if index_file.is_file():
            paths.append(f".trellis/spec/{sub.name}/index.md")
            continue

        if allowed_pkgs is not None and sub.name not in allowed_pkgs:
            continue
        for nested in sorted(sub.iterdir()):
            if not nested.is_dir():
                continue
            nested_index = nested / "index.md"
            if nested_index.is_file():
                paths.append(f".trellis/spec/{sub.name}/{nested.name}/index.md")

    return paths


def _build_compact_current_state(
    trellis_dir: Path,
    input_data: dict,
    spec_index_paths: list[str],
    *,
    code_root: Path | None = None,
    has_local_trellis_path: bool = True,
) -> str:
    repo_root = trellis_dir.parent
    effective_code_root = code_root or repo_root
    lines: list[str] = []

    try:
        from common.paths import get_active_journal_file, get_developer, get_tasks_dir, count_lines  # type: ignore[import-not-found]
        from common.tasks import iter_active_tasks  # type: ignore[import-not-found]
    except Exception:
        get_active_journal_file = None  # type: ignore[assignment]
        get_developer = None  # type: ignore[assignment]
        get_tasks_dir = None  # type: ignore[assignment]
        count_lines = None  # type: ignore[assignment]
        iter_active_tasks = None  # type: ignore[assignment]

    developer = get_developer(repo_root) if get_developer else None
    if not developer and get_developer and effective_code_root != repo_root:
        developer = get_developer(effective_code_root)
    lines.append(f"Developer: {developer or '(not initialized)'}")
    lines.append(_format_git_state(effective_code_root))
    if not has_local_trellis_path:
        lines.append(
            f"Worktree checkout: {effective_code_root.as_posix()} | "
            f"Shared Trellis root: {trellis_dir.as_posix()}"
        )

    active = _resolve_active_task(trellis_dir, input_data)
    if active.task_path:
        task_dir = _resolve_task_dir(trellis_dir, active.task_path)
        status = "unknown"
        worktree_suffix = ""
        task_json = task_dir / "task.json"
        if task_json.is_file():
            try:
                data = json.loads(task_json.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    status = str(data.get("status") or "unknown")
                    wt = data.get("worktree_path")
                    if isinstance(wt, str) and wt.strip():
                        worktree_suffix = f"; worktree={wt.strip()}"
            except (json.JSONDecodeError, OSError):
                pass  # Optional task metadata; fall back to generic status.
        lines.append(
            f"Current task: {_repo_relative(repo_root, task_dir)}; status={status}{worktree_suffix}."
        )
    else:
        lines.append("Current task: none.")

    if get_tasks_dir and iter_active_tasks:
        try:
            task_count = sum(1 for _ in iter_active_tasks(get_tasks_dir(repo_root)))
            lines.append(
                f"Active tasks: {task_count} total. Use `python3 ./.trellis/scripts/task.py list --mine` only if needed."
            )
        except Exception:
            pass  # Optional task summary; keep compact state available.

    if get_active_journal_file and count_lines:
        journal = get_active_journal_file(repo_root)
        if journal:
            lines.append(
                f"Journal: {_repo_relative(repo_root, journal)}, {count_lines(journal)} / 2000 lines."
            )

    if spec_index_paths:
        lines.append(f"Spec indexes: {len(spec_index_paths)} available.")

    return "\n".join(lines)


_BREADCRUMB_TAG_RE = re.compile(
    r"\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n.*?\n\s*\[/workflow-state:\1\]",
    re.DOTALL,
)
# Keep in parity with common/workflow_phase.py, codex/hooks/session-start.py,
# copilot/hooks/session-start.py, and opencode/lib/session-utils.js.
_CONTINUATION_TAG_RE = re.compile(
    r"\[trellis-continuation\]\s*\n(?:.*?\n)?\s*\[/trellis-continuation\]",
    re.DOTALL,
)


def _filter_platform_blocks(
    content: str,
    platform: str | None,
    repo_root: Path | None,
) -> str:
    """Filter `[Platform, ...]` blocks for the active platform when available."""
    if not platform or repo_root is None:
        return content
    try:
        scripts_dir = repo_root / ".trellis" / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        from common.trellis_config import read_trellis_config  # type: ignore[import-not-found]
        from common.workflow_phase import filter_platform, resolve_effective_platform  # type: ignore[import-not-found]

        effective = resolve_effective_platform(platform, read_trellis_config(repo_root))
        return filter_platform(content, effective)
    except Exception:
        return content


def _strip_breadcrumb_tag_blocks(
    content: str,
    *,
    platform: str | None = None,
    repo_root: Path | None = None,
) -> str:
    """Remove `[workflow-state:STATUS]...[/workflow-state:STATUS]` and
    `[trellis-continuation]...[/trellis-continuation]` blocks, and optionally
    filter `[Platform, ...]` blocks to the active platform.

    The tag blocks live inside `## Phase Index` (since v0.5.0-rc.0, when
    they were colocated with their phase summaries) and are consumed by the
    UserPromptSubmit hook (`inject-workflow-state.py`) or loaded on demand via
    `get_context.py --mode continuation`. Re-inlining them here would duplicate
    context.
    """
    stripped = _BREADCRUMB_TAG_RE.sub("", content)
    stripped = _CONTINUATION_TAG_RE.sub("", stripped)
    stripped = re.sub(r"<!--.*?-->", "", stripped, flags=re.DOTALL)
    stripped = _filter_platform_blocks(stripped, platform, repo_root)
    stripped = re.sub(r"^\[(?!/?workflow-state:)/?[^\]\n]+\]\s*\n?", "", stripped, flags=re.MULTILINE)
    return re.sub(r"\n{3,}", "\n\n", stripped).strip()


def _resolve_workflow_md(root: Path, input_data: dict) -> Path:
    """Resolve the active task's workflow file, falling back to the global one.

    The per-task resolution rule lives in common.workflow_selection inside
    .trellis/scripts. Older installed projects may not ship that module, and
    hooks must never crash the session — ANY failure (import error, old
    scripts tree, resolver bug) falls back to the global workflow.md.
    """
    try:
        scripts_dir = root / ".trellis" / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        from common.workflow_selection import resolve_workflow_md  # type: ignore[import-not-found]

        return resolve_workflow_md(
            root, input_data, platform=_detect_platform(input_data)
        )
    except Exception:
        return root / ".trellis" / "workflow.md"


def _workflow_id_from_rel(workflow_rel: str) -> str | None:
    prefix = ".trellis/workflows/"
    if workflow_rel.startswith(prefix) and workflow_rel.endswith(".md"):
        candidate = workflow_rel[len(prefix) : -len(".md")]
        if candidate and "/" not in candidate:
            return candidate
    return None


def _get_workflow_selection_warning(
    repo_root: Path, task_dir: Path | None
) -> str | None:
    scripts_dir = repo_root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_selection import get_workflow_selection_warning  # type: ignore[import-not-found]

        warning = get_workflow_selection_warning(repo_root, task_dir)
        return warning if isinstance(warning, str) and warning.strip() else None
    except Exception:
        return None


def _get_workflow_health_error(repo_root: Path, workflow_path: Path) -> str | None:
    scripts_dir = repo_root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_check import get_cached_workflow_health  # type: ignore[import-not-found]

        health = get_cached_workflow_health(repo_root, workflow_path)
        if not isinstance(health, dict) or health.get("ok", True):
            return None
        errors = health.get("errors")
        if not isinstance(errors, list) or not errors:
            return None
        parts: list[str] = []
        for err in errors[:3]:
            if isinstance(err, dict):
                code = str(err.get("code") or "ERR")
                msg = str(err.get("message") or "").strip()
                parts.append(f"{code}: {msg}" if msg else code)
        extra = f" (+{len(errors) - 3} more)" if len(errors) > 3 else ""
        return "; ".join(parts) + extra if parts else None
    except Exception:
        return None


def _get_workflow_capabilities(
    repo_root: Path,
    workflow_path: Path,
    task_dir: Path | None = None,
) -> tuple[bool, bool, bool]:
    scripts_dir = repo_root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_selection import get_active_workflow_capabilities  # type: ignore[import-not-found]

        caps = get_active_workflow_capabilities(repo_root, task_dir)
        return (
            bool(getattr(caps, "require_context_manifests", True)),
            bool(getattr(caps, "require_branch_on_archive", True)),
            bool(getattr(caps, "subagents", True)),
        )
    except Exception:
        return (True, True, True)


def _build_workflow_overview(
    workflow_path: Path,
    repo_root: Path | None = None,
    platform: str | None = None,
) -> str:
    """Inject only the compact Phase Index summary for SessionStart."""
    if not workflow_path.is_file():
        return "No workflow.md found"

    guide_rel = _repo_relative(repo_root, workflow_path) if repo_root else ".trellis/workflow.md"
    out_lines = [
        "# Development Workflow - Session Summary",
        f"Full guide: {guide_rel}. Step detail: `python3 ./.trellis/scripts/get_context.py --mode phase --step <X.Y>`.",
        "",
    ]

    phases = ""
    if repo_root is not None:
        scripts_dir = repo_root / ".trellis" / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        try:
            from common.workflow_phase import get_phase_index  # type: ignore[import-not-found]

            phases = get_phase_index(workflow_path)
        except Exception:
            phases = ""

    if phases:
        out_lines.append(
            _strip_breadcrumb_tag_blocks(
                phases,
                platform=platform,
                repo_root=repo_root,
            ).rstrip()
        )

    return "\n".join(out_lines).rstrip()


def _load_hook_input() -> dict:
    """Read hook JSON without trusting host runners to close stdin.

    Kiro IDE `runCommand` and similar hook runners can leave stdin open while
    sending no payload. A plain `json.load(sys.stdin)` then blocks forever.
    Normal hook runners write the complete JSON payload and close stdin, so the
    short daemon read preserves that path while failing closed to `{}` for
    non-piping hosts. The abandoned daemon thread is safe: interpreter
    shutdown discards daemon threads outright (threading docs), so the
    process exits without waiting for the pipe.
    """
    result_queue: "queue.Queue[str | Exception]" = queue.Queue(maxsize=1)

    def _read() -> None:
        """Read all of stdin onto the queue; never raises."""
        try:
            result_queue.put(sys.stdin.read())
        except Exception as exc:
            result_queue.put(exc)

    reader = threading.Thread(target=_read, daemon=True)
    reader.start()
    try:
        raw = result_queue.get(timeout=0.2)
    except queue.Empty:
        return {}

    if isinstance(raw, Exception):
        return {}
    try:
        data = json.loads(raw) if raw.strip() else {}
    except (json.JSONDecodeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


_TRELLIS_SUBAGENT_TYPES = frozenset({
    "trellis-implement",
    "trellis-check",
    "trellis-research",
})
_SUBAGENT_TRANSCRIPT_SCAN_BYTES = 65536


def _is_trellis_subagent_turn(hook_input: dict) -> bool:
    """Return True when this SessionStart belongs to a Trellis sub-agent turn."""
    if not isinstance(hook_input, dict):
        return False

    for key in ("agent_type", "subagent_type", "agent"):
        val = hook_input.get(key)
        if isinstance(val, str) and val.strip().lower() in _TRELLIS_SUBAGENT_TYPES:
            return True

    if _is_antigravity_payload(hook_input):
        transcript_path = hook_input.get("transcriptPath") or hook_input.get("transcript_path")
        if isinstance(transcript_path, str) and transcript_path.strip():
            path = Path(transcript_path.strip())
            try:
                if path.is_file():
                    with path.open("rb") as handle:
                        head = handle.read(_SUBAGENT_TRANSCRIPT_SCAN_BYTES)
                    return (
                        b"<!-- trellis-hook-injected -->" in head
                        and b'"USER_INPUT"' not in head
                    )
            except OSError:
                return False  # Fail-open: treat unreadable transcript as main session.

    return False


_TRELLIS_PROJECT_MARKERS = frozenset(
    {
        "workflow.md",
        "workflows",
        "scripts",
        "tasks",
        "spec",
        "config.yaml",
        "workspace",
        ".developer",
        ".version",
        ".template-hashes.json",
        ".runtime",
    }
)
_TRELLIS_GLOBAL_ONLY_ENTRIES = frozenset({"channels", "spec-inject", ".DS_Store"})


def _is_usable_trellis_dir(cur: Path) -> bool:
    trellis_dir = cur / ".trellis"
    if not trellis_dir.is_dir():
        return False
    try:
        entries = {entry.name for entry in trellis_dir.iterdir()}
    except OSError:
        return False
    try:
        is_home = cur.resolve() == Path.home().resolve()
    except (OSError, RuntimeError):
        is_home = False
    if is_home:
        return bool(entries & _TRELLIS_PROJECT_MARKERS)
    if (cur / ".git").is_file():
        non_ds = entries - {".DS_Store"}
        return bool(non_ds) and not non_ds.issubset(_TRELLIS_GLOBAL_ONLY_ENTRIES)
    if entries and entries.issubset(_TRELLIS_GLOBAL_ONLY_ENTRIES):
        return not bool(entries - {".DS_Store"})
    return True


def _probe_linked_main_worktree(cur: Path) -> Path | None:
    try:
        res_list = subprocess.run(
            ["git", "-c", "i18n.logOutputEncoding=UTF-8", "worktree", "list", "--porcelain"],
            cwd=str(cur),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=2,
        )
        res_top = subprocess.run(
            ["git", "-c", "i18n.logOutputEncoding=UTF-8", "rev-parse", "--show-toplevel"],
            cwd=str(cur),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=2,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res_list.returncode != 0 or res_top.returncode != 0:
        return None
    lines = res_list.stdout.splitlines()
    if not lines or not lines[0].startswith("worktree "):
        return None
    for line in lines[1:]:
        if not line.strip():
            break
        if line.strip() == "bare":
            return None
    try:
        main_root = Path(lines[0][len("worktree ") :].strip()).resolve()
        current_root = Path(res_top.stdout.strip()).resolve()
    except (OSError, ValueError):
        return None
    if main_root == current_root:
        return None
    return main_root


def _decode_file_uri_or_local_path(raw: str, base_dir: Path) -> Path | None:
    val = raw.strip()
    if not val:
        return None
    if val.startswith("file://"):
        from urllib.parse import unquote, urlparse

        parsed = urlparse(val)
        decoded = unquote(parsed.path or "")
        if sys.platform.startswith("win") and re.match(r"^/[A-Za-z]:/", decoded):
            decoded = decoded[1:]
        return Path(decoded) if decoded else None
    if "://" in val or re.match(r"^[^/\\]+@[^/\\]+:", val):
        return None
    p = Path(val)
    return p if p.is_absolute() else (base_dir / p)


def _probe_local_clone_origin(cur: Path) -> Path | None:
    git_dir = cur / ".git"
    if not git_dir.is_dir():
        return None
    origin_candidates: list[Path] = []
    alt_file = git_dir / "objects" / "info" / "alternates"
    if alt_file.is_file():
        try:
            for raw_line in alt_file.read_text(encoding="utf-8", errors="replace").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                alt_path = Path(line)
                if not alt_path.is_absolute():
                    alt_path = git_dir / "objects" / alt_path
                try:
                    alt_resolved = alt_path.resolve()
                except OSError:
                    continue
                if alt_resolved.name == "objects" and alt_resolved.parent.name == ".git":
                    origin_candidates.append(alt_resolved.parent.parent)
                elif alt_resolved.is_dir():
                    origin_candidates.append(alt_resolved)
        except OSError:
            pass  # Optional alternates probe; continue to config remote origin.

    cfg_file = git_dir / "config"
    if cfg_file.is_file():
        try:
            in_origin = False
            for raw_line in cfg_file.read_text(encoding="utf-8", errors="replace").splitlines():
                stripped = raw_line.strip()
                if stripped.startswith("[") and stripped.endswith("]"):
                    in_origin = stripped.lower() == '[remote "origin"]'
                    continue
                if in_origin and "=" in stripped:
                    k, v = stripped.split("=", 1)
                    if k.strip().lower() == "url":
                        raw_url = v.strip().strip("\"'")
                        local_p = _decode_file_uri_or_local_path(raw_url, cur)
                        if local_p is not None:
                            if local_p.name == ".git":
                                local_p = local_p.parent
                            origin_candidates.append(local_p)
        except OSError:
            pass  # Optional git config probe; fail open if unreadable.

    for cand in origin_candidates:
        try:
            if not cand.is_dir():
                continue
        except OSError:
            continue
        walked = _walk_trellis_roots(cand, allow_clone_probe=False)
        if walked is not None:
            return walked[1]
    return None


def _walk_trellis_roots(
    start: Path,
    *,
    allow_clone_probe: bool = True,
) -> tuple[Path, Path, bool] | None:
    try:
        cur = start.resolve()
    except OSError:
        return None
    while True:
        if _is_usable_trellis_dir(cur):
            return (cur, cur, True)
        if (cur / ".git").is_file():
            main_root = _probe_linked_main_worktree(cur)
            if main_root is not None and (main_root / ".trellis").is_dir():
                return (cur, main_root, False)
        if allow_clone_probe and (cur / ".git").is_dir():
            origin_trellis = _probe_local_clone_origin(cur)
            if origin_trellis is not None:
                return (cur, origin_trellis, False)
        if cur == cur.parent:
            return None
        cur = cur.parent


def _normalize_code_root(start: Path) -> Path:
    try:
        cur = start.resolve()
    except OSError:
        return start
    base = cur
    while True:
        if _is_usable_trellis_dir(cur) or (cur / ".git").exists():
            return cur
        if cur == cur.parent:
            return base
        cur = cur.parent


def _installed_hook_repo_candidate(argv0: str | Path | None = None) -> Path | None:
    raw = Path(argv0 or sys.argv[0])
    paths: list[Path] = [Path(os.path.abspath(str(raw)))]
    try:
        resolved = raw.resolve()
        if resolved not in paths:
            paths.append(resolved)
    except OSError:
        pass  # Ignore unresolvable argv0; lexical path still checked.
    for candidate in paths:
        parents = candidate.parents
        if len(parents) >= 3 and parents[0].name == "hooks":
            plat_dir = parents[1].name
            if plat_dir == "copilot" and len(parents) >= 4 and parents[2].name == ".github":
                return parents[3]
            if plat_dir.startswith(".") and plat_dir not in (".", ".."):
                return parents[2]
    return None


def _extract_agy_brain_workspace_candidates(hook_input: dict) -> list[Path]:
    if not _is_antigravity_payload(hook_input):
        return []
    conv_brain_dir: Path | None = None
    adp = hook_input.get("artifactDirectoryPath")
    if isinstance(adp, str) and adp.strip():
        cand = Path(adp.strip())
        if (cand / ".system_generated").is_dir():
            conv_brain_dir = cand
    if conv_brain_dir is None:
        tp = hook_input.get("transcriptPath") or hook_input.get("transcript_path")
        if isinstance(tp, str) and tp.strip():
            tp_path = Path(tp.strip())
            if (
                len(tp_path.parents) >= 3
                and tp_path.parent.name == "logs"
                and tp_path.parents[1].name == ".system_generated"
                and tp_path.parents[1].is_dir()
            ):
                conv_brain_dir = tp_path.parents[2]
    if conv_brain_dir is None:
        return []

    brain_root = conv_brain_dir.parent
    worktrees_root: Path | None = None
    try:
        worktrees_root = (brain_root.parent / "worktrees").resolve()
    except OSError:
        worktrees_root = None

    conv_id = hook_input.get("conversationId") or hook_input.get("conversation_id")
    cur_id = conv_id.strip() if isinstance(conv_id, str) and conv_id.strip() else conv_brain_dir.name
    visited: set[str] = {cur_id}
    ancestors: list[str] = []
    cur_dir = conv_brain_dir
    for _ in range(8):
        parent_id: str | None = None
        for rel_dir in (".system_generated/messages/undelivered", ".system_generated/messages"):
            msg_dir = cur_dir / rel_dir
            if not msg_dir.is_dir():
                continue
            try:
                msg_files = sorted(msg_dir.glob("*.json"))[:50]
            except OSError:
                continue
            for mf in msg_files:
                if mf.name == "read.json":
                    continue
                try:
                    msg_data = json.loads(mf.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                    continue
                if not isinstance(msg_data, dict):
                    continue
                sender = msg_data.get("sender")
                if not isinstance(sender, str) or not sender.strip() or "/" in sender or sender == "system":
                    continue
                sender = sender.strip()
                if (brain_root / sender / ".system_generated" / "subagents" / f"{cur_id}.json").is_file():
                    parent_id = sender
                    break
            if parent_id:
                break
        if not parent_id or parent_id in visited:
            break
        visited.add(parent_id)
        ancestors.append(parent_id)
        cur_dir = brain_root / parent_id

    out: list[Path] = []
    for anc_id in reversed(ancestors):
        sub_dir = brain_root / anc_id / ".system_generated" / "subagents"
        if not sub_dir.is_dir():
            continue
        try:
            sub_files = sorted(sub_dir.glob("*.json"))[:50]
        except OSError:
            continue
        for sf in sub_files:
            try:
                sdata = json.loads(sf.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                continue
            if not isinstance(sdata, dict):
                continue
            uris = sdata.get("workspaceUris")
            if not isinstance(uris, list):
                continue
            for u in uris:
                if not isinstance(u, str):
                    continue
                decoded = _decode_file_uri_or_local_path(u, brain_root)
                if decoded is None:
                    continue
                try:
                    resolved = decoded.resolve()
                except OSError:
                    continue
                if worktrees_root is not None:
                    try:
                        resolved.relative_to(worktrees_root)
                        continue
                    except ValueError:
                        pass  # Path is outside ephemeral worktrees root; keep candidate.
                if resolved not in out:
                    out.append(resolved)
    return out


def _bootstrap_trellis_roots(
    candidates: list[Path],
    hook_input: dict,
) -> tuple[Path, Path, bool] | None:
    for cand in candidates:
        found = _walk_trellis_roots(cand)
        if found is not None:
            return found

    fallback_code_root = (
        _normalize_code_root(candidates[0]) if candidates else Path.cwd().resolve()
    )
    extra: list[Path] = list(_extract_agy_brain_workspace_candidates(hook_input))
    hook_repo = _installed_hook_repo_candidate()
    if hook_repo is not None:
        extra.append(hook_repo)
    for tcand in extra:
        found = _walk_trellis_roots(tcand)
        if found is not None:
            return (
                fallback_code_root,
                found[1],
                _is_usable_trellis_dir(fallback_code_root),
            )
    return None


def _should_defer_global_antigravity_hook_fallback(
    argv0: str | Path,
    code_root: Path | None,
    hook_name: str,
) -> bool:
    if code_root is None or not hook_name:
        return False
    expanded = Path(os.path.abspath(os.path.expanduser(str(argv0))))
    for ws_dir_name in (".agents", ".agent"):
        ws_dir = Path(os.path.abspath(str(code_root / ws_dir_name)))
        if expanded == ws_dir or ws_dir in expanded.parents:
            return False
    candidates = [expanded]
    try:
        resolved_argv = expanded.resolve()
        if resolved_argv != expanded:
            candidates.append(resolved_argv)
    except OSError:
        pass  # Ignore unresolvable argv0; lexical check still runs.
    if not any(_has_gemini_config_parts(c.parts) for c in candidates):
        return False
    for dir_name in (".agents", ".agent"):
        hooks_json = code_root / dir_name / "hooks.json"
        if not hooks_json.is_file():
            continue
        try:
            parsed = json.loads(hooks_json.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            continue
        if isinstance(parsed, dict):
            entry = parsed.get(hook_name)
            if not isinstance(entry, dict):
                nested = parsed.get("hooks")
                if isinstance(nested, dict):
                    entry = nested.get(hook_name)
            if isinstance(entry, dict) and entry.get("enabled") is not False:
                return True
    return False


def _should_defer_global_hook(
    trellis_root: Path,
    code_root: Path,
    hook_name: str,
) -> bool:
    scripts_dir = trellis_root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.antigravity import should_defer_global_antigravity_hook  # type: ignore[import-not-found]

        return bool(
            should_defer_global_antigravity_hook(sys.argv[0], code_root, hook_name)
        )
    except Exception:
        return _should_defer_global_antigravity_hook_fallback(
            sys.argv[0], code_root, hook_name
        )


def _is_antigravity_child_session(trellis_root: Path, hook_input: dict) -> bool:
    scripts_dir = trellis_root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.antigravity import detect_antigravity_child  # type: ignore[import-not-found]

        return detect_antigravity_child(hook_input) is not None
    except Exception:
        return _is_trellis_subagent_turn(hook_input)


def _rewrite_shared_trellis_paths(context_text: str, trellis_root: Path) -> str:
    prefix = trellis_root.as_posix()
    rewritten = context_text.replace("./.trellis/", f"{prefix}/.trellis/")
    rewritten = re.sub(
        r"(?m)^(- )\.trellis/spec/",
        rf"\1{prefix}/.trellis/spec/",
        rewritten,
    )
    rewritten = re.sub(
        r"(?m)^(Full guide: )\.trellis/",
        rf"\1{prefix}/.trellis/",
        rewritten,
    )
    rewritten = re.sub(
        r"(?m)^(Current task: )\.trellis/",
        rf"\1{prefix}/.trellis/",
        rewritten,
    )
    rewritten = re.sub(
        r"(?m)^(Journal: )\.trellis/",
        rf"\1{prefix}/.trellis/",
        rewritten,
    )
    return rewritten


def main():
    """Assemble and print the SessionStart additionalContext payload."""
    if should_skip_injection():
        if _is_antigravity_script_path():
            print("{}", flush=True)
        sys.exit(0)

    hook_input = _load_hook_input()
    platform = _detect_platform(hook_input)
    is_agy = platform == "antigravity" or _is_antigravity_script_path()

    if _is_trellis_subagent_turn(hook_input):
        if is_agy:
            print("{}", flush=True)
        elif platform != "kiro":
            print(json.dumps({"suppressOutput": True}), flush=True)
        return

    # Candidate priority: cwd (ignoring "/") -> all workspacePaths -> *_PROJECT_DIR -> os.getcwd()
    project_dir_env_vars = [
        "ANTIGRAVITY_PROJECT_DIR",
        "CLAUDE_PROJECT_DIR",
        "QODER_PROJECT_DIR",
        "CODEBUDDY_PROJECT_DIR",
        "FACTORY_PROJECT_DIR",
        "CURSOR_PROJECT_DIR",
        "GEMINI_PROJECT_DIR",
        "KIRO_PROJECT_DIR",
        "COPILOT_PROJECT_DIR",
        "TRAE_PROJECT_DIR",
        "ZCODE_PROJECT_DIR",
    ]
    candidates: list[Path] = []
    raw_cwd = hook_input.get("cwd")
    if isinstance(raw_cwd, str) and raw_cwd.strip() and raw_cwd.strip() != "/":
        candidates.append(Path(_normalize_windows_shell_path(raw_cwd.strip())))
    ws_paths = hook_input.get("workspacePaths")
    if isinstance(ws_paths, list):
        for ws in ws_paths:
            if isinstance(ws, str) and ws.strip() and ws.strip() != "/":
                candidates.append(Path(_normalize_windows_shell_path(ws.strip())))
    for var in project_dir_env_vars:
        val = os.environ.get(var)
        if val and val.strip() and val.strip() != "/":
            candidates.append(Path(_normalize_windows_shell_path(val.strip())))
    try:
        candidates.append(Path(_normalize_windows_shell_path(os.getcwd())))
    except OSError:
        pass  # Process cwd unavailable; continue with remaining candidates.

    bootstrapped = _bootstrap_trellis_roots(candidates, hook_input)
    if bootstrapped is None:
        if is_agy:
            print("{}", flush=True)
        return

    code_root, project_dir, has_local_trellis_path = bootstrapped
    scripts_dir = project_dir / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.paths import find_trellis_roots  # type: ignore[import-not-found]

        resolved_roots = find_trellis_roots(code_root)
        if resolved_roots is not None:
            code_root = resolved_roots.code_root
            project_dir = resolved_roots.trellis_root
            has_local_trellis_path = resolved_roots.has_local_trellis_path
    except Exception:
        pass  # Keep bootstrapped dual-root tuple when common.paths lacks find_trellis_roots.

    if is_agy and _should_defer_global_hook(project_dir, code_root, "trellis-session-start"):
        print("{}", flush=True)
        return

    if is_agy and _is_antigravity_child_session(project_dir, hook_input):
        print("{}", flush=True)
        return

    trellis_dir = project_dir / ".trellis"
    context_key = _resolve_context_key(trellis_dir, hook_input)
    _persist_context_key_for_bash(context_key)

    # Load config for scope filtering and legacy detection
    is_mono, packages, scope_config, task_pkg, default_pkg = _load_trellis_config(
        trellis_dir,
        hook_input,
    )
    allowed_pkgs = _resolve_spec_scope(is_mono, packages, scope_config, task_pkg, default_pkg)

    output = StringIO()

    spec_index_paths = _collect_spec_index_paths(trellis_dir, allowed_pkgs)

    active_for_wf = _resolve_active_task(trellis_dir, hook_input)
    active_task_dir: Path | None = (
        _resolve_task_dir(trellis_dir, active_for_wf.task_path)
        if active_for_wf.task_path
        else None
    )
    resolved_workflow = _resolve_workflow_md(project_dir, hook_input)
    resolved_workflow_rel = _repo_relative(project_dir, resolved_workflow)
    resolved_workflow_id = _workflow_id_from_rel(resolved_workflow_rel)
    capabilities = _get_workflow_capabilities(
        project_dir, resolved_workflow, active_task_dir
    )
    require_context_manifests = capabilities[0]

    workflow_alerts: list[str] = []
    selection_warning = _get_workflow_selection_warning(project_dir, active_task_dir)
    if selection_warning:
        workflow_alerts.append(
            f"[!WORKFLOW-CONFIG-ERROR] {selection_warning}. "
            "Run: python3 ./.trellis/scripts/task.py workflow-check"
        )
    health_error = _get_workflow_health_error(project_dir, resolved_workflow)
    if health_error:
        check_cmd = (
            f"python3 ./.trellis/scripts/task.py workflow-check {resolved_workflow_id}"
            if resolved_workflow_id
            else "python3 ./.trellis/scripts/task.py workflow-check"
        )
        workflow_alerts.append(
            f"[!WORKFLOW-CONTRACT-ERROR] {resolved_workflow_rel}: {health_error}. "
            f"Run: {check_cmd}"
        )

    output.write("""<session-context>
Trellis compact SessionStart context. Use it to orient the session; load details on demand.
</session-context>

""")
    if workflow_alerts:
        output.write(
            "<workflow-alerts>\n"
            + "\n".join(workflow_alerts)
            + "\n</workflow-alerts>\n\n"
        )
    output.write(_build_first_reply_notice(_resolve_update_hint(trellis_dir, context_key)))
    output.write("\n\n")

    # Legacy migration warning
    legacy_warning = _check_legacy_spec(trellis_dir, is_mono, packages)
    if legacy_warning:
        output.write(f"<migration-warning>\n{legacy_warning}\n</migration-warning>\n\n")

    output.write("<current-state>\n")
    output.write(
        _build_compact_current_state(
            trellis_dir,
            hook_input,
            spec_index_paths,
            code_root=code_root,
            has_local_trellis_path=has_local_trellis_path,
        )
    )
    output.write("\n</current-state>\n\n")

    platform = _detect_platform(hook_input)
    output.write("<trellis-workflow>\n")
    output.write(
        _build_workflow_overview(
            resolved_workflow,
            project_dir,
            platform=platform,
        )
    )
    output.write("\n</trellis-workflow>\n\n")

    output.write("<guidelines>\n")
    if require_context_manifests:
        output.write(
            "Task context order for implementation/check: jsonl entries -> `prd.md` -> "
            "`design.md if present` -> `implement.md if present`. Missing optional artifacts "
            "are skipped for lightweight tasks.\n\n"
        )
    else:
        output.write(
            "Active workflow disables context manifests (`require_context_manifests: false`); "
            "follow `prd.md` and the active workflow steps directly.\n\n"
        )

    if spec_index_paths:
        output.write("## Available indexes (read on demand)\n")
        for p in spec_index_paths:
            output.write(f"- {p}\n")
        output.write("\n")

    output.write(
        "Discover more via: "
        "`python3 ./.trellis/scripts/get_context.py --mode packages`\n"
    )
    output.write("</guidelines>\n\n")

    # Check task status and inject structured tag
    task_status = _get_task_status(
        trellis_dir,
        hook_input,
        capabilities=capabilities,
        code_root=code_root,
    )
    output.write(f"<task-status>\n{task_status}\n</task-status>\n\n")

    output.write("""<ready>
Context loaded. Follow <task-status>. Load workflow/spec/task details only when needed.
</ready>""")

    context_text = output.getvalue()
    if not has_local_trellis_path:
        context_text = _rewrite_shared_trellis_paths(context_text, project_dir)

    # Kiro (CLI trellis agent agentSpawn) adds a hook's stdout directly to the
    # conversation context — no JSON envelope. Emit the bare overview text.
    # Conditionally isolated: all other platforms keep the JSON path below.
    if platform == "kiro":
        print(context_text, flush=True)
        return

    if platform == "antigravity":
        print(
            json.dumps(
                {
                    "injectSteps": [
                        {
                            "systemMessage": {
                                "systemMessage": context_text,
                            }
                        }
                    ]
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
        return

    result: dict[str, object] = {
        # Claude Code / Qoder / CodeBuddy / Droid / Gemini / Copilot / Trae /
        # ZCode format.
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": context_text,
        },
    }
    # Cursor sessionStart format (top-level snake_case per Cursor docs).
    # ZCode reads BOTH `hookSpecificOutput.additionalContext` and top-level
    # `additional_context` without deduplication, so emitting both keys would
    # duplicate the context in the conversation. Keep the previous shared output
    # shape for every other platform.
    if platform != "zcode":
        result["additional_context"] = context_text

    # Output JSON - stdout is already configured for UTF-8
    print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
