#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Deterministic validator and capability parser for Trellis workflow files.

Checks (zero external dependencies, Python 3.9+):
- Optional YAML frontmatter capability flags:
    require_context_manifests (bool, default True)
    require_branch_on_archive (bool, default True)
    subagents (bool, default True)
- W01 (ERROR): `.trellis/workflows/` filename matches `^[A-Za-z0-9_-]+\\.md$`
  (no nested subdirectories)
- W02 (ERROR): `## Phase Index` exists and is bounded by a subsequent `^## ` heading
- W03 (ERROR): `[workflow-state:<id>]` / `[/workflow-state:<id>]` pairs are strictly
  balanced, closed, non-empty, well-formed, and cover required statuses
- W04 (ERROR): `[trellis-continuation]` passes `workflow_phase.extract_continuation`
- W05 (ERROR): Phase Index `### Phase` list steps (`- X.Y[a]?`) and body
  `#### X.Y[a]?` sections are bidirectionally reachable, unique, well-formed,
  and non-empty
- W06 (ERROR): Platform marker blocks (`[A, B]` / `[/A, B]`) are strictly balanced,
  and when `subagents=True`, no installed platform gets an empty body on steps
  that use platform blocks
- W08 (WARNING/ERROR): Single `[workflow-state:*]` body > 1000 chars warning, > 2000 error

Provides:
    WorkflowCapabilities
    strip_frontmatter
    parse_workflow_capabilities
    detect_installed_platforms
    check_workflow_content
    check_workflow_file
    get_cached_workflow_health
    format_workflow_issues
    cmd_workflow_check
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from . import workflow_phase, workflow_selection
from .io import read_json, write_json
from .log import Colors, colored
from .paths import DIR_WORKFLOW, get_repo_root
from .trellis_config import read_trellis_config
from .workflow_syntax import (
    DIR_WORKFLOWS,
    WORKFLOW_FILENAME_RE,
    WORKFLOW_ID_RE,
    FenceState,
    WorkflowCapabilities,
    _parse_bool_scalar,
    normalize_platform_name,
    parse_platform_marker,
    parse_workflow_capabilities,
    split_frontmatter,
    strip_frontmatter,
    update_fence_state,
)

_PHASE_INDEX_HEADING = "## Phase Index"
_H2_HEADING_RE = re.compile(r"^##\s+\S")
_PHASE_SUBSECTION_RE = re.compile(r"^###\s+Phase\b", re.IGNORECASE)
_INDEX_STEP_BULLET_RE = re.compile(r"^\s*-\s+(\d+\.\d+[A-Za-z]?)\b")
_BAD_STEP_BULLET_RE = re.compile(
    r"^\s*-\s+(\d+[A-Za-z]+\.\d+[A-Za-z]*|\d+\.\d+[A-Za-z]{2,})\b"
)
_BODY_STEP_HEADING_RE = re.compile(r"^####\s+(\d+\.\d+[A-Za-z]?)\b.*$")
_BAD_STEP_HEADING_RE = re.compile(r"^####\s+\d")

_STATE_OPEN_RE = re.compile(r"^\s*\[workflow-state:([A-Za-z0-9_-]+)\]\s*$")
_STATE_CLOSE_RE = re.compile(r"^\s*\[/workflow-state:([A-Za-z0-9_-]+)\]\s*$")
_STATE_MALFORMED_RE = re.compile(r"^\s*\[/?workflow-state(?::[^\]]*)?\].*$")
_CONT_OPEN_RE = re.compile(r"^\s*\[trellis-continuation\]\s*$")
_CONT_CLOSE_RE = re.compile(r"^\s*\[/trellis-continuation\]\s*$")

_BASE_REQUIRED_STATES: tuple[str, ...] = (
    "no_task",
    "task_error",
    "planning",
    "in_progress",
)
_SUBAGENT_EXTRA_STATES: tuple[str, ...] = (
    "planning-inline",
    "in_progress-inline",
)

STATE_WARN_CHARS = 1000
STATE_ERROR_CHARS = 2000

_HEALTH_CACHE_FILENAME = "workflow-health.json"
_HEALTH_CACHE_SCHEMA_VERSION = 2

# Platforms that write `.agents/skills/` as a shared layer without implying Antigravity.
_SHARED_AGENT_SKILLS_DIRS: tuple[str, ...] = (
    ".codex",
    ".gemini",
    ".pi",
    ".dsh",
    ".kimi-code",
)

# Direct platform config directory -> canonical CLI platform id (mirrors ai-tools.ts).
_PLATFORM_DIR_CHECKS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("claude", (".claude",)),
    ("cursor", (".cursor",)),
    ("opencode", (".opencode",)),
    ("codex", (".codex",)),
    ("kilo", (".kilocode",)),
    ("kiro", (".kiro",)),
    ("gemini", (".gemini",)),
    ("devin", (".devin",)),
    ("qoder", (".qoder",)),
    ("codebuddy", (".codebuddy",)),
    ("copilot", (".github/copilot", ".github/hooks")),
    ("droid", (".factory",)),
    ("dsh", (".dsh",)),
    ("pi", (".pi",)),
    ("reasonix", (".reasonix",)),
    ("zcode", (".zcode",)),
    ("trae", (".trae",)),
    ("omp", (".omp",)),
    ("grok", (".grok",)),
    ("kimi", (".kimi-code",)),
    ("snow", (".snow",)),
)

