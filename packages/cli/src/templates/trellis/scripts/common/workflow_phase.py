#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Workflow Phase Extraction.

Extracts step-level content from .trellis/workflow.md and optionally filters
platform-specific blocks.

Platform marker syntax in workflow.md:

    [Claude Code, Cursor, ...]
    agent-capable content
    [/Claude Code, Cursor, ...]

Provides:
    get_phase_index   - Extract the Phase Index section (no --step)
    get_step          - Extract a single step (#### X.X) section
    extract_continuation - Parse and validate [trellis-continuation] block
    get_continuation  - Resolve active workflow and extract continuation block
    filter_platform   - Strip platform blocks that don't include the given name
"""

from __future__ import annotations

import re
from pathlib import Path

from . import workflow_selection
from .paths import get_repo_root


class ContinuationContractError(ValueError):
    """Raised when a workflow's [trellis-continuation] block is missing or invalid."""

    def __init__(self, workflow_label: str, reason: str) -> None:
        self.workflow_label = workflow_label
        self.reason = reason
        super().__init__(f"invalid_continuation_contract ({workflow_label}): {reason}")


def _workflow_md_path():
    return workflow_selection.resolve_workflow_md(get_repo_root())

# Match a line that *is* a platform marker: "[A, B, C]" or "[/A, B, C]"
_MARKER_RE = re.compile(r"^\[(/?)([A-Za-z][^\[\]]*)\]\s*$")

# Step heading: "#### 1.0 Title", "#### 2.2a Title", etc.
_STEP_HEADING_RE = re.compile(r"^####\s+(\d+\.\d+[A-Za-z]?)\b.*$")

# Phase Index starts here; Phase 1/2/3 step bodies follow; ends at Breadcrumbs.
_PHASE_INDEX_HEADING = "## Phase Index"

# Continuation block marker regexes (line-level parser + overview stripper).
# Keep _CONTINUATION_TAG_RE in parity with shared-hooks/session-start.py,
# codex/hooks/session-start.py, copilot/hooks/session-start.py, and
# opencode/lib/session-utils.js.
_CONT_OPEN_RE = re.compile(r"^\s*\[trellis-continuation\]\s*$")
_CONT_CLOSE_RE = re.compile(r"^\s*\[/trellis-continuation\]\s*$")
_CONT_MALFORMED_RE = re.compile(r"^\s*\[/?trellis-continuation[^\]]*\].*$")
_FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
_CONTINUATION_TAG_RE = re.compile(
    r"\[trellis-continuation\]\s*\n(?:.*?\n)?\s*\[/trellis-continuation\]\n?",
    re.DOTALL,
)


def _read_workflow() -> str:
    path = _workflow_md_path()
    if not path.exists():
        raise FileNotFoundError(f"workflow.md not found: {path}")
    return path.read_text(encoding="utf-8")


def _parse_marker(line: str) -> tuple[bool, list[str]] | None:
    """Parse a platform marker line.

    Returns:
        (is_closing, [platform_names]) if line is a marker, else None.
    """
    m = _MARKER_RE.match(line)
    if not m:
        return None
    raw_body = m.group(2).strip()
    # Never treat runtime control tags (e.g. a mismatched `[workflow-state:foo]`
    # or `[trellis-continuation]`) as platform markers.
    if ":" in raw_body or raw_body == "trellis-continuation":
        return None
    is_closing = m.group(1) == "/"
    names = [p.strip() for p in raw_body.split(",") if p.strip()]
    return is_closing, names


def get_phase_index() -> str:
    """Return the compact Phase Index summary from workflow.md.

    SessionStart and no-step phase context use this small summary as their
    orientation payload. Detailed Phase 1/2/3 instructions are loaded with
    ``get_step`` on demand. ``[workflow-state:STATUS]`` tag blocks are
    consumed by the per-turn hook, so they're stripped from this output.
    """
    text = _read_workflow()
    lines = text.splitlines()

    start: int | None = None
    end: int | None = None
    for i, line in enumerate(lines):
        stripped = line.strip()
        if start is None and stripped == _PHASE_INDEX_HEADING:
            start = i
            continue
        if start is not None and stripped == "## Phase 1: Plan":
            end = i
            break

    if start is None:
        return ""
    if end is None:
        end = len(lines)

    section = "\n".join(lines[start:end]).rstrip()
    # Strip [workflow-state:STATUS]...[/workflow-state:STATUS] blocks since
    # they're injected separately by inject-workflow-state.py per-turn, and
    # strip [trellis-continuation]...[/trellis-continuation] blocks since
    # they're loaded on demand by --mode continuation.
    tag_re = re.compile(
        r"\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n.*?\n\s*\[/workflow-state:\1\]\n?",
        re.DOTALL,
    )
    cleaned = tag_re.sub("", section)
    cleaned = _CONTINUATION_TAG_RE.sub("", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.rstrip() + "\n"


def _workflow_label(repo_root: Path, workflow_path: Path) -> str:
    return workflow_selection.workflow_relative_path(repo_root, workflow_path)


def extract_continuation(
    text: str,
    workflow_label: str = ".trellis/workflow.md",
) -> str:
    """Parse and strictly validate the single [trellis-continuation] block.

    Fail-closed: raises ContinuationContractError on missing, duplicate,
    empty/whitespace, unclosed, orphan-closing, nested, or malformed markers.
    """
    in_block = False
    in_outer_fence = False
    fence_char = ""
    fence_len = 0
    blocks: list[list[str]] = []
    current_lines: list[str] = []

    for line in text.splitlines():
        if not in_block:
            fence_match = _FENCE_RE.match(line)
            if fence_match:
                marker = fence_match.group(1)
                if not in_outer_fence:
                    in_outer_fence = True
                    fence_char = marker[0]
                    fence_len = len(marker)
                elif (
                    marker[0] == fence_char
                    and len(marker) >= fence_len
                    and not line[fence_match.end():].strip()
                ):
                    in_outer_fence = False
                    fence_char = ""
                    fence_len = 0
                continue
            if in_outer_fence:
                continue

        if _CONT_OPEN_RE.match(line):
            if in_block:
                raise ContinuationContractError(
                    workflow_label, "nested [trellis-continuation] block"
                )
            in_block = True
            current_lines = []
            continue

        if _CONT_CLOSE_RE.match(line):
            if not in_block:
                raise ContinuationContractError(
                    workflow_label, "unexpected closing [/trellis-continuation] tag"
                )
            in_block = False
            blocks.append(current_lines)
            current_lines = []
            continue

        if _CONT_MALFORMED_RE.match(line):
            raise ContinuationContractError(
                workflow_label, "mismatched continuation marker"
            )

        if in_block:
            current_lines.append(line)

    if in_block:
        raise ContinuationContractError(
            workflow_label, "unclosed [trellis-continuation] block"
        )
    if len(blocks) == 0:
        raise ContinuationContractError(
            workflow_label, "missing [trellis-continuation] block"
        )
    if len(blocks) > 1:
        raise ContinuationContractError(
            workflow_label, "duplicate [trellis-continuation] blocks"
        )

    body = "\n".join(blocks[0]).strip()
    if not body:
        raise ContinuationContractError(
            workflow_label, "empty [trellis-continuation] block"
        )
    return body + "\n"


def get_continuation(workflow_path: Path | None = None) -> str:
    """Resolve active workflow and return its validated [trellis-continuation] body."""
    repo_root = get_repo_root()
    resolved = workflow_path if workflow_path is not None else workflow_selection.resolve_workflow_md(repo_root)
    label = _workflow_label(repo_root, resolved)
    if not resolved.is_file():
        raise ContinuationContractError(label, "workflow file not found")
    text = resolved.read_text(encoding="utf-8")
    return extract_continuation(text, workflow_label=label)


def get_step(step_id: str) -> str:
    """Return the `#### X.X` section matching step_id (header + body).

    Body ends at the next `####` or `---` or `##` heading (whichever comes first).
    """
    text = _read_workflow()
    lines = text.splitlines()

    start: int | None = None
    for i, line in enumerate(lines):
        m = _STEP_HEADING_RE.match(line)
        if m and m.group(1) == step_id:
            start = i
            break
    if start is None:
        return ""

    end: int = len(lines)
    for j in range(start + 1, len(lines)):
        line = lines[j]
        if line.startswith("#### "):
            end = j
            break
        if line.startswith("## "):
            end = j
            break
        # Horizontal rule at column 0
        if line.strip() == "---":
            end = j
            break

    return "\n".join(lines[start:end]).rstrip() + "\n"


def _platform_matches(platform: str, block_names: list[str]) -> bool:
    """Case-insensitive fuzzy match: accept 'cursor', 'Cursor', 'claude-code', 'Claude Code'."""
    needle = platform.lower().replace("-", "").replace("_", "").replace(" ", "")
    for name in block_names:
        hay = name.lower().replace("-", "").replace("_", "").replace(" ", "")
        if needle == hay:
            return True
    return False


_PLATFORM_MARKER_LABELS: dict[str, str] = {
    # workflow.md marker blocks label platforms with their product names, but
    # every caller passes the stable id instead (`--platform {{CLI_FLAG}}` in
    # the start / continue commands). `_platform_matches` only strips
    # punctuation, so an id that is not its label-minus-spaces never matches and
    # `filter_platform` drops the block WITHOUT error — the section just comes
    # back empty. Four platforms shipped that way before this table existed.
    #
    # Add an entry whenever a platform's id is not its marker label with the
    # separators removed. `test/registry-invariants.test.ts` asserts every
    # registry id keeps a non-empty routing section, so a missing entry fails
    # there rather than silently blanking that platform's routing.
    "claude": "Claude Code",
    "kimi": "Kimi Code",
    "omp": "Oh My Pi",
    "dsh": "DeepSeek Harness",
}


def resolve_effective_platform(platform: str, config: dict) -> str:
    """Map ``codex`` to a dispatch-mode-namespaced virtual platform name.

    When ``--platform codex`` is passed, return ``"codex-sub-agent"`` by
    default or ``"codex-inline"`` when explicitly configured in
    ``.trellis/config.yaml``. ``sub-agent`` remains an alias for ``auto``.
    ``filter_platform`` then surfaces blocks whose marker lists include the
    namespaced name (e.g. ``[codex-sub-agent, ...]`` or ``[codex-inline, Kilo,
    Antigravity, Devin]``).

    Native Codex context injection supports the ``auto`` default. Invalid
    explicit values fall back to ``inline`` safely; this renderer deliberately
    does not warn because it can run in normal CLI output flows.

    Platforms whose marker label differs from their id resolve through
    ``_PLATFORM_MARKER_LABELS``. Everything else is returned unchanged.
    """
    label = _PLATFORM_MARKER_LABELS.get(platform.strip().lower())
    if label:
        return label
    if platform == "codex":
        mode = "auto"
        codex_cfg = config.get("codex") if isinstance(config, dict) else None
        if codex_cfg is not None:
            if not isinstance(codex_cfg, dict):
                mode = "inline"
            else:
                cfg_mode = str(codex_cfg.get("dispatch_mode", mode)).strip().lower()
                if cfg_mode == "inline":
                    mode = "inline"
                elif cfg_mode in ("auto", "sub-agent"):
                    mode = "auto"
                else:
                    mode = "inline"
        return "codex-sub-agent" if mode == "auto" else "codex-inline"
    return platform


def filter_platform(content: str, platform: str) -> str:
    """Keep lines outside any `[...]` block + lines inside blocks that include platform.

    Marker lines themselves are dropped from the output.
    """
    lines = content.splitlines()
    out: list[str] = []

    in_block = False
    keep_block = False

    for line in lines:
        marker = _parse_marker(line)
        if marker is not None:
            is_closing, names = marker
            if not is_closing:
                in_block = True
                keep_block = _platform_matches(platform, names)
            else:
                in_block = False
                keep_block = False
            continue  # drop the marker line itself

        if in_block:
            if keep_block:
                out.append(line)
            continue
        out.append(line)

    # Collapse runs of 3+ blank lines that may arise from dropped markers
    collapsed: list[str] = []
    blank_run = 0
    for line in out:
        if line.strip() == "":
            blank_run += 1
            if blank_run <= 2:
                collapsed.append(line)
        else:
            blank_run = 0
            collapsed.append(line)

    return "\n".join(collapsed).rstrip() + "\n"
