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
from pathlib import Path, PurePosixPath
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

_CODE_REF_INVALID_CHARS = frozenset("<>\"'{}*?[]()|;,=\\$")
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


def extract_frontmatter_paths(markdown: str) -> tuple[str, ...]:
    """Extract `paths:` glob list from leading YAML frontmatter."""
    lines = markdown.splitlines()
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
        if not stripped or stripped.startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip(" \t"))

        if in_paths:
            if indent <= paths_indent and not stripped.startswith("-"):
                in_paths = False
            elif stripped.startswith("-"):
                item = _strip_quotes(_strip_inline_comment(stripped[1:].strip()))
                if item:
                    paths.append(item)
                continue

        if not in_paths and stripped.startswith("paths:"):
            rest = _strip_inline_comment(stripped[len("paths:") :].strip())
            if not rest:
                in_paths = True
                paths_indent = indent
            elif rest.startswith("[") and rest.endswith("]"):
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


def _iter_body_lines(markdown: str) -> Iterator[tuple[int, str]]:
    """Yield `(1_based_line_no, line)` outside leading frontmatter and fenced code blocks."""
    lines = markdown.splitlines()
    idx = 0
    if lines and lines[0].strip() == "---":
        end_idx = 1
        while end_idx < len(lines) and lines[end_idx].strip() not in ("---", "..."):
            end_idx += 1
        if end_idx < len(lines):
            idx = end_idx + 1

    in_fence = False
    fence_char = ""
    fence_len = 0

    for line_no in range(idx + 1, len(lines) + 1):
        line = lines[line_no - 1]
        stripped = line.lstrip()
        if not in_fence:
            fence_match = _FENCE_OPEN_RE.match(stripped)
            if fence_match:
                in_fence = True
                fence_char = fence_match.group(1)[0]
                fence_len = len(fence_match.group(1))
                continue
        else:
            if (
                stripped.startswith(fence_char * fence_len)
                and stripped.strip(fence_char).strip() == ""
            ):
                in_fence = False
            continue
        yield line_no, line


def _extract_relative_md_links(markdown: str) -> list[str]:
    """Extract relative `.md` targets outside frontmatter and code blocks."""
    targets: list[str] = []
    for _, line in _iter_body_lines(markdown):
        cleaned = _INLINE_CODE_RE.sub("", line)
        for match in _MD_LINK_RE.finditer(cleaned):
            raw_target = match.group(1).strip()
            if not raw_target or raw_target.startswith("#") or raw_target.startswith("/"):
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


def _extract_code_path_refs(
    markdown: str,
    top_dirs: frozenset[str],
) -> list[str]:
    """Extract plausible repo-relative code/config file paths from inline backticks."""
    if not top_dirs:
        return []

    refs: list[str] = []
    for _, line in _iter_body_lines(markdown):
        for match in _INLINE_CODE_SPAN_RE.finditer(line):
            raw = match.group(1).strip()
            if not raw or any(ch.isspace() for ch in raw):
                continue
            candidate = _LINE_ANCHOR_SUFFIX_RE.sub("", raw)
            while candidate.startswith("./"):
                candidate = candidate[2:]
            if not candidate or "/" not in candidate:
                continue
            if candidate[0] in ("/", "~", "-", "@", ":", "."):
                # Allow hidden top-level repo dirs like `.github/` or `.trellis/`,
                # but reject `../` and single `.`
                if candidate[0] != "." or candidate.startswith("../"):
                    continue
            if "://" in candidate or "..." in candidate:
                continue
            if any(ch in _CODE_REF_INVALID_CHARS for ch in candidate):
                continue
            parts = candidate.split("/")
            if any(p in ("", ".", "..") for p in parts):
                continue
            lower = candidate.lower()
            if lower.startswith(_EXAMPLE_PATH_PREFIXES):
                continue
            if parts[0] not in top_dirs:
                continue
            suffix = PurePosixPath(candidate).suffix.lower()
            if suffix not in _CODE_REF_EXTENSIONS:
                continue
            refs.append(candidate)
    return refs


