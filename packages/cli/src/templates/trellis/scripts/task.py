#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Task Management Script.

Usage:
    python3 task.py create "<title>" --description "<desc>" [--slug <name>] [--assignee <dev>] [--priority P0|P1|P2|P3] [--parent <dir>] [--package <pkg>] [--no-start] [--force]
    python3 task.py add-context <dir> <file> <path> [reason] # Add jsonl entry
    python3 task.py validate <dir>              # Validate jsonl files
    python3 task.py list-context <dir>          # List jsonl entries
    python3 task.py start <dir> [--switch]      # Start task; --switch replaces unfinished active task
    python3 task.py current [--source] [--json] # Show active task
    python3 task.py finish                      # Clear active task
    python3 task.py workflow <id>|--clear [--task <dir>]  # Set/clear per-task workflow selection
    python3 task.py set-branch <dir> <branch>   # Set git branch
    python3 task.py set-base-branch <dir> <branch>  # Set PR target branch
    python3 task.py set-worktree <dir> <path>   # Set linked worktree path (or --clear)
    python3 task.py set-scope <dir> <scope>     # Set scope for PR title
    python3 task.py set-meta <dir> <key> <value>  # Set a task metadata key
    python3 task.py rename <dir> <new-slug> [--dry-run]  # Rename task + references
    python3 task.py archive <task-dir> [--skip-branch-validation]  # Archive completed task
    python3 task.py list                        # List active tasks
    python3 task.py list-archive [month]        # List archived tasks
    python3 task.py add-subtask <parent-dir> <child-dir>     # Link child to parent
    python3 task.py remove-subtask <parent-dir> <child-dir>  # Unlink child from parent
    python3 task.py spec-check [--json] [--strict] [--drift] # Check .trellis/spec/ health & drift
    python3 task.py workflow-check [<id>|--all] [--file <p>] [--strict] [--json]  # Validate workflow contracts
