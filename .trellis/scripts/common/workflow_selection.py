#!/usr/bin/env python3
"""
Per-task workflow selection.

Resolves which workflow markdown file consumers should read. A task may pin
a workflow variant by storing `"workflow": "<id>"` in its task.json; the
variant body lives at `.trellis/workflows/<id>.md` (user-managed library).

Resolution precedence (single source of truth for all consumers), highest
to lowest — each layer resolves an id to `.trellis/workflows/<id>.md` and
falls through when unset, invalid, or pointing at a missing file:
    1. Per-task pin  - active task's task.json `workflow` (session-bound,
       explicit; a bad id or missing file warns once on stderr, then falls
       through rather than aborting).
    2. Personal      - `.developer` `workflow=<id>` (gitignored, per-developer;
       outranks the team default). Silent on miss.
    3. Team default  - config.yaml `default_workflow` (git-tracked, shared).
       Silent on miss.
    4. Global        - `.trellis/workflow.md`.
With neither a per-task pin nor the personal/team keys set, this is identical
to reading the global `.trellis/workflow.md`. Never raises.

Provides:
    workflow_md_for_task - Full precedence for an already-resolved task dir
    resolve_workflow_md  - Session-aware wrapper via the active task resolver
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from .paths import DIR_WORKFLOW, FILE_TASK_JSON
from .workflow_syntax import (
    DIR_WORKFLOWS,
    WORKFLOW_ID_RE,
    WorkflowCapabilities,
    parse_workflow_capabilities,
)


def _global_workflow_md(repo_root: Path) -> Path:
    return repo_root / DIR_WORKFLOW / "workflow.md"


def _library_variant(repo_root: Path, workflow_id: str | None) -> Path | None:
    """Map a workflow id to its library file if valid and present, else None.

    Shared by every layer (per-task pin, personal, team). An id with path
    separators/dots/blanks, or one whose `.trellis/workflows/<id>.md` file does
    not exist, returns None so the caller falls through. Never raises.
    """
    if not isinstance(workflow_id, str) or not workflow_id:
        return None
    if not WORKFLOW_ID_RE.match(workflow_id):
        return None
    variant = repo_root / DIR_WORKFLOW / DIR_WORKFLOWS / f"{workflow_id}.md"
    return variant if variant.is_file() else None


def _developer_workflow_id(repo_root: Path) -> str | None:
    """Personal override id from the gitignored .developer file (fail-open)."""
    try:
        from .paths import get_developer_workflow

        return get_developer_workflow(repo_root)
    except Exception:
        return None


def _config_default_id(repo_root: Path) -> str | None:
    """Team-shared default id from config.yaml `default_workflow` (fail-open)."""
    try:
        from .config import get_default_workflow

        return get_default_workflow(repo_root)
    except Exception:
        return None


def _diagnose_layer_id(
    repo_root: Path,
    source_label: str,
    workflow_id: str | None,
) -> tuple[Path | None, str | None]:
    """Resolve one workflow layer id to a variant path or a diagnostic warning."""
    if not isinstance(workflow_id, str) or not workflow_id:
        return None, None
    if not WORKFLOW_ID_RE.match(workflow_id):
        return (
            None,
            f"{source_label} has invalid workflow id {workflow_id!r} "
            "(allowed: [A-Za-z0-9_-]+); falling back to next workflow layer",
        )
    variant = _library_variant(repo_root, workflow_id)
    if variant is not None:
        return variant, None
    return (
        None,
        f"{source_label} selects workflow '{workflow_id}' but "
        f"{DIR_WORKFLOW}/{DIR_WORKFLOWS}/{workflow_id}.md is missing; "
        "falling back to next workflow layer",
    )


def _read_task_workflow_id(task_dir: Path | None) -> str | None:
    if task_dir is None:
        return None
    try:
        raw = json.loads((task_dir / FILE_TASK_JSON).read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return None
        workflow_id = raw.get("workflow")
        if isinstance(workflow_id, str) and workflow_id:
            return workflow_id
    except Exception:
        return None
    return None


def get_workflow_selection_warning(
    repo_root: Path,
    task_dir: Path | None = None,
    *,
    input_data: dict | None = None,
    platform: str | None = None,
) -> str | None:
    """Return a loud diagnostic if any explicitly configured workflow layer is broken.

    Checks per-task pin, `.developer` (`workflow=`), and `config.yaml`
    (`default_workflow`). Reports every broken explicit configuration rather
    than masking a broken default behind a valid higher-precedence override.
    Returns ``None`` when no configured layer is broken.
    """
    resolved_task_dir = task_dir
    if resolved_task_dir is None:
        try:
            from .active_task import resolve_active_task, resolve_task_ref

            active = resolve_active_task(repo_root, input_data, platform)
            if active.task_path:
                resolved_task_dir = resolve_task_ref(active.task_path, repo_root)
        except Exception:
            resolved_task_dir = None

    warnings: list[str] = []

    if resolved_task_dir is not None:
        task_wf_id = _read_task_workflow_id(resolved_task_dir)
        _, warn = _diagnose_layer_id(
            repo_root, f"task '{resolved_task_dir.name}'", task_wf_id
        )
        if warn:
            warnings.append(warn)

    for source_label, get_id in (
        (f"{DIR_WORKFLOW}/.developer (workflow=)", _developer_workflow_id),
        (f"{DIR_WORKFLOW}/config.yaml (default_workflow)", _config_default_id),
    ):
        _, warn = _diagnose_layer_id(repo_root, source_label, get_id(repo_root))
        if warn:
            warnings.append(warn)

    return "; ".join(warnings) if warnings else None


def _default_workflow_md(repo_root: Path) -> Path:
    """Resolve the non-per-task default: personal -> team -> global.

    Personal (`.developer` `workflow=`) outranks the team-shared
    (config.yaml `default_workflow`) layer; both fall through to the global
    `.trellis/workflow.md` when unset, invalid, or naming a missing file.
    Broken explicit values emit a stderr warning instead of failing silently.
    """
    for source_label, get_id in (
        (f"{DIR_WORKFLOW}/.developer (workflow=)", _developer_workflow_id),
        (f"{DIR_WORKFLOW}/config.yaml (default_workflow)", _config_default_id),
    ):
        variant, warn = _diagnose_layer_id(repo_root, source_label, get_id(repo_root))
        if variant is not None:
            return variant
        if warn:
            print(f"Warning: {warn}", file=sys.stderr)
    return _global_workflow_md(repo_root)


def _task_pin_variant(repo_root: Path, task_dir: Path | None) -> Path | None:
    """Return the per-task pinned variant path, or None to fall through.

    Emits a stderr warning on an invalid id or a missing variant file (an
    explicit per-task choice that cannot be honored), then returns None so
    resolution continues with the personal/team defaults. Never raises.
    """
    if task_dir is None:
        return None
    try:
        workflow_id = _read_task_workflow_id(task_dir)
        variant, warn = _diagnose_layer_id(
            repo_root, f"task '{task_dir.name}'", workflow_id
        )
        if variant is not None:
            return variant
        if warn:
            print(f"Warning: {warn}", file=sys.stderr)
        return None
    except Exception:
        return None


def resolve_workflow_selection_detail(
    repo_root: Path,
    task_dir: Path | None = None,
) -> tuple[str, str, Path]:
    """Return ``(workflow_id, source, workflow_path)`` using the full precedence rule."""
    if task_dir is not None:
        task_wf_id = _read_task_workflow_id(task_dir)
        pin = _task_pin_variant(repo_root, task_dir)
        if pin is not None and task_wf_id:
            return task_wf_id, f"task ({task_dir.name})", pin

    dev_id = _developer_workflow_id(repo_root)
    dev_variant, dev_warn = _diagnose_layer_id(
        repo_root, f"{DIR_WORKFLOW}/.developer (workflow=)", dev_id
    )
    if dev_variant is not None and dev_id:
        return dev_id, f"developer ({DIR_WORKFLOW}/.developer)", dev_variant
    if dev_warn:
        print(f"Warning: {dev_warn}", file=sys.stderr)

    cfg_id = _config_default_id(repo_root)
    cfg_variant, cfg_warn = _diagnose_layer_id(
        repo_root, f"{DIR_WORKFLOW}/config.yaml (default_workflow)", cfg_id
    )
    if cfg_variant is not None and cfg_id:
        return cfg_id, f"config ({DIR_WORKFLOW}/config.yaml)", cfg_variant
    if cfg_warn:
        print(f"Warning: {cfg_warn}", file=sys.stderr)

    return "native", f"default ({DIR_WORKFLOW}/workflow.md)", _global_workflow_md(repo_root)


def workflow_md_for_task(repo_root: Path, task_dir: Path | None) -> Path:
    """Return the workflow.md path for an already-resolved task dir (or None).

    Applies the full precedence documented in the module docstring:
    per-task pin -> personal (.developer) -> team (config.yaml) -> global.
    Never raises; any failure falls through toward the global workflow path.
    """
    pin = _task_pin_variant(repo_root, task_dir)
    if pin is not None:
        return pin
    return _default_workflow_md(repo_root)


def workflow_relative_path(
    repo_root: Path,
    workflow_path: Path,
    fallback: str | None = None,
) -> str:
    """Format a resolved workflow path relative to ``repo_root`` (POSIX style).

    Handles symlinked workspaces and macOS ``/var`` vs ``/private/var`` paths
    by checking direct, ``repo_root.resolve()``, and both-resolved relative
    paths before falling back.
    """
    candidates = (
        (workflow_path, repo_root),
        (workflow_path, repo_root.resolve()),
        (workflow_path.resolve(), repo_root.resolve()),
    )
    for target, base in candidates:
        try:
            return target.relative_to(base).as_posix()
        except ValueError:
            continue
    return fallback if fallback is not None else str(workflow_path)


def resolve_workflow_by_id(repo_root: Path, workflow_id: str) -> Path | None:
    """Resolve an explicit workflow id to its markdown path, or None if invalid/missing."""
    if not isinstance(workflow_id, str) or not workflow_id:
        return None
    if workflow_id == "native":
        global_wf = _global_workflow_md(repo_root)
        return global_wf if global_wf.is_file() else None
    if not WORKFLOW_ID_RE.match(workflow_id):
        return None
    return _library_variant(repo_root, workflow_id)


def get_active_workflow_capabilities(
    repo_root: Path,
    task_dir: Path | None = None,
) -> WorkflowCapabilities:
    """Parse frontmatter capabilities of the resolved active workflow.

    Defaults to all-True ``WorkflowCapabilities()`` when the workflow file is
    missing or unreadable. Never raises.
    """
    try:
        wf_path = (
            workflow_md_for_task(repo_root, task_dir)
            if task_dir is not None
            else resolve_workflow_md(repo_root)
        )
        if not wf_path.is_file():
            return WorkflowCapabilities()
        return parse_workflow_capabilities(wf_path.read_text(encoding="utf-8"))
    except Exception:
        return WorkflowCapabilities()


def resolve_workflow_md(
    repo_root: Path,
    input_data: dict | None = None,
    platform: str | None = None,
) -> Path:
    """Resolve the session-aware active task, then apply the resolution rule.

    ``input_data`` is the raw hook payload (session/conversation identity);
    CLI callers may omit it — the active-task resolver then falls back to
    environment context. Never raises; any failure resolves to the global
    `.trellis/workflow.md`.
    """
    try:
        from .active_task import resolve_active_task, resolve_task_ref

        active = resolve_active_task(repo_root, input_data, platform)
        task_dir: Path | None = None
        if active.task_path:
            task_dir = resolve_task_ref(active.task_path, repo_root)
        return workflow_md_for_task(repo_root, task_dir)
    except Exception:
        return _global_workflow_md(repo_root)
