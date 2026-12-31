#!/usr/bin/env python3
"""Unified read-only context containment seam for Trellis manifests and hooks.

Single source of truth for deciding which filesystem roots may be read when
curating (`task.py add-context`), validating (`task.py validate`), or injecting
(`inject-subagent-context.py`) JSONL context entries.

Allowed read-only roots:
    (a) Project roots: `trellis_root`, `trellis_root/.trellis` realpath
        (plus `.trellis/tasks` and `.trellis/workspace` symlinks), `code_root`,
        and any verified extra roots (e.g. a task's linked worktree).
    (b) Configured roots from `.trellis/config.yaml`:
        `channel.trusted_context_dirs` and
        `context_injection.trusted_context_dirs` (with `~/` expansion).
    (c) Standard global Agent skill roots (including `com.ai-toolbox/skills`,
        the common symlink target for AI Toolbox managed skills).

Targets are always checked via `os.path.realpath` containment so `..`
traversal and symlinks escaping allowed roots are rejected uniformly.
"""

from __future__ import annotations

import os
from collections.abc import Iterable
from pathlib import Path

from .paths import DIR_WORKFLOW
from .trellis_config import read_trellis_config

# Standard global Agent skill roots relative to the user's home directory.
STANDARD_GLOBAL_SKILL_REL_PATHS: tuple[tuple[str, ...], ...] = (
    (".gemini", "config", "skills"),
    (".gemini", "antigravity", "skills"),
    (".claude", "skills"),
    (".cursor", "skills"),
    (".agents", "skills"),
    (".codex", "skills"),
    (".pi", "agent", "skills"),
    (".config", "opencode", "skills"),
    ("Library", "Application Support", "com.ai-toolbox", "skills"),
    (".config", "com.ai-toolbox", "skills"),
    (".local", "share", "com.ai-toolbox", "skills"),
)

_AUTO_TRUST_TRELLIS_ENTRIES: tuple[str, ...] = ("tasks", "workspace")

PROJECT_SKILL_REL_DIRS: tuple[tuple[str, ...], ...] = (
    (".agents", "skills"),
    (".claude", "skills"),
    (".cursor", "skills"),
    (".opencode", "skills"),
    (".codex", "skills"),
    (".gemini", "skills"),
    (".agent", "skills"),
)


def expand_user_path(raw_path: str) -> str:
    """Expand a leading `~` / `~/` / `~\\` using the active user home directory."""
    if raw_path == "~" or raw_path.startswith("~/") or raw_path.startswith("~\\"):
        return os.path.expanduser(raw_path)
    return raw_path


def get_standard_skill_roots(
    *,
    home: Path | None = None,
    appdata: str | None = None,
) -> list[Path]:
    """Return standard global Agent skill root directories."""
    base_home = home if home is not None else Path(os.path.expanduser("~"))
    roots = [base_home.joinpath(*parts) for parts in STANDARD_GLOBAL_SKILL_REL_PATHS]

    effective_appdata = appdata if appdata is not None else os.environ.get("APPDATA")
    if isinstance(effective_appdata, str) and effective_appdata.strip():
        roots.append(Path(effective_appdata.strip()) / "com.ai-toolbox" / "skills")

    return roots


def get_configured_trusted_context_dirs(trellis_root: Path) -> list[str]:
    """Read `channel.trusted_context_dirs` and `context_injection.trusted_context_dirs`."""
    config = read_trellis_config(trellis_root)
    if not isinstance(config, dict):
        return []

    dirs: list[str] = []
    for section_name in ("channel", "context_injection"):
        section = config.get(section_name)
        if not isinstance(section, dict):
            continue
        raw_list = section.get("trusted_context_dirs")
        if not isinstance(raw_list, list):
            continue
        for item in raw_list:
            if isinstance(item, str) and item.strip():
                dirs.append(item.strip())
    return dirs


def _append_real(roots: list[str], seen: set[str], candidate: str | Path) -> None:
    try:
        real = os.path.realpath(str(candidate))
    except OSError:
        return
    if real and real not in seen:
        seen.add(real)
        roots.append(real)


def resolve_allowed_context_roots(
    trellis_root: Path,
    code_root: Path | None = None,
    *,
    extra_roots: Iterable[Path] = (),
    include_global_skills: bool = True,
    home: Path | None = None,
    appdata: str | None = None,
) -> tuple[str, ...]:
    """Build the deduplicated tuple of allowed realpath roots for read-only context."""
    roots: list[str] = []
    seen: set[str] = set()

    # (a) Project & Trellis roots
    _append_real(roots, seen, trellis_root)
    trellis_dir = trellis_root / DIR_WORKFLOW
    _append_real(roots, seen, trellis_dir)
    for entry_name in _AUTO_TRUST_TRELLIS_ENTRIES:
        entry_path = trellis_dir / entry_name
        try:
            if entry_path.is_symlink():
                _append_real(roots, seen, entry_path)
        except OSError:
            pass

    if code_root is not None:
        _append_real(roots, seen, code_root)
    for extra in extra_roots:
        _append_real(roots, seen, extra)

    # (b) Configured trusted context dirs
    for raw_entry in get_configured_trusted_context_dirs(trellis_root):
        expanded = expand_user_path(raw_entry)
        entry_path = Path(expanded)
        if not entry_path.is_absolute():
            entry_path = trellis_root / entry_path
        _append_real(roots, seen, entry_path)

    # (c) Standard global Agent skill roots (including com.ai-toolbox/skills)
    if include_global_skills:
        for skill_root in get_standard_skill_roots(home=home, appdata=appdata):
            _append_real(roots, seen, skill_root)

    return tuple(roots)


