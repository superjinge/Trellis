"""
Task data access layer.

Single source of truth for loading and iterating task directories.
Replaces scattered task.json parsing across 9+ files.

Provides:
    load_task          — Load a single task by directory path
    iter_active_tasks  — Iterate all non-archived tasks (sorted)
    get_all_statuses   — Get {dir_name: status} map for children progress
"""

from __future__ import annotations

import sys
from collections.abc import Iterator
from pathlib import Path

from .io import describe_json_read_failure, read_json_checked
from .paths import FILE_TASK_JSON
from .types import TaskInfo


def load_task(task_dir: Path) -> TaskInfo | None:
    """Load task from a directory containing task.json.

    Args:
        task_dir: Absolute path to the task directory.

    Returns:
        TaskInfo if task.json exists and is valid, None otherwise.

    A directory without task.json is not a task, so it is skipped silently.
    A task.json that exists but cannot be loaded is different: the task
    disappears from `task.py list` and from every context the iterator feeds.
    Callers stay tolerant, but the skip is announced on stderr so a task
    cannot vanish from the workflow with no diagnostic anywhere.
    """
    task_json = task_dir / FILE_TASK_JSON
    if not task_json.is_file():
        return None

    data, reason = read_json_checked(task_json)
    if data is None:
        problem, hint = describe_json_read_failure(task_json, reason)
        print(f"[WARN] Skipping task '{task_dir.name}': {problem}", file=sys.stderr)
        print(f"       {hint}", file=sys.stderr)
        return None

    return TaskInfo(
        dir_name=task_dir.name,
        directory=task_dir,
        title=data.get("title") or data.get("name") or "unknown",
        status=data.get("status", "unknown"),
        assignee=data.get("assignee", ""),
        priority=data.get("priority", "P2"),
        children=tuple(data.get("children", [])),
        parent=data.get("parent"),
        package=data.get("package"),
        raw=data,
    )


def iter_active_tasks(tasks_dir: Path) -> Iterator[TaskInfo]:
    """Iterate all active (non-archived) tasks, sorted by directory name.

    Skips the "archive" directory and directories without valid task.json.

    Args:
        tasks_dir: Path to the tasks directory.

    Yields:
        TaskInfo for each valid task.
    """
    if not tasks_dir.is_dir():
        return

    for d in sorted(tasks_dir.iterdir()):
        if not d.is_dir() or d.name == "archive":
            continue
        info = load_task(d)
        if info is not None:
            yield info


def get_all_statuses(tasks_dir: Path) -> dict[str, str]:
    """Get a {dir_name: status} mapping for all active tasks.

    Useful for computing children progress without loading full TaskInfo.

    Args:
        tasks_dir: Path to the tasks directory.

    Returns:
        Dict mapping directory names to status strings.
    """
    return {t.dir_name: t.status for t in iter_active_tasks(tasks_dir)}


def get_archived_task_names(tasks_dir: Path) -> set[str]:
    """Return directory names of archived tasks under ``tasks_dir/archive/<month>/``."""
    archive_dir = tasks_dir / "archive"
    if not archive_dir.is_dir():
        return set()
    names: set[str] = set()
    try:
        for month_dir in archive_dir.iterdir():
            if not month_dir.is_dir():
                continue
            for task_dir in month_dir.iterdir():
                if task_dir.is_dir():
                    names.add(task_dir.name)
    except OSError:
        return names
    return names


def display_task_status(
    task: TaskInfo,
    all_statuses: dict[str, str],
    archived_names: set[str] | frozenset[str] | None = None,
) -> str:
    """Return the display status label for a task.

    A parent task's stored status stays ``planning`` until someone runs
    ``task.py start`` on the parent directly, even while its children are
    actively being worked (#399 item 3). Show ``active`` instead when at least
    one active child is past ``planning`` or has been archived (when
    ``archived_names`` is provided); the stored task.json status is untouched.
    """
    if task.status == "planning" and task.children:
        child_in_flight = any(
            (c in all_statuses and all_statuses[c] != "planning")
            or (archived_names is not None and c in archived_names)
            for c in task.children
        )
        if child_in_flight:
            return "active"
    return task.status


TERMINAL_TASK_STATUSES: frozenset[str] = frozenset({"completed", "done"})


def is_terminal_task_status(status: str | None) -> bool:
    """Return True when ``status`` represents a completed/done terminal state."""
    return (status or "").strip().lower() in TERMINAL_TASK_STATUSES


def can_start_task_status(
    status: str | None,
    *,
    archived: bool = False,
) -> bool:
    """Return True when a task in ``status`` may be started."""
    if archived or is_terminal_task_status(status):
        return False
    return (status or "").strip().lower() != "archived"


def children_progress(
    children: tuple[str, ...] | list[str],
    all_statuses: dict[str, str],
    archived_names: set[str] | frozenset[str] | None = None,
) -> str:
    """Format children progress string like " [2/3 done]".

    Args:
        children: List of child directory names.
        all_statuses: Status map from get_all_statuses().
        archived_names: Directory names of archived tasks from
            get_archived_task_names(). Missing/typoed child refs that are in
            neither ``all_statuses`` nor ``archived_names`` count as incomplete.

    Returns:
        Formatted string, or "" if no children.
    """
    if not children:
        return ""
    done = sum(
        1
        for c in children
        if (archived_names is not None and c in archived_names)
        or is_terminal_task_status(all_statuses.get(c))
    )
    return f" [{done}/{len(children)} done]"
