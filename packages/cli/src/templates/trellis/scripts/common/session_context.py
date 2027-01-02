#!/usr/bin/env python3
"""
Session context generation (default + record modes).

Provides:
    get_context_json          - JSON output for default mode
    get_context_text          - Text output for default mode
    get_context_record_json   - JSON for record mode
    get_context_text_record   - Text for record mode
    output_json               - Print JSON
    output_text               - Print text
    get_update_hint           - Once-per-session "update available" line
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

from . import workflow_selection
from .workflow_check import get_cached_workflow_health
from .active_task import resolve_active_task, resolve_context_key
from .config import get_git_packages
from .git import _run_pair, collect_git_status_and_branch, run_git
from .packages_context import get_packages_section
from .tasks import (
    iter_active_tasks,
    load_task,
    children_progress,
    display_task_status,
    get_archived_task_names,
    is_terminal_task_status,
)
from .paths import (
    DIR_SCRIPTS,
    DIR_SPEC,
    DIR_TASKS,
    DIR_WORKFLOW,
    DIR_WORKSPACE,
    count_lines,
    get_active_journal_file,
    get_current_task,
    get_current_task_source,
    get_developer,
    get_tasks_dir,
    resolve_roots,
)


# =============================================================================
# Helpers
# =============================================================================

_PACKAGE_NAME = "@mindfoldhq/trellis"
_UPDATE_CHECK_TIMEOUT_SECONDS = 1.0
_VERSION_RE = re.compile(
    r"^\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?\s*$"
)
_VERSION_TOKEN_RE = re.compile(r"\b\d+(?:\.\d+){1,2}(?:-[0-9A-Za-z.-]+)?\b")
_POLYREPO_IGNORED_DIRS = {
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "bin",
    "obj",
    "vendor",
    "coverage",
    "tmp",
    "__pycache__",
}
_POLYREPO_SCAN_MAX_DEPTH = 2
_POLYREPO_SCAN_MAX_REPOS = 8
_GIT_PROBE_TIMEOUT_SECONDS = 2.0
_MAX_PACKAGE_JSON_PARENT_DEPTH = 4


def _parse_recent_commits(log_output: str) -> list[dict]:
    """Parse `git log --oneline` output into structured commit entries."""
    commits = []
    for line in log_output.splitlines():
        if not line.strip():
            continue
        parts = line.split(" ", 1)
        if len(parts) >= 2:
            commits.append({"hash": parts[0], "message": parts[1]})
        elif len(parts) == 1:
            commits.append({"hash": parts[0], "message": ""})
    return commits


def _collect_git_repo_info(name: str, rel_path: str, repo_dir: Path) -> dict | None:
    """Collect Git status for one known repository directory."""
    if not (repo_dir / ".git").exists():
        return None

    (_, log_out, _), (is_repo, branch, status_lines) = _run_pair(
        lambda: run_git(
            ["log", "--oneline", "-5"],
            cwd=repo_dir,
            timeout=_GIT_PROBE_TIMEOUT_SECONDS,
        ),
        lambda: collect_git_status_and_branch(
            repo_dir,
            timeout=_GIT_PROBE_TIMEOUT_SECONDS,
        ),
    )
    if not is_repo:
        return None

    changes = len(status_lines)
    return {
        "name": name,
        "path": rel_path,
        "branch": branch or "unknown",
        "isClean": changes == 0,
        "uncommittedChanges": changes,
        "recentCommits": _parse_recent_commits(log_out),
    }


def _collect_root_git_info(repo_root: Path) -> dict:
    """Collect root Git info without pretending a non-Git root is clean."""
    (_, log_out, _), (is_repo, branch, status_lines) = _run_pair(
        lambda: run_git(
            ["log", "--oneline", "-5"],
            cwd=repo_root,
            timeout=_GIT_PROBE_TIMEOUT_SECONDS,
        ),
        lambda: collect_git_status_and_branch(
            repo_root,
            timeout=_GIT_PROBE_TIMEOUT_SECONDS,
        ),
    )
    if not is_repo:
        return {
            "isRepo": False,
            "branch": "",
            "isClean": False,
            "uncommittedChanges": 0,
            "recentCommits": [],
        }

    return {
        "isRepo": True,
        "branch": branch or "unknown",
        "isClean": len(status_lines) == 0,
        "uncommittedChanges": len(status_lines),
        "statusShort": status_lines,
        "recentCommits": _parse_recent_commits(log_out),
    }


def _discover_child_git_repos(repo_root: Path) -> list[tuple[str, str]]:
    """Discover child Git repositories using the init-time polyrepo heuristic."""
    found: list[str] = []
    overflow = False

    def is_candidate_dir(path: Path) -> bool:
        name = path.name
        return not name.startswith(".") and name not in _POLYREPO_IGNORED_DIRS

    def scan(rel_dir: Path, depth: int) -> None:
        nonlocal overflow
        if overflow:
            return
        if depth >= _POLYREPO_SCAN_MAX_DEPTH:
            return
        abs_dir = repo_root / rel_dir
        try:
            children = sorted(abs_dir.iterdir(), key=lambda p: p.name)
        except OSError:
            return

        for child in children:
            if not child.is_dir() or not is_candidate_dir(child):
                continue

            child_rel = (
                rel_dir / child.name if rel_dir != Path(".") else Path(child.name)
            )
            if (child / ".git").exists():
                if len(found) >= _POLYREPO_SCAN_MAX_REPOS:
                    overflow = True
                    return
                found.append(child_rel.as_posix())
                continue
            scan(child_rel, depth + 1)

    scan(Path("."), 0)
    if overflow:
        print(
            "warning: found more than "
            f"{_POLYREPO_SCAN_MAX_REPOS} child Git repositories; "
            "skipping automatic Git status collection. Configure explicit "
            "packages entries with path and git: true in .trellis/config.yaml.",
            file=sys.stderr,
        )
        return []
    if len(found) < 2:
        return []
    return [(path.replace("/", "_"), path) for path in sorted(found)]


def _collect_repos_info(entries: list[tuple[str, str, Path]]) -> list[dict]:
    """Collect Git info for one or more repositories, fanning out when K > 1."""
    if not entries:
        return []
    if len(entries) == 1:
        name, rel_path, repo_dir = entries[0]
        info = _collect_git_repo_info(name, rel_path, repo_dir)
        return [info] if info is not None else []

    from concurrent.futures import ThreadPoolExecutor

    max_workers = min(len(entries), _POLYREPO_SCAN_MAX_REPOS)
    with ThreadPoolExecutor(max_workers=max_workers) as executor:
        results = list(
            executor.map(
                lambda entry: _collect_git_repo_info(entry[0], entry[1], entry[2]),
                entries,
            )
        )
    return [info for info in results if info is not None]


def _collect_package_git_info(
    repo_root: Path,
    discover_unconfigured: bool = False,
    *,
    code_root: Path | None = None,
) -> list[dict]:
    """Collect Git status for independent package repositories.

    Packages marked with ``git: true`` in config.yaml are authoritative.
    When the Trellis root is not a Git repo and no configured package repos are
    available, optionally fall back to the bounded polyrepo child scan.

    Returns:
        List of dicts with keys: name, path, branch, isClean,
        uncommittedChanges, recentCommits.
        Empty list if no git-repo packages are configured.
    """
    effective_code_root = code_root if code_root is not None else repo_root
    git_pkgs = get_git_packages(repo_root)
    configured_entries = [
        (pkg_name, pkg_path, effective_code_root / pkg_path)
        for pkg_name, pkg_path in git_pkgs.items()
    ]
    result = _collect_repos_info(configured_entries)
    if result or not discover_unconfigured:
        return result

    discovered_entries = [
        (pkg_name, pkg_path, effective_code_root / pkg_path)
        for pkg_name, pkg_path in _discover_child_git_repos(effective_code_root)
    ]
    return _collect_repos_info(discovered_entries)


def _append_root_git_context(lines: list[str], root_git_info: dict) -> None:
    """Append root Git status without misleading non-Git roots."""
    lines.append("## GIT STATUS")
    if not root_git_info["isRepo"]:
        lines.append("Root is not a Git repository.")
        lines.append("Run Git commands from the package repository paths listed below.")
    else:
        lines.append(f"Branch: {root_git_info['branch']}")
        if root_git_info["isClean"]:
            lines.append("Working directory: Clean")
        else:
            lines.append(
                f"Working directory: {root_git_info['uncommittedChanges']} "
                "uncommitted change(s)"
            )
            lines.append("")
            lines.append("Changes:")
            for line in root_git_info.get("statusShort", [])[:10]:
                lines.append(line)
    lines.append("")

    lines.append("## RECENT COMMITS")
    if not root_git_info["isRepo"]:
        lines.append(
            "Root has no Git commit history because it is not a Git repository."
        )
    elif root_git_info["recentCommits"]:
        for commit in root_git_info["recentCommits"]:
            lines.append(f"{commit['hash']} {commit['message']}")
    else:
        lines.append("(no commits)")
    lines.append("")


def _append_package_git_context(lines: list[str], package_git_info: list[dict]) -> None:
    """Append Git status and recent commits for package repositories."""
    for pkg in package_git_info:
        lines.append(f"## GIT STATUS ({pkg['name']}: {pkg['path']})")
        lines.append(f"Branch: {pkg['branch']}")
        if pkg["isClean"]:
            lines.append("Working directory: Clean")
        else:
            lines.append(
                f"Working directory: {pkg['uncommittedChanges']} uncommitted change(s)"
            )
        lines.append("")
        lines.append(f"## RECENT COMMITS ({pkg['name']}: {pkg['path']})")
        if pkg["recentCommits"]:
            for commit in pkg["recentCommits"]:
                lines.append(f"{commit['hash']} {commit['message']}")
        else:
            lines.append("(no commits)")
        lines.append("")


def _read_project_version(repo_root: Path) -> str | None:
    try:
        version = (repo_root / DIR_WORKFLOW / ".version").read_text(
            encoding="utf-8"
        ).strip()
    except OSError:
        return None
    return version or None


def _read_installed_trellis_version() -> str | None:
    """Read `@mindfoldhq/trellis` version from sibling `package.json` without Node."""
    exe = shutil.which("trellis")
    if not exe:
        return None
    try:
        resolved = Path(exe).resolve()
    except (OSError, ValueError):
        return None

    parent = resolved.parent
    for _ in range(_MAX_PACKAGE_JSON_PARENT_DEPTH):
        candidate = parent / "package.json"
        if candidate.is_file():
            try:
                data = json.loads(candidate.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                data = None
            if isinstance(data, dict) and data.get("name") == _PACKAGE_NAME:
                version = data.get("version")
                if isinstance(version, str) and version.strip():
                    return version.strip()
        next_parent = parent.parent
        if next_parent == parent:
            break
        parent = next_parent
    return None


def _fetch_trellis_version_output() -> str | None:
    direct_version = _read_installed_trellis_version()
    if direct_version:
        return direct_version

    try:
        result = subprocess.run(
            ["trellis", "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=_UPDATE_CHECK_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.SubprocessError, TimeoutError):
        return None

    if result.returncode != 0:
        return None
    output = f"{result.stdout}\n{result.stderr}".strip()
    return output or None


def _extract_available_update_version(output: str) -> str | None:
    update_match = re.search(
        r"Trellis update available:\s*"
        r"(?P<current>\S+)\s*(?:→|->)\s*(?P<latest>\S+)",
        output,
    )
    if update_match:
        return update_match.group("latest").strip()
    candidates = _VERSION_TOKEN_RE.findall(output)
    return candidates[-1] if candidates else None


def _resolve_available_update_version() -> str | None:
    output = _fetch_trellis_version_output()
    if not output:
        return None
    return _extract_available_update_version(output)


def _parse_version(version: str) -> tuple[tuple[int, int, int], tuple[str, ...] | None] | None:
    match = _VERSION_RE.match(version)
    if not match:
        return None
    major, minor, patch, prerelease = match.groups()
    numbers = (int(major), int(minor or "0"), int(patch or "0"))
    prerelease_parts = tuple(prerelease.split(".")) if prerelease else None
    return numbers, prerelease_parts


def _compare_prerelease(
    left: tuple[str, ...] | None,
    right: tuple[str, ...] | None,
) -> int:
    if left is None and right is None:
        return 0
    if left is None:
        return 1
    if right is None:
        return -1

    for left_part, right_part in zip(left, right):
        if left_part == right_part:
            continue
        left_numeric = left_part.isdigit()
        right_numeric = right_part.isdigit()
        if left_numeric and right_numeric:
            left_int = int(left_part)
            right_int = int(right_part)
            return (left_int > right_int) - (left_int < right_int)
        if left_numeric:
            return -1
        if right_numeric:
            return 1
        return (left_part > right_part) - (left_part < right_part)

    return (len(left) > len(right)) - (len(left) < len(right))


def _compare_versions(left: str, right: str) -> int | None:
    parsed_left = _parse_version(left)
    parsed_right = _parse_version(right)
    if parsed_left is None or parsed_right is None:
        return None

    left_numbers, left_prerelease = parsed_left
    right_numbers, right_prerelease = parsed_right
    if left_numbers != right_numbers:
        return (left_numbers > right_numbers) - (left_numbers < right_numbers)
    return _compare_prerelease(left_prerelease, right_prerelease)


def _update_marker_path(repo_root: Path, context_key: str | None = None) -> Path:
    """Path of the once-per-session marker that throttles the update check.

    `context_key` lets a caller that already resolved session identity pass it
    in — the SessionStart hook reads the session id from hook stdin, which is
    more reliable than this function's environment-only fallback chain. Shell
    entry points leave it None and keep the previous behavior.
    """
    if not context_key:
        context_key = resolve_context_key()
    if not context_key:
        terminal_key = os.environ.get("TERM_SESSION_ID", "").strip()
        context_key = terminal_key or f"ppid-{os.getppid()}"
    safe_key = re.sub(r"[^A-Za-z0-9._-]+", "_", context_key).strip("._-")
    if not safe_key:
        safe_key = "session"
    return (
        repo_root
        / DIR_WORKFLOW
        / ".runtime"
        / f"update-check-{safe_key[:160]}.marker"
    )


_UPDATE_MARKER_TTL_SECONDS = 7 * 24 * 60 * 60
_UPDATE_MARKER_PRUNE_BATCH = 50


def _prune_stale_update_markers(
    runtime_dir: Path,
    *,
    exclude: str | None = None,
    ttl_seconds: int = _UPDATE_MARKER_TTL_SECONDS,
    max_batch: int = _UPDATE_MARKER_PRUNE_BATCH,
    now: float | None = None,
) -> int:
    """Prune expired `update-check-*.marker` files in bounded batches (best-effort)."""
    if not runtime_dir.is_dir():
        return 0
    current_time = time.time() if now is None else now
    cutoff = current_time - ttl_seconds
    deleted = 0
    checked = 0
    try:
        for candidate in runtime_dir.glob("update-check-*.marker"):
            if checked >= max_batch:
                break
            if exclude and candidate.name == exclude:
                continue
            checked += 1
            try:
                if candidate.stat().st_mtime < cutoff:
                    candidate.unlink()
                    deleted += 1
            except OSError:
                continue
    except OSError:
        return deleted
    return deleted


def _mark_update_check_attempted(
    repo_root: Path,
    context_key: str | None = None,
) -> bool:
    marker_path = _update_marker_path(repo_root, context_key)
    if marker_path.exists():
        return False
    try:
        marker_path.parent.mkdir(parents=True, exist_ok=True)
        marker_path.write_text("checked\n", encoding="utf-8")
        _prune_stale_update_markers(marker_path.parent, exclude=marker_path.name)
    except OSError:
        pass
    return True


def get_update_hint(repo_root: Path, context_key: str | None = None) -> str | None:
    """Return the "update available" line for this session, at most once.

    Public because the SessionStart hook imports it: the text-mode CLI path
    (`get_context.py`) used to be the only caller, so hook-driven platforms —
    Claude Code included — never saw the reminder at all.
    """
    marker_path = _update_marker_path(repo_root, context_key)
    if marker_path.exists():
        return None

    current_version = _read_project_version(repo_root)
    if not current_version:
        return None

    latest_version = _resolve_available_update_version()
    if not latest_version:
        return None

    _mark_update_check_attempted(repo_root, context_key)
    comparison = _compare_versions(current_version, latest_version)
    if comparison is None or comparison >= 0:
        return None

    return (
        f"Trellis update available: {current_version} -> {latest_version}, "
        "run trellis update"
    )


# =============================================================================
# JSON Output
# =============================================================================

def _resolve_workflow_relative(
    repo_root: Path,
    workflow_path: Path | None = None,
) -> str:
    resolved = workflow_path if workflow_path is not None else workflow_selection.resolve_workflow_md(repo_root)
    return workflow_selection.workflow_relative_path(
        repo_root,
        resolved,
        fallback=f"{DIR_WORKFLOW}/workflow.md",
    )


def _workflow_health_lines(
    repo_root: Path,
    workflow_path: Path | None = None,
) -> tuple[str | None, str | None]:
    """Return ``(config_error_line, contract_error_line)`` when unhealthy."""
    config_line: str | None = None
    if workflow_path is None:
        sel_warn = workflow_selection.get_workflow_selection_warning(repo_root)
        if sel_warn:
            config_line = f"[!WORKFLOW-CONFIG-ERROR] {sel_warn}"

    resolved = workflow_path if workflow_path is not None else workflow_selection.resolve_workflow_md(repo_root)
    contract_line: str | None = None
    if resolved.is_file():
        health = get_cached_workflow_health(repo_root, resolved)
        if not health.get("ok", True):
            wf_rel = workflow_selection.workflow_relative_path(
                repo_root, resolved, fallback=f"{DIR_WORKFLOW}/workflow.md"
            )
            errors = health.get("errors", [])
            codes = sorted({str(e.get("code", "")) for e in errors if e.get("code")})
            code_str = ", ".join(codes) if codes else "contract"
            contract_line = (
                f"[!WORKFLOW-CONTRACT-ERROR] {wf_rel} has {len(errors)} error(s) "
                f"({code_str}) — run `python3 ./{DIR_WORKFLOW}/scripts/task.py workflow-check`"
            )

    return config_line, contract_line


def _resolve_session_roots(
    repo_root: Path | None,
    code_root: Path | None,
) -> tuple[Path, Path]:
    if repo_root is None and code_root is None:
        roots = resolve_roots()
        return roots.code_root, roots.trellis_root
    if repo_root is None and code_root is not None:
        roots = resolve_roots(code_root)
        return code_root, roots.trellis_root
    assert repo_root is not None
    resolved_code = code_root if code_root is not None else repo_root
    return resolved_code, repo_root


def _roots_differ(code_root: Path, trellis_root: Path) -> bool:
    try:
        return code_root.resolve() != trellis_root.resolve()
    except OSError:
        return code_root != trellis_root


def get_context_json(
    repo_root: Path | None = None,
    workflow_path: Path | None = None,
    *,
    code_root: Path | None = None,
) -> dict:
    """Get context as a dictionary.

    Args:
        repo_root: Repository root path holding `.trellis/`. Defaults to auto-detected.
        workflow_path: Optional explicit workflow preview path.
        code_root: Active code checkout / worktree root. Defaults to auto-detected.

    Returns:
        Context dictionary.
    """
    resolved_code, resolved_trellis = _resolve_session_roots(repo_root, code_root)

    developer = get_developer(resolved_trellis)
    tasks_dir = get_tasks_dir(resolved_trellis)
    journal_file = get_active_journal_file(resolved_trellis)

    journal_lines = 0
    journal_relative = ""
    if journal_file and developer:
        journal_lines = count_lines(journal_file)
        journal_relative = (
            f"{DIR_WORKFLOW}/{DIR_WORKSPACE}/{developer}/{journal_file.name}"
        )

    root_git_info = _collect_root_git_info(resolved_code)

    # Tasks
    tasks = [
        {
            "dir": t.dir_name,
            "name": t.name,
            "status": t.status,
            "children": list(t.children),
            "parent": t.parent,
        }
        for t in iter_active_tasks(tasks_dir)
    ]

    # Package git repos (independent sub-repositories)
    pkg_git_info = _collect_package_git_info(
        resolved_trellis,
        discover_unconfigured=not root_git_info["isRepo"],
        code_root=resolved_code,
    )

    result: dict = {
        "developer": developer or "",
        "workflow": _resolve_workflow_relative(resolved_trellis, workflow_path),
        "git": {
            "isRepo": root_git_info["isRepo"],
            "branch": root_git_info["branch"],
            "isClean": root_git_info["isClean"],
            "uncommittedChanges": root_git_info["uncommittedChanges"],
            "recentCommits": root_git_info["recentCommits"],
        },
        "tasks": {
            "active": tasks,
            "directory": f"{DIR_WORKFLOW}/{DIR_TASKS}",
        },
        "journal": {
            "file": journal_relative,
            "lines": journal_lines,
            "nearLimit": journal_lines > 1800,
        },
    }

    if _roots_differ(resolved_code, resolved_trellis):
        result["codeRoot"] = str(resolved_code.resolve())
        result["trellisRoot"] = str(resolved_trellis.resolve())

    if pkg_git_info:
        result["packageGit"] = pkg_git_info

    wf_config_err, wf_contract_err = _workflow_health_lines(
        resolved_trellis, workflow_path
    )
    if wf_config_err:
        result["workflowConfigError"] = wf_config_err
    if wf_contract_err:
        result["workflowContractError"] = wf_contract_err

    return result


def output_json(
    repo_root: Path | None = None,
    workflow_path: Path | None = None,
    *,
    code_root: Path | None = None,
) -> None:
    """Output context in JSON format.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.
        workflow_path: Optional explicit workflow preview path.
        code_root: Active code checkout / worktree root. Defaults to auto-detected.
    """
    context = get_context_json(
        repo_root,
        workflow_path=workflow_path,
        code_root=code_root,
    )
    print(json.dumps(context, indent=2, ensure_ascii=False))


# =============================================================================
# Text Output
# =============================================================================

def get_context_text(
    repo_root: Path | None = None,
    workflow_path: Path | None = None,
    *,
    code_root: Path | None = None,
) -> str:
    """Get context as formatted text.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.
        workflow_path: Optional explicit workflow preview path.
        code_root: Active code checkout / worktree root. Defaults to auto-detected.

    Returns:
        Formatted text output.
    """
    resolved_code, resolved_trellis = _resolve_session_roots(repo_root, code_root)
    repo_root = resolved_trellis

    lines = []
    lines.append("========================================")
    lines.append("SESSION CONTEXT")
    lines.append("========================================")
    lines.append("")

    developer = get_developer(repo_root)

    # Developer section
    lines.append("## DEVELOPER")
    if not developer:
        lines.append(
            f"ERROR: Not initialized. Run: python3 ./{DIR_WORKFLOW}/{DIR_SCRIPTS}/init_developer.py <name>"
        )
        return "\n".join(lines)

    lines.append(f"Name: {developer}")
    lines.append("")

    root_git_info = _collect_root_git_info(resolved_code)
    _append_root_git_context(lines, root_git_info)

    # Package git repos — independent sub-repositories
    _append_package_git_context(
        lines,
        _collect_package_git_info(
            repo_root,
            discover_unconfigured=not root_git_info["isRepo"],
            code_root=resolved_code,
        ),
    )

    # Collect active tasks once so corrupt task.json warnings are emitted at most once
    # and both CURRENT TASK and ACTIVE TASKS share the same status view.
    tasks_dir = get_tasks_dir(repo_root)
    all_tasks = {t.dir_name: t for t in iter_active_tasks(tasks_dir)}
    all_statuses = {name: t.status for name, t in all_tasks.items()}
    archived_names = get_archived_task_names(tasks_dir)

    # Current task
    lines.append("## CURRENT TASK")
    active_task = resolve_active_task(repo_root)
    current_task = active_task.task_path
    if current_task:
        current_task_dir = repo_root / current_task
        source_type, context_key, _ = get_current_task_source(repo_root)
        lines.append(f"Path: {current_task}")
        lines.append(
            f"Source: {source_type}" + (f":{context_key}" if context_key else "")
        )

        if active_task.stale or not current_task_dir.is_dir():
            lines.append("State: stale")
        else:
            try:
                in_active_tasks = (
                    current_task_dir.parent.resolve() == tasks_dir.resolve()
                )
            except OSError:
                in_active_tasks = False
            ct = (
                all_tasks.get(current_task_dir.name)
                if in_active_tasks
                else load_task(current_task_dir)
            )
            if ct:
                lines.append(f"Name: {ct.name}")
                lines.append(
                    f"Status: {display_task_status(ct, all_statuses, archived_names=archived_names)}"
                )
                lines.append(f"Created: {ct.raw.get('createdAt', 'unknown')}")
                wt_path = ct.raw.get("worktree_path")
                if isinstance(wt_path, str) and wt_path.strip():
                    lines.append(f"Worktree: {wt_path.strip()}")
                    ct_branch = ct.raw.get("branch")
                    if isinstance(ct_branch, str) and ct_branch.strip():
                        lines.append(f"Branch: {ct_branch.strip()}")
                if ct.description:
                    lines.append(f"Description: {ct.description}")
            else:
                lines.append("State: unreadable")

            # Check for prd.md
            prd_file = current_task_dir / "prd.md"
            if prd_file.is_file():
                lines.append("")
                lines.append("[!] This task has prd.md - read it for task details")
    else:
        lines.append("(none)")
    lines.append("")

    # Active tasks
    lines.append("## ACTIVE TASKS")
    task_count = 0
    visited_tree: set[str] = set()

    def _print_task_tree(name: str, indent: int = 0) -> None:
        nonlocal task_count
        if name in visited_tree:
            return
        visited_tree.add(name)
        t = all_tasks[name]
        progress = children_progress(
            t.children, all_statuses, archived_names=archived_names
        )
        status_label = display_task_status(
            t, all_statuses, archived_names=archived_names
        )
        prefix = "  " * indent
        lines.append(f"{prefix}- {name}/ ({status_label}){progress} @{t.assignee or '-'}")
        task_count += 1
        for child in t.children:
            if child in all_tasks:
                _print_task_tree(child, indent + 1)

    for dir_name in sorted(all_tasks.keys()):
        parent = all_tasks[dir_name].parent
        if not parent or parent not in all_tasks:
            _print_task_tree(dir_name)

    for dir_name in sorted(all_tasks.keys()):
        if dir_name not in visited_tree:
            _print_task_tree(dir_name, 0)

    if task_count == 0:
        lines.append("(no active tasks)")
    lines.append(f"Total: {task_count} active task(s)")
    lines.append("")

    # My tasks
    lines.append("## MY TASKS (Assigned to me)")
    my_task_count = 0

    for t in all_tasks.values():
        if t.assignee == developer and not is_terminal_task_status(t.status):
            progress = children_progress(
                t.children, all_statuses, archived_names=archived_names
            )
            status_label = display_task_status(
                t, all_statuses, archived_names=archived_names
            )
            lines.append(f"- [{t.priority}] {t.title} ({status_label}){progress}")
            my_task_count += 1

    if my_task_count == 0:
        lines.append("(no tasks assigned to you)")
    lines.append("")

    # Journal file
    lines.append("## JOURNAL FILE")
    journal_file = get_active_journal_file(repo_root)
    if journal_file:
        journal_lines = count_lines(journal_file)
        relative = f"{DIR_WORKFLOW}/{DIR_WORKSPACE}/{developer}/{journal_file.name}"
        lines.append(f"Active file: {relative}")
        lines.append(f"Line count: {journal_lines} / 2000")
        if journal_lines > 1800:
            lines.append("[!] WARNING: Approaching 2000 line limit!")
    else:
        lines.append("No journal file found")
    lines.append("")

    # Packages
    packages_text = get_packages_section(repo_root)
    if packages_text:
        lines.append(packages_text)
        lines.append("")

    # Paths
    lines.append("## PATHS")
    if _roots_differ(resolved_code, repo_root):
        lines.append(f"Worktree Checkout: {resolved_code.resolve()}")
        lines.append(f"Shared Trellis: {repo_root.resolve()}/{DIR_WORKFLOW}")
    lines.append(f"Workspace: {DIR_WORKFLOW}/{DIR_WORKSPACE}/{developer}/")
    lines.append(f"Tasks: {DIR_WORKFLOW}/{DIR_TASKS}/")
    lines.append(f"Spec: {DIR_WORKFLOW}/{DIR_SPEC}/")
    lines.append(f"Workflow: {_resolve_workflow_relative(repo_root, workflow_path)}")
    wf_config_err, wf_contract_err = _workflow_health_lines(repo_root, workflow_path)
    if wf_config_err:
        lines.append(wf_config_err)
    if wf_contract_err:
        lines.append(wf_contract_err)
    from .spec_check import get_spec_health_summary

    spec_health = get_spec_health_summary(repo_root)
    if spec_health:
        lines.append(f"[!] {spec_health}")
    lines.append("")

    lines.append("========================================")

    return "\n".join(lines)


# =============================================================================
# Record Mode
# =============================================================================

def get_context_record_json(
    repo_root: Path | None = None,
    *,
    code_root: Path | None = None,
) -> dict:
    """Get record-mode context as a dictionary.

    Focused on: my active tasks, git status, current task.
    """
    resolved_code, resolved_trellis = _resolve_session_roots(repo_root, code_root)
    repo_root = resolved_trellis

    developer = get_developer(repo_root)
    tasks_dir = get_tasks_dir(repo_root)

    root_git_info = _collect_root_git_info(resolved_code)

    # My tasks (single pass — collect statuses and filter by assignee)
    all_tasks_list = list(iter_active_tasks(tasks_dir))
    all_statuses = {t.dir_name: t.status for t in all_tasks_list}
    archived_names = get_archived_task_names(tasks_dir)

    my_tasks = []
    for t in all_tasks_list:
        if t.assignee == developer:
            done = sum(
                1 for c in t.children
                if c in archived_names or is_terminal_task_status(all_statuses.get(c))
            )
            my_tasks.append({
                "dir": t.dir_name,
                "title": t.title,
                "status": t.status,
                "priority": t.priority,
                "children": list(t.children),
                "childrenDone": done,
                "parent": t.parent,
                "meta": t.meta,
            })

    # Current task
    all_tasks_map = {t.dir_name: t for t in all_tasks_list}
    current_task_info = None
    current_task = get_current_task(repo_root)
    if current_task:
        source_type, context_key, _ = get_current_task_source(repo_root)
        current_task_dir = repo_root / current_task
        try:
            in_active_tasks = (
                current_task_dir.parent.resolve() == tasks_dir.resolve()
            )
        except OSError:
            in_active_tasks = False
        ct = (
            all_tasks_map.get(current_task_dir.name)
            if in_active_tasks
            else load_task(current_task_dir)
        )
        if ct:
            current_task_info = {
                "path": current_task,
                "name": ct.name,
                "status": ct.status,
                "source": source_type,
                "contextKey": context_key,
            }

    # Package git repos
    pkg_git_info = _collect_package_git_info(
        repo_root,
        discover_unconfigured=not root_git_info["isRepo"],
        code_root=resolved_code,
    )

    result: dict = {
        "developer": developer or "",
        "git": {
            "isRepo": root_git_info["isRepo"],
            "branch": root_git_info["branch"],
            "isClean": root_git_info["isClean"],
            "uncommittedChanges": root_git_info["uncommittedChanges"],
            "recentCommits": root_git_info["recentCommits"],
        },
        "myTasks": my_tasks,
        "currentTask": current_task_info,
    }

    if _roots_differ(resolved_code, repo_root):
        result["codeRoot"] = str(resolved_code.resolve())
        result["trellisRoot"] = str(repo_root.resolve())

    if pkg_git_info:
        result["packageGit"] = pkg_git_info

    return result


def get_context_text_record(
    repo_root: Path | None = None,
    *,
    code_root: Path | None = None,
) -> str:
    """Get context as formatted text for record-session mode.

    Focused output: MY ACTIVE TASKS first (with [!!!] emphasis),
    then GIT STATUS, RECENT COMMITS, CURRENT TASK.
    """
    resolved_code, resolved_trellis = _resolve_session_roots(repo_root, code_root)
    repo_root = resolved_trellis

    lines: list[str] = []
    lines.append("========================================")
    lines.append("SESSION CONTEXT (RECORD MODE)")
    lines.append("========================================")
    lines.append("")

    developer = get_developer(repo_root)
    if not developer:
        lines.append(
            f"ERROR: Not initialized. Run: python3 ./{DIR_WORKFLOW}/{DIR_SCRIPTS}/init_developer.py <name>"
        )
        return "\n".join(lines)

    # MY ACTIVE TASKS — first and prominent
    lines.append(f"## [!!!] MY ACTIVE TASKS (Assigned to {developer})")
    lines.append("[!] Review whether any should be archived before recording this session.")
    lines.append("")

    tasks_dir = get_tasks_dir(repo_root)
    my_task_count = 0

    # Single pass — collect all tasks once so broken task.json warns at most once
    all_tasks_list = list(iter_active_tasks(tasks_dir))
    all_tasks_map = {t.dir_name: t for t in all_tasks_list}
    all_statuses = {t.dir_name: t.status for t in all_tasks_list}
    archived_names = get_archived_task_names(tasks_dir)

    for t in all_tasks_list:
        if t.assignee == developer:
            progress = children_progress(
                t.children, all_statuses, archived_names=archived_names
            )
            status_label = display_task_status(
                t, all_statuses, archived_names=archived_names
            )
            lines.append(f"- [{t.priority}] {t.title} ({status_label}){progress} — {t.dir_name}")
            my_task_count += 1

    if my_task_count == 0:
        lines.append("(no active tasks assigned to you)")
    lines.append("")

    root_git_info = _collect_root_git_info(resolved_code)
    _append_root_git_context(lines, root_git_info)

    # Package git repos — independent sub-repositories
    _append_package_git_context(
        lines,
        _collect_package_git_info(
            repo_root,
            discover_unconfigured=not root_git_info["isRepo"],
            code_root=resolved_code,
        ),
    )

    # CURRENT TASK
    lines.append("## CURRENT TASK")
    active_task = resolve_active_task(repo_root)
    current_task = active_task.task_path
    if current_task:
        current_task_dir = repo_root / current_task
        source_type, context_key, _ = get_current_task_source(repo_root)
        lines.append(f"Path: {current_task}")
        lines.append(
            f"Source: {source_type}" + (f":{context_key}" if context_key else "")
        )
        if active_task.stale or not current_task_dir.is_dir():
            lines.append("State: stale")
        else:
            try:
                in_active_tasks = (
                    current_task_dir.parent.resolve() == tasks_dir.resolve()
                )
            except OSError:
                in_active_tasks = False
            ct = (
                all_tasks_map.get(current_task_dir.name)
                if in_active_tasks
                else load_task(current_task_dir)
            )
            if ct:
                lines.append(f"Name: {ct.name}")
                lines.append(
                    f"Status: {display_task_status(ct, all_statuses, archived_names=archived_names)}"
                )
                wt_path = ct.raw.get("worktree_path")
                if isinstance(wt_path, str) and wt_path.strip():
                    lines.append(f"Worktree: {wt_path.strip()}")
                    ct_branch = ct.raw.get("branch")
                    if isinstance(ct_branch, str) and ct_branch.strip():
                        lines.append(f"Branch: {ct_branch.strip()}")
            else:
                lines.append("State: unreadable")
    else:
        lines.append("(none)")
    lines.append("")

    from .spec_check import get_spec_health_summary

    spec_health = get_spec_health_summary(repo_root)
    if spec_health:
        lines.append(f"[!] {spec_health}")
        lines.append("")

    lines.append("========================================")

    return "\n".join(lines)


def output_text(
    repo_root: Path | None = None,
    workflow_path: Path | None = None,
    *,
    code_root: Path | None = None,
) -> None:
    """Output context in text format.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.
        workflow_path: Optional explicit workflow preview path.
        code_root: Active code checkout / worktree root. Defaults to auto-detected.
    """
    resolved_code, resolved_trellis = _resolve_session_roots(repo_root, code_root)
    update_hint = get_update_hint(resolved_trellis)
    if update_hint:
        print(update_hint)
        print("")
    print(
        get_context_text(
            resolved_trellis,
            workflow_path=workflow_path,
            code_root=resolved_code,
        )
    )
