#!/usr/bin/env python3
"""Deterministic health and drift checker for `.trellis/spec/` guidelines.

Checks (zero external dependencies, Python 3.9+):
- Per-file size budgets against `context_injection.max_file_bytes` (hard cap, default 32768)
  and `spec_injection.max_spec_chars` (soft cap, default 9400)
- Unindexed orphan spec files (not referenced in any `.trellis/spec/**/index.md`)
- Broken relative Markdown links inside spec files
- Dead frontmatter `paths:` globs that match zero repository files
- Clutter: `.DS_Store` files under `.trellis/` and excess `.trellis/.backup-*` directories
- Optional drift signals (`check_drift=True` / `--drift`):
  - `staleSpecs`: code evolved after a spec's baseline timestamp (git commit or mtime fallback)
  - `deadCodeRefs`: backtick-quoted repo-relative source/config paths that no longer exist
  - `overlappingGlobs`: non-index specs whose `paths:` globs match the same repo files
  - `placeholders`: residual template placeholders outside fenced code blocks

Provides:
    analyze_spec_health           - Pure report builder returning SpecHealthReport
    format_spec_health_one_liner  - Concise one-line warning (None when healthy)
    get_spec_health_summary       - Fast summary helper for session context output
    cmd_spec_check                - CLI handler for `task.py spec-check`
"""

from __future__ import annotations

import argparse
import json
import os
import re
import time
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, overload
from urllib.parse import unquote

from .config import (
    get_context_injection_limits,
    get_spec_soft_max_chars,
    get_update_max_backups,
)
from .git import run_git
from .log import Colors, colored
from .paths import DIR_SPEC, DIR_WORKFLOW, get_repo_root, resolve_roots

SpecSizeStatus = Literal["ok", "soft_oversized", "oversized"]
TimestampSource = Literal["git", "mtime"]

DEFAULT_STALE_COMMITS_THRESHOLD = 5
DEFAULT_STALE_DAYS_THRESHOLD = 14
DEFAULT_MAX_OVERLAPPING_PAIRS = 20
_GIT_PATHSPEC_CHUNK = 200
_OVERLAP_SAMPLE_LIMIT = 5

_BACKUP_DIR_RE = re.compile(r"^\.backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$")
_MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
_INLINE_CODE_RE = re.compile(r"`[^`]*`")
_INLINE_CODE_SPAN_RE = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")
_FENCE_OPEN_RE = re.compile(r"^(`{3,}|~{3,})")
_INDEX_MD_REF_RE = re.compile(
    r"(?:^|[\s`(\[])(?:\./)?([A-Za-z0-9_./%+-]+\.md)(?=$|[\s`)\]#?,;:])"
)
_LINE_ANCHOR_SUFFIX_RE = re.compile(r"(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$")
_PLACEHOLDER_RE = re.compile(
    r"(?:to\s+be\s+filled|todo:\s*fill|<!--\s*placeholder\b|\[placeholder\])",
    re.IGNORECASE,
)

_SKIP_WALK_DIRS = frozenset(
    {
        ".git",
        ".trellis",
        "node_modules",
        "target",
        ".build",
        "build",
        "dist",
        "__pycache__",
        ".next",
        "vendor",
        "DerivedData",
    }
)

_CODE_REF_EXTENSIONS = frozenset(
    {
        ".ts",
        ".tsx",
        ".mts",
        ".cts",
        ".js",
        ".jsx",
        ".mjs",
        ".cjs",
        ".py",
        ".pyi",
        ".java",
        ".kt",
        ".kts",
        ".scala",
        ".groovy",
        ".go",
        ".rs",
        ".c",
        ".cc",
        ".cpp",
        ".cxx",
        ".h",
        ".hpp",
        ".cs",
        ".swift",
        ".m",
        ".mm",
        ".rb",
        ".php",
        ".ex",
        ".exs",
        ".dart",
        ".lua",
        ".zig",
        ".vue",
        ".svelte",
        ".astro",
        ".html",
        ".htm",
        ".css",
        ".scss",
        ".sass",
        ".less",
        ".sql",
        ".graphql",
        ".gql",
        ".proto",
        ".sh",
        ".bash",
        ".zsh",
        ".ps1",
        ".json",
        ".jsonc",
        ".yaml",
        ".yml",
        ".toml",
        ".xml",
        ".ini",
        ".properties",
        ".gradle",
        ".cmake",
        ".prisma",
    }
)

_COMMIT_SENTINEL_PREFIX = "__TRELLIS_COMMIT__\x00"
_CODE_REF_SKIP_CHARS_RE = re.compile(r"[\s<>\"'{}*?\[\]()|;,=\\$]")
_EXAMPLE_PATH_PREFIXES = (
    "path/to/",
    "example/",
    "examples/",
    f"{DIR_WORKFLOW}/tasks/",
    f"{DIR_WORKFLOW}/workspace/",
    f"{DIR_WORKFLOW}/.runtime/",
)


@dataclass(frozen=True)
class SpecFileReport:
    path: str
    bytes: int
    chars: int
    lines: int
    is_index: bool
    globs: tuple[str, ...]
    status: SpecSizeStatus


@dataclass(frozen=True)
class BrokenLink:
    source: str
    target: str


@dataclass(frozen=True)
class DeadGlob:
    source: str
    pattern: str


@dataclass(frozen=True)
class StaleSpec:
    path: str
    commits_behind: int
    days_stale: int
    spec_updated_at: str
    latest_code_commit_at: str
    timestamp_source: TimestampSource
    matched_file_count: int


@dataclass(frozen=True)
class DeadCodeRef:
    source: str
    target: str


@dataclass(frozen=True)
class OverlappingGlob:
    spec_a: str
    spec_b: str
    overlap_count: int
    sample_files: tuple[str, ...]


@dataclass(frozen=True)
class PlaceholderHit:
    source: str
    line: int
    match: str