def _extract_placeholders(markdown: str) -> list[tuple[int, str]]:
    """Extract `(line_no, matched_text)` for residual template placeholders outside code."""
    hits: list[tuple[int, str]] = []
    for line_no, line in _iter_body_lines(markdown):
        cleaned = _INLINE_CODE_RE.sub("", line)
        match = _PLACEHOLDER_RE.search(cleaned)
        if match:
            hits.append((line_no, match.group(0)))
    return hits


def _resolve_link_within_root(
    root_resolved: Path,
    source_dir: Path,
    target: str,
) -> Path | None:
    """Resolve a relative Markdown target inside `root_resolved`; return None if it escapes."""
    decoded = unquote(target).replace("\\", "/")
    if not decoded or decoded.startswith("/"):
        return None
    if decoded.startswith(f"{DIR_WORKFLOW}/"):
        candidate = (root_resolved / decoded).resolve()
    else:
        candidate = (source_dir / decoded).resolve()
    try:
        candidate.relative_to(root_resolved)
    except ValueError:
        return None
    return candidate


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


def _resolve_spec_baseline_timestamp(
    repo_root: Path,
    spec_path: str,
    tracked_specs: frozenset[str],
) -> tuple[int, TimestampSource] | None:
    """Return `(unix_ts, "git" | "mtime")` for a spec file."""
    if spec_path in tracked_specs:
        rc, out, _ = run_git(
            ["-c", "core.quotepath=false", "log", "-1", "--format=%ct", "--", spec_path],
            cwd=repo_root,
            timeout=3.0,
        )
        if rc == 0 and out.strip():
            try:
                ts = int(out.strip().splitlines()[0])
                if ts > 0:
                    return ts, "git"
            except ValueError:
                pass

    try:
        mtime = int((repo_root / spec_path).stat().st_mtime)
    except OSError:
        return None
    if mtime <= 0:
        return None
    return mtime, "mtime"