"""

from __future__ import annotations

import sys

from common.log import Colors, colored

TYPE_CHECKING = False

if TYPE_CHECKING:
    import argparse
    import json
    from pathlib import Path

    from common.paths import (
        DEVELOPER_HINT,
        DIR_WORKFLOW,
        DIR_TASKS,
        FILE_TASK_JSON,
        get_repo_root,
        get_developer,
        get_tasks_dir,
        get_current_task,
        resolve_roots,
    )
    from common.active_task import (
        clear_active_task,
        resolve_active_task,
        resolve_context_key,
        set_active_task,
    )
    from common.git import current_branch_name, current_head_commit, main_worktree_root
    from common.io import (
        describe_json_read_failure,
        read_json_checked,
        write_json,
    )
    from common.task_utils import (
        active_task_conflict,
        is_within_tasks_dir,
        resolve_task_dir,
        run_task_hooks,
    )
    from common.tasks import (
        can_start_task_status,
        iter_active_tasks,
        children_progress,
        display_task_status,
        get_archived_task_names,
    )
    from common.workflow_check import (
        check_workflow_file,
        cmd_workflow_check,
        format_workflow_issues,
    )
    from common.workflow_selection import (
        DIR_WORKFLOWS,
        WORKFLOW_ID_RE,
        get_active_workflow_capabilities,
        resolve_workflow_selection_detail,
        workflow_md_for_task,
        workflow_relative_path,
    )
    from common.task_store import (
        cmd_create,
        cmd_rename,
        cmd_archive,
        cmd_set_branch,
        cmd_set_base_branch,
        cmd_set_worktree,
        cmd_set_scope,
        cmd_set_meta,
        cmd_add_subtask,
        cmd_remove_subtask,
        normalize_worktree_path,
    )
    from common.task_context import (
        cmd_add_context,
        cmd_validate,
        cmd_list_context,
        curated_entry_count,
    )
    from common.spec_check import cmd_spec_check

_LAZY_EXPORTS: dict[str, tuple[str, str]] = {
    # common.paths
    "DEVELOPER_HINT": ("common.paths", "DEVELOPER_HINT"),
    "DIR_WORKFLOW": ("common.paths", "DIR_WORKFLOW"),
    "DIR_TASKS": ("common.paths", "DIR_TASKS"),
    "FILE_TASK_JSON": ("common.paths", "FILE_TASK_JSON"),
    "get_repo_root": ("common.paths", "get_repo_root"),
    "get_developer": ("common.paths", "get_developer"),
    "get_tasks_dir": ("common.paths", "get_tasks_dir"),
    "get_current_task": ("common.paths", "get_current_task"),
    "resolve_roots": ("common.paths", "resolve_roots"),
    # common.active_task
    "clear_active_task": ("common.active_task", "clear_active_task"),
    "resolve_active_task": ("common.active_task", "resolve_active_task"),
    "resolve_context_key": ("common.active_task", "resolve_context_key"),
    "set_active_task": ("common.active_task", "set_active_task"),
    # common.git
    "current_branch_name": ("common.git", "current_branch_name"),
    "current_head_commit": ("common.git", "current_head_commit"),
    "main_worktree_root": ("common.git", "main_worktree_root"),
    # common.io
    "describe_json_read_failure": ("common.io", "describe_json_read_failure"),
    "read_json_checked": ("common.io", "read_json_checked"),
    "write_json": ("common.io", "write_json"),
    # common.task_utils
    "active_task_conflict": ("common.task_utils", "active_task_conflict"),
    "is_within_tasks_dir": ("common.task_utils", "is_within_tasks_dir"),
    "resolve_task_dir": ("common.task_utils", "resolve_task_dir"),
    "run_task_hooks": ("common.task_utils", "run_task_hooks"),
    # common.tasks
    "can_start_task_status": ("common.tasks", "can_start_task_status"),
    "iter_active_tasks": ("common.tasks", "iter_active_tasks"),
    "children_progress": ("common.tasks", "children_progress"),
    "display_task_status": ("common.tasks", "display_task_status"),
    "get_archived_task_names": ("common.tasks", "get_archived_task_names"),
    # common.workflow_check
    "check_workflow_file": ("common.workflow_check", "check_workflow_file"),
    "cmd_workflow_check": ("common.workflow_check", "cmd_workflow_check"),
    "format_workflow_issues": ("common.workflow_check", "format_workflow_issues"),
    # common.workflow_selection
    "DIR_WORKFLOWS": ("common.workflow_selection", "DIR_WORKFLOWS"),
    "WORKFLOW_ID_RE": ("common.workflow_selection", "WORKFLOW_ID_RE"),
    "get_active_workflow_capabilities": ("common.workflow_selection", "get_active_workflow_capabilities"),
    "resolve_workflow_selection_detail": ("common.workflow_selection", "resolve_workflow_selection_detail"),
    "workflow_md_for_task": ("common.workflow_selection", "workflow_md_for_task"),
    "workflow_relative_path": ("common.workflow_selection", "workflow_relative_path"),
    # common.task_store (also re-exports for external task_cli callers)
    "cmd_create": ("common.task_store", "cmd_create"),
    "cmd_rename": ("common.task_store", "cmd_rename"),
    "cmd_archive": ("common.task_store", "cmd_archive"),
    "cmd_set_branch": ("common.task_store", "cmd_set_branch"),
    "cmd_set_base_branch": ("common.task_store", "cmd_set_base_branch"),
    "cmd_set_worktree": ("common.task_store", "cmd_set_worktree"),
    "cmd_set_scope": ("common.task_store", "cmd_set_scope"),
    "cmd_set_meta": ("common.task_store", "cmd_set_meta"),
    "cmd_add_subtask": ("common.task_store", "cmd_add_subtask"),
    "cmd_remove_subtask": ("common.task_store", "cmd_remove_subtask"),
    "normalize_worktree_path": ("common.task_store", "normalize_worktree_path"),
    # common.task_context
    "cmd_add_context": ("common.task_context", "cmd_add_context"),
    "cmd_validate": ("common.task_context", "cmd_validate"),
    "cmd_list_context": ("common.task_context", "cmd_list_context"),
    "curated_entry_count": ("common.task_context", "curated_entry_count"),
    # common.spec_check
    "cmd_spec_check": ("common.spec_check", "cmd_spec_check"),
}


def _load_export(name: str) -> object:
    """Lazily import a re-exported symbol from its owning common submodule."""
    module_name, attr_name = _LAZY_EXPORTS[name]
    from importlib import import_module

    module = import_module(module_name)
    value = getattr(module, attr_name)
    globals()[name] = value
    return value


def __getattr__(name: str) -> object:
    if name in _LAZY_EXPORTS:
        return _load_export(name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def __dir__() -> list[str]:
    return sorted(set(globals().keys()) | set(_LAZY_EXPORTS.keys()))


# =============================================================================
# Command: start / finish
# =============================================================================

def _record_start_state(
    task_json_path: Path,
    repo_root: Path,
    label: str = "",
    *,
    code_root: Path | None = None,
) -> None:
    """Move a freshly started task to in_progress and record its branch.

    Both updates share one read/write: the status flip from planning, and the
    checked-out branch when `branch` is still empty. Recording at start is what
    keeps `branch` trustworthy at archive time — a task whose branch is only
    ever set by hand tends to reach archive with `branch: null`.

    Tolerant on purpose — a broken task.json does not fail `start`, because the
    session pointer is the point of the command. But the read overwrites the
    file it just read, so no failure may be silent: without a message the
    absent status line looks like the task simply was not in planning.
    """
    from pathlib import Path

    from common.git import current_branch_name, current_head_commit, main_worktree_root
    from common.io import describe_json_read_failure, read_json_checked, write_json
    from common.paths import DIR_WORKFLOW
    from common.task_store import normalize_worktree_path

    effective_code_root = code_root if code_root is not None else repo_root
    data, reason = read_json_checked(task_json_path)
    if data is None:
        problem, hint = describe_json_read_failure(task_json_path, reason)
        print(
            colored(f"Warning: {problem}; task.json not updated.", Colors.YELLOW),
            file=sys.stderr,
        )
        print(hint, file=sys.stderr)
        return

    applied: list[str] = []

    if data.get("status") == "planning":
        data["status"] = "in_progress"
        applied.append(f"✓ Status: planning → in_progress{label}")

    if not data.get("worktree_path") and main_worktree_root(effective_code_root) is not None:
        wt_resolved = str(effective_code_root.resolve())
        data["worktree_path"] = wt_resolved
        applied.append(f"✓ Worktree recorded: {wt_resolved}{label}")

    # Only fill empty fields: an explicit `set-branch` or an already-recorded
    # `start_commit` must survive a later `start` (re-starting a task after a
    # checkout is a normal thing to do). Resolve `effective_git_dir` once so a
    # linked-worktree task records the worktree's branch and HEAD commit rather
    # than the main checkout's.
    effective_git_dir = effective_code_root
    wt_raw = data.get("worktree_path")
    if isinstance(wt_raw, str) and wt_raw.strip():
        wt_dir = Path(normalize_worktree_path(wt_raw, effective_code_root))
        if wt_dir.is_dir():
            effective_git_dir = wt_dir

    base_branch_conflict: str | None = None
    if not data.get("branch"):
        branch = current_branch_name(effective_git_dir)
        if branch:
            data["branch"] = branch
            applied.append(f"✓ Branch recorded: {branch}{label}")
            if branch == data.get("base_branch"):
                base_branch_conflict = branch
        else:
            print(
                colored(
                    "Note: no checked-out branch (detached HEAD, or not a git "
                    "repository); task branch not recorded.",
                    Colors.YELLOW,
                ),
                file=sys.stderr,
            )

    if not data.get("start_commit"):
        head_sha = current_head_commit(effective_git_dir)
        if head_sha:
            data["start_commit"] = head_sha
            applied.append(f"✓ Start commit recorded: {head_sha[:10]}{label}")

    if not applied:
        return

    if not write_json(task_json_path, data):
        print(
            colored(
                f"Warning: Failed to write {task_json_path}; "
                "status and branch are unchanged.",
                Colors.YELLOW,
            ),
            file=sys.stderr,
        )
        return

    for line in applied:
        print(colored(line, Colors.GREEN))

    if base_branch_conflict:
        # Recorded anyway — the value is true, it just cannot describe a PR.
        # Archive refuses this shape, so say so now rather than at the gate.
        print(
            colored(
                f"Warning: '{base_branch_conflict}' is also this task's base_branch; "
                "a PR cannot target its own branch, and archive will refuse it.",
                Colors.YELLOW,
            ),
            file=sys.stderr,
        )
        print(
            f"Once you branch off, run: python3 {DIR_WORKFLOW}/scripts/task.py "
            "set-branch <task> <feature-branch>",
            file=sys.stderr,
        )


def cmd_start(args: argparse.Namespace) -> int:
    """Set active task."""
    from common.active_task import resolve_context_key, set_active_task
    from common.io import read_json_checked
    from common.paths import DIR_WORKFLOW, FILE_TASK_JSON, resolve_roots
    from common.task_utils import (
        active_task_conflict,
        is_within_tasks_dir,
        resolve_task_dir,
        run_task_hooks,
    )
    from common.tasks import can_start_task_status
    from common.workflow_selection import (
        DIR_WORKFLOWS,
        WORKFLOW_ID_RE,
        get_active_workflow_capabilities,
        workflow_md_for_task,
        workflow_relative_path,
    )

    roots = resolve_roots()
    repo_root = roots.trellis_root
    code_root = roots.code_root
    task_input = args.dir

    if not task_input:
        print(colored("Error: task directory or name required", Colors.RED))
        return 1

    # Resolve task directory (supports task name, relative path, or absolute path)
    full_path = resolve_task_dir(task_input, repo_root)

    if full_path is None:
        # resolve_task_dir already named the exact reason on stderr. A second,
        # generic line on stdout would split one diagnosis across two streams
        # and bury the specific message.
        return 1

    if not full_path.is_dir():
        print(colored(f"Error: Task not found: {task_input}", Colors.RED))
        print("Hint: Use task name (e.g., 'my-task') or full path (e.g., '.trellis/tasks/01-31-my-task')")
        return 1

    if not is_within_tasks_dir(full_path, repo_root):
        print(
            colored(
                f"Error: cannot start task '{task_input}': refusing to start an "
                f"archived or non-active task ({full_path}).",
                Colors.RED,
            ),
            file=sys.stderr,
        )
        return 1

    # Fail-closed workflow contract gate: refuse to start a task whose resolved
    # workflow file violates runtime parser contracts (W01-W06/W08).
    # 1. If task.json explicitly pins `workflow`, it MUST be a valid id whose
    #    `.trellis/workflows/<id>.md` exists and passes validation (never fall
    #    back silently to `.trellis/workflow.md`).
    # 2. Library variants (`.trellis/workflows/<id>.md`) are ALWAYS strictly gated.
    # 3. For the global `.trellis/workflow.md`, preserve compatibility ONLY for
    #    non-empty 1-2 line test fixtures in uninitialized repos (no `.trellis/.version`)
    #    that contain no Trellis workflow markers; never allow an emptied workflow.md.
    task_json_precheck = full_path / FILE_TASK_JSON
    explicit_task_wf: str | None = None
    if task_json_precheck.is_file():
        precheck_data, _ = read_json_checked(task_json_precheck)
        if isinstance(precheck_data, dict):
            raw_status = precheck_data.get("status")
            if not can_start_task_status(
                raw_status if isinstance(raw_status, str) else None,
                archived=False,
            ):
                print(
                    colored(
                        f"Error: cannot start task '{task_input}' because its status is "
                        f"'{raw_status}' (terminal).",
                        Colors.RED,
                    ),
                    file=sys.stderr,
                )
                return 1
            raw_wf_field = precheck_data.get("workflow")
            if raw_wf_field is not None and raw_wf_field != "":
                if not isinstance(raw_wf_field, str) or not WORKFLOW_ID_RE.match(raw_wf_field):
                    print(
                        colored(
                            f"Error: cannot start task because task.json has invalid workflow id {raw_wf_field!r} "
                            "(allowed: [A-Za-z0-9_-]+).",
                            Colors.RED,
                        ),
                        file=sys.stderr,
                    )
                    return 1
                explicit_task_wf = raw_wf_field
                pinned_path = repo_root / DIR_WORKFLOW / DIR_WORKFLOWS / f"{explicit_task_wf}.md"
                if not pinned_path.is_file():
                    print(
                        colored(
                            f"Error: cannot start task because pinned workflow '{explicit_task_wf}' "
                            f"({DIR_WORKFLOW}/{DIR_WORKFLOWS}/{explicit_task_wf}.md) does not exist.",
                            Colors.RED,
                        ),
                        file=sys.stderr,
                    )
                    return 1

    workflow_path = workflow_md_for_task(repo_root, full_path)
    if workflow_path.is_file():
        is_library_variant = workflow_path.parent.name == DIR_WORKFLOWS
        should_validate = is_library_variant or explicit_task_wf is not None
        if not should_validate:
            try:
                raw_wf = workflow_path.read_text(encoding="utf-8")
            except OSError:
                raw_wf = ""
            non_empty = [ln for ln in raw_wf.splitlines() if ln.strip()]
            has_trellis_marker = any(
                token in raw_wf
                for token in ("## ", "[workflow-state:", "[trellis-continuation]", "#### ")
            )
            has_version_marker = (repo_root / DIR_WORKFLOW / ".version").is_file()
            is_minimal_test_stub = (
                not has_version_marker
                and 1 <= len(non_empty) <= 2
                and not has_trellis_marker
            )
            should_validate = not is_minimal_test_stub
        if should_validate:
            from common.workflow_check import check_workflow_file, format_workflow_issues

            wf_report = check_workflow_file(workflow_path, repo_root=repo_root)
            if not wf_report["ok"]:
                wf_label = workflow_relative_path(repo_root, workflow_path)
                print(
                    colored(
                        f"Error: cannot start task because workflow '{wf_label}' failed contract validation.",
                        Colors.RED,
                    ),
                    file=sys.stderr,
                )
                print(format_workflow_issues(wf_report, wf_label), file=sys.stderr)
                print(
                    f"Fix the workflow and re-verify with: python3 ./{DIR_WORKFLOW}/scripts/task.py workflow-check",
                    file=sys.stderr,
                )
                return 1

    # Context-manifest gate (#573): a seeded-but-uncurated implement/check
    # manifest means every sub-agent dispatched for this task runs with zero
    # spec context, and nothing downstream surfaces that to the main session.
    # An absent manifest is not gated — create seeds the files only on
    # sub-agent-capable platforms, so absence means no sub-agent reads them.
    # Workflows declaring `require_context_manifests: false` in frontmatter
    # exempt this gate automatically (e.g. verify-only workflows).
    capabilities = get_active_workflow_capabilities(repo_root, full_path)
    from common.task_context import curated_entry_count

    if (
        not getattr(args, "allow_empty_context", False)
        and capabilities.require_context_manifests
    ):
        empty_manifests = [
            name
            for name in ("implement.jsonl", "check.jsonl")
            if curated_entry_count(full_path / name) == 0
        ]
        if empty_manifests:
            print(colored(
                f"Error: {' and '.join(empty_manifests)} "
                f"{'has' if len(empty_manifests) == 1 else 'have'} no curated entries",
                Colors.RED,
            ))
            print("Sub-agents (implement/check) would run with zero spec context.")
            print(f"  Curate:  python3 .trellis/scripts/task.py add-context {task_input} implement <path> \"<why>\"")
            print(f"  Verify:  python3 .trellis/scripts/task.py validate {task_input}")
            print("  Intentionally empty? Re-run start with --allow-empty-context")
            return 1

    # Convert to relative path for storage. repo_root is resolved because
    # full_path already is (resolve_task_dir only returns paths inside the
    # resolved root), so an unresolved repo_root would mismatch under a
    # symlink (e.g. /tmp on macOS) and reject a perfectly normal task.
    try:
        task_dir = full_path.relative_to(repo_root.resolve()).as_posix()
    except ValueError:
        # resolve_task_dir already refused everything outside the repo, so
        # this is unreachable in practice. Refuse rather than fall back to
        # str(full_path) — that fallback (a lexical relative_to() paired with
        # an absolute-path fallback) is exactly the pattern that let a `..`
        # ref escape into storage before this fix.
        print(colored(f"Error: Task not found: {task_input}", Colors.RED))
        print("Hint: Use task name (e.g., 'my-task') or full path (e.g., '.trellis/tasks/01-31-my-task')")
        return 1

    task_json_path = full_path / FILE_TASK_JSON

    previous_task = active_task_conflict(full_path, repo_root)
    if previous_task and not getattr(args, "switch", False):
        print(colored(
            f"Error: unfinished task is already active: {previous_task}",
            Colors.RED,
        ), file=sys.stderr)
        print(
            f"To switch explicitly, run: python3 {DIR_WORKFLOW}/scripts/task.py "
            f'start "{task_dir}" --switch',
            file=sys.stderr,
        )
        return 1

    if not resolve_context_key():
        # Degraded mode: no session identity available.
        # Hook didn't inject TRELLIS_CONTEXT_ID (common on Windows + Claude Code,
        # --continue resume path, fork distribution, hooks disabled, etc.). Skip
        # per-session pointer write; AI continues based on conversation context.
        print(colored(
            "ℹ Session identity not available; active-task pointer not persisted "
            "this session (degraded mode). AI continues based on conversation context.",
            Colors.YELLOW,
        ))
        print(colored(
            "Hint: run inside an AI IDE/session whose hooks expose session identity "
            "(do not invent a custom TRELLIS_CONTEXT_ID; it must match the hook's "
            "context key or per-turn breadcrumbs will not see this task).",
            Colors.YELLOW,
        ))

        # Still flip task.json status: planning → in_progress so downstream phases proceed.
        if task_json_path.is_file():
            _record_start_state(
                task_json_path, repo_root, " (degraded)", code_root=code_root
            )
            run_task_hooks("after_start", task_json_path, repo_root)
        return 0

    active = set_active_task(task_dir, repo_root, code_root=code_root)
    if active:
        if previous_task:
            print(colored(
                f"✓ Switched active task: {previous_task} → {task_dir}",
                Colors.GREEN,
            ))
        print(colored(f"✓ Current task set to: {task_dir}", Colors.GREEN))
        print(f"Source: {active.source}")

        if task_json_path.is_file():
            _record_start_state(task_json_path, repo_root, code_root=code_root)

        print()
        has_curated_entries = any(
            (curated_entry_count(full_path / name) or 0) > 0
            for name in ("implement.jsonl", "check.jsonl")
        )
        if not capabilities.require_context_manifests and not has_curated_entries:
            print(
                colored(
                    "Active workflow does not require JSONL context manifests; "
                    "task artifacts will be used directly.",
                    Colors.BLUE,
                )
            )
        elif getattr(args, "allow_empty_context", False) and not has_curated_entries:
            print(
                colored(
                    "Task started with --allow-empty-context (no curated JSONL context entries).",
                    Colors.BLUE,
                )
            )
        else:
            print(colored("The hook will now inject context from this task's jsonl files.", Colors.BLUE))

        run_task_hooks("after_start", task_json_path, repo_root)
        return 0
    else:
        print(colored("Error: Failed to set current task", Colors.RED))
        return 1


def cmd_finish(args: argparse.Namespace) -> int:
    """Clear active task."""
    from common.active_task import clear_active_task
    from common.paths import FILE_TASK_JSON, get_repo_root
    from common.task_utils import run_task_hooks

    repo_root = get_repo_root()
    active = clear_active_task(repo_root)
    current = active.task_path

    if not current:
        print(colored("No current task set", Colors.YELLOW))
        return 0

    # Resolve task.json path before clearing
    task_json_path = repo_root / current / FILE_TASK_JSON

    print(colored(f"✓ Cleared current task (was: {current})", Colors.GREEN))
    print(f"Source: {active.source}")

    if task_json_path.is_file():
        run_task_hooks("after_finish", task_json_path, repo_root)
    return 0


def cmd_current(args: argparse.Namespace) -> int:
    """Show active task."""
    from common.active_task import resolve_active_task
    from common.paths import FILE_TASK_JSON, get_repo_root

    repo_root = get_repo_root()
    active = resolve_active_task(repo_root)

    if getattr(args, "json", False):
        import json

        from common.io import describe_json_read_failure, read_json_checked

        task_obj = None
        read_error = None
        if active.task_path:
            task_json_path = repo_root / active.task_path / FILE_TASK_JSON
            data, reason = read_json_checked(task_json_path)
            if data is None:
                # Without this, a corrupt task.json emits null for every field
                # — indistinguishable from a task whose fields really are null.
                problem, hint = describe_json_read_failure(task_json_path, reason)
                read_error = {
                    "file": str(task_json_path),
                    "reason": reason,
                    "message": f"{problem}. {hint}",
                }
                data = {}
            task_obj = {
                "dir": active.task_path,
                "id": data.get("id") or data.get("name"),
                "title": data.get("title"),
                "status": data.get("status"),
                "parent": data.get("parent"),
                "children": data.get("children", []),
                "branch": data.get("branch"),
                "base_branch": data.get("base_branch"),
            }
        payload = {
            "current_task": task_obj,
            "source": active.source,
            "stale": active.stale,
        }
        # Only present when the read failed, so the healthy shape is unchanged.
        if read_error:
            payload["error"] = read_error
        print(json.dumps(payload, ensure_ascii=False))
        return 0 if active.task_path else 1

    if args.source:
        print(f"Current task: {active.task_path or '(none)'}")
        print(f"Source: {active.source}")
        if active.stale:
            print("State: stale")
        return 0 if active.task_path else 1

    if active.task_path:
        print(active.task_path)
        return 0

    return 1


# =============================================================================
# Command: workflow
# =============================================================================

def cmd_workflow(args: argparse.Namespace) -> int:
    """Show, set, or clear the workflow selection on an active or targeted task."""
    from common.active_task import resolve_active_task
    from common.paths import DIR_WORKFLOW, FILE_TASK_JSON, get_repo_root
    from common.task_utils import resolve_task_dir
    from common.workflow_selection import (
        DIR_WORKFLOWS,
        WORKFLOW_ID_RE,
        get_active_workflow_capabilities,
        resolve_workflow_selection_detail,
        workflow_md_for_task,
        workflow_relative_path,
    )

    repo_root = get_repo_root()

    if args.clear and args.id:
        print(colored("Error: pass either <id> or --clear, not both", Colors.RED))
        return 1

    explicit_task: str | None = getattr(args, "task", None)

    if not args.clear and not args.id:
        task_dir: Path | None = None
        if explicit_task:
            task_dir = resolve_task_dir(explicit_task, repo_root)
            if task_dir is None:
                print(colored(f"Error: Task not found: {explicit_task}", Colors.RED))
                return 1
        else:
            active = resolve_active_task(repo_root)
            if active.task_path and not active.stale:
                task_dir = repo_root / active.task_path
        wf_id, wf_source, wf_path = resolve_workflow_selection_detail(repo_root, task_dir)
        wf_display = workflow_relative_path(repo_root, wf_path)
        print(f"Current workflow: {wf_id}")
        print(f"Source: {wf_source}")
        print(f"Path: {wf_display}")
        return 0

    if explicit_task:
        task_dir = resolve_task_dir(explicit_task, repo_root)
        if task_dir is None:
            print(colored(f"Error: Task not found: {explicit_task}", Colors.RED))
            return 1
    else:
        active = resolve_active_task(repo_root)
        if not active.task_path:
            print(colored("Error: No current task set", Colors.RED))
            print("Hint: run task.py start <dir> first or pass --task <dir>")
            return 1
        task_dir = repo_root / active.task_path

    task_json_path = task_dir / FILE_TASK_JSON
    if not task_json_path.is_file():
        print(colored(f"Error: task.json not found at {task_dir}", Colors.RED))
        return 1

    from common.io import describe_json_read_failure, read_json_checked, write_json

    data, reason = read_json_checked(task_json_path)
    if data is None:
        problem, hint = describe_json_read_failure(task_json_path, reason)
        print(colored(f"Error: {problem}", Colors.RED))
        if hint:
            print(hint)
        return 1

    if args.clear:
        if data.pop("workflow", None) is None:
            print(colored("No workflow selection set on this task", Colors.YELLOW))
        else:
            if not write_json(task_json_path, data):
                print(colored("Error: failed to update task.json", Colors.RED))
                return 1
            print(colored("✓ Workflow selection cleared", Colors.GREEN))
    else:
        workflow_id = args.id
        if not WORKFLOW_ID_RE.match(workflow_id):
            print(colored(
                f"Error: invalid workflow id '{workflow_id}' (allowed: letters, digits, '-', '_')",
                Colors.RED,
            ))
            return 1
        variant_path = repo_root / DIR_WORKFLOW / DIR_WORKFLOWS / f"{workflow_id}.md"
        if variant_path.is_file():
            from common.workflow_check import check_workflow_file, format_workflow_issues

            wf_report = check_workflow_file(variant_path, repo_root=repo_root)
            if not wf_report["ok"]:
                wf_label = workflow_relative_path(repo_root, variant_path)
                print(
                    colored(
                        f"Error: cannot bind workflow '{workflow_id}' because '{wf_label}' failed contract validation.",
                        Colors.RED,
                    ),
                    file=sys.stderr,
                )
                print(format_workflow_issues(wf_report, wf_label), file=sys.stderr)
                print(
                    f"Fix the workflow and re-verify with: python3 ./{DIR_WORKFLOW}/scripts/task.py workflow-check {workflow_id}",
                    file=sys.stderr,
                )
                return 1
        data["workflow"] = workflow_id
        if not write_json(task_json_path, data):
            print(colored("Error: failed to update task.json", Colors.RED))
            return 1
        print(colored(f"✓ Workflow set to: {workflow_id}", Colors.GREEN))

    # workflow_md_for_task warns on stderr itself when the selected variant
    # file is missing (it can be saved later via `trellis workflow --save`).
    effective = workflow_md_for_task(repo_root, task_dir)
    try:
        effective_display = effective.relative_to(repo_root).as_posix()
    except ValueError:
        effective_display = str(effective)
    print(f"Effective workflow: {effective_display}")

    if data.get("status") == "in_progress":
        capabilities = get_active_workflow_capabilities(repo_root, task_dir)
        if capabilities.require_context_manifests:
            from common.task_context import curated_entry_count

            empty_manifests = [
                name
                for name in ("implement.jsonl", "check.jsonl")
                if curated_entry_count(task_dir / name) == 0
            ]
            if empty_manifests:
                try:
                    task_rel = task_dir.relative_to(repo_root).as_posix()
                except ValueError:
                    task_rel = str(task_dir)
                print(
                    colored(
                        f"[WARN] Active task is in_progress, target workflow requires context manifests, "
                        f"and {' and '.join(empty_manifests)} "
                        f"{'has' if len(empty_manifests) == 1 else 'have'} 0 curated entries. "
                        f"Curate with `python3 ./{DIR_WORKFLOW}/scripts/task.py add-context {task_rel} implement <path> \"<why>\"` "
                        f"and run `task.py validate {task_rel}` before dispatching sub-agents.",
                        Colors.YELLOW,
                    )
                )
    return 0


# =============================================================================
# Command: list
# =============================================================================

def _display_status(
    t,
    all_statuses: dict,
    archived_names: set[str] | frozenset[str] | None = None,
) -> str:
    """Return the status label to show for a task in `list` output."""
    from common.tasks import display_task_status

    return display_task_status(t, all_statuses, archived_names=archived_names)


def cmd_list(args: argparse.Namespace) -> int:
    """List active tasks."""
    from common.paths import (
        DEVELOPER_HINT,
        DIR_TASKS,
        DIR_WORKFLOW,
        get_current_task,
        get_developer,
        get_repo_root,
        get_tasks_dir,
    )
    from common.tasks import build_task_snapshot

    repo_root = get_repo_root()
    tasks_dir = get_tasks_dir(repo_root)
    current_task = get_current_task(repo_root)
    developer = get_developer(repo_root)
    filter_mine = args.mine
    filter_status = args.status
    as_json = getattr(args, "json", False)

    if as_json:
        import json

        if filter_mine and not developer:
            print(
                json.dumps({"error": "No developer set", "hint": DEVELOPER_HINT}),
                file=sys.stderr,
            )
            return 1

        snapshot = build_task_snapshot(tasks_dir)
        all_tasks = snapshot.active_tasks
        items = []
        for dir_name in sorted(all_tasks.keys()):
            t = all_tasks[dir_name]
            if filter_mine and (t.assignee or "-") != developer:
                continue
            if filter_status and t.status != filter_status:
                continue
            items.append({
                "dir": f"{DIR_WORKFLOW}/{DIR_TASKS}/{dir_name}",
                "id": t.raw.get("id") or dir_name,
                "title": t.title,
                "status": t.status,
                "display_status": snapshot.display_status(t),
                "priority": t.priority,
                "assignee": t.assignee or None,
                "parent": t.parent,
                "children": list(t.children),
                "package": t.package,
            })
        print(json.dumps({"tasks": items}, ensure_ascii=False))
        return 0

    if filter_mine:
        if not developer:
            print(colored("Error: No developer set. Run init_developer.py first", Colors.RED), file=sys.stderr)
            print(DEVELOPER_HINT, file=sys.stderr)
            return 1
        print(colored(f"My tasks (assignee: {developer}):", Colors.BLUE))
    else:
        print(colored("All active tasks:", Colors.BLUE))
    print()

    snapshot = build_task_snapshot(tasks_dir)
    all_tasks = snapshot.active_tasks

    # Display tasks hierarchically (cycle-safe: visited prevents recursion loops
    # and the fallback sweep ensures detached cycles never disappear).
    count = 0
    visited: set[str] = set()

    def _print_task(dir_name: str, indent: int = 0) -> None:
        """Print and count matching tasks, recursing through hidden ancestors.

        Increase indentation only for visible ancestors in the task tree.
        """
        nonlocal count
        if dir_name in visited:
            return
        visited.add(dir_name)
        t = all_tasks[dir_name]

        # Hidden ancestors must not hide matching descendants or add indentation.
        if (filter_mine and (t.assignee or "-") != developer) or (
            filter_status and t.status != filter_status
        ):
            for child_name in t.children:
                if child_name in all_tasks:
                    _print_task(child_name, indent)
            return

        relative_path = f"{DIR_WORKFLOW}/{DIR_TASKS}/{dir_name}"
        marker = ""
        if relative_path == current_task:
            marker = f" {colored('<- current', Colors.GREEN)}"

        # Children progress
        progress = snapshot.children_progress(t.children)
        status_label = snapshot.display_status(t)

        # Package tag
        pkg_tag = f" @{t.package}" if t.package else ""

        prefix = "  " * indent + "  - "

        if filter_mine:
            print(f"{prefix}{dir_name}/ ({status_label}){pkg_tag}{progress}{marker}")
        else:
            print(f"{prefix}{dir_name}/ ({status_label}){pkg_tag}{progress} [{colored(t.assignee or '-', Colors.CYAN)}]{marker}")
        count += 1

        # Print children indented
        for child_name in t.children:
            if child_name in all_tasks:
                _print_task(child_name, indent + 1)

    # Display only top-level tasks: those without a parent, plus orphans
    # whose recorded parent is not (or no longer) in the active set — a
    # dangling parent ref must still render flat instead of disappearing.
    for dir_name in sorted(all_tasks.keys()):
        parent = all_tasks[dir_name].parent
        if not parent or parent not in all_tasks:
            _print_task(dir_name)

    # Fallback sweep for any unvisited nodes (e.g. hand-edited detached cycles).
    for dir_name in sorted(all_tasks.keys()):
        if dir_name not in visited:
            _print_task(dir_name, 0)

    if count == 0:
        if filter_mine:
            print("  (no tasks assigned to you)")
        else:
            print("  (no active tasks)")

    print()
    print(f"Total: {count} task(s)")
    return 0


# =============================================================================
# Command: list-archive
# =============================================================================

def cmd_list_archive(args: argparse.Namespace) -> int:
    """List archived tasks."""
    from common.paths import get_repo_root, get_tasks_dir

    repo_root = get_repo_root()
    tasks_dir = get_tasks_dir(repo_root)
    archive_dir = tasks_dir / "archive"
    month = args.month

    print(colored("Archived tasks:", Colors.BLUE))
    print()

    if month:
        month_dir = archive_dir / month
        if month_dir.is_dir():
            print(f"[{month}]")
            for d in sorted(month_dir.iterdir()):
                if d.is_dir():
                    print(f"  - {d.name}/")
        else:
            print(f"  No archives for {month}")
    else:
        if archive_dir.is_dir():
            for month_dir in sorted(archive_dir.iterdir()):
                if month_dir.is_dir():
                    month_name = month_dir.name
                    count = sum(1 for d in month_dir.iterdir() if d.is_dir())
                    print(f"[{month_name}] - {count} task(s)")

    return 0


# =============================================================================
# Help
# =============================================================================

def show_usage() -> None:
    """Show usage help."""
    print("""Task Management Script

