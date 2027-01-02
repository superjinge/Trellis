"""
Task data access layer.

Single source of truth for loading and iterating task directories.
Replaces scattered task.json parsing across 9+ files.

Provides:
    TaskDirectorySnapshot        — Single-pass in-memory tasks dir snapshot
    build_task_snapshot          — Scan active tasks once via os.scandir
    load_task                    — Load a single task by directory path
    iter_active_tasks            — Iterate all non-archived tasks (sorted)
    get_all_statuses             — Get {dir_name: status} map for children progress
    get_archived_task_names      — Return archived task directory names
    find_archived_task_by_dir_name — Find first archived dir with exact name
    find_task_dirs_by_dir_name   — Find active + archived dirs with exact name
"""

from __future__ import annotations

import os
import sys
from collections.abc import Iterator
from pathlib import Path

from .io import (
    JSON_READ_MISSING,
    JSON_READ_UNREADABLE,
    describe_json_read_failure,
    read_json_checked,
)
from .paths import DIR_ARCHIVE, FILE_TASK_JSON
from .types import TaskInfo


def _read_task_json(
    task_json: Path,
    dir_name: str,
    *,
    quiet: bool = False,
) -> tuple[dict | None, bool]:
    """Read ``task.json`` once and distinguish missing vs unreadable files.

    Returns ``(data, is_unreadable_file)``:
    - missing file / non-file (e.g. broken symlink or dir named ``task.json``)
      returns ``(None, False)`` silently.
    - existing regular file that cannot be loaded returns ``(None, True)``
      and warns on stderr unless ``quiet=True``.
    """
    data, reason = read_json_checked(task_json)
    if data is None:
        if reason == JSON_READ_MISSING:
            return None, False
        if reason == JSON_READ_UNREADABLE and not task_json.is_file():
            return None, False
        if not quiet:
            problem, hint = describe_json_read_failure(task_json, reason)
            print(f"[WARN] Skipping task '{dir_name}': {problem}", file=sys.stderr)
            print(f"       {hint}", file=sys.stderr)
        return None, True
    return data, False


def _build_task_info(dir_name: str, task_dir: Path, data: dict) -> TaskInfo:
    """Construct a ``TaskInfo`` from parsed ``task.json`` data."""
    raw_children = data.get("children")
    children = tuple(raw_children) if isinstance(raw_children, list) else ()
    return TaskInfo(
        dir_name=dir_name,
        directory=task_dir,
        title=data.get("title") or data.get("name") or "unknown",
        status=data.get("status", "unknown"),
        assignee=data.get("assignee", ""),
        priority=data.get("priority", "P2"),
        children=children,
        parent=data.get("parent"),
        package=data.get("package"),
        raw=data,
    )


def _iter_archive_month_paths(tasks_dir: Path) -> list[str]:
    """Return sorted directory paths for month buckets under ``tasks_dir/archive``."""
    archive_dir = os.path.join(os.fspath(tasks_dir), DIR_ARCHIVE)
    try:
        with os.scandir(archive_dir) as it:
            months = [
                (entry.name, entry.path)
                for entry in it
                if entry.is_dir(follow_symlinks=True)
            ]
    except OSError:
        return []
    months.sort(key=lambda item: item[0])
    return [path for _, path in months]


def find_archived_task_by_dir_name(tasks_dir: Path, dir_name: str) -> Path | None:
    """Find the first archived task directory with the exact active-task dir name."""
    for month_path in _iter_archive_month_paths(tasks_dir):
        candidate = os.path.join(month_path, dir_name)
        if os.path.isdir(candidate):
            return Path(candidate)
    return None


def find_task_dirs_by_dir_name(tasks_dir: Path, dir_name: str) -> list[Path]:
    """Find active and archived task directories with an exact name."""
    matches: list[Path] = []
    active_dir = tasks_dir / dir_name
    if active_dir.is_dir():
        matches.append(active_dir)
    for month_path in _iter_archive_month_paths(tasks_dir):
        candidate = os.path.join(month_path, dir_name)
        if os.path.isdir(candidate):
            matches.append(Path(candidate))
    return matches


