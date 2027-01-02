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
import sys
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

    import re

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


_HOOK_DIR = str(Path(__file__).resolve().parent)
if _HOOK_DIR not in sys.path:
    sys.path.insert(0, _HOOK_DIR)
import _hook_runtime as _rt  # type: ignore[import-not-found]
_rt.configure_windows_utf8()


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
    import subprocess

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
    status_out = _run_git(
        repo_root, ["--no-optional-locks", "status", "--porcelain=v1", "-b"]
    )
    branch = "(detached)"
    dirty_count = 0
    if status_out:
        lines = status_out.splitlines()
        start_idx = 0
        if lines and lines[0].startswith("## "):
            header = lines[0][3:].strip()
            start_idx = 1
            if header == "HEAD (no branch)":
                branch = "(detached)"
            elif header.startswith("No commits yet on "):
                branch = header[len("No commits yet on ") :].strip() or "(detached)"
            elif header.startswith("Initial commit on "):
                branch = header[len("Initial commit on ") :].strip() or "(detached)"
            else:
                branch = header.split("...", 1)[0].strip().split(" ", 1)[0].strip() or "(detached)"
        dirty_count = sum(1 for line in lines[start_idx:] if line.strip())
    dirty_text = "clean" if not dirty_count else f"dirty {dirty_count} paths"
    return f"Git: branch {branch}; {dirty_text}."


def _resolve_context_key(
    trellis_dir: Path,
    input_data: dict,
    *,
    platform: str | None = None,
) -> str | None:
    scripts_dir = trellis_dir / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    from common.active_task import resolve_context_key  # type: ignore[import-not-found]

    resolved_platform = platform if platform is not None else _rt.detect_platform(input_data)
    return resolve_context_key(input_data, platform=resolved_platform)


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
    import shlex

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
        main_root: Path | None = None
        scripts_dir = trellis_dir / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        try:
            from common.git import main_worktree_root  # type: ignore[import-not-found]

            main_root = main_worktree_root(code_root)
        except Exception:
            main_root = _rt.probe_linked_main_worktree(code_root)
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
    active: object | None = None,
) -> str:
    """Return compact active-task status, artifact presence, and next action."""
    require_context_manifests, require_branch_on_archive, subagents = capabilities
    resolved_active = (
        active if active is not None else _rt.resolve_active_task(trellis_dir.parent, input_data)
    )

    if not resolved_active.task_path:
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

    task_ref = resolved_active.task_path
    task_dir = _resolve_task_dir(trellis_dir, task_ref)
    if resolved_active.stale or not task_dir.is_dir():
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