# Re-export Layer-0 syntax helpers for callers that imported them from workflow_check.
__all__ = [
    "DIR_WORKFLOWS",
    "WORKFLOW_FILENAME_RE",
    "WORKFLOW_ID_RE",
    "WorkflowCapabilities",
    "strip_frontmatter",
    "parse_workflow_capabilities",
    "detect_installed_platforms",
    "check_workflow_content",
    "check_workflow_file",
    "get_cached_workflow_health",
    "format_workflow_issues",
    "cmd_workflow_check",
]


def detect_installed_platforms(repo_root: Path) -> list[str]:
    """Detect AI platforms installed in ``repo_root`` by inspecting config dirs."""
    detected: list[str] = []
    seen: set[str] = set()

    def _add(plat: str) -> None:
        if plat not in seen:
            seen.add(plat)
            detected.append(plat)

    for plat, rel_dirs in _PLATFORM_DIR_CHECKS:
        for rel in rel_dirs:
            if (repo_root / rel).is_dir():
                _add(plat)
                break

    # Antigravity detection: `.agent/` or `.agents/{hooks,agents,hooks.json}`
    # unequivocally indicates Antigravity. A bare `.agents/` (with no other
    # shared-agent-skills host present) also counts so minimal setups detect it.
    if (
        (repo_root / ".agent").is_dir()
        or (repo_root / ".agents" / "hooks").is_dir()
        or (repo_root / ".agents" / "agents").is_dir()
        or (repo_root / ".agents" / "hooks.json").is_file()
    ):
        _add("antigravity")
    elif (repo_root / ".agents").is_dir():
        has_other_shared_host = any(
            (repo_root / d).is_dir() for d in _SHARED_AGENT_SKILLS_DIRS
        )
        if not has_other_shared_host:
            _add("antigravity")

    return sorted(detected)


def _make_issue(
    code: str,
    severity: str,
    message: str,
    line: int | None = None,
) -> dict[str, Any]:
    issue: dict[str, Any] = {
        "code": code,
        "severity": severity,
        "message": message,
    }
    if line is not None:
        issue["line"] = line
    return issue


def _is_library_workflow_filename(filename: str) -> tuple[bool, str]:
    """Return ``(is_in_workflows_lib, rel_inside_workflows)`` for ``filename``."""
    norm = filename.replace("\\", "/").strip()
    marker = f"{DIR_WORKFLOW}/{DIR_WORKFLOWS}/"
    idx = norm.find(marker)
    if idx != -1:
        return True, norm[idx + len(marker) :]
    if norm.startswith(f"{DIR_WORKFLOWS}/"):
        return True, norm[len(f"{DIR_WORKFLOWS}/") :]
    return False, Path(norm).name


def _normalize_platform_set(names: list[str]) -> frozenset[str]:
    return frozenset(
        normalize_platform_name(p) for p in names if p.strip()
    )


def _strip_trailing_dividers(lines: list[str]) -> list[str]:
    out = list(lines)
    while out and (out[-1].strip() == "" or out[-1].strip() == "---"):
        out.pop()
    return out


def _parse_capabilities_from_lines(fm_lines: list[str]) -> WorkflowCapabilities:
    """Parse workflow capability flags from pre-split frontmatter lines."""
    if not fm_lines:
        return WorkflowCapabilities()

    values: dict[str, bool] = {
        "require_context_manifests": True,
        "require_branch_on_archive": True,
        "subagents": True,
    }
    for raw in fm_lines:
        stripped = raw.strip()
        if not stripped or stripped[0] == "#" or ":" not in stripped:
            continue
        key_part, val_part = stripped.split(":", 1)
        key = key_part.strip()
        if key not in values:
            continue
        parsed = _parse_bool_scalar(val_part)
        if parsed is not None:
            values[key] = parsed

    return WorkflowCapabilities(
        require_context_manifests=values["require_context_manifests"],
        require_branch_on_archive=values["require_branch_on_archive"],
        subagents=values["subagents"],
    )


def _strip_html_comments_line(
    raw_line: str,
    comment_fence: FenceState,
    in_comment: bool,
    is_raw_fence_cand: bool,
) -> tuple[str, bool]:
    """Mask HTML comments on one line outside code fences; return `(masked_line, in_comment)`."""
    if not in_comment:
        if is_raw_fence_cand and update_fence_state(raw_line, comment_fence):
            return raw_line, False
        if comment_fence.in_fence:
            return raw_line, False
        if "<!--" not in raw_line:
            return raw_line, False

    out_parts: list[str] = []
    cursor = 0
    line_len = len(raw_line)
    while cursor < line_len:
        if in_comment:
            end_idx = raw_line.find("-->", cursor)
            if end_idx == -1:
                cursor = line_len
            else:
                in_comment = False
                cursor = end_idx + 3
        else:
            start_idx = raw_line.find("<!--", cursor)
            if start_idx == -1:
                out_parts.append(raw_line[cursor:])
                cursor = line_len
            else:
                out_parts.append(raw_line[cursor:start_idx])
                in_comment = True
                cursor = start_idx + 4
    return "".join(out_parts), in_comment