def _scan_archive_index(tasks_dir: Path) -> tuple[frozenset[str], dict[str, str]]:
    """Scan ``archive/<month>/<task>`` once using ``os.scandir``.

    Stores string paths only so unqueried archive entries never allocate ``Path``
    objects. Keeps the earliest sorted month path per task name.
    """
    names: set[str] = set()
    by_name: dict[str, str] = {}
    for month_path in _iter_archive_month_paths(tasks_dir):
        try:
            with os.scandir(month_path) as it:
                for entry in it:
                    if not entry.is_dir(follow_symlinks=True):
                        continue
                    name = entry.name
                    names.add(name)
                    if name not in by_name:
                        by_name[name] = entry.path
        except OSError:
            continue
    return frozenset(names), by_name


class TaskDirectorySnapshot:
    """In-memory, single-invocation snapshot of a tasks directory.

    Scans active task directories once via ``os.scandir`` (avoiding redundant
    ``stat`` syscalls and ``Path`` allocations) and parses each ``task.json``
    at most once. Archive month buckets are scanned lazily only when
    ``archived_names`` is accessed (or when progress/status checks encounter a
    child ref absent from the active set).

    Not persisted to disk — construct a fresh snapshot per command invocation.
    """

    __slots__ = (
        "tasks_dir",
        "active_dirs",
        "active_tasks",
        "active_statuses",
        "children_by_parent",
        "unreadable_task_jsons",
        "_archived_names",
        "_archived_by_name",
    )

    def __init__(
        self,
        tasks_dir: Path,
        active_dirs: dict[str, Path],
        active_tasks: dict[str, TaskInfo],
        active_statuses: dict[str, str],
        children_by_parent: dict[str, tuple[str, ...]],
        unreadable_task_jsons: tuple[Path, ...],
    ) -> None:
        self.tasks_dir = tasks_dir
        self.active_dirs = active_dirs
        self.active_tasks = active_tasks
        self.active_statuses = active_statuses
        self.children_by_parent = children_by_parent
        self.unreadable_task_jsons = unreadable_task_jsons
        self._archived_names: frozenset[str] | None = None
        self._archived_by_name: dict[str, str] | None = None

    def _ensure_archive_loaded(self) -> tuple[frozenset[str], dict[str, str]]:
        if self._archived_names is None or self._archived_by_name is None:
            self._archived_names, self._archived_by_name = _scan_archive_index(
                self.tasks_dir
            )
        return self._archived_names, self._archived_by_name

    @property
    def archived_names(self) -> frozenset[str]:
        """Lazily scan and return all archived task directory names."""
        names, _ = self._ensure_archive_loaded()
        return names

    def find_archived(self, dir_name: str) -> Path | None:
        """Find first archived directory matching ``dir_name``.

        Uses the cached in-memory map if the archive has already been scanned;
        otherwise probes only the month bucket directories (``O(months)``).
        """
        if self._archived_by_name is not None:
            raw_path = self._archived_by_name.get(dir_name)
            return Path(raw_path) if raw_path is not None else None
        return find_archived_task_by_dir_name(self.tasks_dir, dir_name)

    def display_status(self, task: TaskInfo) -> str:
        """Return display status for ``task``, loading archive only if needed."""
        archived: frozenset[str] | None = self._archived_names
        if archived is None and task.status == "planning" and task.children:
            has_unresolved = any(
                c not in self.active_statuses for c in task.children
            )
            has_active_in_flight = any(
                c in self.active_statuses and self.active_statuses[c] != "planning"
                for c in task.children
            )
            if has_unresolved and not has_active_in_flight:
                archived = self.archived_names
        return display_task_status(
            task, self.active_statuses, archived_names=archived
        )

    def children_progress(self, children: tuple[str, ...] | list[str]) -> str:
        """Format children progress, loading archive only when a child is not active."""
        if not children:
            return ""
        archived: frozenset[str] | None = self._archived_names
        if archived is None and any(c not in self.active_statuses for c in children):
            archived = self.archived_names
        return children_progress(
            children, self.active_statuses, archived_names=archived
        )