@dataclass(frozen=True)
class SpecHealthReport:
    hard_max_bytes: int
    soft_max_chars: int
    max_update_backups: int
    files: tuple[SpecFileReport, ...]
    orphans: tuple[str, ...]
    broken_links: tuple[BrokenLink, ...]
    dead_globs: tuple[DeadGlob, ...]
    ds_store_files: tuple[str, ...]
    backup_count: int
    drift_checked: bool = False
    stale_specs: tuple[StaleSpec, ...] = ()
    dead_code_refs: tuple[DeadCodeRef, ...] = ()
    overlapping_globs: tuple[OverlappingGlob, ...] = ()
    placeholders: tuple[PlaceholderHit, ...] = ()

    @property
    def oversized_files(self) -> list[SpecFileReport]:
        return [f for f in self.files if f.status == "oversized"]

    @property
    def soft_oversized_files(self) -> list[SpecFileReport]:
        return [f for f in self.files if f.status == "soft_oversized"]

    @property
    def excess_backups(self) -> int:
        if self.max_update_backups <= 0:
            return 0
        return max(0, self.backup_count - self.max_update_backups)

    @property
    def hard_issue_count(self) -> int:
        return (
            len(self.oversized_files)
            + len(self.broken_links)
            + len(self.orphans)
            + len(self.dead_globs)
        )

    @property
    def drift_issue_count(self) -> int:
        return (
            len(self.stale_specs)
            + len(self.dead_code_refs)
            + len(self.overlapping_globs)
            + len(self.placeholders)
        )

    @property
    def total_issue_count(self) -> int:
        return (
            self.hard_issue_count
            + len(self.soft_oversized_files)
            + len(self.ds_store_files)
            + (1 if self.excess_backups > 0 else 0)
            + self.drift_issue_count
        )

    def to_dict(self) -> dict[str, object]:
        return {
            "limits": {
                "hardMaxBytes": self.hard_max_bytes,
                "softMaxChars": self.soft_max_chars,
                "maxUpdateBackups": self.max_update_backups,
            },
            "summary": {
                "totalSpecs": len(self.files),
                "totalBytes": sum(f.bytes for f in self.files),
                "totalChars": sum(f.chars for f in self.files),
                "totalLines": sum(f.lines for f in self.files),
                "oversizedCount": len(self.oversized_files),
                "softOversizedCount": len(self.soft_oversized_files),
                "orphanCount": len(self.orphans),
                "brokenLinkCount": len(self.broken_links),
                "deadGlobCount": len(self.dead_globs),
                "dsStoreCount": len(self.ds_store_files),
                "backupCount": self.backup_count,
                "excessBackups": self.excess_backups,
                "driftChecked": self.drift_checked,
                "staleSpecCount": len(self.stale_specs),
                "deadCodeRefCount": len(self.dead_code_refs),
                "overlappingGlobCount": len(self.overlapping_globs),
                "placeholderCount": len(self.placeholders),
                "driftIssues": self.drift_issue_count,
                "totalIssues": self.total_issue_count,
            },
            "oversized": [
                {
                    "path": f.path,
                    "bytes": f.bytes,
                    "chars": f.chars,
                    "lines": f.lines,
                }
                for f in self.oversized_files
            ],
            "softOversized": [
                {
                    "path": f.path,
                    "bytes": f.bytes,
                    "chars": f.chars,
                    "lines": f.lines,
                }
                for f in self.soft_oversized_files
            ],
            "orphans": list(self.orphans),
            "brokenLinks": [
                {"source": b.source, "target": b.target} for b in self.broken_links
            ],
            "deadGlobs": [
                {"source": d.source, "pattern": d.pattern} for d in self.dead_globs
            ],
            "dsStoreFiles": list(self.ds_store_files),
            "staleSpecs": [
                {
                    "path": s.path,
                    "commitsBehind": s.commits_behind,
                    "daysStale": s.days_stale,
                    "specUpdatedAt": s.spec_updated_at,
                    "latestCodeCommitAt": s.latest_code_commit_at,
                    "timestampSource": s.timestamp_source,
                    "matchedFileCount": s.matched_file_count,
                }
                for s in self.stale_specs
            ],
            "deadCodeRefs": [
                {"source": r.source, "target": r.target} for r in self.dead_code_refs
            ],
            "overlappingGlobs": [
                {
                    "specA": o.spec_a,
                    "specB": o.spec_b,
                    "overlapCount": o.overlap_count,
                    "sampleFiles": list(o.sample_files),
                }
                for o in self.overlapping_globs
            ],
            "placeholders": [
                {"source": p.source, "line": p.line, "match": p.match}
                for p in self.placeholders
            ],
        }


# =============================================================================
# Frontmatter, Markdown Body & Glob Matching
# =============================================================================


def _strip_quotes(raw: str) -> str:
    s = raw.strip()
    if len(s) >= 2 and (
        (s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")
    ):
        return s[1:-1].strip()
    return s


def _strip_inline_comment(raw: str) -> str:
    in_single = False
    in_double = False
    for idx, ch in enumerate(raw):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            return raw[:idx].strip()
    return raw.strip()


def _split_inline_yaml_list(inner: str) -> list[str]:
    """Split a YAML inline list body on top-level commas (respecting quotes and `{a,b}` braces)."""
    parts: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    brace_depth = 0
    for ch in inner:
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
        elif ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
        elif ch == "{" and not in_single and not in_double:
            brace_depth += 1
            buf.append(ch)
        elif ch == "}" and not in_single and not in_double:
            brace_depth = max(0, brace_depth - 1)
            buf.append(ch)
        elif ch == "," and not in_single and not in_double and brace_depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))
    return parts


def _count_lines_fast(text: str) -> int:
    if not text:
        return 0
    if "\r" not in text:
        count = text.count("\n")
        return count if text[-1] == "\n" else count + 1
    return len(text.splitlines())


def _extract_frontmatter_paths_from_lines(lines: list[str]) -> tuple[str, ...]:
    """Extract `paths:` glob list from pre-split leading YAML frontmatter lines."""
    if not lines or lines[0].strip() != "---":
        return ()

    fm_lines: list[str] = []
    closed = False
    for line in lines[1:]:
        if line.strip() in ("---", "..."):
            closed = True
            break
        fm_lines.append(line)
    if not closed:
        return ()

    paths: list[str] = []
    in_paths = False
    paths_indent = 0

    for raw in fm_lines:
        stripped = raw.strip()
        if not stripped or stripped[0] == "#":
            continue
        indent = len(raw) - len(raw.lstrip(" \t"))

        if in_paths:
            if indent <= paths_indent and stripped[0] != "-":
                in_paths = False
            elif stripped[0] == "-":
                item = _strip_quotes(_strip_inline_comment(stripped[1:].strip()))
                if item:
                    paths.append(item)
                continue

        if not in_paths and stripped.startswith("paths:"):
            rest = _strip_inline_comment(stripped[len("paths:") :].strip())
            if not rest:
                in_paths = True
                paths_indent = indent
            elif rest[0] == "[" and rest[-1] == "]":
                inner = rest[1:-1].strip()
                if inner:
                    for part in _split_inline_yaml_list(inner):
                        item = _strip_quotes(part)
                        if item:
                            paths.append(item)
            else:
                item = _strip_quotes(rest)
                if item:
                    paths.append(item)

    return tuple(paths)


def extract_frontmatter_paths(markdown: str) -> tuple[str, ...]:
    """Extract `paths:` glob list from leading YAML frontmatter."""
    if not markdown.startswith("---"):
        return ()
    return _extract_frontmatter_paths_from_lines(markdown.splitlines())


def _extract_body_lines_from_lines(lines: list[str]) -> list[tuple[int, str]]:
    """Return `(1_based_line_no, line)` outside leading frontmatter and code fences."""
    total_lines = len(lines)
    idx = 0
    if lines and lines[0].strip() == "---":
        end_idx = 1
        while end_idx < total_lines and lines[end_idx].strip() not in ("---", "..."):
            end_idx += 1
        if end_idx < total_lines:
            idx = end_idx + 1

    in_fence = False
    fence_char = ""
    fence_len = 0
    body_lines: list[tuple[int, str]] = []

    for line_no in range(idx + 1, total_lines + 1):
        line = lines[line_no - 1]
        first_raw = line[:1]
        if first_raw in ("`", "~", " ", "\t"):
            stripped = line.lstrip()
            first = stripped[:1]
            if not in_fence:
                if first in ("`", "~"):
                    fence_match = _FENCE_OPEN_RE.match(stripped)
                    if fence_match:
                        in_fence = True
                        fence_char = fence_match.group(1)[0]
                        fence_len = len(fence_match.group(1))
                        continue
            else:
                if (
                    first == fence_char
                    and stripped.startswith(fence_char * fence_len)
                    and stripped.strip(fence_char).strip() == ""
                ):
                    in_fence = False
                continue
        elif in_fence:
            continue
        body_lines.append((line_no, line))
    return body_lines