def _load_trellis_config(
    trellis_dir: Path,
    input_data: dict,
    *,
    active: object | None = None,
    platform: str | None = None,
) -> tuple:
    """Load Trellis config for session-start decisions.

    Returns:
        (is_mono, packages_dict, spec_scope, task_pkg, default_pkg)
    """
    scripts_dir = trellis_dir / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))

    try:
        from common.config import get_default_package, get_packages, get_spec_scope, is_monorepo  # type: ignore[import-not-found]

        repo_root = trellis_dir.parent
        is_mono = is_monorepo(repo_root)
        packages = get_packages(repo_root) or {}
        scope = get_spec_scope(repo_root)

        # Get active task's package
        task_pkg = None
        if active is not None:
            current = getattr(active, "task_path", None)
        else:
            from common.paths import get_current_task  # type: ignore[import-not-found]

            resolved_platform = (
                platform if platform is not None else _rt.detect_platform(input_data)
            )
            current = get_current_task(
                repo_root,
                input_data,
                platform=resolved_platform,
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
    git_state: str | None = None,
    active: object | None = None,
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
    lines.append(git_state if git_state is not None else _format_git_state(effective_code_root))
    if not has_local_trellis_path:
        lines.append(
            f"Worktree checkout: {effective_code_root.as_posix()} | "
            f"Shared Trellis root: {trellis_dir.as_posix()}"
        )

    resolved_active = (
        active if active is not None else _rt.resolve_active_task(trellis_dir.parent, input_data)
    )
    if resolved_active.task_path:
        task_dir = _resolve_task_dir(trellis_dir, resolved_active.task_path)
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


# Keep in parity with common/workflow_phase.py, codex/hooks/session-start.py,
# copilot/hooks/session-start.py, and opencode/lib/session-utils.js.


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
    import re

    stripped = re.sub(
        r"\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n.*?\n\s*\[/workflow-state:\1\]",
        "",
        content,
        flags=re.DOTALL,
    )
    stripped = re.sub(
        r"\[trellis-continuation\]\s*\n(?:.*?\n)?\s*\[/trellis-continuation\]",
        "",
        stripped,
        flags=re.DOTALL,
    )
    stripped = re.sub(r"<!--.*?-->", "", stripped, flags=re.DOTALL)
    stripped = _filter_platform_blocks(stripped, platform, repo_root)
    stripped = re.sub(r"^\[(?!/?workflow-state:)/?[^\]\n]+\]\s*\n?", "", stripped, flags=re.MULTILINE)
    return re.sub(r"\n{3,}", "\n\n", stripped).strip()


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

    if _rt.is_antigravity_payload(hook_input):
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


def _rewrite_shared_trellis_paths(context_text: str, trellis_root: Path) -> str:
    import re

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
        if _rt.is_antigravity_script_path():
            print("{}", flush=True)
        sys.exit(0)

    hook_input = _rt.load_hook_input()
    platform = _rt.detect_platform(hook_input)
    is_agy = platform == "antigravity" or _rt.is_antigravity_script_path()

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

    bootstrapped = _rt.bootstrap_trellis_roots(candidates, hook_input)
    if bootstrapped is None:
        if is_agy:
            print("{}", flush=True)
        return

    code_root, project_dir, has_local_trellis_path = bootstrapped

    # For non-Antigravity hosts, start the read-only git status probe immediately
    # so it overlaps `common.paths` / `find_trellis_roots` and `common.*` imports.
    import threading

    _git_probe_root: Path | None = None
    _git_state_holder: list[str | None] = [None]
    _git_thread: threading.Thread | None = None

    def _start_git_state_bg(target_root: Path) -> None:
        nonlocal _git_probe_root, _git_state_holder, _git_thread
        holder: list[str | None] = [None]
        _git_probe_root = target_root
        _git_state_holder = holder
        _git_thread = threading.Thread(
            target=lambda: holder.__setitem__(0, _format_git_state(target_root)),
            daemon=True,
        )
        _git_thread.start()

    if not is_agy:
        _start_git_state_bg(code_root)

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

    if is_agy and _rt.should_defer_global_hook(project_dir, code_root, "trellis-session-start"):
        print("{}", flush=True)
        return

    if is_agy and _rt.is_antigravity_child_session(project_dir, hook_input, fallback_check=_is_trellis_subagent_turn):
        print("{}", flush=True)
        return

    if _git_thread is None or _git_probe_root != code_root:
        _start_git_state_bg(code_root)

    trellis_dir = project_dir / ".trellis"
    context_key = _resolve_context_key(trellis_dir, hook_input, platform=platform)
    _persist_context_key_for_bash(context_key)

    active_for_wf = _rt.resolve_active_task(trellis_dir.parent, hook_input)

    # Load config for scope filtering and legacy detection
    is_mono, packages, scope_config, task_pkg, default_pkg = _load_trellis_config(
        trellis_dir,
        hook_input,
        active=active_for_wf,
        platform=platform,
    )
    allowed_pkgs = _resolve_spec_scope(is_mono, packages, scope_config, task_pkg, default_pkg)

    output = StringIO()

    spec_index_paths = _collect_spec_index_paths(trellis_dir, allowed_pkgs)

    active_task_dir: Path | None = (
        _resolve_task_dir(trellis_dir, active_for_wf.task_path)
        if active_for_wf.task_path
        else None
    )
    resolved_workflow = _rt.resolve_workflow_md(project_dir, hook_input)
    resolved_workflow_rel = _repo_relative(project_dir, resolved_workflow)
    resolved_workflow_id = _rt.workflow_id_from_rel(resolved_workflow_rel)
    capabilities = _get_workflow_capabilities(
        project_dir, resolved_workflow, active_task_dir
    )
    require_context_manifests = capabilities[0]

    workflow_alerts: list[str] = []
    selection_warning = _rt.get_workflow_selection_warning(project_dir, active_task_dir)
    if selection_warning:
        workflow_alerts.append(
            f"[!WORKFLOW-CONFIG-ERROR] {selection_warning}. "
            "Run: python3 ./.trellis/scripts/task.py workflow-check"
        )
    health_error = _rt.get_workflow_health_error(project_dir, resolved_workflow)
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

    if _git_thread is not None:
        _git_thread.join(timeout=4)
    output.write("<current-state>\n")
    output.write(
        _build_compact_current_state(
            trellis_dir,
            hook_input,
            spec_index_paths,
            code_root=code_root,
            has_local_trellis_path=has_local_trellis_path,
            git_state=_git_state_holder[0],
            active=active_for_wf,
        )
    )
    output.write("\n</current-state>\n\n")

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
            "Task context order for implementation/check: `prd.md` -> `design.md if present` -> `implement.md if present` -> jsonl entries. "
            "Missing optional artifacts are skipped for lightweight tasks.\n\n"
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
        active=active_for_wf,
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
