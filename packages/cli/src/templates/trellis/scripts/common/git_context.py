#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Git and Session Context utilities.

Entry shim — delegates to session_context and packages_context.

Provides:
    output_json - Output context in JSON format
    output_text - Output context in text format
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from .active_task import resolve_context_key
from .git import run_git
from .paths import DIR_WORKFLOW, resolve_roots
from .session_context import (
    get_context_json,
    get_context_text,
    get_context_record_json,
    get_context_text_record,
    output_json,
    output_text,
)
from .packages_context import (
    get_context_packages_text,
    get_context_packages_json,
)
from .trellis_config import read_trellis_config
from .workflow_check import (
    detect_installed_platforms,
    get_cached_workflow_health,
)
from .workflow_phase import (
    ContinuationContractError,
    filter_platform,
    get_continuation,
    get_phase_index,
    get_step,
    resolve_effective_platform,
)
from .workflow_selection import (
    DIR_WORKFLOWS,
    WORKFLOW_ID_RE,
    get_workflow_selection_warning,
    resolve_workflow_by_id,
    resolve_workflow_md,
    workflow_relative_path,
)

# Backward-compatible alias — external modules import this name
_run_git_command = run_git

_KNOWN_CONTEXT_PLATFORMS = frozenset(
    {
        "antigravity",
        "claude",
        "codex",
        "cursor",
        "opencode",
        "gemini",
        "droid",
        "qoder",
        "codebuddy",
        "kiro",
        "copilot",
        "pi",
        "trae",
        "grok",
        "kimi",
        "zcode",
        "snow",
        "dsh",
        "kilo",
        "devin",
        "omp",
        "reasonix",
    }
)

# Env var -> canonical platform id, checked in precedence order.
# Inner CLI session signals come BEFORE outer IDE `*_PROJECT_DIR` variables so
# launching `codex` or `claude` inside an Antigravity/Cursor integrated terminal
# resolves to the inner CLI rather than the outer IDE.
# CLAUDE_PROJECT_DIR is checked LAST because CodeBuddy/ZCode/Trae alias it.
_PLATFORM_ENV_SIGNALS: tuple[tuple[str, str], ...] = (
    # Inner CLI / session-scoped variables
    ("DSH_SESSION_ID", "dsh"),
    ("CODEX_THREAD_ID", "codex"),
    ("CLAUDE_CODE_SESSION_ID", "claude"),
    ("SNOW_SESSION_ID", "snow"),
    ("PI_SESSION_ID", "pi"),
    ("PI_SESSIONID", "pi"),
    ("PI_CODING_AGENT_SESSION_DIR", "pi"),
    ("KIMI_SESSION_ID", "kimi"),
    ("OMP_SESSION_ID", "omp"),
    ("OPENCODE_SESSION_ID", "opencode"),
    ("GROK_SESSION_ID", "grok"),
    ("GEMINI_SESSION_ID", "gemini"),
    ("QODER_SESSION_ID", "qoder"),
    ("KIRO_SESSION_ID", "kiro"),
    ("COPILOT_SESSION_ID", "copilot"),
    ("COPILOT_SESSIONID", "copilot"),
    ("CURSOR_CONVERSATION_ID", "cursor"),
    ("CURSOR_CONVERSATIONID", "cursor"),
    ("ANTIGRAVITY_CONVERSATION_ID", "antigravity"),
    ("ANTIGRAVITY_AGENT", "antigravity"),
    # Outer IDE / project-dir variables
    ("ANTIGRAVITY_PROJECT_DIR", "antigravity"),
    ("ZCODE_PROJECT_DIR", "zcode"),
    ("CURSOR_PROJECT_DIR", "cursor"),
    ("CODEBUDDY_PROJECT_DIR", "codebuddy"),
    ("FACTORY_PROJECT_DIR", "droid"),
    ("GEMINI_PROJECT_DIR", "gemini"),
    ("QODER_PROJECT_DIR", "qoder"),
    ("KIRO_PROJECT_DIR", "kiro"),
    ("COPILOT_PROJECT_DIR", "copilot"),
    ("TRAE_PROJECT_DIR", "trae"),
    ("OPENCODE_PROJECT_DIR", "opencode"),
    ("KIMI_PROJECT_DIR", "kimi"),
    ("OMP_PROJECT_DIR", "omp"),
    ("GROK_PROJECT_DIR", "grok"),
    ("PI_PROJECT_DIR", "pi"),
    ("CLAUDE_PROJECT_DIR", "claude"),
)


def infer_default_platform(
    repo_root: Path,
    code_root: Path | None = None,
) -> str | None:
    """Infer platform when `--platform` is omitted using env signals, context key, or sole installed dir."""
    explicit_env = os.environ.get("TRELLIS_PLATFORM", "").strip().lower()
    if explicit_env:
        return explicit_env

    for env_key, plat in _PLATFORM_ENV_SIGNALS:
        if os.environ.get(env_key):
            return plat

    ctx_key = resolve_context_key()
    if ctx_key and "_" in ctx_key:
        prefix = ctx_key.split("_", 1)[0].lower()
        if prefix in _KNOWN_CONTEXT_PLATFORMS:
            return prefix

    if code_root is not None and code_root != repo_root:
        installed_code = detect_installed_platforms(code_root)
        if len(installed_code) == 1:
            return installed_code[0]

    installed = detect_installed_platforms(repo_root)
    if len(installed) == 1:
        return installed[0]
    return None