def _scan_body_steps_range(
    lines: list[str],
    start_idx: int,
    line_no_fn: Any,
    errors_out: list[dict[str, Any]],
) -> dict[str, tuple[int, list[str], bool]]:
    """Fallback body-step scanner used only when Phase Index lacks a closing `## ` heading."""
    body_steps: dict[str, tuple[int, list[str], bool]] = {}
    body_fence = FenceState()
    active_step_id: str | None = None
    active_step_line = 0
    active_step_lines: list[str] = []
    active_has_markers = False

    def _finalize() -> None:
        nonlocal active_step_id, active_step_line, active_step_lines, active_has_markers
        if active_step_id is None:
            return
        trimmed = _strip_trailing_dividers(active_step_lines)
        if not "\n".join(trimmed).strip():
            errors_out.append(
                _make_issue(
                    "W05",
                    "error",
                    f"Step '#### {active_step_id}' has an empty body.",
                    line=active_step_line,
                )
            )
        body_steps[active_step_id] = (active_step_line, trimmed, active_has_markers)
        active_step_id = None
        active_step_line = 0
        active_step_lines = []
        active_has_markers = False

    for idx in range(start_idx, len(lines)):
        line = lines[idx]
        is_fence_cand = line.lstrip()[:1] in ("`", "~")
        if (is_fence_cand and update_fence_state(line, body_fence)) or body_fence.in_fence:
            if active_step_id is not None:
                active_step_lines.append(line)
            continue
        if line.startswith("## ") or line.startswith("### "):
            _finalize()
            continue
        if line.startswith("#### "):
            _finalize()
            heading_m = _BODY_STEP_HEADING_RE.match(line)
            if heading_m:
                step_id = heading_m.group(1)
                if step_id in body_steps:
                    errors_out.append(
                        _make_issue(
                            "W05",
                            "error",
                            f"Duplicate step heading '#### {step_id}'.",
                            line=line_no_fn(idx),
                        )
                    )
                else:
                    active_step_id = step_id
                    active_step_line = line_no_fn(idx)
                    active_step_lines = []
                    active_has_markers = False
            elif _BAD_STEP_HEADING_RE.match(line):
                errors_out.append(
                    _make_issue(
                        "W05",
                        "error",
                        f"Invalid step heading '{line.strip()}'; expected '#### X.Y' or '#### X.Ya'.",
                        line=line_no_fn(idx),
                    )
                )
            continue
        if active_step_id is not None:
            active_step_lines.append(line)
            if (
                not active_has_markers
                and line.startswith("[")
                and parse_platform_marker(line) is not None
            ):
                active_has_markers = True

    _finalize()
    return body_steps