Usage:
  python3 task.py create <title> --description <desc>  Create new task directory (both required, non-empty)
  python3 task.py create <title> --description <desc> --package <pkg>   Create task for a specific package
  python3 task.py create <title> --description <desc> --parent <dir>    Create task as child of parent
  python3 task.py create <title> --description <desc> --no-start        Create without making it active in this session
  python3 task.py create <title> --description <desc> --workflow <id>   Create task pinned to a workflow variant
  python3 task.py add-context <dir> <jsonl> <path> [reason]  Add entry to jsonl
  python3 task.py validate <dir>                     Validate jsonl files
  python3 task.py list-context <dir>                 List jsonl entries
  python3 task.py start <dir> [--switch]             Set active task; explicitly switch unfinished work
  python3 task.py current [--source]                 Show active task
  python3 task.py finish                             Clear active task
  python3 task.py workflow <id>                      Select workflow variant for active task
  python3 task.py workflow --clear                   Clear selection (use default resolution)
  python3 task.py set-branch <dir> <branch>          Set git branch
  python3 task.py set-base-branch <dir> <branch>     Set PR target branch
  python3 task.py set-worktree <dir> <path>          Set linked worktree path (or --clear)
  python3 task.py set-scope <dir> <scope>            Set scope for PR title
  python3 task.py set-meta <dir> <key> <value>       Set/overwrite a task metadata key
  python3 task.py rename <dir> <new-slug>            Rename task, identity fields and references
  python3 task.py archive <task-dir>                 Archive completed task
  python3 task.py add-subtask <parent> <child>       Link child task to parent
  python3 task.py remove-subtask <parent> <child>    Unlink child from parent
  python3 task.py list [--mine] [--status <status>] [--json]  List tasks
  python3 task.py list-archive [YYYY-MM]             List archived tasks
  python3 task.py spec-check [--json] [--strict] [--drift]  Audit .trellis/spec/ health, budgets & drift
  python3 task.py workflow-check [<id>|--all] [--file <p>] [--strict] [--json]  Validate workflow contracts

