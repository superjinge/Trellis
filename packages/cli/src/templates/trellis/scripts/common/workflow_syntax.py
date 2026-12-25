#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Layer-0 workflow syntax primitives (frontmatter, capabilities, markers, comments).

Zero circular dependencies: depends only on stdlib and ``trellis_config``
(which itself has no internal imports). Forms the root of the acyclic DAG:

    workflow_syntax <- workflow_selection <- workflow_phase <- workflow_check
"""

from __future__ import annotations

from dataclasses import dataclass
import re

from .trellis_config import _strip_inline_comment, _unquote

# Workflow variant library directory under .trellis/ (plural on purpose:
# `.trellis/workflow/` is reserved by the YAML-manifest migration).
DIR_WORKFLOWS = "workflows"

# Workflow ids must be plain slugs; anything else (path separators, dots)
# is rejected so a task.json value can never escape .trellis/workflows/.
WORKFLOW_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
WORKFLOW_FILENAME_RE = re.compile(r"^[A-Za-z0-9_-]+\.md$")

# Markdown fenced code block opener/closer (3+ backticks or tildes).
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")

# Match a line that *is* a platform marker: "[A, B, C]" or "[/A, B, C]"
_PLATFORM_MARKER_RE = re.compile(r"^\[(/?)([A-Za-z][^\[\]]*)\]\s*$")


@dataclass(frozen=True)
class WorkflowCapabilities:
    """Optional workflow capabilities declared via leading YAML frontmatter."""

    require_context_manifests: bool = True
    require_branch_on_archive: bool = True
    subagents: bool = True

    def to_dict(self) -> dict[str, bool]:
        return {
            "require_context_manifests": self.require_context_manifests,
            "require_branch_on_archive": self.require_branch_on_archive,
            "subagents": self.subagents,
        }


@dataclass
class FenceState:
    """Mutable fence tracking state for line-by-line Markdown scanners."""

    in_fence: bool = False
    fence_char: str = ""
    fence_len: int = 0


def update_fence_state(line: str, state: FenceState) -> bool:
    """Update ``state`` if ``line`` opens or closes a fenced code block.

    Returns ``True`` when ``line`` itself is a fence delimiter.
    """
    match = FENCE_RE.match(line)
    if not match:
        return False
    marker = match.group(1)
    if not state.in_fence:
        state.in_fence = True
        state.fence_char = marker[0]
        state.fence_len = len(marker)
        return True
    if (
        marker[0] == state.fence_char
        and len(marker) >= state.fence_len
        and not line[match.end() :].strip()
    ):
        state.in_fence = False
        state.fence_char = ""
        state.fence_len = 0
        return True
    return False


def split_frontmatter(content: str) -> tuple[list[str], str, int]:
    """Split optional leading YAML frontmatter from markdown body.

    Supports UTF-8 BOM and both ``---`` and ``...`` closing delimiters.
    Returns ``(frontmatter_lines, body_text, line_offset)`` where ``line_offset``
    is the number of lines stripped from the start (so 1-based line numbers in
    ``body_text`` map back to the original file).
    """
    text = content[1:] if content.startswith("\ufeff") else content
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return [], content, 0

    close_idx: int | None = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() in ("---", "..."):
            close_idx = idx
            break

    if close_idx is None:
        return [], content, 0

    fm_lines = [line.rstrip("\r\n") for line in lines[1:close_idx]]
    body = "".join(lines[close_idx + 1 :])
    return fm_lines, body, close_idx + 1


def strip_frontmatter(content: str) -> str:
    """Remove leading YAML frontmatter (``--- ... ---`` or ``...``) if closed."""
    _, body, _ = split_frontmatter(content)
    return body


def _parse_bool_scalar(raw: str) -> bool | None:
    cleaned = _unquote(_strip_inline_comment(raw).strip()).strip().lower()
    if cleaned in ("true", "yes", "on", "1"):
        return True
    if cleaned in ("false", "no", "off", "0"):
        return False
    return None


def parse_workflow_capabilities(content: str) -> WorkflowCapabilities:
    """Parse optional workflow capability flags from leading YAML frontmatter.

    All fields default to ``True`` for 100% backwards compatibility.
    """
    fm_lines, _, _ = split_frontmatter(content)
    if not fm_lines:
        return WorkflowCapabilities()

    values: dict[str, bool] = {
        "require_context_manifests": True,
        "require_branch_on_archive": True,
        "subagents": True,
    }

    for raw in fm_lines:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#") or ":" not in stripped:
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


def normalize_platform_name(name: str) -> str:
    """Normalize a platform display name or id for case/punctuation-insensitive matching."""
    return name.strip().lower().replace("-", "").replace("_", "").replace(" ", "")


def parse_platform_marker(line: str) -> tuple[bool, list[str]] | None:
    """Parse a platform marker line (``[A, B]`` or ``[/A, B]``).

    Returns ``(is_closing, [platform_names])`` if ``line`` is a marker, else ``None``.
    """
    m = _PLATFORM_MARKER_RE.match(line)
    if not m:
        return None
    raw_body = m.group(2).strip()
    if (
        ":" in raw_body
        or raw_body == "trellis-continuation"
        or raw_body.startswith(("trellis-continuation ", "trellis-continuation\t"))
        or raw_body == "workflow-state"
        or raw_body.startswith(("workflow-state ", "workflow-state\t"))
    ):
        return None
    names = [p.strip() for p in raw_body.split(",") if p.strip()]
    if not names:
        return None
    return m.group(1) == "/", names


def mask_html_comments(lines: list[str]) -> list[str]:
    """Strip HTML comments (whole-line, inline, and multi-line) outside code fences.

    Preserves line count so 1-based line numbers remain exact. Mirrors TS
    ``workflow-validator.ts:maskHtmlComments``.
    """
    result: list[str] = []
    fence = FenceState()
    in_comment = False

    for line in lines:
        if not in_comment and (update_fence_state(line, fence) or fence.in_fence):
            result.append(line)
            continue

        out_parts: list[str] = []
        cursor = 0
        line_len = len(line)
        while cursor < line_len:
            if in_comment:
                end_idx = line.find("-->", cursor)
                if end_idx == -1:
                    cursor = line_len
                else:
                    in_comment = False
                    cursor = end_idx + 3
            else:
                start_idx = line.find("<!--", cursor)
                if start_idx == -1:
                    out_parts.append(line[cursor:])
                    cursor = line_len
                else:
                    out_parts.append(line[cursor:start_idx])
                    in_comment = True
                    cursor = start_idx + 4
        result.append("".join(out_parts))

    return result