def check_workflow_content(
    content: str,
    *,
    filename: str | None = None,
    repo_root: Path | None = None,
    installed_platforms: list[str] | None = None,
) -> dict[str, Any]:
    """Validate workflow markdown content against deterministic rules W01-W06 & W08."""
    errors: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    fm_lines, stripped_body, line_offset = split_frontmatter(content)
    capabilities = _parse_capabilities_from_lines(fm_lines)
    label = filename or f"{DIR_WORKFLOW}/workflow.md"

    def line_no(idx: int) -> int:
        return idx + line_offset + 1

    # ------------------------------------------------------------------
    # W01: Filename check for `.trellis/workflows/` library files
    # ------------------------------------------------------------------
    if filename is not None:
        in_lib, rel_name = _is_library_workflow_filename(filename)
        if in_lib:
            if "/" in rel_name or not WORKFLOW_FILENAME_RE.match(rel_name):
                errors.append(
                    _make_issue(
                        "W01",
                        "error",
                        f"Invalid workflow filename '{rel_name}' in {DIR_WORKFLOW}/{DIR_WORKFLOWS}/ "
                        "(must match ^[A-Za-z0-9_-]+\\.md$ with no subdirectories).",
                    )
                )

    raw_lines = stripped_body.splitlines()

    # Single-pass state across HTML comment masking + W02, W03, W04, W05, W06, W08.
    comment_fence = FenceState()
    in_comment = False

    w02_fence = FenceState()
    phase_index_state = 0  # 0=before, 1=inside Phase Index, 2=after closing `## `
    phase_index_start: int | None = None
    phase_index_end: int | None = None

    state_fence = FenceState()
    found_states: dict[str, tuple[str, int]] = {}
    open_state: tuple[str, int] | None = None
    state_buf: list[str] = []
    w03_errors: list[dict[str, Any]] = []

    cont_fence = FenceState()
    cont_in_block = False
    cont_blocks_count = 0
    cont_has_content = False
    cont_first_block_empty = False
    cont_first_error: str | None = None

    pi_fence = FenceState()
    pi_in_state_block = False
    pi_in_cont_block = False
    pi_in_phase_subsection = False
    declared_steps: dict[str, int] = {}
    w05_pi_errors: list[dict[str, Any]] = []
    saw_h4_in_phase_index = False

    body_fence = FenceState()
    body_steps: dict[str, tuple[int, list[str], bool]] = {}
    active_step_id: str | None = None
    active_step_line = 0
    active_step_lines: list[str] = []
    active_has_markers = False
    w05_body_errors: list[dict[str, Any]] = []

    w06_fence = FenceState()
    open_marker: tuple[list[str], frozenset[str], int] | None = None
    has_marker_balance_error = False
    w06_errors: list[dict[str, Any]] = []

    def _finalize_step() -> None:
        nonlocal active_step_id, active_step_line, active_step_lines, active_has_markers
        if active_step_id is None:
            return
        trimmed = _strip_trailing_dividers(active_step_lines)
        if not "\n".join(trimmed).strip():
            w05_body_errors.append(
                _make_issue(
                    "W05",
                    "error",
                    f"Step '#### {active_step_id}' has an empty body.",
                    line=active_step_line,
                )
            )
        body_steps[active_step_id] = (active_step_line, trimmed, active_has_markers)
        active_step_id = None
        active_step_line = 0
        active_step_lines = []
        active_has_markers = False

    # Keep masked lines only if the broken-W02 fallback needs them.
    masked_lines: list[str] | None = None
    # Note: allocating masked_lines only if saw_h4_in_phase_index would miss earlier lines;
    # store references cheaply (O(1) pointer list, no string copy for clean lines).
    masked_lines_buf: list[str] = []

    for idx, raw_line in enumerate(raw_lines):
        raw_lstrip = raw_line.lstrip()
        raw_first = raw_lstrip[:1]
        is_raw_fence_cand = raw_first in ("`", "~")

        if in_comment or "<!--" in raw_line or (is_raw_fence_cand or comment_fence.in_fence):
            line, in_comment = _strip_html_comments_line(
                raw_line, comment_fence, in_comment, is_raw_fence_cand
            )
        else:
            line = raw_line
        masked_lines_buf.append(line)

        orig_line = idx + line_offset + 1
        if line is raw_line:
            lstrip_line = raw_lstrip
            first_l = raw_first
            is_fence_cand = is_raw_fence_cand
        else:
            lstrip_line = line.lstrip()
            first_l = lstrip_line[:1]
            is_fence_cand = first_l in ("`", "~")

        has_bracket_lead = first_l == "["
        has_state_kw = has_bracket_lead and ("workflow-state" in line)
        has_cont_kw = has_bracket_lead and ("trellis-continuation" in line)
        starts_bracket = line[:1] == "["
        parsed_marker: tuple[bool, list[str]] | None = None
        parsed_marker_ready = False

        # --- W02: `## Phase Index` + subsequent `^## ` heading boundary ---
        entered_phase_index_now = False
        exited_phase_index_now = False
        if phase_index_state < 2:
            w02_toggled = is_fence_cand and update_fence_state(line, w02_fence)
            if not w02_toggled and not w02_fence.in_fence:
                if first_l == "#" and lstrip_line.startswith("##"):
                    stripped = lstrip_line.rstrip()
                    if phase_index_state == 0:
                        if stripped == _PHASE_INDEX_HEADING:
                            phase_index_start = idx
                            phase_index_state = 1
                            entered_phase_index_now = True
                            if active_step_id is not None:
                                saw_h4_in_phase_index = True
                    elif _H2_HEADING_RE.match(stripped):
                        phase_index_end = idx
                        phase_index_state = 2
                        exited_phase_index_now = True
                        # Baseline starts body scan at `phase_index_end`; discard
                        # any pre-Phase-Index steps gathered before the boundary.
                        body_steps.clear()
                        w05_body_errors.clear()
                        active_step_id = None
                        active_step_line = 0
                        active_step_lines = []
                        active_has_markers = False
                        body_fence = FenceState()

        # --- W03 & W08: `[workflow-state:<id>]` strict pairing ---
        if open_state is not None or not (
            (is_fence_cand and update_fence_state(line, state_fence))
            or state_fence.in_fence
        ):
            if has_state_kw:
                open_m = _STATE_OPEN_RE.match(line)
                if open_m:
                    status_id = open_m.group(1)
                    if open_state is not None:
                        w03_errors.append(
                            _make_issue(
                                "W03",
                                "error",
                                f"Nested [workflow-state:{status_id}] while [workflow-state:{open_state[0]}] "
                                f"(line {open_state[1]}) is still open.",
                                line=orig_line,
                            )
                        )
                    else:
                        open_state = (status_id, orig_line)
                        state_buf = []
                else:
                    close_m = _STATE_CLOSE_RE.match(line)
                    if close_m:
                        close_id = close_m.group(1)
                        if open_state is None:
                            w03_errors.append(
                                _make_issue(
                                    "W03",
                                    "error",
                                    f"Unexpected closing [/workflow-state:{close_id}] without a matching opening tag.",
                                    line=orig_line,
                                )
                            )
                        elif open_state[0] != close_id:
                            w03_errors.append(
                                _make_issue(
                                    "W03",
                                    "error",
                                    f"Mismatched closing tag [/workflow-state:{close_id}] for "
                                    f"[workflow-state:{open_state[0]}] opened at line {open_state[1]}.",
                                    line=orig_line,
                                )
                            )
                            open_state = None
                            state_buf = []
                        else:
                            body_text = "\n".join(state_buf).strip()
                            if not body_text:
                                w03_errors.append(
                                    _make_issue(
                                        "W03",
                                        "error",
                                        f"Empty [workflow-state:{close_id}] block.",
                                        line=open_state[1],
                                    )
                                )
                            else:
                                found_states[close_id] = (body_text, open_state[1])
                            open_state = None
                            state_buf = []
                    elif _STATE_MALFORMED_RE.match(line):
                        w03_errors.append(
                            _make_issue(
                                "W03",
                                "error",
                                f"Malformed workflow-state marker '{line.strip()}' "
                                "(STATUS must match [A-Za-z0-9_-]+).",
                                line=orig_line,
                            )
                        )
                    elif open_state is not None:
                        state_buf.append(line)
            elif open_state is not None:
                state_buf.append(line)

        # --- W04: `[trellis-continuation]` fail-closed contract ---
        if cont_first_error is None:
            if cont_in_block or not (
                (is_fence_cand and update_fence_state(line, cont_fence))
                or cont_fence.in_fence
            ):
                if has_cont_kw:
                    if _CONT_OPEN_RE.match(line):
                        if cont_in_block:
                            cont_first_error = str(
                                workflow_phase.ContinuationContractError(
                                    label, "nested [trellis-continuation] block"
                                )
                            )
                        else:
                            cont_in_block = True
                            cont_has_content = False
                    elif _CONT_CLOSE_RE.match(line):
                        if not cont_in_block:
                            cont_first_error = str(
                                workflow_phase.ContinuationContractError(
                                    label, "unexpected closing [/trellis-continuation] tag"
                                )
                            )
                        else:
                            cont_in_block = False
                            cont_blocks_count += 1
                            if cont_blocks_count == 1:
                                cont_first_block_empty = not cont_has_content
                            cont_has_content = False
                    elif _CONT_MALFORMED_RE.match(line):
                        cont_first_error = str(
                            workflow_phase.ContinuationContractError(
                                label, "mismatched continuation marker"
                            )
                        )
                    elif cont_in_block and not cont_has_content and lstrip_line:
                        cont_has_content = True
                elif cont_in_block and not cont_has_content and lstrip_line:
                    cont_has_content = True

        # --- W05a: Phase Index `### Phase` list steps ---
        if phase_index_state == 1 and not entered_phase_index_now:
            if line.startswith("#### "):
                saw_h4_in_phase_index = True
            pi_skip = False
            if not pi_in_state_block and not pi_in_cont_block:
                if (is_fence_cand and update_fence_state(line, pi_fence)) or pi_fence.in_fence:
                    pi_skip = True
            if not pi_skip:
                if has_state_kw and _STATE_OPEN_RE.match(line):
                    pi_in_state_block = True
                elif has_state_kw and _STATE_CLOSE_RE.match(line):
                    pi_in_state_block = False
                elif not pi_in_state_block:
                    if has_cont_kw and _CONT_OPEN_RE.match(line):
                        pi_in_cont_block = True
                    elif has_cont_kw and _CONT_CLOSE_RE.match(line):
                        pi_in_cont_block = False
                    elif not pi_in_cont_block:
                        if first_l == "#":
                            stripped = lstrip_line.rstrip()
                            if _PHASE_SUBSECTION_RE.match(stripped):
                                pi_in_phase_subsection = True
                            elif stripped.startswith("### "):
                                pi_in_phase_subsection = False
                        elif pi_in_phase_subsection and first_l == "-":
                            bad_bullet = _BAD_STEP_BULLET_RE.match(line)
                            if bad_bullet:
                                w05_pi_errors.append(
                                    _make_issue(
                                        "W05",
                                        "error",
                                        f"Invalid step id '{bad_bullet.group(1)}' in Phase Index; "
                                        "expected numeric X.Y or single-letter suffix X.Ya.",
                                        line=orig_line,
                                    )
                                )
                            else:
                                step_m = _INDEX_STEP_BULLET_RE.match(line)
                                if step_m:
                                    step_id = step_m.group(1)
                                    if step_id not in declared_steps:
                                        declared_steps[step_id] = orig_line

        # --- W05b: Body `#### X.Y` step sections ---
        if phase_index_state != 1 and not (exited_phase_index_now and not line.startswith("## ")):
            if (is_fence_cand and update_fence_state(line, body_fence)) or body_fence.in_fence:
                if active_step_id is not None:
                    active_step_lines.append(line)
            elif line.startswith("## ") or line.startswith("### "):
                _finalize_step()
            elif line.startswith("#### "):
                _finalize_step()
                heading_m = _BODY_STEP_HEADING_RE.match(line)
                if heading_m:
                    step_id = heading_m.group(1)
                    if step_id in body_steps:
                        w05_body_errors.append(
                            _make_issue(
                                "W05",
                                "error",
                                f"Duplicate step heading '#### {step_id}'.",
                                line=orig_line,
                            )
                        )
                    else:
                        active_step_id = step_id
                        active_step_line = orig_line
                        active_step_lines = []
                        active_has_markers = False
                elif _BAD_STEP_HEADING_RE.match(line):
                    w05_body_errors.append(
                        _make_issue(
                            "W05",
                            "error",
                            f"Invalid step heading '{line.strip()}'; expected '#### X.Y' or '#### X.Ya'.",
                            line=orig_line,
                        )
                    )
            elif active_step_id is not None:
                active_step_lines.append(line)
                if not active_has_markers and starts_bracket:
                    if not parsed_marker_ready:
                        parsed_marker = parse_platform_marker(line)
                        parsed_marker_ready = True
                    if parsed_marker is not None:
                        active_has_markers = True

        # --- W06: Platform marker balance ---
        if not ((is_fence_cand and update_fence_state(line, w06_fence)) or w06_fence.in_fence):
            if starts_bracket:
                if not parsed_marker_ready:
                    parsed_marker = parse_platform_marker(line)
                    parsed_marker_ready = True
                if parsed_marker is not None:
                    is_closing, names = parsed_marker
                    norm_names = _normalize_platform_set(names)
                    if not is_closing:
                        if open_marker is not None:
                            w06_errors.append(
                                _make_issue(
                                    "W06",
                                    "error",
                                    f"Nested platform marker '[{', '.join(names)}]' while "
                                    f"'[{', '.join(open_marker[0])}]' (line {open_marker[2]}) is still open.",
                                    line=orig_line,
                                )
                            )
                            has_marker_balance_error = True
                        else:
                            open_marker = (names, norm_names, orig_line)
                    else:
                        if open_marker is None:
                            w06_errors.append(
                                _make_issue(
                                    "W06",
                                    "error",
                                    f"Unexpected closing platform marker '[/{', '.join(names)}]' with no matching opening tag.",
                                    line=orig_line,
                                )
                            )
                            has_marker_balance_error = True
                        elif open_marker[1] != norm_names:
                            w06_errors.append(
                                _make_issue(
                                    "W06",
                                    "error",
                                    f"Mismatched platform closing marker '[/{', '.join(names)}]' for "
                                    f"'[{', '.join(open_marker[0])}]' opened at line {open_marker[2]}.",
                                    line=orig_line,
                                )
                            )
                            has_marker_balance_error = True
                            open_marker = None
                        else:
                            open_marker = None

    # Finalize W02
    if phase_index_start is None:
        errors.append(
            _make_issue(
                "W02",
                "error",
                'Missing "## Phase Index" heading required by SessionStart and --mode phase.',
            )
        )
    elif phase_index_end is None:
        errors.append(
            _make_issue(
                "W02",
                "error",
                'Missing subsequent "## " heading after "## Phase Index" to bound SessionStart overview.',
                line=line_no(phase_index_start),
            )
        )

    # Finalize W03 & W08
    errors.extend(w03_errors)
    if open_state is not None:
        errors.append(
            _make_issue(
                "W03",
                "error",
                f"Unclosed [workflow-state:{open_state[0]}] block.",
                line=open_state[1],
            )
        )

    required_states = list(_BASE_REQUIRED_STATES)
    if capabilities.subagents:
        required_states.extend(_SUBAGENT_EXTRA_STATES)

    for req_id in required_states:
        if req_id not in found_states:
            errors.append(
                _make_issue(
                    "W03",
                    "error",
                    f"Missing required [workflow-state:{req_id}] block.",
                )
            )

    for status_id, (body_text, start_line) in found_states.items():
        char_len = len(body_text)
        if char_len > STATE_ERROR_CHARS:
            errors.append(
                _make_issue(
                    "W08",
                    "error",
                    f"[workflow-state:{status_id}] body is {char_len} chars "
                    f"(exceeds hard limit of {STATE_ERROR_CHARS} chars).",
                    line=start_line,
                )
            )
        elif char_len > STATE_WARN_CHARS:
            warnings.append(
                _make_issue(
                    "W08",
                    "warning",
                    f"[workflow-state:{status_id}] body is {char_len} chars "
                    f"(exceeds recommended ceiling of {STATE_WARN_CHARS} chars).",
                    line=start_line,
                )
            )

    # Finalize W04
    if cont_first_error is None:
        if cont_in_block:
            cont_first_error = str(
                workflow_phase.ContinuationContractError(
                    label, "unclosed [trellis-continuation] block"
                )
            )
        elif cont_blocks_count == 0:
            cont_first_error = str(
                workflow_phase.ContinuationContractError(
                    label, "missing [trellis-continuation] block"
                )
            )
        elif cont_blocks_count > 1:
            cont_first_error = str(
                workflow_phase.ContinuationContractError(
                    label, "duplicate [trellis-continuation] blocks"
                )
            )
        elif cont_first_block_empty:
            cont_first_error = str(
                workflow_phase.ContinuationContractError(
                    label, "empty [trellis-continuation] block"
                )
            )
    if cont_first_error is not None:
        errors.append(_make_issue("W04", "error", cont_first_error))

    # Finalize W05
    if phase_index_start is not None and phase_index_end is None and saw_h4_in_phase_index:
        masked_lines = masked_lines_buf
        w05_body_errors = []
        body_steps = _scan_body_steps_range(masked_lines, 0, line_no, w05_body_errors)
    else:
        _finalize_step()

    errors.extend(w05_pi_errors)
    errors.extend(w05_body_errors)

    if not declared_steps and not body_steps:
        errors.append(
            _make_issue(
                "W05",
                "error",
                'No workflow steps found (expected "### Phase" list items and "#### X.Y" headings).',
                line=line_no(phase_index_start) if phase_index_start is not None else None,
            )
        )
    elif phase_index_start is not None and phase_index_end is not None:
        for step_id, decl_line in declared_steps.items():
            if step_id not in body_steps:
                errors.append(
                    _make_issue(
                        "W05",
                        "error",
                        f"Step '{step_id}' declared in Phase Index has no matching '#### {step_id}' section.",
                        line=decl_line,
                    )
                )
        for step_id, (body_line, _, _) in body_steps.items():
            if step_id not in declared_steps:
                errors.append(
                    _make_issue(
                        "W05",
                        "error",
                        f"Step '#### {step_id}' in body is not listed under any '### Phase' section in Phase Index.",
                        line=body_line,
                    )
                )

    # Finalize W06
    errors.extend(w06_errors)
    if open_marker is not None:
        errors.append(
            _make_issue(
                "W06",
                "error",
                f"Unclosed platform marker '[{', '.join(open_marker[0])}]'.",
                line=open_marker[2],
            )
        )
        has_marker_balance_error = True

    if capabilities.subagents and not has_marker_balance_error:
        platforms_to_check = (
            list(installed_platforms)
            if installed_platforms is not None
            else (detect_installed_platforms(repo_root) if repo_root is not None else [])
        )
        if platforms_to_check:
            needs_config = repo_root is not None and any(
                p.strip().lower() == "codex" for p in platforms_to_check
            )
            config = read_trellis_config(repo_root) if (needs_config and repo_root is not None) else {}
            for step_id, (body_line, step_lines, has_platform_block) in body_steps.items():
                if not has_platform_block:
                    continue
                step_body = "\n".join(step_lines)
                if not step_body.strip():
                    continue
                for plat in platforms_to_check:
                    effective = workflow_phase.resolve_effective_platform(plat, config)
                    filtered = workflow_phase.filter_platform(step_body, effective)
                    if not filtered.strip():
                        errors.append(
                            _make_issue(
                                "W06",
                                "error",
                                f"Step '#### {step_id}' resolves to empty content for installed "
                                f"platform '{plat}' (effective marker '{effective}').",
                                line=body_line,
                            )
                        )

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "capabilities": capabilities.to_dict(),
    }