Monorepo options:
  --package <pkg>      Package name (validated against config.yaml packages)

Rename options:
  --dry-run            Print the change set without writing anything

Archive options:
  --no-commit                Skip the auto git commit after archiving
  --skip-branch-validation   Archive despite missing or self-referential branch metadata.
                             Archive normally refuses a task with no `branch` when it has a
                             `base_branch` and the repo has a remote, or with
                             `branch == base_branch`; repair those with `set-branch` /
                             `set-base-branch` instead. Use this flag only for tasks that
                             were never PR-backed. A recorded branch that was merged and
                             deleted is only a warning and needs no flag.

List options:
  --mine, -m           Show only tasks assigned to current developer
  --status, -s <s>     Filter by status (planning, in_progress, review, completed)
  --json               Output machine-readable JSON (also available on `current`)

Examples:
  python3 task.py create "Add login feature" --description "Email + password sign-in" --slug add-login
  python3 task.py create "Add login feature" --description "Email + password sign-in" --slug add-login --package cli
  python3 task.py create "Add login feature" --description "Email + password sign-in" --meta linear=ENG-123 --meta epic=auth
  python3 task.py create "Child task" --description "Session cookie handling" --slug child --parent .trellis/tasks/01-21-parent
  python3 task.py add-context <dir> implement .trellis/spec/cli/backend/auth.md "Auth guidelines"
  python3 task.py set-branch <dir> task/add-login
  python3 task.py start .trellis/tasks/01-21-add-login
  python3 task.py current --source
  python3 task.py finish
  python3 task.py rename add-login add-sso --dry-run  # Preview the change set
  python3 task.py rename add-login add-sso
  python3 task.py archive add-login
  python3 task.py archive add-login --skip-branch-validation  # Task never had a branch of its own
  python3 task.py add-subtask parent-task child-task  # Link existing tasks
  python3 task.py remove-subtask parent-task child-task
  python3 task.py list                               # List all active tasks
  python3 task.py list --mine                        # List my tasks only
  python3 task.py list --mine --status in_progress   # List my in-progress tasks
