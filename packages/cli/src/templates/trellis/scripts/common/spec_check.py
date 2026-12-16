#!/usr/bin/env python3
"""Deterministic health checker for `.trellis/spec/` guidelines.

Checks (zero external dependencies, Python 3.9+):
- Per-file size budgets against `context_injection.max_file_bytes` (hard cap, default 32768)
  and `spec_injection.max_spec_chars` (soft cap, default 9400)
- Unindexed orphan spec files (not referenced in any `.trellis/spec/**/index.md`)
- Broken relative Markdown links inside spec files
- Dead frontmatter `paths:` globs that match zero repository files
- Clutter: `.DS_Store` files under `.trellis/` and excess `.trellis/.backup-*` directories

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
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from urllib.parse import unquote

from .config import (
    get_context_injection_limits,
    get_spec_soft_max_chars,
    get_update_max_backups,
)
from .git import run_git
from .log import Colors, colored
from .paths import DIR_SPEC, DIR_WORKFLOW, get_repo_root

SpecSizeStatus = Literal["ok", "soft_oversized", "oversized"]

_BACKUP_DIR_RE = re.compile(r"^\.backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$")
_MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)")
_INLINE_CODE_RE = re.compile(r"`[^`]*`")
_FENCE_OPEN_RE = re.compile(r"^(`{3,}|~{3,})")
_INDEX_MD_REF_RE = re.compile(
    r"(?:^|[\s`(\[])(?:\./)?([A-Za-z0-9_./%+-]+\.md)(?=$|[\s`)\]#?,;:])"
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
    def total_issue_count(self) -> int:
        return (
            self.hard_issue_count
            + len(self.soft_oversized_files)
            + len(self.ds_store_files)
            + (1 if self.excess_backups > 0 else 0)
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
        }


# =============================================================================
# Frontmatter, Links & Glob Matching
# =============================================================================


def _strip_quotes(raw: str) -> str:
    s = raw.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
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


def _extract_relative_md_links(markdown: str) -> list[str]:
    """Extract relative `.md` targets outside frontmatter and code blocks."""
    lines = markdown.splitlines()
    idx = 0
    if lines and lines[0].strip() == "---":
        idx = 1
        while idx < len(lines) and lines[idx].strip() not in ("---", "..."):
            idx += 1
        if idx < len(lines):
            idx += 1

    targets: list[str] = []
    in_fence = False
    fence_char = ""
    fence_len = 0

    for line in lines[idx:]:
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
                out.append("(?:" + "|".join(_glob_segment_to_regex(a) for a in alts) + ")")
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
        dirs[:] = [d for d in dirs if d not in _SKIP_WALK_DIRS and not d.startswith(".backup-")]
        root_path = Path(root)
        for name in filenames:
            if name == ".DS_Store":
                continue
            rel = _normalize_rel_path(str((root_path / name).relative_to(repo_root)))
            files.append(rel)
    return files


# =============================================================================
# Core Analyzer
# =============================================================================


def analyze_spec_health(
    repo_root: Path | None = None,
    *,
    check_dead_globs: bool = True,
) -> SpecHealthReport:
    """Analyze `.trellis/spec/` health and return a structured report."""
    root = repo_root or get_repo_root()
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
        )

    root_resolved = root.resolve()
    file_reports: list[SpecFileReport] = []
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

            extracted_links = _extract_relative_md_links(text)

            if is_index:
                has_any_index = True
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

    # Dead glob detection
    dead_globs: list[DeadGlob] = []
    if check_dead_globs and globs_to_check:
        repo_files = _list_repo_files(root)
        if repo_files:
            for source_path, pattern in globs_to_check:
                compiled = compile_glob(pattern)
                if compiled is None or not any(compiled.match(f) for f in repo_files):
                    dead_globs.append(DeadGlob(source=source_path, pattern=pattern))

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

    return (
        "Spec health: "
        + ", ".join(parts)
        + " — run `python3 ./.trellis/scripts/task.py spec-check`"
    )


def get_spec_health_summary(repo_root: Path | None = None) -> str | None:
    """Fast no-subprocess health summary for session context output."""
    report = analyze_spec_health(repo_root, check_dead_globs=False)
    return format_spec_health_one_liner(report)


# =============================================================================
# CLI Entrypoint (`task.py spec-check`)
# =============================================================================


def cmd_spec_check(args: argparse.Namespace) -> int:
    """Run deterministic health checks across `.trellis/spec/`."""
    repo_root = get_repo_root()
    report = analyze_spec_health(repo_root, check_dead_globs=True)

    if getattr(args, "json", False):
        print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
        return 1 if getattr(args, "strict", False) and report.hard_issue_count > 0 else 0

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
        print(colored("✓ All spec health checks passed", Colors.GREEN))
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
        print(colored("[WARN] Dead frontmatter `paths:` globs (0 repo matches):", Colors.YELLOW))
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

    print(
        f"Found {report.total_issue_count} issue(s) "
        f"({report.hard_issue_count} hard)."
    )
    if getattr(args, "strict", False) and report.hard_issue_count > 0:
        return 1
    return 0