def check_workflow_file(
    path: Path,
    *,
    repo_root: Path | None = None,
) -> dict[str, Any]:
    """Read a workflow file from disk and run ``check_workflow_content``."""
    filename = str(path)
    if repo_root is not None:
        try:
            filename = path.resolve().relative_to(repo_root.resolve()).as_posix()
        except (OSError, ValueError):
            try:
                filename = path.relative_to(repo_root).as_posix()
            except ValueError:
                filename = str(path)

    if not path.is_file():
        return {
            "ok": False,
            "errors": [
                _make_issue(
                    "W00",
                    "error",
                    f"Workflow file not found: {filename}",
                )
            ],
            "warnings": [],
            "capabilities": WorkflowCapabilities().to_dict(),
        }

    try:
        content = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return {
            "ok": False,
            "errors": [
                _make_issue(
                    "W00",
                    "error",
                    f"Cannot read workflow file '{filename}': {exc}",
                )
            ],
            "warnings": [],
            "capabilities": WorkflowCapabilities().to_dict(),
        }

    return check_workflow_content(content, filename=filename, repo_root=repo_root)


def _read_trellis_version(repo_root: Path) -> str:
    """Read ``.trellis/.version`` (empty string if absent or unreadable)."""
    version_path = repo_root / DIR_WORKFLOW / ".version"
    try:
        if version_path.is_file():
            return version_path.read_text(encoding="utf-8").strip()
    except OSError:
        pass
    return ""