def _emit_workflow_diagnostics_stderr(
    repo_root: Path,
    workflow_path: Path,
    *,
    include_selection_warning: bool,
) -> None:
    if include_selection_warning:
        sel_warn = get_workflow_selection_warning(repo_root)
        if sel_warn:
            print(f"[!WORKFLOW-CONFIG-ERROR] {sel_warn}", file=sys.stderr)
    if workflow_path.is_file():
        health = get_cached_workflow_health(repo_root, workflow_path)
        if not health.get("ok", True):
            wf_rel = workflow_relative_path(repo_root, workflow_path)
            codes = sorted({str(e.get("code", "")) for e in health.get("errors", []) if e.get("code")})
            code_str = ", ".join(codes) if codes else "contract"
            print(
                f"[!WORKFLOW-CONTRACT-ERROR] {wf_rel} has {len(health.get('errors', []))} "
                f"error(s) ({code_str}) — run `python3 ./{DIR_WORKFLOW}/scripts/task.py workflow-check`",
                file=sys.stderr,
            )


# =============================================================================
# Main Entry
# =============================================================================

def main() -> None:
    """CLI entry point."""
    import argparse

    parser = argparse.ArgumentParser(description="Get Session Context for AI Agent")
    parser.add_argument(
        "--json",
        "-j",
        action="store_true",
        help="Output in JSON format (works with any --mode)",
    )
    parser.add_argument(
        "--mode",
        "-m",
        choices=["default", "record", "packages", "phase", "continuation"],
        default="default",
        help="Output mode: default (full context), record (for record-session), packages (package info only), phase (workflow step extraction), continuation (workflow-owned task continuation contract)",
    )
    parser.add_argument(
        "--step",
        help="Step id for --mode phase, e.g. 1.1, 2.2. Omit to get the Phase Index.",
    )
    parser.add_argument(
        "--platform",
        help="Platform name for --mode phase or --mode continuation, e.g. cursor, claude-code. Filters platform-tagged blocks.",
    )
    parser.add_argument(
        "--workflow",
        help="Preview a specific workflow id (.trellis/workflows/<id>.md or 'native') without binding a task.",
    )

    args = parser.parse_args()
    roots = resolve_roots()
    repo_root = roots.trellis_root
    code_root = roots.code_root

    preview_workflow_path: Path | None = None
    if args.workflow:
        if not WORKFLOW_ID_RE.match(args.workflow):
            parser.exit(
                2,
                f"Invalid workflow id '{args.workflow}' (allowed: letters, digits, '-', '_')\n",
            )
        preview_workflow_path = resolve_workflow_by_id(repo_root, args.workflow)
        if preview_workflow_path is None:
            parser.exit(
                2,
                f"Workflow not found: {DIR_WORKFLOW}/{DIR_WORKFLOWS}/{args.workflow}.md\n",
            )

    if args.mode == "record":
        if args.json:
            print(
                json.dumps(
                    get_context_record_json(repo_root, code_root=code_root),
                    indent=2,
                    ensure_ascii=False,
                )
            )
        else:
            print(get_context_text_record(repo_root, code_root=code_root))
    elif args.mode == "packages":
        if args.json:
            print(json.dumps(get_context_packages_json(repo_root), indent=2, ensure_ascii=False))
        else:
            print(get_context_packages_text(repo_root))
    elif args.mode == "phase":
        active_wf = preview_workflow_path or resolve_workflow_md(repo_root)
        _emit_workflow_diagnostics_stderr(
            repo_root,
            active_wf,
            include_selection_warning=preview_workflow_path is None,
        )
        content = (
            get_step(args.step, workflow_path=preview_workflow_path)
            if args.step
            else get_phase_index(workflow_path=preview_workflow_path)
        )
        if not content.strip():
            if args.step:
                parser.exit(2, f"Step not found: {args.step}\n")
            else:
                parser.exit(2, "Phase Index section not found in workflow.md\n")
        selected_platform = args.platform or infer_default_platform(
            repo_root, code_root=code_root
        )
        if selected_platform:
            effective = resolve_effective_platform(
                selected_platform, read_trellis_config(repo_root)
            )
            content = filter_platform(content, effective)
        print(content, end="")
    elif args.mode == "continuation":
        try:
            content = get_continuation(workflow_path=preview_workflow_path)
        except ContinuationContractError as exc:
            parser.exit(2, f"{exc}\n")
        selected_platform = args.platform or infer_default_platform(
            repo_root, code_root=code_root
        )
        if selected_platform:
            effective = resolve_effective_platform(
                selected_platform, read_trellis_config(repo_root)
            )
            content = filter_platform(content, effective)
        print(content, end="")
    else:
        if args.json:
            if preview_workflow_path is not None:
                output_json(
                    repo_root,
                    workflow_path=preview_workflow_path,
                    code_root=code_root,
                )
            else:
                output_json()
        else:
            if preview_workflow_path is not None:
                output_text(
                    repo_root,
                    workflow_path=preview_workflow_path,
                    code_root=code_root,
                )
            else:
                output_text()


if __name__ == "__main__":
    main()