def _collect_stale_specs(
    repo_root: Path,
    spec_matched_files: dict[str, list[str]],
    *,
    code_root: Path | None = None,
    commits_threshold: int,
    days_threshold: int,
    now_ts: int | None = None,
) -> tuple[StaleSpec, ...]:
    """Detect specs whose matched source files accumulated commits after the spec baseline."""
    if not spec_matched_files:
        return ()

    effective_code_root = code_root if code_root is not None else repo_root
    rc_wt, out_wt, _ = run_git(
        ["rev-parse", "--is-inside-work-tree"],
        cwd=effective_code_root,
        timeout=3.0,
    )
    if rc_wt != 0 or out_wt.strip().lower() != "true":
        return ()

    rc_head, _, _ = run_git(
        ["rev-parse", "--verify", "HEAD"],
        cwd=effective_code_root,
        timeout=3.0,
    )
    if rc_head != 0:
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

    effective_now = int(time.time()) if now_ts is None else now_ts
    stale: list[StaleSpec] = []

    for spec_path in sorted(spec_matched_files):
        matched_files = spec_matched_files[spec_path]
        if not matched_files:
            continue

        baseline = _resolve_spec_baseline_timestamp(repo_root, spec_path, tracked_specs)
        if baseline is None:
            continue
        spec_ts, ts_source = baseline

        commit_hashes: set[str] = set()
        latest_code_ts = 0

        for start in range(0, len(matched_files), _GIT_PATHSPEC_CHUNK):
            chunk = matched_files[start : start + _GIT_PATHSPEC_CHUNK]
            rc_log, out_log, _ = run_git(
                [
                    "-c",
                    "core.quotepath=false",
                    "log",
                    f"--since=@{spec_ts + 1}",
                    "--format=%H %ct",
                    "--",
                    *chunk,
                ],
                cwd=effective_code_root,
                timeout=5.0,
            )
            if rc_log != 0 or not out_log.strip():
                continue
            for line in out_log.splitlines():
                parts = line.strip().split()
                if len(parts) < 2:
                    continue
                commit_hash = parts[0]
                try:
                    ct = int(parts[1])
                except ValueError:
                    continue
                if ct > spec_ts:
                    commit_hashes.add(commit_hash)
                    if ct > latest_code_ts:
                        latest_code_ts = ct

        commits_behind = len(commit_hashes)
        if commits_behind < commits_threshold or latest_code_ts <= spec_ts:
            continue

        days_stale = max(0, (max(effective_now, latest_code_ts) - spec_ts) // 86400)
        if days_stale < days_threshold:
            continue

        stale.append(
            StaleSpec(
                path=spec_path,
                commits_behind=commits_behind,
                days_stale=days_stale,
                spec_updated_at=_format_utc_date(spec_ts),
                latest_code_commit_at=_format_utc_date(latest_code_ts),
                timestamp_source=ts_source,
                matched_file_count=len(matched_files),
            )
        )

    stale.sort(key=lambda s: (-s.commits_behind, -s.days_stale, s.path))
    return tuple(stale)


def _collect_dead_code_refs(
    root_resolved: Path,
    spec_texts: list[tuple[str, str]],
    top_dirs: frozenset[str],
) -> tuple[DeadCodeRef, ...]:
    """Find backtick-quoted repo-relative source/config paths that do not exist on disk."""
    if not top_dirs or not spec_texts:
        return ()

    dead: list[DeadCodeRef] = []
    seen: set[tuple[str, str]] = set()
    for spec_path, text in spec_texts:
        for ref in _extract_code_path_refs(text, top_dirs):
            key = (spec_path, ref)
            if key in seen:
                continue
            candidate = (root_resolved / ref).resolve()
            try:
                candidate.relative_to(root_resolved)
            except ValueError:
                continue
            if not candidate.exists():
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
    spec_texts: list[tuple[str, str]],
) -> tuple[PlaceholderHit, ...]:
    """Find residual template placeholders across spec bodies (outside code blocks)."""
    hits: list[PlaceholderHit] = []
    for spec_path, text in spec_texts:
        for line_no, matched in _extract_placeholders(text):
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

    root_resolved = root.resolve()
    file_reports: list[SpecFileReport] = []
    spec_texts: list[tuple[str, str]] = []
    index_paths: set[str] = set()
    has_any_index = False
    indexed_targets: set[str] = set()
    broken_links: list[BrokenLink] = []
    seen_broken: set[tuple[str, str]] = set()
    globs_to_check: list[tuple[str, str]] = []

    for walk_root, dirs, filenames in os.walk(spec_root):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        walk_path = Path(walk_root)
        for name in sorted(filenames):
            full_path = walk_path / name
            rel_posix = _normalize_rel_path(str(full_path.relative_to(root)))
            if name == ".DS_Store":
                ds_store_files.append(rel_posix)
                continue
            if not name.endswith(".md") or full_path.is_symlink():
                continue

            try:
                raw_bytes = full_path.read_bytes()
            except OSError:
                continue

            text = raw_bytes.decode("utf-8", errors="replace")
            byte_len = len(raw_bytes)
            char_len = len(text)
            line_count = len(text.splitlines())
            is_index = name == "index.md"
            globs = extract_frontmatter_paths(text)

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
                spec_texts.append((rel_posix, text))

            extracted_links = _extract_relative_md_links(text)

            if is_index:
                has_any_index = True
                index_paths.add(rel_posix)
                for target in extracted_links:
                    resolved = _resolve_link_within_root(
                        root_resolved, full_path.parent, target
                    )
                    if resolved is not None:
                        indexed_targets.add(
                            _normalize_rel_path(str(resolved.relative_to(root_resolved)))
                        )
                for ref_match in _INDEX_MD_REF_RE.finditer(text):
                    resolved = _resolve_link_within_root(
                        root_resolved, full_path.parent, ref_match.group(1)
                    )
                    if resolved is not None:
                        indexed_targets.add(
                            _normalize_rel_path(str(resolved.relative_to(root_resolved)))
                        )

            for target in extracted_links:
                candidate = _resolve_link_within_root(
                    root_resolved, full_path.parent, target
                )
                if candidate is None or not candidate.exists():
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
        code_root_resolved = effective_code_root.resolve()
        top_dirs = _list_top_level_dirs(effective_code_root)
        stale_specs = _collect_stale_specs(
            root,
            spec_matched_files,
            code_root=effective_code_root,
            commits_threshold=stale_commits_threshold,
            days_threshold=stale_days_threshold,
        )
        dead_code_refs = _collect_dead_code_refs(
            code_root_resolved, spec_texts, top_dirs
        )
        overlapping_globs = _collect_overlapping_globs(spec_matched_files, index_paths)
        placeholders = _collect_placeholders(spec_texts)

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