def get_cached_workflow_health(
    repo_root: Path,
    workflow_path: Path,
) -> dict[str, Any]:
    """Return cached ``check_workflow_file`` result keyed by path + mtime_ns + size.

    Cache lives in ``.trellis/.runtime/workflow-health.json``. O(1) on hit;
    any cache read/write failure is swallowed so hooks and scripts never crash.
    """
    cache_path = repo_root / DIR_WORKFLOW / ".runtime" / _HEALTH_CACHE_FILENAME
    try:
        st = workflow_path.stat()
    except OSError:
        return check_workflow_file(workflow_path, repo_root=repo_root)

    try:
        cache_key = workflow_path.resolve().relative_to(repo_root.resolve()).as_posix()
    except (OSError, ValueError):
        cache_key = str(workflow_path)

    platforms = detect_installed_platforms(repo_root)
    trellis_version = _read_trellis_version(repo_root)
    config_mtime_ns = 0
    config_path = repo_root / DIR_WORKFLOW / "config.yaml"
    try:
        if config_path.is_file():
            config_mtime_ns = config_path.stat().st_mtime_ns
    except OSError:
        config_mtime_ns = 0

    cache_data = read_json(cache_path)
    if (
        isinstance(cache_data, dict)
        and cache_data.get("version") == _HEALTH_CACHE_SCHEMA_VERSION
    ):
        entries = cache_data.get("entries")
        if isinstance(entries, dict):
            entry = entries.get(cache_key)
            if (
                isinstance(entry, dict)
                and entry.get("mtime_ns") == st.st_mtime_ns
                and entry.get("size") == st.st_size
                and entry.get("platforms") == platforms
                and entry.get("config_mtime_ns") == config_mtime_ns
                and entry.get("trellis_version") == trellis_version
                and isinstance(entry.get("report"), dict)
            ):
                return entry["report"]

    report = check_workflow_file(workflow_path, repo_root=repo_root)

    try:
        # Re-read right before merge so concurrent sibling workflow checks do
        # not overwrite each other's cache entries.
        latest_cache = read_json(cache_path)
        new_cache: dict[str, Any]
        if (
            isinstance(latest_cache, dict)
            and latest_cache.get("version") == _HEALTH_CACHE_SCHEMA_VERSION
            and isinstance(latest_cache.get("entries"), dict)
        ):
            new_cache = {
                "version": _HEALTH_CACHE_SCHEMA_VERSION,
                "entries": dict(latest_cache["entries"]),
            }
        else:
            new_cache = {
                "version": _HEALTH_CACHE_SCHEMA_VERSION,
                "entries": {},
            }
        new_cache["entries"][cache_key] = {
            "mtime_ns": st.st_mtime_ns,
            "size": st.st_size,
            "platforms": platforms,
            "config_mtime_ns": config_mtime_ns,
            "trellis_version": trellis_version,
            "report": report,
        }
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        write_json(cache_path, new_cache)
    except Exception:
        pass  # Best-effort cache write; never fail callers.

    return report