def _extract_body_lines(markdown: str) -> tuple[list[tuple[int, str]], int]:
    """Return `(body_lines, total_line_count)` outside leading frontmatter and code fences."""
    lines = markdown.splitlines()
    return _extract_body_lines_from_lines(lines), len(lines)


def _iter_body_lines(markdown: str) -> Iterator[tuple[int, str]]:
    """Yield `(1_based_line_no, line)` outside leading frontmatter and fenced code blocks."""
    body_lines, _ = _extract_body_lines(markdown)
    yield from body_lines


def _extract_relative_md_links_from_body(
    body_lines: list[tuple[int, str]],
) -> list[str]:
    """Extract relative `.md` targets from pre-filtered body lines."""
    targets: list[str] = []
    for _, line in body_lines:
        if "](" not in line:
            continue
        cleaned = _INLINE_CODE_RE.sub("", line) if "`" in line else line
        if "](" not in cleaned:
            continue
        for match in _MD_LINK_RE.finditer(cleaned):
            raw_target = match.group(1).strip()
            if not raw_target or raw_target[0] in ("#", "/"):
                continue
            lower = raw_target.lower()
            if lower.startswith(("http://", "https://", "mailto:", "file://")):
                continue
            target_no_frag = raw_target.split("#", 1)[0].split("?", 1)[0].strip()
            if not target_no_frag or not target_no_frag.endswith(".md"):
                continue
            if any(ch in target_no_frag for ch in ("<", ">", "{", "}", "*")):
                continue
            targets.append(target_no_frag)
    return targets


def _extract_relative_md_links(markdown: str) -> list[str]:
    """Extract relative `.md` targets outside frontmatter and code blocks."""
    body_lines, _ = _extract_body_lines(markdown)
    return _extract_relative_md_links_from_body(body_lines)


def _extract_code_path_refs_from_body(
    body_lines: list[tuple[int, str]],
    top_dirs: frozenset[str],
) -> list[str]:
    """Extract plausible repo-relative code/config file paths from pre-filtered body lines."""
    if not top_dirs:
        return []

    refs: list[str] = []
    for _, line in body_lines:
        if "`" not in line or "/" not in line:
            continue
        for match in _INLINE_CODE_SPAN_RE.finditer(line):
            raw = match.group(1).strip()
            if not raw or "/" not in raw or _CODE_REF_SKIP_CHARS_RE.search(raw):
                continue
            candidate = _LINE_ANCHOR_SUFFIX_RE.sub("", raw)
            while candidate.startswith("./"):
                candidate = candidate[2:]
            if not candidate or "/" not in candidate:
                continue
            first_ch = candidate[0]
            if first_ch in ("/", "~", "-", "@", ":", "."):
                # Allow hidden top-level repo dirs like `.github/` or `.trellis/`,
                # but reject `../` and single `.`
                if first_ch != "." or candidate.startswith("../"):
                    continue
            if "://" in candidate or "..." in candidate:
                continue
            parts = candidate.split("/")
            if "" in parts or "." in parts or ".." in parts:
                continue
            if parts[0] not in top_dirs:
                continue
            lower = candidate.lower()
            if lower.startswith(_EXAMPLE_PATH_PREFIXES):
                continue
            base = parts[-1]
            dot_idx = base.rfind(".")
            suffix = base[dot_idx:].lower() if 0 < dot_idx < len(base) - 1 else ""
            if suffix not in _CODE_REF_EXTENSIONS:
                continue
            refs.append(candidate)
    return refs


def _extract_code_path_refs(
    markdown: str,
    top_dirs: frozenset[str],
) -> list[str]:
    """Extract plausible repo-relative code/config file paths from inline backticks."""
    if not top_dirs:
        return []
    body_lines, _ = _extract_body_lines(markdown)
    return _extract_code_path_refs_from_body(body_lines, top_dirs)


def _extract_placeholders_from_body(
    body_lines: list[tuple[int, str]],
) -> list[tuple[int, str]]:
    """Extract `(line_no, matched_text)` for residual template placeholders from body lines."""
    hits: list[tuple[int, str]] = []
    for line_no, line in body_lines:
        low = line.lower()
        if "fill" not in low and "placeholder" not in low:
            continue
        cleaned = _INLINE_CODE_RE.sub("", line) if "`" in line else line
        match = _PLACEHOLDER_RE.search(cleaned)
        if match:
            hits.append((line_no, match.group(0)))
    return hits


def _extract_placeholders(markdown: str) -> list[tuple[int, str]]:
    """Extract `(line_no, matched_text)` for residual template placeholders outside code."""
    body_lines, _ = _extract_body_lines(markdown)
    return _extract_placeholders_from_body(body_lines)


class _PathContainmentCache:
    """Per-call lexical containment & symlink-aware resolution cache.

    Avoids redundant `realpath`/`readlink` syscalls on regular paths while still
    resolving symlinks and rejecting any path that escapes `root_resolved_str`.
    """

    __slots__ = (
        "root_resolved_str",
        "root_prefix",
        "root_prefix_len",
        "dir_realpath_cache",
        "islink_cache",
        "exists_cache",
    )

    def __init__(self, root_resolved_str: str) -> None:
        self.root_resolved_str = root_resolved_str
        if root_resolved_str.endswith(os.sep):
            self.root_prefix = root_resolved_str
        else:
            self.root_prefix = root_resolved_str + os.sep
        self.root_prefix_len = len(self.root_prefix)
        self.dir_realpath_cache: dict[str, str] = {root_resolved_str: root_resolved_str}
        self.islink_cache: dict[str, bool] = {}
        self.exists_cache: dict[str, bool] = {}

    def is_within_root(self, candidate: str) -> bool:
        return candidate == self.root_resolved_str or candidate.startswith(
            self.root_prefix
        )

    def realpath_dir(self, dir_path: str) -> str:
        cached = self.dir_realpath_cache.get(dir_path)
        if cached is not None:
            return cached
        resolved = os.path.realpath(dir_path)
        self.dir_realpath_cache[dir_path] = resolved
        return resolved

    def is_symlink(self, path_str: str) -> bool:
        cached = self.islink_cache.get(path_str)
        if cached is not None:
            return cached
        try:
            flag = os.path.islink(path_str)
        except OSError:
            flag = False
        self.islink_cache[path_str] = flag
        return flag

    def exists(self, path_str: str) -> bool:
        cached = self.exists_cache.get(path_str)
        if cached is not None:
            return cached
        flag = os.path.exists(path_str)
        self.exists_cache[path_str] = flag
        return flag

    def resolve_relative(self, source_dir_str: str, target: str) -> str | None:
        decoded = (
            unquote(target).replace("\\", "/")
            if ("%" in target or "\\" in target)
            else target
        )
        if not decoded or decoded[0] == "/":
            return None

        if decoded.startswith(f"{DIR_WORKFLOW}/"):
            raw_base = self.root_resolved_str
        else:
            raw_base = source_dir_str

        real_base = self.realpath_dir(raw_base)
        if not self.is_within_root(real_base):
            return None

        # Fast path for plain sibling filenames (no `/`, `.`, or `..`).
        if "/" not in decoded and decoded not in (".", ".."):
            candidate = (
                real_base + decoded
                if real_base.endswith(os.sep)
                else real_base + os.sep + decoded
            )
            if self.is_symlink(candidate):
                resolved = os.path.realpath(candidate)
                return resolved if self.is_within_root(resolved) else None
            return candidate if self.is_within_root(candidate) else None

        # Walk segments from canonical `real_base`. Because `real_base` contains
        # zero symlinks, `dirname(cur)` is POSIX-exact until a symlink segment is
        # encountered, at which point we fall back to `os.path.realpath`.
        cur = real_base
        sep = os.sep
        for seg in decoded.split("/"):
            if not seg or seg == ".":
                continue
            if seg == "..":
                cur = os.path.dirname(cur)
                continue
            nxt = cur + seg if cur.endswith(sep) else cur + sep + seg
            if self.is_symlink(nxt):
                resolved = os.path.realpath(os.path.join(raw_base, decoded))
                return resolved if self.is_within_root(resolved) else None
            cur = nxt

        return cur if self.is_within_root(cur) else None

    def rel_posix(self, resolved_abs: str) -> str:
        if resolved_abs == self.root_resolved_str:
            return ""
        rel = resolved_abs[self.root_prefix_len :]
        return rel.replace("\\", "/") if os.sep == "\\" else rel