def is_real_path_contained(target_real: str, allowed_roots: Iterable[str]) -> bool:
    """Return True when `target_real` sits within at least one root in `allowed_roots`.

    `ValueError` on Windows cross-drive comparisons fails closed for that root.
    """
    for base_real in allowed_roots:
        try:
            if os.path.commonpath([base_real, target_real]) == base_real:
                return True
        except ValueError:
            continue
    return False


def resolve_context_path(
    raw_path: str,
    trellis_root: Path,
    code_root: Path | None = None,
    *,
    extra_roots: Iterable[Path] = (),
    allowed_roots: Iterable[str] | None = None,
) -> tuple[Path | None, str | None]:
    """Resolve `raw_path` and verify realpath containment against allowed roots.

    Returns ``(resolved_candidate_path, None)`` on success, or
    ``(None, error_message)`` when the target resolves outside allowed roots.
    """
    if "\x00" in raw_path:
        return (
            None,
            f"Disallowed context path {raw_path!r}: contains NUL byte",
        )

    effective_code_root = code_root if code_root is not None else trellis_root
    expanded = expand_user_path(raw_path)
    if "\x00" in expanded:
        return (
            None,
            f"Disallowed context path {raw_path!r}: contains NUL byte",
        )

    try:
        if os.path.isabs(expanded):
            candidate = Path(expanded)
        else:
            norm = expanded.replace("\\", "/")
            while norm.startswith("./"):
                norm = norm[2:]
            if norm == DIR_WORKFLOW or norm.startswith(f"{DIR_WORKFLOW}/"):
                candidate = trellis_root / expanded
            else:
                primary = effective_code_root / expanded
                if primary.exists():
                    candidate = primary
                else:
                    candidate = primary
                    for extra in extra_roots:
                        extra_cand = extra / expanded
                        if extra_cand.exists():
                            candidate = extra_cand
                            break
                    else:
                        if effective_code_root != trellis_root:
                            trellis_cand = trellis_root / expanded
                            if trellis_cand.exists():
                                candidate = trellis_cand

        roots = (
            tuple(allowed_roots)
            if allowed_roots is not None
            else resolve_allowed_context_roots(
                trellis_root,
                effective_code_root,
                extra_roots=extra_roots,
            )
        )
        target_real = os.path.realpath(str(candidate))
    except (OSError, ValueError) as exc:
        return None, f"Could not resolve context path '{raw_path}': {exc}"

    if not is_real_path_contained(target_real, roots):
        return (
            None,
            f"Disallowed context path '{raw_path}': resolves outside allowed context roots "
            "(project root, .trellis, trusted_context_dirs, or standard global skill roots)",
        )

    return candidate, None


def discover_skill_file(
    skill_name: str,
    trellis_root: Path | None = None,
    code_root: Path | None = None,
    *,
    extra_roots: Iterable[Path] = (),
    allowed_roots: Iterable[str] | None = None,
    home: Path | None = None,
    appdata: str | None = None,
) -> Path | None:
    """Discover `<skill_name>/SKILL.md` across project, trusted, and global skill roots.

    Returns the logical candidate Path if it exists as a regular file and its
    realpath is contained within allowed roots, otherwise ``None``.
    """
    if (
        not skill_name
        or "\x00" in skill_name
        or "/" in skill_name
        or "\\" in skill_name
        or skill_name in (".", "..")
    ):
        return None

    if allowed_roots is not None:
        roots = tuple(allowed_roots)
    elif trellis_root is not None:
        roots = resolve_allowed_context_roots(
            trellis_root,
            code_root,
            extra_roots=extra_roots,
            include_global_skills=True,
            home=home,
            appdata=appdata,
        )
    else:
        root_list: list[str] = []
        seen: set[str] = set()
        if code_root is not None:
            _append_real(root_list, seen, code_root)
        for extra in extra_roots:
            _append_real(root_list, seen, extra)
        for skill_root in get_standard_skill_roots(home=home, appdata=appdata):
            _append_real(root_list, seen, skill_root)
        roots = tuple(root_list)

    candidates: list[Path] = []
    project_bases: list[Path] = []
    if code_root is not None:
        project_bases.append(code_root)
    if trellis_root is not None:
        try:
            if code_root is None or os.path.realpath(str(code_root)) != os.path.realpath(
                str(trellis_root)
            ):
                project_bases.append(trellis_root)
        except OSError:
            if trellis_root not in project_bases:
                project_bases.append(trellis_root)

    for base in project_bases:
        for parts in PROJECT_SKILL_REL_DIRS:
            candidates.append(base.joinpath(*parts) / skill_name / "SKILL.md")

    if trellis_root is not None:
        for raw_entry in get_configured_trusted_context_dirs(trellis_root):
            expanded = expand_user_path(raw_entry)
            entry_path = Path(expanded)
            if not entry_path.is_absolute():
                entry_path = trellis_root / entry_path
            candidates.append(entry_path / skill_name / "SKILL.md")
            candidates.append(entry_path / "skills" / skill_name / "SKILL.md")

    for skill_root in get_standard_skill_roots(home=home, appdata=appdata):
        candidates.append(skill_root / skill_name / "SKILL.md")

    for candidate in candidates:
        try:
            if not os.path.isfile(str(candidate)):
                continue
            target_real = os.path.realpath(str(candidate))
        except (OSError, ValueError):
            continue
        if is_real_path_contained(target_real, roots):
            return candidate
    return None