def format_workflow_issues(report: dict[str, Any], label: str) -> str:
    """Format workflow check errors/warnings into a readable multi-line summary."""
    lines: list[str] = []
    errors = report.get("errors", [])
    warnings = report.get("warnings", [])
    if errors:
        lines.append(f"Workflow contract errors in {label}:")
        for item in errors:
            loc = f" (line {item['line']})" if "line" in item else ""
            lines.append(f"  [{item['code']}] ERROR{loc}: {item['message']}")
    if warnings:
        lines.append(f"Workflow warnings in {label}:")
        for item in warnings:
            loc = f" (line {item['line']})" if "line" in item else ""
            lines.append(f"  [{item['code']}] WARN{loc}: {item['message']}")
    return "\n".join(lines)


def _display_rel(repo_root: Path, target: Path) -> str:
    try:
        return target.resolve().relative_to(repo_root.resolve()).as_posix()
    except (OSError, ValueError):
        return str(target)


def _collect_targets(args: argparse.Namespace, repo_root: Path) -> tuple[list[Path], str | None]:
    file_arg: str | None = getattr(args, "file", None)
    check_all: bool = bool(getattr(args, "all", False))
    wf_id: str | None = getattr(args, "id", None)

    selected_modes = sum(bool(x) for x in (file_arg, check_all, wf_id))
    if selected_modes > 1:
        return [], "Pass at most one of <id>, --all, or --file <path>."

    if file_arg:
        candidate = Path(file_arg)
        if not candidate.is_absolute():
            candidate = repo_root / candidate
        return [candidate], None

    if check_all:
        targets: list[Path] = []
        global_wf = repo_root / DIR_WORKFLOW / "workflow.md"
        if global_wf.is_file():
            targets.append(global_wf)
        lib_dir = repo_root / DIR_WORKFLOW / DIR_WORKFLOWS
        if lib_dir.is_dir():
            for entry in sorted(lib_dir.rglob("*.md"), key=lambda p: p.as_posix()):
                if entry.is_file():
                    targets.append(entry)
        return targets, None

    if wf_id:
        if wf_id == "native":
            return [repo_root / DIR_WORKFLOW / "workflow.md"], None
        if "/" in wf_id or "\\" in wf_id or ".." in wf_id:
            return (
                [],
                f"Invalid workflow id '{wf_id}': path separators and '..' are not allowed "
                "(use --file <path> for explicit file paths).",
            )
        lib_dir = (repo_root / DIR_WORKFLOW / DIR_WORKFLOWS).resolve()
        candidate = repo_root / DIR_WORKFLOW / DIR_WORKFLOWS / f"{wf_id}.md"
        try:
            resolved_candidate = candidate.resolve()
            resolved_candidate.relative_to(lib_dir)
        except (OSError, ValueError):
            return (
                [],
                f"Invalid workflow id '{wf_id}': resolved path escapes "
                f"{DIR_WORKFLOW}/{DIR_WORKFLOWS}/.",
            )
        return [candidate], None

    return [workflow_selection.resolve_workflow_md(repo_root)], None