def build_task_snapshot(
    tasks_dir: Path,
    *,
    quiet: bool = False,
) -> TaskDirectorySnapshot:
    """Scan active tasks under ``tasks_dir`` once via ``os.scandir``.

    Each active ``task.json`` is opened and parsed at most once. Archive month
    buckets are left un-scanned until lazily requested on the snapshot.
    """
    active_dirs: dict[str, Path] = {}
    active_tasks: dict[str, TaskInfo] = {}
    active_statuses: dict[str, str] = {}
    parent_buckets: dict[str, list[str]] = {}
    unreadable: list[Path] = []

    try:
        with os.scandir(tasks_dir) as it:
            entries = [
                (entry.name, entry.path)
                for entry in it
                if entry.name != DIR_ARCHIVE and entry.is_dir(follow_symlinks=True)
            ]
    except (FileNotFoundError, NotADirectoryError):
        return TaskDirectorySnapshot(
            tasks_dir=tasks_dir,
            active_dirs=active_dirs,
            active_tasks=active_tasks,
            active_statuses=active_statuses,
            children_by_parent={},
            unreadable_task_jsons=(),
        )

    entries.sort(key=lambda item: item[0])

    for dir_name, dir_path_str in entries:
        task_dir = Path(dir_path_str)
        active_dirs[dir_name] = task_dir
        task_json = task_dir / FILE_TASK_JSON
        data, is_unreadable = _read_task_json(task_json, dir_name, quiet=quiet)
        if data is None:
            if is_unreadable:
                unreadable.append(task_json)
            continue
        info = _build_task_info(dir_name, task_dir, data)
        active_tasks[dir_name] = info
        active_statuses[dir_name] = info.status
        if isinstance(info.parent, str) and info.parent:
            parent_buckets.setdefault(info.parent, []).append(dir_name)

    children_by_parent = {
        parent: tuple(children) for parent, children in parent_buckets.items()
    }
    return TaskDirectorySnapshot(
        tasks_dir=tasks_dir,
        active_dirs=active_dirs,
        active_tasks=active_tasks,
        active_statuses=active_statuses,
        children_by_parent=children_by_parent,
        unreadable_task_jsons=tuple(unreadable),
    )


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
    data, _ = _read_task_json(task_json, task_dir.name, quiet=False)
    if data is None:
        return None
    return _build_task_info(task_dir.name, task_dir, data)


def iter_active_tasks(tasks_dir: Path) -> Iterator[TaskInfo]:
    """Iterate all active (non-archived) tasks, sorted by directory name.

    Skips the "archive" directory and directories without valid task.json.

    Args:
        tasks_dir: Path to the tasks directory.

    Yields:
        TaskInfo for each valid task.
    """
    yield from build_task_snapshot(tasks_dir).active_tasks.values()


def get_all_statuses(tasks_dir: Path) -> dict[str, str]:
    """Get a {dir_name: status} mapping for all active tasks.

    Useful for computing children progress without loading full TaskInfo.

    Args:
        tasks_dir: Path to the tasks directory.

    Returns:
        Dict mapping directory names to status strings.
    """
    return build_task_snapshot(tasks_dir).active_statuses


def get_archived_task_names(tasks_dir: Path) -> set[str]:
    """Return directory names of archived tasks under ``tasks_dir/archive/<month>/``."""
    names: set[str] = set()
    for month_path in _iter_archive_month_paths(tasks_dir):
        try:
            with os.scandir(month_path) as it:
                for entry in it:
                    if entry.is_dir(follow_symlinks=True):
                        names.add(entry.name)
        except OSError:
            continue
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