def _resolve_link_within_root(
    root_resolved: Path,
    source_dir: Path,
    target: str,
    *,
    _cache: _PathContainmentCache | None = None,
) -> Path | None:
    """Resolve a relative Markdown target inside `root_resolved`; return None if it escapes."""
    cache = (
        _cache
        if _cache is not None
        else _PathContainmentCache(os.path.realpath(str(root_resolved)))
    )
    resolved = cache.resolve_relative(str(source_dir), target)
    return Path(resolved) if resolved is not None else None


def _normalize_rel_path(raw: str) -> str:
    norm = raw.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm


def _find_matching_brace(pattern: str, open_idx: int) -> int | None:
    depth = 0
    for idx in range(open_idx, len(pattern)):
        if pattern[idx] == "{":
            depth += 1
        elif pattern[idx] == "}":
            depth -= 1
            if depth == 0:
                return idx
    return None


def _split_brace_alternatives(inner: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    depth = 0
    for ch in inner:
        if ch == "{":
            depth += 1
            buf.append(ch)
        elif ch == "}":
            depth = max(0, depth - 1)
            buf.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    parts.append("".join(buf))
    return parts


def _glob_segment_to_regex(pattern: str) -> str:
    out: list[str] = []
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "*":
            if i + 1 < n and pattern[i + 1] == "*":
                if i + 2 < n and pattern[i + 2] == "/":
                    out.append("(?:.*/)?")
                    i += 3
                else:
                    out.append(".*")
                    i += 2
            else:
                out.append("[^/]*")
                i += 1
        elif ch == "?":
            out.append("[^/]")
            i += 1
        elif ch == "{":
            close_idx = _find_matching_brace(pattern, i)
            if close_idx is not None:
                alts = _split_brace_alternatives(pattern[i + 1 : close_idx])
                out.append(
                    "(?:" + "|".join(_glob_segment_to_regex(a) for a in alts) + ")"
                )
                i = close_idx + 1
            else:
                out.append(r"\{")
                i += 1
        elif ch in ".+^$()|[]\\}":
            out.append("\\" + ch)
            i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def compile_glob(pattern: str) -> re.Pattern[str] | None:
    """Compile a POSIX glob (`*`, `**`, `?`, `{a,b}`) into a regex."""
    norm = _normalize_rel_path(pattern)
    if not norm:
        return None
    try:
        return re.compile("^" + _glob_segment_to_regex(norm) + "$")
    except re.error:
        return None


def _list_repo_files(repo_root: Path) -> list[str]:
    """List repository relative paths via `git ls-files` (UTF-8 unescaped + untracked) with walk fallback."""
    rc, out, _ = run_git(
        [
            "-c",
            "core.quotepath=false",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
        ],
        cwd=repo_root,
        timeout=3.0,
    )
    if rc == 0 and out.strip():
        seen: set[str] = set()
        git_files: list[str] = []
        for line in out.splitlines():
            if not line.strip():
                continue
            norm = _normalize_rel_path(line)
            if norm.startswith(".trellis/") or norm in seen:
                continue
            seen.add(norm)
            git_files.append(norm)
        return git_files

    files: list[str] = []
    for root, dirs, filenames in os.walk(repo_root):
        dirs[:] = [
            d for d in dirs if d not in _SKIP_WALK_DIRS and not d.startswith(".backup-")
        ]
        root_path = Path(root)
        for name in filenames:
            if name == ".DS_Store":
                continue
            rel = _normalize_rel_path(str((root_path / name).relative_to(repo_root)))
            files.append(rel)
    return files


def _list_top_level_dirs(repo_root: Path) -> frozenset[str]:
    """Return non-hidden immediate subdirectory names under `repo_root`."""
    dirs: set[str] = set()
    try:
        for entry in repo_root.iterdir():
            if entry.name.startswith("."):
                continue
            if entry.is_dir():
                dirs.add(entry.name)
    except OSError:
        return frozenset()
    return frozenset(dirs)


# =============================================================================
# Drift Analysis Helpers (invoked only when `check_drift=True`)
# =============================================================================


def _format_utc_date(timestamp: int) -> str:
    return datetime.fromtimestamp(timestamp, tz=timezone.utc).strftime("%Y-%m-%d")


def _read_spec_mtime(repo_root: Path, spec_path: str) -> int | None:
    try:
        mtime = int(os.stat(os.path.join(str(repo_root), spec_path)).st_mtime)
    except OSError:
        return None
    return mtime if mtime > 0 else None


def _build_drift_pathspecs(
    code_paths: list[str],
    *,
    include_spec_dir: str | None = None,
) -> list[str]:
    """Build bounded git pathspecs covering `code_paths` (and optional spec dir)."""
    prefix = [include_spec_dir] if include_spec_dir else []
    max_code = max(1, _GIT_PATHSPEC_CHUNK - len(prefix))
    if len(code_paths) <= max_code:
        return prefix + code_paths

    parent_dirs = sorted(
        {p.rsplit("/", 1)[0] for p in code_paths if "/" in p}
        | {p for p in code_paths if "/" not in p}
    )
    if len(parent_dirs) <= max_code:
        return prefix + parent_dirs

    top_dirs = sorted({p.split("/", 1)[0] for p in code_paths})
    if len(top_dirs) <= max_code:
        return prefix + top_dirs

    return []


def _collect_spec_git_timestamps(
    repo_root: Path,
    tracked_spec_paths: list[str],
) -> dict[str, int]:
    """Collect latest git commit timestamp for each tracked spec in a single stream."""
    timestamps: dict[str, int] = {}
    if not tracked_spec_paths:
        return timestamps
    remaining = set(tracked_spec_paths)
    pathspecs = _build_drift_pathspecs(
        tracked_spec_paths, include_spec_dir=f"{DIR_WORKFLOW}/{DIR_SPEC}"
    )
    cmd = [
        "-c",
        "core.quotepath=false",
        "log",
        "--format=__TRELLIS_COMMIT__%x00%ct",
        "--name-only",
    ]
    if pathspecs:
        cmd.append("--")
        cmd.extend(pathspecs)
    rc, out, _ = run_git(cmd, cwd=repo_root, timeout=5.0)
    if rc != 0 or not out:
        return timestamps

    current_ct: int | None = None
    for line in out.splitlines():
        if not line:
            continue
        if line.startswith(_COMMIT_SENTINEL_PREFIX):
            try:
                ct = int(line[len(_COMMIT_SENTINEL_PREFIX) :])
                current_ct = ct if ct > 0 else None
            except ValueError:
                current_ct = None
            continue
        if current_ct is None:
            continue
        norm = _normalize_rel_path(line)
        if norm in remaining:
            timestamps[norm] = current_ct
            remaining.discard(norm)
            if not remaining:
                break
    return timestamps


def _collect_stale_specs(
    repo_root: Path,
    spec_matched_files: dict[str, list[str]],
    *,
    code_root: Path | None = None,
    commits_threshold: int,
    days_threshold: int,
    now_ts: int | None = None,
) -> tuple[StaleSpec, ...]:
    """Detect specs whose matched source files accumulated commits after the spec baseline.

    Streams `git log --format=__TRELLIS_COMMIT__%x00%ct --name-only` once over the
    relevant pathspecs instead of spawning `git log` per spec and pathspec chunk.
    """
    if not spec_matched_files:
        return ()

    effective_code_root = code_root if code_root is not None else repo_root
    same_root = os.path.realpath(str(repo_root)) == os.path.realpath(
        str(effective_code_root)
    )

    spec_paths = sorted(spec_matched_files)
    valid_spec_paths = [p for p in spec_paths if spec_matched_files[p]]
    if not valid_spec_paths:
        return ()

    rc_ls, out_ls, _ = run_git(
        [
            "-c",
            "core.quotepath=false",
            "ls-files",
            "--",
            f"{DIR_WORKFLOW}/{DIR_SPEC}",
        ],
        cwd=repo_root,
        timeout=3.0,
    )
    tracked_specs: frozenset[str] = (
        frozenset(_normalize_rel_path(line) for line in out_ls.splitlines() if line.strip())
        if rc_ls == 0 and out_ls.strip()
        else frozenset()
    )

    spec_count = len(valid_spec_paths)
    spec_ts: list[int | None] = [None] * spec_count
    ts_sources: list[TimestampSource | None] = [None] * spec_count
    commits_behind: list[int] = [0] * spec_count
    latest_code_ts: list[int] = [0] * spec_count
    pending_cts: list[list[int]] = [[] for _ in range(spec_count)]
    tracked_spec_ids: dict[str, int] = {}
    is_tracked_spec: list[bool] = [False] * spec_count
    code_file_to_specs: dict[str, list[int]] = {}
    unique_code_paths: set[str] = set()

    for sid, spec_path in enumerate(valid_spec_paths):
        if spec_path in tracked_specs:
            tracked_spec_ids[spec_path] = sid
            is_tracked_spec[sid] = True
        else:
            mtime = _read_spec_mtime(repo_root, spec_path)
            if mtime is not None:
                spec_ts[sid] = mtime
                ts_sources[sid] = "mtime"
        for repo_file in spec_matched_files[spec_path]:
            unique_code_paths.add(repo_file)
            code_file_to_specs.setdefault(repo_file, []).append(sid)

    if not same_root and tracked_spec_ids:
        git_timestamps = _collect_spec_git_timestamps(
            repo_root, sorted(tracked_spec_ids)
        )
        for spec_path, sid in tracked_spec_ids.items():
            ts = git_timestamps.get(spec_path)
            if ts is not None and ts > 0:
                spec_ts[sid] = ts
                ts_sources[sid] = "git"
            else:
                mtime = _read_spec_mtime(repo_root, spec_path)
                if mtime is not None:
                    spec_ts[sid] = mtime
                    ts_sources[sid] = "mtime"
            is_tracked_spec[sid] = False
        tracked_spec_ids.clear()

    # Single `git log` stream for commit timestamps & changed files.
    # Also serves as the worktree + valid HEAD check (exits non-zero otherwise).
    include_spec_dir = (
        f"{DIR_WORKFLOW}/{DIR_SPEC}" if (same_root and tracked_spec_ids) else None
    )
    pathspecs = _build_drift_pathspecs(
        sorted(unique_code_paths), include_spec_dir=include_spec_dir
    )
    log_cmd = [
        "-c",
        "core.quotepath=false",
        "log",
        "--format=__TRELLIS_COMMIT__%x00%ct",
        "--name-only",
    ]
    if not tracked_spec_ids:
        known_ts = [t for t in spec_ts if t is not None and t > 0]
        if known_ts:
            log_cmd.append(f"--since=@{min(known_ts) + 1}")
    if pathspecs:
        log_cmd.append("--")
        log_cmd.extend(pathspecs)

    rc_log, out_log, _ = run_git(log_cmd, cwd=effective_code_root, timeout=5.0)
    if rc_log != 0:
        return ()

    current_ct: int | None = None
    seen_specs_in_commit: set[int] = set()

    for line in out_log.splitlines():
        if not line:
            continue
        if line.startswith(_COMMIT_SENTINEL_PREFIX):
            seen_specs_in_commit.clear()
            try:
                current_ct = int(line[len(_COMMIT_SENTINEL_PREFIX) :])
            except ValueError:
                current_ct = None
            continue
        if current_ct is None:
            continue
        norm_file = _normalize_rel_path(line)

        tracked_sid = tracked_spec_ids.get(norm_file)
        if tracked_sid is not None and spec_ts[tracked_sid] is None and current_ct > 0:
            spec_ts[tracked_sid] = current_ct
            ts_sources[tracked_sid] = "git"
            buffered = pending_cts[tracked_sid]
            if buffered:
                for pct in buffered:
                    if pct > current_ct:
                        commits_behind[tracked_sid] += 1
                        if pct > latest_code_ts[tracked_sid]:
                            latest_code_ts[tracked_sid] = pct
                buffered.clear()

        sids = code_file_to_specs.get(norm_file)
        if sids is None:
            continue
        for sid in sids:
            if sid in seen_specs_in_commit:
                continue
            seen_specs_in_commit.add(sid)
            base_ts = spec_ts[sid]
            if base_ts is None:
                if is_tracked_spec[sid]:
                    pending_cts[sid].append(current_ct)
            elif current_ct > base_ts:
                commits_behind[sid] += 1
                if current_ct > latest_code_ts[sid]:
                    latest_code_ts[sid] = current_ct

    # Fallback to mtime for any tracked spec absent from the git log stream.
    for spec_path, sid in tracked_spec_ids.items():
        if spec_ts[sid] is None:
            mtime = _read_spec_mtime(repo_root, spec_path)
            if mtime is not None:
                spec_ts[sid] = mtime
                ts_sources[sid] = "mtime"
                for pct in pending_cts[sid]:
                    if pct > mtime:
                        commits_behind[sid] += 1
                        if pct > latest_code_ts[sid]:
                            latest_code_ts[sid] = pct
            pending_cts[sid].clear()

    effective_now = int(time.time()) if now_ts is None else now_ts
    stale: list[StaleSpec] = []

    for sid, spec_path in enumerate(valid_spec_paths):
        base_ts = spec_ts[sid]
        source = ts_sources[sid]
        if base_ts is None or source is None:
            continue
        behind = commits_behind[sid]
        code_ts = latest_code_ts[sid]
        if behind < commits_threshold or code_ts <= base_ts:
            continue
        days_stale = max(0, (max(effective_now, code_ts) - base_ts) // 86400)
        if days_stale < days_threshold:
            continue
        stale.append(
            StaleSpec(
                path=spec_path,
                commits_behind=behind,
                days_stale=days_stale,
                spec_updated_at=_format_utc_date(base_ts),
                latest_code_commit_at=_format_utc_date(code_ts),
                timestamp_source=source,
                matched_file_count=len(spec_matched_files[spec_path]),
            )
        )

    stale.sort(key=lambda s: (-s.commits_behind, -s.days_stale, s.path))
    return tuple(stale)


def _collect_dead_code_refs(
    code_cache: _PathContainmentCache,
    spec_body_lines: list[tuple[str, list[tuple[int, str]]]],
    top_dirs: frozenset[str],
) -> tuple[DeadCodeRef, ...]:
    """Find backtick-quoted repo-relative source/config paths that do not exist on disk."""
    if not top_dirs or not spec_body_lines:
        return ()

    dead: list[DeadCodeRef] = []
    seen: set[tuple[str, str]] = set()
    root_dir = code_cache.root_resolved_str
    for spec_path, body_lines in spec_body_lines:
        for ref in _extract_code_path_refs_from_body(body_lines, top_dirs):
            key = (spec_path, ref)
            if key in seen:
                continue
            resolved = code_cache.resolve_relative(root_dir, ref)
            if resolved is None:
                continue
            if not code_cache.exists(resolved):
                seen.add(key)
                dead.append(DeadCodeRef(source=spec_path, target=ref))
    return tuple(dead)


def _collect_overlapping_globs(
    spec_matched_files: dict[str, list[str]],
    index_paths: set[str],
    *,
    max_pairs: int = DEFAULT_MAX_OVERLAPPING_PAIRS,
) -> tuple[OverlappingGlob, ...]:
    """Aggregate pairs of non-index specs whose `paths:` globs match the same repo files."""
    file_to_specs: dict[str, set[str]] = {}
    for spec_path, matched_files in spec_matched_files.items():
        if spec_path in index_paths:
            continue
        for repo_file in matched_files:
            file_to_specs.setdefault(repo_file, set()).add(spec_path)

    pair_files: dict[tuple[str, str], list[str]] = {}
    for repo_file, specs in file_to_specs.items():
        if len(specs) <= 1:
            continue
        ordered = sorted(specs)
        for i in range(len(ordered)):
            for j in range(i + 1, len(ordered)):
                pair_files.setdefault((ordered[i], ordered[j]), []).append(repo_file)

    overlaps: list[OverlappingGlob] = []
    for (spec_a, spec_b), files in pair_files.items():
        sorted_files = sorted(files)
        overlaps.append(
            OverlappingGlob(
                spec_a=spec_a,
                spec_b=spec_b,
                overlap_count=len(sorted_files),
                sample_files=tuple(sorted_files[:_OVERLAP_SAMPLE_LIMIT]),
            )
        )

    overlaps.sort(key=lambda o: (-o.overlap_count, o.spec_a, o.spec_b))
    return tuple(overlaps[:max_pairs])


def _collect_placeholders(
    spec_body_lines: list[tuple[str, list[tuple[int, str]]]],
) -> tuple[PlaceholderHit, ...]:
    """Find residual template placeholders across spec bodies (outside code blocks)."""
    hits: list[PlaceholderHit] = []
    for spec_path, body_lines in spec_body_lines:
        for line_no, matched in _extract_placeholders_from_body(body_lines):
            hits.append(PlaceholderHit(source=spec_path, line=line_no, match=matched))
    return tuple(hits)


# =============================================================================
# Core Analyzer
# =============================================================================


def analyze_spec_health(
    repo_root: Path | None = None,
    *,
    code_root: Path | None = None,
    check_dead_globs: bool = True,
    check_drift: bool = False,
    stale_commits_threshold: int = DEFAULT_STALE_COMMITS_THRESHOLD,
    stale_days_threshold: int = DEFAULT_STALE_DAYS_THRESHOLD,
) -> SpecHealthReport:
    """Analyze `.trellis/spec/` health and optional drift signals."""
    if repo_root is None and code_root is None:
        roots = resolve_roots()
        root = roots.trellis_root
        effective_code_root = roots.code_root
    elif repo_root is None and code_root is not None:
        roots = resolve_roots(code_root)
        root = roots.trellis_root
        effective_code_root = code_root
    else:
        assert repo_root is not None
        root = repo_root
        effective_code_root = code_root if code_root is not None else repo_root
    workflow_dir = root / DIR_WORKFLOW
    spec_root = workflow_dir / DIR_SPEC

    hard_max_bytes = get_context_injection_limits(root).get("max_file_bytes", 32768)
    soft_max_chars = get_spec_soft_max_chars(root)
    if hard_max_bytes > 0 and soft_max_chars > hard_max_bytes:
        soft_max_chars = hard_max_bytes
    max_update_backups = get_update_max_backups(root)

    # Count timestamped update backups under .trellis/
    backup_count = 0
    ds_store_files: list[str] = []
    if workflow_dir.is_dir():
        try:
            for entry in sorted(workflow_dir.iterdir(), key=lambda p: p.name):
                if entry.is_symlink():
                    continue
                if entry.name == ".DS_Store" and entry.is_file():
                    ds_store_files.append(f"{DIR_WORKFLOW}/.DS_Store")
                elif entry.is_dir() and _BACKUP_DIR_RE.match(entry.name):
                    backup_count += 1
        except OSError:
            pass

    if not spec_root.is_dir():
        return SpecHealthReport(
            hard_max_bytes=hard_max_bytes,
            soft_max_chars=soft_max_chars,
            max_update_backups=max_update_backups,
            files=(),
            orphans=(),
            broken_links=(),
            dead_globs=(),
            ds_store_files=tuple(ds_store_files),
            backup_count=backup_count,
            drift_checked=check_drift,
        )

    root_resolved_str = os.path.realpath(str(root))
    path_cache = _PathContainmentCache(root_resolved_str)
    root_str = str(root)
    root_str_prefix = root_str if root_str.endswith(os.sep) else root_str + os.sep
    root_str_prefix_len = len(root_str_prefix)
    file_reports: list[SpecFileReport] = []
    spec_body_lines: list[tuple[str, list[tuple[int, str]]]] = []
    index_paths: set[str] = set()
    has_any_index = False
    indexed_targets: set[str] = set()
    broken_links: list[BrokenLink] = []
    seen_broken: set[tuple[str, str]] = set()
    globs_to_check: list[tuple[str, str]] = []

    # Pre-seed the canonical spec tree via `os.scandir` (uses `d_type`, zero extra
    # `lstat`/`stat` syscalls on APFS) so sibling link checks avoid syscalls.
    spec_root_str = str(spec_root)
    spec_root_resolved = os.path.join(root_resolved_str, DIR_WORKFLOW, DIR_SPEC)
    dir_entries_to_process: list[tuple[str, str, list[tuple[str, str, bool]]]] = []
    scan_stack: list[tuple[str, str]] = [(spec_root_str, spec_root_resolved)]
    # Check ancestor symlink status once so canonical dir cache stays exact.
    spec_tree_is_canonical = path_cache.realpath_dir(spec_root_str) == spec_root_resolved

    while scan_stack:
        cur_walk, cur_real = scan_stack.pop()
        if spec_tree_is_canonical:
            path_cache.dir_realpath_cache[cur_walk] = cur_real
            path_cache.dir_realpath_cache[cur_real] = cur_real
        subdirs: list[tuple[str, str]] = []
        files_in_dir: list[tuple[str, str, bool]] = []
        try:
            with os.scandir(cur_walk) as it:
                for entry in it:
                    name = entry.name
                    if name.startswith(".") and name != ".DS_Store":
                        continue
                    is_sym = entry.is_symlink()
                    full_entry = cur_walk + os.sep + name
                    real_entry = cur_real + os.sep + name
                    if spec_tree_is_canonical:
                        path_cache.islink_cache[real_entry] = is_sym
                        if not is_sym:
                            path_cache.exists_cache[real_entry] = True
                    path_cache.islink_cache[full_entry] = is_sym
                    if not is_sym and entry.is_dir(follow_symlinks=False):
                        subdirs.append((full_entry, real_entry))
                    elif is_sym or entry.is_file(follow_symlinks=False):
                        files_in_dir.append((name, full_entry, is_sym))
        except OSError:
            continue
        subdirs.sort(key=lambda item: item[0])
        files_in_dir.sort(key=lambda item: item[0])
        dir_entries_to_process.append((cur_walk, cur_real, files_in_dir))
        for item in reversed(subdirs):
            scan_stack.append(item)

    for walk_root, _walk_real, files_in_dir in dir_entries_to_process:
        for name, full_str, is_sym in files_in_dir:
            if full_str.startswith(root_str_prefix):
                rel_posix = full_str[root_str_prefix_len:]
                if os.sep != "/":
                    rel_posix = rel_posix.replace(os.sep, "/")
            else:
                rel_posix = _normalize_rel_path(os.path.relpath(full_str, root_str))
            if name == ".DS_Store":
                ds_store_files.append(rel_posix)
                continue
            if not name.endswith(".md") or is_sym:
                continue

            try:
                fd = os.open(full_str, os.O_RDONLY)
                try:
                    chunks: list[bytes] = []
                    while True:
                        chunk = os.read(fd, 65536)
                        if not chunk:
                            break
                        chunks.append(chunk)
                    raw_bytes = chunks[0] if len(chunks) == 1 else b"".join(chunks)
                finally:
                    os.close(fd)
            except OSError:
                continue

            text = raw_bytes.decode("utf-8", errors="replace")
            byte_len = len(raw_bytes)
            char_len = len(text)
            is_index = name == "index.md"
            has_frontmatter = text.startswith("---")
            need_body_lines = check_drift or ("](" in text)
            if need_body_lines:
                split_lines = text.splitlines()
                line_count = len(split_lines)
                globs = (
                    _extract_frontmatter_paths_from_lines(split_lines)
                    if has_frontmatter
                    else ()
                )
                body_lines = _extract_body_lines_from_lines(split_lines)
            else:
                line_count = _count_lines_fast(text)
                globs = (
                    extract_frontmatter_paths(text)
                    if has_frontmatter
                    else ()
                )
                body_lines = []

            status: SpecSizeStatus = "ok"
            if hard_max_bytes > 0 and byte_len > hard_max_bytes:
                status = "oversized"
            elif soft_max_chars > 0 and char_len > soft_max_chars:
                status = "soft_oversized"

            file_reports.append(
                SpecFileReport(
                    path=rel_posix,
                    bytes=byte_len,
                    chars=char_len,
                    lines=line_count,
                    is_index=is_index,
                    globs=globs,
                    status=status,
                )
            )
            if check_drift:
                spec_body_lines.append((rel_posix, body_lines))

            extracted_links = (
                _extract_relative_md_links_from_body(body_lines)
                if body_lines
                else []
            )

            if is_index:
                has_any_index = True
                index_paths.add(rel_posix)
                for ref_match in _INDEX_MD_REF_RE.finditer(text):
                    resolved_ref = path_cache.resolve_relative(
                        walk_root, ref_match.group(1)
                    )
                    if resolved_ref is not None:
                        indexed_targets.add(path_cache.rel_posix(resolved_ref))

            for target in extracted_links:
                candidate = path_cache.resolve_relative(walk_root, target)
                if is_index and candidate is not None:
                    indexed_targets.add(path_cache.rel_posix(candidate))
                if candidate is None or not path_cache.exists(candidate):
                    key = (rel_posix, target)
                    if key not in seen_broken:
                        seen_broken.add(key)
                        broken_links.append(BrokenLink(source=rel_posix, target=target))

            for pattern in globs:
                globs_to_check.append((rel_posix, pattern))

    # Orphan detection via resolved link/reference paths from every index.md
    orphans: list[str] = []
    if has_any_index:
        for item in file_reports:
            if item.is_index:
                continue
            if item.path not in indexed_targets:
                orphans.append(item.path)

    # Dead glob detection + matched file index (reused by drift checks)
    dead_globs: list[DeadGlob] = []
    spec_matched_sets: dict[str, set[str]] = {}
    if (check_dead_globs or check_drift) and globs_to_check:
        repo_files = _list_repo_files(effective_code_root)
        if repo_files:
            compiled_cache: dict[str, re.Pattern[str] | None] = {}
            for source_path, pattern in globs_to_check:
                if pattern not in compiled_cache:
                    compiled_cache[pattern] = compile_glob(pattern)
                compiled = compiled_cache[pattern]
                matched = (
                    [f for f in repo_files if compiled.match(f)]
                    if compiled is not None
                    else []
                )
                if check_dead_globs and not matched:
                    dead_globs.append(DeadGlob(source=source_path, pattern=pattern))
                if check_drift and matched:
                    spec_matched_sets.setdefault(source_path, set()).update(matched)

    # Optional drift signals (advisory/warning; skipped on hot path)
    stale_specs: tuple[StaleSpec, ...] = ()
    dead_code_refs: tuple[DeadCodeRef, ...] = ()
    overlapping_globs: tuple[OverlappingGlob, ...] = ()
    placeholders: tuple[PlaceholderHit, ...] = ()

    if check_drift:
        spec_matched_files = {
            spec_path: sorted(files) for spec_path, files in spec_matched_sets.items()
        }
        code_root_resolved_str = os.path.realpath(str(effective_code_root))
        code_cache = (
            path_cache
            if code_root_resolved_str == root_resolved_str
            else _PathContainmentCache(code_root_resolved_str)
        )
        top_dirs = _list_top_level_dirs(effective_code_root)
        stale_specs = _collect_stale_specs(
            root,
            spec_matched_files,
            code_root=effective_code_root,
            commits_threshold=stale_commits_threshold,
            days_threshold=stale_days_threshold,
        )
        dead_code_refs = _collect_dead_code_refs(
            code_cache, spec_body_lines, top_dirs
        )
        overlapping_globs = _collect_overlapping_globs(spec_matched_files, index_paths)
        placeholders = _collect_placeholders(spec_body_lines)

    return SpecHealthReport(
        hard_max_bytes=hard_max_bytes,
        soft_max_chars=soft_max_chars,
        max_update_backups=max_update_backups,
        files=tuple(file_reports),
        orphans=tuple(orphans),
        broken_links=tuple(broken_links),
        dead_globs=tuple(dead_globs),
        ds_store_files=tuple(sorted(set(ds_store_files))),
        backup_count=backup_count,
        drift_checked=check_drift,
        stale_specs=stale_specs,
        dead_code_refs=dead_code_refs,
        overlapping_globs=overlapping_globs,
        placeholders=placeholders,
    )


def format_spec_health_one_liner(report: SpecHealthReport) -> str | None:
    """Return a concise one-line warning if issues exist, else None."""
    if report.total_issue_count == 0:
        return None

    parts: list[str] = []
    if report.oversized_files:
        parts.append(
            f"{len(report.oversized_files)} oversized (>{report.hard_max_bytes}B)"
        )
    if report.soft_oversized_files:
        parts.append(
            f"{len(report.soft_oversized_files)} over soft cap (>{report.soft_max_chars} chars)"
        )
    if report.orphans:
        parts.append(f"{len(report.orphans)} orphan")
    if report.broken_links:
        parts.append(f"{len(report.broken_links)} broken link(s)")
    if report.dead_globs:
        parts.append(f"{len(report.dead_globs)} dead glob(s)")
    if report.ds_store_files:
        parts.append(f"{len(report.ds_store_files)} .DS_Store")
    if report.excess_backups > 0:
        parts.append(
            f"{report.backup_count} backups (limit {report.max_update_backups})"
        )
    if report.stale_specs:
        parts.append(f"{len(report.stale_specs)} stale spec(s)")
    if report.dead_code_refs:
        parts.append(f"{len(report.dead_code_refs)} dead code ref(s)")
    if report.overlapping_globs:
        parts.append(f"{len(report.overlapping_globs)} glob overlap(s)")
    if report.placeholders:
        parts.append(f"{len(report.placeholders)} placeholder(s)")

    return (
        "Spec health: "
        + ", ".join(parts)
        + " — run `python3 ./.trellis/scripts/task.py spec-check`"
    )


def get_spec_health_summary(repo_root: Path | None = None) -> str | None:
    """Fast no-subprocess health summary for session context output."""
    report = analyze_spec_health(
        repo_root, check_dead_globs=False, check_drift=False
    )
    return format_spec_health_one_liner(report)


# =============================================================================
# CLI Entrypoint (`task.py spec-check`)
# =============================================================================


@overload
def cmd_spec_check(args: argparse.Namespace, /) -> int: ...


@overload
def cmd_spec_check(
    repo_root: Path | None = None,
    *,
    code_root: Path | None = None,
    as_json: bool = False,
    strict: bool = False,
    check_drift: bool = False,
) -> int: ...


def cmd_spec_check(
    repo_root: argparse.Namespace | Path | None = None,
    *,
    code_root: Path | None = None,
    as_json: bool = False,
    strict: bool = False,
    check_drift: bool = False,
) -> int:
    """Run deterministic health (and optional drift) checks across `.trellis/spec/`."""
    if isinstance(repo_root, argparse.Namespace):
        roots = resolve_roots()
        resolved_root = roots.trellis_root
        resolved_code = roots.code_root
        use_json = bool(getattr(repo_root, "json", as_json))
        use_strict = bool(getattr(repo_root, "strict", strict))
        use_drift = bool(getattr(repo_root, "drift", check_drift))
    elif repo_root is None and code_root is None:
        roots = resolve_roots()
        resolved_root = roots.trellis_root
        resolved_code = roots.code_root
        use_json = as_json
        use_strict = strict
        use_drift = check_drift
    else:
        resolved_root = repo_root or get_repo_root()
        resolved_code = code_root if code_root is not None else resolved_root
        use_json = as_json
        use_strict = strict
        use_drift = check_drift

    report = analyze_spec_health(
        resolved_root,
        code_root=resolved_code,
        check_dead_globs=True,
        check_drift=use_drift,
    )
    strict_failed = use_strict and (
        report.hard_issue_count > 0
        or (report.drift_checked and report.drift_issue_count > 0)
    )

    if use_json:
        print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
        return 1 if strict_failed else 0

    total_bytes = sum(f.bytes for f in report.files)
    total_lines = sum(f.lines for f in report.files)
    print(colored("=== Trellis Spec Health Check ===", Colors.BLUE))
    print(
        f"Specs: {len(report.files)} files | {total_lines} lines | "
        f"{total_bytes / 1024:.1f} KB"
    )
    print(
        f"Limits: hard={report.hard_max_bytes}B (context_injection.max_file_bytes) | "
        f"soft={report.soft_max_chars} chars"
    )
    print()

    if report.total_issue_count == 0:
        msg = (
            "✓ All spec health and drift checks passed"
            if report.drift_checked
            else "✓ All spec health checks passed"
        )
        print(colored(msg, Colors.GREEN))
        return 0

    if report.oversized_files:
        print(
            colored(
                f"[ERROR] Oversized specs (> {report.hard_max_bytes}B — subagent injection truncates):",
                Colors.RED,
            )
        )
        for item in sorted(report.oversized_files, key=lambda x: x.bytes, reverse=True):
            print(f"  - {item.path} ({item.bytes}B / {item.chars} chars / {item.lines}L)")
        print()

    if report.soft_oversized_files:
        print(
            colored(
                f"[WARN] Over recommended soft ceiling (> {report.soft_max_chars} chars — consider splitting):",
                Colors.YELLOW,
            )
        )
        for item in sorted(
            report.soft_oversized_files, key=lambda x: x.chars, reverse=True
        ):
            print(f"  - {item.path} ({item.chars} chars / {item.bytes}B / {item.lines}L)")
        print()

    if report.orphans:
        print(colored("[WARN] Orphan specs (not referenced in any index.md):", Colors.YELLOW))
        for orphan in report.orphans:
            print(f"  - {orphan}")
        print()

    if report.broken_links:
        print(colored("[ERROR] Broken relative Markdown links:", Colors.RED))
        for link in report.broken_links:
            print(f"  - {link.source} -> {link.target}")
        print()

    if report.dead_globs:
        print(
            colored(
                "[WARN] Dead frontmatter `paths:` globs (0 repo matches):", Colors.YELLOW
            )
        )
        for dead in report.dead_globs:
            print(f"  - {dead.source}: {dead.pattern}")
        print()

    if report.ds_store_files:
        print(colored("[INFO] Clutter files:", Colors.YELLOW))
        for ds in report.ds_store_files:
            print(f"  - {ds}")
        print()

    if report.excess_backups > 0:
        print(
            colored(
                f"[INFO] {report.backup_count} `.trellis/.backup-*` directories "
                f"(exceeds update.max_backups={report.max_update_backups})",
                Colors.YELLOW,
            )
        )
        print()

    if report.stale_specs:
        print(
            colored(
                "[WARN] Stale specs (matched source files evolved after spec update):",
                Colors.YELLOW,
            )
        )
        for stale in report.stale_specs:
            print(
                f"  - {stale.path} ({stale.commits_behind} commits behind, "
                f"{stale.days_stale}d stale, spec={stale.spec_updated_at} "
                f"[{stale.timestamp_source}], code={stale.latest_code_commit_at}, "
                f"{stale.matched_file_count} matched files)"
            )
        print()

    if report.dead_code_refs:
        print(
            colored(
                "[WARN] Dead code path references (missing repo files):",
                Colors.YELLOW,
            )
        )
        for ref in report.dead_code_refs:
            print(f"  - {ref.source} -> {ref.target}")
        print()

    if report.overlapping_globs:
        print(
            colored(
                "[WARN] Overlapping `paths:` globs (same repo files matched by multiple specs):",
                Colors.YELLOW,
            )
        )
        for overlap in report.overlapping_globs:
            samples = ", ".join(overlap.sample_files[:3])
            suffix = f", e.g. {samples}" if samples else ""
            print(
                f"  - {overlap.spec_a} <-> {overlap.spec_b} "
                f"({overlap.overlap_count} file(s){suffix})"
            )
        print()

    if report.placeholders:
        print(
            colored(
                "[WARN] Template placeholder residue:",
                Colors.YELLOW,
            )
        )
        for hit in report.placeholders:
            print(f"  - {hit.source}:{hit.line} — {hit.match}")
        print()

    if report.drift_checked:
        print(
            f"Found {report.total_issue_count} issue(s) "
            f"({report.hard_issue_count} hard, {report.drift_issue_count} drift)."
        )
    else:
        print(
            f"Found {report.total_issue_count} issue(s) "
            f"({report.hard_issue_count} hard)."
        )
    return 1 if strict_failed else 0