def cmd_workflow_check(args: argparse.Namespace) -> int:
    """CLI handler for ``task.py workflow-check [<id> | --all] [--file <path>] [--strict] [--json]``."""
    repo_root = get_repo_root()
    as_json: bool = bool(getattr(args, "json", False))
    strict: bool = bool(getattr(args, "strict", False))
    check_all: bool = bool(getattr(args, "all", False))

    targets, err_msg = _collect_targets(args, repo_root)
    if err_msg:
        if as_json:
            print(json.dumps({"ok": False, "error": err_msg}, indent=2, ensure_ascii=False))
        else:
            print(colored(f"Error: {err_msg}", Colors.RED), file=sys.stderr)
        return 1

    if not targets:
        if as_json:
            print(json.dumps({"ok": True, "results": []}, indent=2, ensure_ascii=False))
        else:
            print("No workflow files found to check.")
        return 0

    results: list[dict[str, Any]] = []
    any_error = False
    any_warning = False

    for target in targets:
        report = check_workflow_file(target, repo_root=repo_root)
        rel = _display_rel(repo_root, target)
        if not report["ok"]:
            any_error = True
        if report["warnings"]:
            any_warning = True
        results.append({"file": rel, **report})

    overall_ok = (not any_error) and (not (strict and any_warning))

    if as_json:
        if check_all:
            payload: dict[str, Any] = {"ok": overall_ok, "results": results}
        else:
            payload = {**results[0], "ok": overall_ok}
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0 if overall_ok else 1

    print(colored("=== Trellis Workflow Contract Check ===", Colors.BLUE))
    for item in results:
        rel = str(item["file"])
        errs = item["errors"]
        warns = item["warnings"]
        if not errs and not warns:
            print(colored(f"✓ {rel}: OK", Colors.GREEN))
            continue
        if not errs and warns:
            tag = colored("WARN", Colors.YELLOW)
        else:
            tag = colored("FAIL", Colors.RED)
        print(f"[{tag}] {rel} ({len(errs)} error(s), {len(warns)} warning(s))")
        for issue in errs:
            loc = f" (line {issue['line']})" if "line" in issue else ""
            print(colored(f"  - [{issue['code']}] ERROR{loc}: {issue['message']}", Colors.RED))
        for issue in warns:
            loc = f" (line {issue['line']})" if "line" in issue else ""
            print(colored(f"  - [{issue['code']}] WARN{loc}: {issue['message']}", Colors.YELLOW))

    return 0 if overall_ok else 1