""")


# =============================================================================
# Main Entry
# =============================================================================

def main() -> int:
    """CLI entry point."""
    # Deprecation guard: `init-context` was removed in v0.5.0-beta.12.
    # Detect early so argparse doesn't mask the real reason with a generic
    # "invalid choice" error.
    if len(sys.argv) >= 2 and sys.argv[1] == "init-context":
        print(
            colored(
                "Error: `task.py init-context` was removed in v0.5.0-beta.12.",
                Colors.RED,
            ),
            file=sys.stderr,
        )
        print(
            "implement.jsonl / check.jsonl are now seeded on `task.py create` for",
            file=sys.stderr,
        )
        print(
            "sub-agent-capable platforms and curated by the AI during planning when needed.",
            file=sys.stderr,
        )
        print("See .trellis/workflow.md planning artifact guidance or run:", file=sys.stderr)
        print(
            "  python3 ./.trellis/scripts/get_context.py --mode phase --step 1.1",
            file=sys.stderr,
        )
        print(
            "Use `task.py add-context <dir> implement|check <path> <reason>` to append entries.",
            file=sys.stderr,
        )
        return 2

    import argparse

    parser = argparse.ArgumentParser(
        description="Task Management Script",
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    subparsers = parser.add_subparsers(dest="command", help="Commands")

    # create
    p_create = subparsers.add_parser("create", help="Create new task")
    p_create.add_argument("title", help="Task title (required, non-empty)")
    p_create.add_argument("--slug", "-s", help="Task slug without the MM-DD date prefix")
    p_create.add_argument("--assignee", "-a", help="Assignee developer")
    p_create.add_argument("--priority", "-p", default="P2", help="Priority (P0-P3)")
    p_create.add_argument(
        "--description",
        "-d",
        help="Task description (required, non-empty — an empty one is refused at archive)",
    )
    p_create.add_argument("--parent", help="Parent task directory (establishes subtask link)")
    p_create.add_argument("--package", help="Package name for monorepo projects")
    p_create.add_argument(
        "--base-branch",
        help="PR target branch (overrides origin/HEAD detection and the checked-out-branch fallback)",
    )
    p_create.add_argument(
        "--worktree",
        help="Linked git worktree path where implementation and checks run",
    )
    p_create.add_argument(
        "--meta",
        action="append",
        help="Task metadata key=value (repeatable)",
    )
    p_create.add_argument(
        "--no-start",
        action="store_true",
        help="Create the task without making it active in this session",
    )
    p_create.add_argument(
        "--force",
        action="store_true",
        help="Overwrite task.json when the task directory already exists",
    )
    p_create.add_argument(
        "--workflow",
        help="Workflow variant id for this task (.trellis/workflows/<id>.md)",
    )

    # add-context
    p_add = subparsers.add_parser("add-context", help="Add context entry")
    p_add.add_argument("dir", help="Task directory")
    p_add.add_argument("file", help="JSONL file (implement|check)")
    p_add.add_argument("path", help="File path to add")
    p_add.add_argument("reason", nargs="?", help="Reason for adding")

    # validate
    p_validate = subparsers.add_parser("validate", help="Validate context files")
    p_validate.add_argument("dir", help="Task directory")

    # list-context
    p_listctx = subparsers.add_parser("list-context", help="List context entries")
    p_listctx.add_argument("dir", help="Task directory")

    # start
    p_start = subparsers.add_parser("start", help="Set active task")
    p_start.add_argument("dir", help="Task directory")
    p_start.add_argument(
        "--switch",
        action="store_true",
        help="Explicitly replace a different unfinished task active in this session",
    )
    p_start.add_argument(
        "--allow-empty-context",
        action="store_true",
        help="Start even when implement.jsonl / check.jsonl have no curated entries",
    )

    # current
    p_current = subparsers.add_parser("current", help="Show active task")
    p_current.add_argument("--source", action="store_true",
                           help="Show active task source")
    p_current.add_argument("--json", action="store_true",
                           help="Output machine-readable JSON")

    # finish
    subparsers.add_parser("finish", help="Clear active task")

    # workflow
    p_workflow = subparsers.add_parser("workflow", help="Set/clear per-task workflow selection")
    p_workflow.add_argument("id", nargs="?", help="Workflow id (.trellis/workflows/<id>.md)")
    p_workflow.add_argument(
        "--clear",
        action="store_true",
        help="Remove the workflow selection (use default resolution)",
    )
    p_workflow.add_argument(
        "--task",
        help="Target task directory (defaults to the current session's active task)",
    )

    # set-branch
    p_branch = subparsers.add_parser("set-branch", help="Set git branch")
    p_branch.add_argument("dir", help="Task directory")
    p_branch.add_argument("branch", help="Branch name")

    # set-base-branch
    p_base = subparsers.add_parser("set-base-branch", help="Set PR target branch")
    p_base.add_argument("dir", help="Task directory")
    p_base.add_argument("base_branch", help="Base branch name (PR target)")

    # set-worktree
    p_wt = subparsers.add_parser("set-worktree", help="Set linked worktree path")
    p_wt.add_argument("dir", help="Task directory")
    p_wt.add_argument("worktree_path", nargs="?", help="Linked worktree path")
    p_wt.add_argument(
        "--sync-branch",
        action="store_true",
        help="Also overwrite task.json branch with the worktree's checked-out branch",
    )
    p_wt.add_argument("--clear", action="store_true", help="Clear recorded worktree path")

    # set-scope
    p_scope = subparsers.add_parser("set-scope", help="Set scope")
    p_scope.add_argument("dir", help="Task directory")
    p_scope.add_argument("scope", help="Scope name")

    # set-meta
    p_setmeta = subparsers.add_parser("set-meta", help="Set/overwrite a task metadata key")
    p_setmeta.add_argument("dir", help="Task directory")
    p_setmeta.add_argument("key", help="Metadata key")
    p_setmeta.add_argument("value", help="Metadata value")

    # rename
    p_rename = subparsers.add_parser("rename", help="Rename task and its references")
    p_rename.add_argument("name", help="Task directory or name")
    p_rename.add_argument("new_slug", help="New slug without the MM-DD date prefix")
    p_rename.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the change set without writing anything",
    )

    # archive
    p_archive = subparsers.add_parser("archive", help="Archive task")
    p_archive.add_argument("name", help="Task directory or name")
    p_archive.add_argument("--no-commit", action="store_true", help="Skip auto git commit after archive")
    p_archive.add_argument(
        "--skip-branch-validation",
        action="store_true",
        help=(
            "Archive even when branch metadata is missing or self-referential "
            "(for tasks that were never PR-backed)"
        ),
    )

    # list
    p_list = subparsers.add_parser("list", help="List tasks")
    p_list.add_argument("--mine", "-m", action="store_true", help="My tasks only")
    p_list.add_argument("--status", "-s", help="Filter by status")
    p_list.add_argument("--json", action="store_true", help="Output machine-readable JSON")

    # add-subtask
    p_addsub = subparsers.add_parser("add-subtask", help="Link child task to parent")
    p_addsub.add_argument("parent_dir", help="Parent task directory")
    p_addsub.add_argument("child_dir", help="Child task directory")

    # remove-subtask
    p_rmsub = subparsers.add_parser("remove-subtask", help="Unlink child task from parent")
    p_rmsub.add_argument("parent_dir", help="Parent task directory")
    p_rmsub.add_argument("child_dir", help="Child task directory")

    # list-archive
    p_listarch = subparsers.add_parser("list-archive", help="List archived tasks")
    p_listarch.add_argument("month", nargs="?", help="Month (YYYY-MM)")

    # spec-check
    p_speccheck = subparsers.add_parser(
        "spec-check",
        help="Audit .trellis/spec/ size budgets, links, orphans, paths globs, and drift",
    )
    p_speccheck.add_argument(
        "--json",
        action="store_true",
        help="Output machine-readable JSON",
    )
    p_speccheck.add_argument(
        "--strict",
        action="store_true",
        help="Exit non-zero when hard spec issues (oversized, broken links, orphans, dead globs) exist",
    )
    p_speccheck.add_argument(
        "--drift",
        action="store_true",
        help="Check spec-to-code drift (stale specs, dead code refs, overlapping globs, placeholders)",
    )

    # workflow-check
    p_wfcheck = subparsers.add_parser(
        "workflow-check",
        help="Validate workflow markdown files against runtime contracts (W01-W06, W08)",
    )
    p_wfcheck.add_argument(
        "id",
        nargs="?",
        help="Optional workflow id (.trellis/workflows/<id>.md or 'native'); omit to check active workflow",
    )
    p_wfcheck.add_argument(
        "--all",
        action="store_true",
        help="Validate .trellis/workflow.md and every .md file under .trellis/workflows/",
    )
    p_wfcheck.add_argument(
        "--file",
        help="Validate a specific workflow markdown file path",
    )
    p_wfcheck.add_argument(
        "--strict",
        action="store_true",
        help="Treat warnings (e.g. W08 >1000 chars) as failures",
    )
    p_wfcheck.add_argument(
        "--json",
        action="store_true",
        help="Output machine-readable JSON",
    )

    args = parser.parse_args()

    if not args.command:
        show_usage()
        return 1

    def _run_spec_check(parsed_args: argparse.Namespace) -> int:
        from common.paths import resolve_roots
        from common.spec_check import cmd_spec_check

        spec_roots = resolve_roots()
        return cmd_spec_check(
            spec_roots.trellis_root,
            code_root=spec_roots.code_root,
            as_json=bool(getattr(parsed_args, "json", False)),
            strict=bool(getattr(parsed_args, "strict", False)),
            check_drift=bool(getattr(parsed_args, "drift", False)),
        )

    local_commands = {
        "start": cmd_start,
        "current": cmd_current,
        "finish": cmd_finish,
        "workflow": cmd_workflow,
        "list": cmd_list,
        "list-archive": cmd_list_archive,
        "spec-check": _run_spec_check,
    }
    if args.command in local_commands:
        return local_commands[args.command](args)

    export_name = f"cmd_{args.command.replace('-', '_')}"
    if export_name in _LAZY_EXPORTS:
        handler = _load_export(export_name)
        return handler(args)  # type: ignore[operator]

    show_usage()
    return 1


if __name__ == "__main__":
    sys.exit(main())
