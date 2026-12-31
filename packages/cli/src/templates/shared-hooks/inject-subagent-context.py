#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Multi-Platform Sub-Agent Context Injection Hook

Injects task-specific context when sub-agents (implement, check, research) are spawned.

Core Design Philosophy:
- Hook is responsible for injecting all context, subagent works autonomously with complete info
- Each agent has a dedicated jsonl file defining its context
- No resume needed, no segmentation, behavior controlled by code not prompt

Trigger: PreToolUse (before Task tool call)

Context Source: Trellis active task resolver points to task directory
- implement.jsonl - Implement agent dedicated context
- check.jsonl     - Check agent dedicated context
- prd.md          - Requirements document
- design.md       - Technical design for complex tasks
- implement.md    - Execution plan for complex tasks
- codex-review-output.txt - Code Review results
"""
from __future__ import annotations

# IMPORTANT: Suppress all warnings FIRST
import warnings
warnings.filterwarnings("ignore")

import json
import os
import queue
import re
import shlex
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, NoReturn

# Hook hosts send UTF-8 JSON regardless of the process locale.
_stdin_reconfigure = getattr(sys.stdin, "reconfigure", None)
if callable(_stdin_reconfigure):
    try:
        _stdin_reconfigure(encoding="utf-8", errors="replace")
    except (OSError, ValueError):
        pass  # Non-fatal stdio encoding reconfiguration.

# IMPORTANT: Force stdout to use UTF-8 on Windows
# This fixes UnicodeEncodeError when outputting non-ASCII characters
if sys.platform.startswith("win"):
    import io as _io
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    elif hasattr(sys.stdout, "detach"):
        sys.stdout = _io.TextIOWrapper(sys.stdout.detach(), encoding="utf-8", errors="replace")  # type: ignore[union-attr]


# =============================================================================
# Path Constants (change here to rename directories)
# =============================================================================

DIR_WORKFLOW = ".trellis"
DIR_SPEC = "spec"
FILE_TASK_JSON = "task.json"

# =============================================================================
# Subagent Constants (change here to rename subagent types)
# =============================================================================

AGENT_IMPLEMENT = "trellis-implement"
AGENT_CHECK = "trellis-check"
AGENT_RESEARCH = "trellis-research"

# Agents that require a task directory
AGENTS_REQUIRE_TASK = (AGENT_IMPLEMENT, AGENT_CHECK)
# All supported agents
AGENTS_ALL = (AGENT_IMPLEMENT, AGENT_CHECK, AGENT_RESEARCH)


_TRELLIS_PROJECT_MARKERS = frozenset(
    {
        "workflow.md",
        "workflows",
        "scripts",
        "tasks",
        "spec",
        "config.yaml",
        "workspace",
        ".developer",
        ".version",
        ".template-hashes.json",
        ".runtime",
    }
)
_TRELLIS_GLOBAL_ONLY_ENTRIES = frozenset({"channels", "spec-inject", ".DS_Store"})


def _is_usable_trellis_dir(cur: Path) -> bool:
    trellis_dir = cur / DIR_WORKFLOW
    if not trellis_dir.is_dir():
        return False
    try:
        entries = {entry.name for entry in trellis_dir.iterdir()}
    except OSError:
        return False
    try:
        is_home = cur.resolve() == Path.home().resolve()
    except (OSError, RuntimeError):
        is_home = False
    if is_home:
        return bool(entries & _TRELLIS_PROJECT_MARKERS)
    if (cur / ".git").is_file():
        non_ds = entries - {".DS_Store"}
        return bool(non_ds) and not non_ds.issubset(_TRELLIS_GLOBAL_ONLY_ENTRIES)
    if entries and entries.issubset(_TRELLIS_GLOBAL_ONLY_ENTRIES):
        return not bool(entries - {".DS_Store"})
    return True


def _probe_linked_main_worktree(cur: Path) -> Path | None:
    try:
        res_list = subprocess.run(
            ["git", "-c", "i18n.logOutputEncoding=UTF-8", "worktree", "list", "--porcelain"],
            cwd=str(cur),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=2,
        )
        res_top = subprocess.run(
            ["git", "-c", "i18n.logOutputEncoding=UTF-8", "rev-parse", "--show-toplevel"],
            cwd=str(cur),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=2,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res_list.returncode != 0 or res_top.returncode != 0:
        return None
    lines = res_list.stdout.splitlines()
    if not lines or not lines[0].startswith("worktree "):
        return None
    for line in lines[1:]:
        if not line.strip():
            break
        if line.strip() == "bare":
            return None
    try:
        main_root = Path(lines[0][len("worktree ") :].strip()).resolve()
        current_root = Path(res_top.stdout.strip()).resolve()
    except (OSError, ValueError):
        return None
    if main_root == current_root:
        return None
    return main_root


def _current_git_branch(repo_dir: Path) -> str | None:
    try:
        res = subprocess.run(
            ["git", "-c", "i18n.logOutputEncoding=UTF-8", "branch", "--show-current"],
            cwd=str(repo_dir),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=2,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if res.returncode != 0:
        return None
    return res.stdout.strip() or None


def _decode_file_uri_or_local_path(raw: str, base_dir: Path) -> Path | None:
    val = raw.strip()
    if not val:
        return None
    if val.startswith("file://"):
        from urllib.parse import unquote, urlparse

        parsed = urlparse(val)
        decoded = unquote(parsed.path or "")
        if sys.platform.startswith("win") and re.match(r"^/[A-Za-z]:/", decoded):
            decoded = decoded[1:]
        return Path(decoded) if decoded else None
    if "://" in val or re.match(r"^[^/\\]+@[^/\\]+:", val):
        return None
    p = Path(val)
    return p if p.is_absolute() else (base_dir / p)


def _probe_local_clone_origin(cur: Path) -> Path | None:
    git_dir = cur / ".git"
    if not git_dir.is_dir():
        return None
    origin_candidates: list[Path] = []
    alt_file = git_dir / "objects" / "info" / "alternates"
    if alt_file.is_file():
        try:
            for raw_line in alt_file.read_text(encoding="utf-8", errors="replace").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#"):
                    continue
                alt_path = Path(line)
                if not alt_path.is_absolute():
                    alt_path = git_dir / "objects" / alt_path
                try:
                    alt_resolved = alt_path.resolve()
                except OSError:
                    continue
                if alt_resolved.name == "objects" and alt_resolved.parent.name == ".git":
                    origin_candidates.append(alt_resolved.parent.parent)
                elif alt_resolved.is_dir():
                    origin_candidates.append(alt_resolved)
        except OSError:
            pass  # Optional alternates probe; continue to config remote origin.

    cfg_file = git_dir / "config"
    if cfg_file.is_file():
        try:
            in_origin = False
            for raw_line in cfg_file.read_text(encoding="utf-8", errors="replace").splitlines():
                stripped = raw_line.strip()
                if stripped.startswith("[") and stripped.endswith("]"):
                    in_origin = stripped.lower() == '[remote "origin"]'
                    continue
                if in_origin and "=" in stripped:
                    k, v = stripped.split("=", 1)
                    if k.strip().lower() == "url":
                        raw_url = v.strip().strip("\"'")
                        local_p = _decode_file_uri_or_local_path(raw_url, cur)
                        if local_p is not None:
                            if local_p.name == ".git":
                                local_p = local_p.parent
                            origin_candidates.append(local_p)
        except OSError:
            pass  # Optional git config probe; fail open if unreadable.

    for cand in origin_candidates:
        try:
            if not cand.is_dir():
                continue
        except OSError:
            continue
        walked = _walk_trellis_roots(cand, allow_clone_probe=False)
        if walked is not None:
            return walked[1]
    return None


def _walk_trellis_roots(
    start: Path,
    *,
    allow_clone_probe: bool = True,
) -> tuple[Path, Path, bool] | None:
    try:
        cur = start.resolve()
    except OSError:
        return None
    while True:
        if _is_usable_trellis_dir(cur):
            return (cur, cur, True)
        if (cur / ".git").is_file():
            main_root = _probe_linked_main_worktree(cur)
            if main_root is not None and (main_root / DIR_WORKFLOW).is_dir():
                return (cur, main_root, False)
        if allow_clone_probe and (cur / ".git").is_dir():
            origin_trellis = _probe_local_clone_origin(cur)
            if origin_trellis is not None:
                return (cur, origin_trellis, False)
        if cur == cur.parent:
            return None
        cur = cur.parent


def _normalize_code_root(start: Path) -> Path:
    try:
        cur = start.resolve()
    except OSError:
        return start
    base = cur
    while True:
        if _is_usable_trellis_dir(cur) or (cur / ".git").exists():
            return cur
        if cur == cur.parent:
            return base
        cur = cur.parent


def _installed_hook_repo_candidate(argv0: str | Path | None = None) -> Path | None:
    raw = Path(argv0 or sys.argv[0])
    paths: list[Path] = [Path(os.path.abspath(str(raw)))]
    try:
        resolved = raw.resolve()
        if resolved not in paths:
            paths.append(resolved)
    except OSError:
        pass  # Ignore unresolvable argv0; lexical path still checked.
    for candidate in paths:
        parents = candidate.parents
        if len(parents) >= 3 and parents[0].name == "hooks":
            plat_dir = parents[1].name
            if plat_dir == "copilot" and len(parents) >= 4 and parents[2].name == ".github":
                return parents[3]
            if plat_dir.startswith(".") and plat_dir not in (".", ".."):
                return parents[2]
    return None


def find_repo_root(start_path: str) -> str | None:
    """
    Find the nearest Trellis workspace from start_path upwards.

    Git repositories may be nested inside a workspace with no root .git.
    Match common.paths.get_repo_root by looking for a .trellis directory,
    including a directory symlink or linked git worktree main checkout.

    Returns:
        Workspace root path, or None if not found
    """
    found = _walk_trellis_roots(Path(start_path))
    return str(found[1]) if found is not None else None


def _has_gemini_config_parts(parts: tuple[str, ...]) -> bool:
    for idx in range(len(parts) - 1):
        if parts[idx] == ".gemini" and parts[idx + 1] == "config":
            return True
    return False


def _is_antigravity_script_path(argv0: str | Path | None = None) -> bool:
    raw = Path(argv0 or sys.argv[0])
    candidates = [raw]
    try:
        candidates.append(raw.resolve())
    except OSError:
        pass  # Unresolvable argv0; inspect lexical path components only.
    for candidate in candidates:
        parts = candidate.parts
        if ".agents" in parts or ".agent" in parts or _has_gemini_config_parts(parts):
            return True
    return False


def _is_antigravity_payload(input_data: dict) -> bool:
    return (
        isinstance(input_data.get("workspacePaths"), list)
        or isinstance(input_data.get("artifactDirectoryPath"), str)
        or isinstance(input_data.get("toolCall"), dict)
        or input_data.get("hookEventName") in ("PreInvocation", "PostInvocation")
    )


def _detect_platform(input_data: dict) -> str | None:
    if _hook_event_name(input_data) == "SubagentStart":
        return "codex"
    if isinstance(input_data.get("cursor_version"), str):
        return "cursor"
    if _is_antigravity_payload(input_data):
        return "antigravity"
    # CLAUDE_PROJECT_DIR is a compatibility alias that several hosts set
    # alongside their own variable — CodeBuddy, ZCode and Trae all do. It must
    # therefore be checked LAST, or every one of them is detected as claude and
    # the context key becomes `claude_<their-session-id>`. That key does not
    # match the session file `task.py start` wrote under the host's real name,
    # so the sub-agent starts with no task context while the pointer exists on
    # disk. Same fix as inject-workflow-state.py and session-start.py; this
    # third copy was missed when those two were corrected.
    env_map = {
        "ANTIGRAVITY_PROJECT_DIR": "antigravity",
        "ZCODE_PROJECT_DIR": "zcode",
        "CURSOR_PROJECT_DIR": "cursor",
        "CODEBUDDY_PROJECT_DIR": "codebuddy",
        "FACTORY_PROJECT_DIR": "droid",
        "GEMINI_PROJECT_DIR": "gemini",
        "QODER_PROJECT_DIR": "qoder",
        "KIRO_PROJECT_DIR": "kiro",
        "COPILOT_PROJECT_DIR": "copilot",
        "TRAE_PROJECT_DIR": "trae",
        # Last: the shared alias, only meaningful once no vendor key matched.
        "CLAUDE_PROJECT_DIR": "claude",
    }
    for env_name, platform in env_map.items():
        if os.environ.get(env_name):
            return platform
    if _is_antigravity_script_path():
        return "antigravity"
    script_parts = set(Path(sys.argv[0]).parts)
    if ".claude" in script_parts:
        return "claude"
    if ".cursor" in script_parts:
        return "cursor"
    if ".gemini" in script_parts:
        return "gemini"
    if ".qoder" in script_parts:
        return "qoder"
    if ".codebuddy" in script_parts:
        return "codebuddy"
    if ".factory" in script_parts:
        return "droid"
    if ".kiro" in script_parts:
        return "kiro"
    if ".zcode" in script_parts:
        return "zcode"
    return None


def get_current_task(
    repo_root: str,
    input_data: dict,
    *,
    platform: str | None = None,
    allow_single_session_fallback: bool = True,
    allow_environment_context: bool = True,
    require_existing: bool = False,
    fallback_requires_missing_identity: bool = False,
) -> str | None:
    """Resolve current task directory through the unified active task resolver."""
    scripts_dir = Path(repo_root) / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.active_task import resolve_active_task, resolve_context_key  # type: ignore[import-not-found]
    except Exception:
        return None

    resolved_platform = platform or _detect_platform(input_data)
    if fallback_requires_missing_identity and resolve_context_key(
        input_data,
        resolved_platform,
        allow_environment_context=allow_environment_context,
    ) is not None:
        allow_single_session_fallback = False

    active = resolve_active_task(
        Path(repo_root),
        input_data,
        platform=resolved_platform,
        allow_single_session_fallback=allow_single_session_fallback,
        allow_environment_context=allow_environment_context,
    )
    if require_existing and active.stale:
        return None
    return active.task_path


# =============================================================================
# Context Injection Limits (issue #441)
#
# Notice text and behavior mirrored byte-for-byte in the Pi TS extension
# (templates/pi/extensions/trellis/index.ts.txt). Changing wording here
# requires changing it there too.
# =============================================================================

DEFAULT_MAX_FILE_BYTES = 32768
DEFAULT_MAX_ARTIFACT_BYTES = 65536
DEFAULT_MAX_TOTAL_BYTES = 131072

DEFAULT_LIMITS: dict[str, int] = {
    "max_file_bytes": DEFAULT_MAX_FILE_BYTES,
    "max_artifact_bytes": DEFAULT_MAX_ARTIFACT_BYTES,
    "max_total_bytes": DEFAULT_MAX_TOTAL_BYTES,
}


def _get_limits(repo_root: str) -> dict[str, int]:
    """Load context-injection byte limits from config.yaml, with safe fallback."""
    scripts_dir = Path(repo_root) / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.config import get_context_injection_limits  # type: ignore[import-not-found]

        return get_context_injection_limits(Path(repo_root))
    except Exception:
        return dict(DEFAULT_LIMITS)


def truncate_utf8(data: bytes, cap: int) -> bytes:
    """Truncate ``data`` to at most ``cap`` bytes without splitting a UTF-8
    multi-byte sequence.

    ``cap <= 0`` means "no limit" — returns ``data`` unchanged.
    """
    if cap <= 0 or len(data) <= cap:
        return data

    truncated = data[:cap]
    i = len(truncated)
    # Back off over continuation bytes (10xxxxxx) to find the lead byte.
    while i > 0 and (truncated[i - 1] & 0xC0) == 0x80:
        i -= 1
    if i == 0:
        return b""

    lead = truncated[i - 1]
    if lead & 0x80:
        if (lead & 0xE0) == 0xC0:
            seq_len = 2
        elif (lead & 0xF0) == 0xE0:
            seq_len = 3
        elif (lead & 0xF8) == 0xF0:
            seq_len = 4
        else:
            seq_len = 1
        # If the multi-byte sequence completes cleanly within `cap`, keep all
        # of `truncated`; otherwise drop the incomplete sequence (lead + tail).
        if (i - 1) + seq_len <= len(truncated):
            return truncated
        return truncated[: i - 1]

    return truncated[:i]


class _Budget:
    """Tracks the running total of bytes emitted into the sub-agent context."""

    def __init__(self, max_total_bytes: int) -> None:
        self.max_total_bytes = max_total_bytes
        self.used = 0

    def has_room(self, size: int) -> bool:
        if self.max_total_bytes <= 0:
            return True
        return self.used + size <= self.max_total_bytes

    def add(self, size: int) -> None:
        self.used += size


_FALLBACK_GLOBAL_SKILL_REL_PATHS: tuple[tuple[str, ...], ...] = (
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


def _expand_user_path(raw_path: str) -> str:
    if raw_path == "~" or raw_path.startswith("~/") or raw_path.startswith("~\\"):
        return os.path.expanduser(raw_path)
    return raw_path


def _real_path_contained(base_real: str, target_real: str) -> bool:
    """Whether an already-realpath'd target sits under an already-realpath'd base.

    ValueError on Windows when the two sit on different drives; that is
    outside the base by definition, so it fails closed.
    """
    try:
        return os.path.commonpath([base_real, target_real]) == base_real
    except ValueError:
        return False


def _fallback_parse_trusted_dirs(trellis_root: str) -> list[str]:
    cfg_path = os.path.join(trellis_root, DIR_WORKFLOW, "config.yaml")
    if not os.path.isfile(cfg_path):
        return []
    try:
        content = Path(cfg_path).read_text(encoding="utf-8")
    except OSError:
        return []
    dirs: list[str] = []
    in_section = False
    in_list = False
    for raw in content.splitlines():
        trimmed = raw.rstrip()
        stripped = trimmed.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if not raw.startswith(" "):
            in_section = bool(re.match(r"^(?:channel|context_injection)\s*:\s*(?:#.*)?$", stripped))
            in_list = False
            continue
        if not in_section:
            continue
        if in_list:
            m = re.match(r"^\s+-\s+(.+)$", trimmed)
            if m:
                val = re.sub(r"\s+#.*$", "", m.group(1)).strip().strip("'\"")
                if val:
                    dirs.append(val)
                continue
            in_list = False
        if re.match(r"^\s+trusted_context_dirs\s*:\s*(?:#.*)?$", trimmed):
            in_list = True
    return dirs


def _resolve_allowed_context_roots(
    trellis_root: str,
    code_root: str | None = None,
) -> tuple[str, ...]:
    scripts_dir = Path(trellis_root) / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.context_roots import resolve_allowed_context_roots  # type: ignore[import-not-found]

        return resolve_allowed_context_roots(
            Path(trellis_root),
            Path(code_root) if code_root else None,
        )
    except Exception:
        pass

    roots: list[str] = []
    seen: set[str] = set()

    def _add(cand: str | Path) -> None:
        try:
            real = os.path.realpath(str(cand))
        except OSError:
            return
        if real and real not in seen:
            seen.add(real)
            roots.append(real)

    _add(trellis_root)
    _add(os.path.join(trellis_root, DIR_WORKFLOW))
    for sub in ("tasks", "workspace"):
        sub_p = Path(trellis_root) / DIR_WORKFLOW / sub
        try:
            if sub_p.is_symlink():
                _add(sub_p)
        except OSError:
            pass
    if code_root:
        _add(code_root)
    for raw_dir in _fallback_parse_trusted_dirs(trellis_root):
        expanded = _expand_user_path(raw_dir)
        cand = expanded if os.path.isabs(expanded) else os.path.join(trellis_root, expanded)
        _add(cand)
    home = Path(os.path.expanduser("~"))
    for parts in _FALLBACK_GLOBAL_SKILL_REL_PATHS:
        _add(home.joinpath(*parts))
    appdata = os.environ.get("APPDATA", "").strip()
    if appdata:
        _add(Path(appdata) / "com.ai-toolbox" / "skills")
    return tuple(roots)


def _is_contained_in_any(target_real: str, allowed_roots: tuple[str, ...]) -> bool:
    return any(_real_path_contained(root, target_real) for root in allowed_roots)


_PROJECT_SKILL_REL_DIRS: tuple[tuple[str, ...], ...] = (
    (".agents", "skills"),
    (".claude", "skills"),
    (".cursor", "skills"),
    (".opencode", "skills"),
    (".codex", "skills"),
    (".gemini", "skills"),
    (".agent", "skills"),
)


def _discover_skill_file(
    skill_name: str,
    trellis_root: str | None = None,
    code_root: str | None = None,
) -> str | None:
    """Discover `<skill_name>/SKILL.md` across project, trusted, and global skill roots."""
    if (
        not skill_name
        or "/" in skill_name
        or "\\" in skill_name
        or skill_name in (".", "..")
    ):
        return None

    if trellis_root:
        scripts_dir = Path(trellis_root) / DIR_WORKFLOW / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        try:
            from common.context_roots import discover_skill_file  # type: ignore[import-not-found]

            found = discover_skill_file(
                skill_name,
                Path(trellis_root),
                Path(code_root) if code_root else None,
            )
            return str(found) if found is not None else None
        except Exception:
            pass

    if trellis_root:
        allowed_roots = _resolve_allowed_context_roots(trellis_root, code_root)
    else:
        root_list: list[str] = []
        seen_roots: set[str] = set()

        def _add_root(cand: str | Path) -> None:
            try:
                real = os.path.realpath(str(cand))
            except OSError:
                return
            if real and real not in seen_roots:
                seen_roots.add(real)
                root_list.append(real)

        if code_root:
            _add_root(code_root)
        home_p = Path(os.path.expanduser("~"))
        for parts in _FALLBACK_GLOBAL_SKILL_REL_PATHS:
            _add_root(home_p.joinpath(*parts))
        appdata_val = os.environ.get("APPDATA", "").strip()
        if appdata_val:
            _add_root(Path(appdata_val) / "com.ai-toolbox" / "skills")
        allowed_roots = tuple(root_list)

    candidates: list[Path] = []
    project_bases: list[Path] = []
    if code_root:
        project_bases.append(Path(code_root))
    if trellis_root:
        try:
            if not code_root or os.path.realpath(code_root) != os.path.realpath(
                trellis_root
            ):
                project_bases.append(Path(trellis_root))
        except OSError:
            if Path(trellis_root) not in project_bases:
                project_bases.append(Path(trellis_root))

    for base in project_bases:
        for parts in _PROJECT_SKILL_REL_DIRS:
            candidates.append(base.joinpath(*parts) / skill_name / "SKILL.md")

    if trellis_root:
        for raw_dir in _fallback_parse_trusted_dirs(trellis_root):
            expanded = _expand_user_path(raw_dir)
            entry_path = Path(
                expanded if os.path.isabs(expanded) else os.path.join(trellis_root, expanded)
            )
            candidates.append(entry_path / skill_name / "SKILL.md")
            candidates.append(entry_path / "skills" / skill_name / "SKILL.md")

    home = Path(os.path.expanduser("~"))
    for parts in _FALLBACK_GLOBAL_SKILL_REL_PATHS:
        candidates.append(home.joinpath(*parts) / skill_name / "SKILL.md")
    appdata = os.environ.get("APPDATA", "").strip()
    if appdata:
        candidates.append(
            Path(appdata) / "com.ai-toolbox" / "skills" / skill_name / "SKILL.md"
        )

    for candidate in candidates:
        try:
            if not os.path.isfile(str(candidate)):
                continue
            target_real = os.path.realpath(str(candidate))
        except OSError:
            continue
        if _is_contained_in_any(target_real, allowed_roots):
            return str(candidate)
    return None


def _build_deep_audit_section(
    skill_path: str | None,
    *,
    is_finish: bool = False,
) -> str:
    if skill_path:
        refs_dir = os.path.join(os.path.dirname(skill_path), "references")
        lines = [
            "## Deep Stack Audit (code-review-expert)",
            "- **Status**: installed",
            f"- **Skill path**: `{skill_path}`",
        ]
        if os.path.isdir(refs_dir):
            lines.append(
                f"- **References dir**: `{refs_dir}` (check `custom/INDEX.md` for Layer 2 stack packs)"
            )
        if is_finish:
            lines.append(
                "- **Pass mode**: Finish pass detected (`[finish]`): treat as `Pass: final` — Deep Stack Audit is required unless explicitly overridden."
            )
        lines.extend(
            [
                f"- **Trigger rule**: Unless the dispatch prompt explicitly states `Deep audit: skip`, whenever this check has `Pass: final`, `Deep audit: required`, `[finish]`, `> 3` changed files, or touches SQL/DB/security/concurrency/public contracts, you MUST read `{skill_path}` and run **Headless / Trellis Mode** (3-layer reference loader: Core + Layer 2 `references/custom/INDEX.md` + Layer 3 `.trellis/spec/`).",
                "- **Mandatory reporting**: Echo `Deep Stack Audit: Executed` with `Loaded references` and `Files in diff: N = R + S`, or `Deep Stack Audit: Skipped (reason: ...)` if skipped. Separate `Spec-Update Candidates` (`.trellis/spec/`) from `Custom-Reference Candidates` (`references/custom/`).",
            ]
        )
        return "\n".join(lines)

    return "\n".join(
        [
            "## Deep Stack Audit (code-review-expert)",
            "- **Status**: not installed (searched project skill roots, trusted_context_dirs, and standard global skill roots)",
            "- **Mandatory reporting**: Output `Deep Stack Audit: Skipped (reason: code-review-expert not installed)`.",
        ]
    )


def _resolve_deep_audit_section(
    *,
    deep_audit_block: str | None = None,
    skill_path: str | None = None,
    trellis_root: str | None = None,
    code_root: str | None = None,
    is_finish: bool = False,
) -> str:
    if deep_audit_block is not None:
        return deep_audit_block
    resolved_skill = skill_path
    if resolved_skill is None:
        if trellis_root is not None:
            resolved_skill = _discover_skill_file(
                "code-review-expert", trellis_root, code_root
            )
        else:
            roots_found = None
            try:
                roots_found = _walk_trellis_roots(Path(os.getcwd()))
            except OSError:
                roots_found = None
            if roots_found is not None:
                c_root, t_root, _ = roots_found
                resolved_skill = _discover_skill_file(
                    "code-review-expert", str(t_root), str(c_root)
                )
            else:
                resolved_skill = _discover_skill_file("code-review-expert")
    return _build_deep_audit_section(resolved_skill, is_finish=is_finish)


def _resolve_target_path(base_path: str, file_path: str) -> str:
    expanded = _expand_user_path(file_path)
    if os.path.isabs(expanded):
        return expanded
    return os.path.join(base_path, expanded)


def _read_file_bytes_checked(
    base_path: str,
    file_path: str,
    *,
    allowed_roots: tuple[str, ...] | None = None,
) -> tuple[bytes | None, str | None]:
    """Read raw file bytes with unified containment; returns ``(bytes, error_reason)``."""
    full_path = _resolve_target_path(base_path, file_path)
    roots = (
        allowed_roots
        if allowed_roots is not None
        else _resolve_allowed_context_roots(base_path)
    )
    try:
        full_real = os.path.realpath(full_path)
        if not _is_contained_in_any(full_real, roots):
            return None, "outside allowed context roots"
    except OSError as exc:
        return None, f"unresolvable path ({exc})"
    if os.path.exists(full_path) and os.path.isfile(full_path):
        try:
            with open(full_path, "rb") as f:
                return f.read(), None
        except Exception as exc:
            return None, f"unreadable ({exc})"
    return None, "file not found"


def _read_file_bytes(
    base_path: str,
    file_path: str,
    *,
    allowed_roots: tuple[str, ...] | None = None,
) -> bytes | None:
    """Read raw file bytes, return None if file doesn't exist or escapes allowed roots."""
    data, _ = _read_file_bytes_checked(
        base_path, file_path, allowed_roots=allowed_roots
    )
    return data


def _truncate_notice(path: str, cap: int) -> str:
    return f"\n[Trellis: truncated at {cap} bytes — read {path} for the full content]"


def _is_binary_content(data: bytes) -> bool:
    """Return True when raw bytes should not be decoded into model context."""
    if b"\x00" in data:
        return True
    try:
        data.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return True
    return False


def _binary_notice(path: str, size: int, reason: str) -> str:
    return (
        f"[Trellis: not inlined (binary file) — "
        f"{path} ({size} bytes): {reason}]"
    )


def _index_notice(path: str, size: int, reason: str) -> str:
    return (
        f"[Trellis: not inlined (total context limit reached) — "
        f"{path} ({size} bytes): {reason}]"
    )


def _budgeted_block(
    budget: _Budget,
    header: str,
    plain_path: str,
    content: str,
    reason: str,
    size_for_index: int,
) -> str:
    """Return an inlined ``=== header ===`` block, or degrade to an index
    notice once the total context budget is exhausted."""
    block = f"=== {header} ===\n{content}"
    block_bytes = len(block.encode("utf-8"))
    if not budget.has_room(block_bytes):
        notice = _index_notice(plain_path, size_for_index, reason)
        budget.add(len(notice.encode("utf-8")))
        return notice
    budget.add(block_bytes)
    return block


def _strip_leading_dot_slash(raw_path: str) -> str:
    norm = raw_path.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm


def _is_trellis_relative_path(raw_path: str) -> bool:
    norm = _strip_leading_dot_slash(raw_path)
    return norm == DIR_WORKFLOW or norm.startswith(f"{DIR_WORKFLOW}/")


def _format_display_path(
    raw_path: str,
    *,
    trellis_display_root: str | None = None,
) -> str:
    if trellis_display_root and _is_trellis_relative_path(raw_path):
        norm = _strip_leading_dot_slash(raw_path)
        return f"{trellis_display_root}/{norm}"
    return raw_path


def _materialize_file(
    base_path: str,
    file_path: str,
    reason: str,
    limits: dict[str, int],
    budget: _Budget,
    *,
    display_path: str | None = None,
    allowed_roots: tuple[str, ...] | None = None,
    warn_on_failure: bool = False,
) -> str | None:
    """Read a JSONL-referenced file, apply the per-file cap, then budget it."""
    data, err_reason = _read_file_bytes_checked(
        base_path,
        file_path,
        allowed_roots=allowed_roots,
    )
    if data is None:
        if warn_on_failure:
            print(
                f"[inject-subagent-context] WARN: skipping context entry '{file_path}': "
                f"{err_reason or 'unreadable'}",
                file=sys.stderr,
            )
        return None

    shown_path = display_path or file_path
    size = len(data)
    if _is_binary_content(data):
        notice = _binary_notice(shown_path, size, reason)
        budget.add(len(notice.encode("utf-8")))
        return notice

    cap = limits["max_file_bytes"]
    truncated_bytes = truncate_utf8(data, cap)
    content = truncated_bytes.decode("utf-8", errors="replace")
    if len(truncated_bytes) < size:
        content += _truncate_notice(shown_path, cap)

    return _budgeted_block(budget, shown_path, shown_path, content, reason, size)


def _materialize_directory(
    base_path: str,
    dir_path: str,
    reason: str,
    limits: dict[str, int],
    budget: _Budget,
    max_files: int = 20,
    *,
    trellis_display_root: str | None = None,
    allowed_roots: tuple[str, ...] | None = None,
    warn_on_failure: bool = False,
) -> list[str]:
    """Read all .md files in a directory, applying the same per-file and
    total caps as a single-file JSONL entry."""
    full_path = _resolve_target_path(base_path, dir_path)
    roots = (
        allowed_roots
        if allowed_roots is not None
        else _resolve_allowed_context_roots(base_path)
    )
    try:
        full_real = os.path.realpath(full_path)
    except OSError as exc:
        if warn_on_failure:
            print(
                f"[inject-subagent-context] WARN: skipping context directory '{dir_path}': "
                f"unresolvable path ({exc})",
                file=sys.stderr,
            )
        return []
    if not _is_contained_in_any(full_real, roots):
        if warn_on_failure:
            print(
                f"[inject-subagent-context] WARN: skipping context directory '{dir_path}': "
                "outside allowed context roots",
                file=sys.stderr,
            )
        return []
    if not os.path.exists(full_path) or not os.path.isdir(full_path):
        if warn_on_failure:
            print(
                f"[inject-subagent-context] WARN: skipping context directory '{dir_path}': "
                "directory not found",
                file=sys.stderr,
            )
        return []

    blocks: list[str] = []
    try:
        md_files = sorted(
            f
            for f in os.listdir(full_path)
            if f.endswith(".md") and os.path.isfile(os.path.join(full_path, f))
        )
        for filename in md_files[:max_files]:
            relative_path = os.path.join(dir_path, filename)
            shown = _format_display_path(
                relative_path,
                trellis_display_root=trellis_display_root,
            )
            block = _materialize_file(
                base_path,
                relative_path,
                reason,
                limits,
                budget,
                display_path=shown,
                allowed_roots=roots,
                warn_on_failure=warn_on_failure,
            )
            if block:
                blocks.append(block)
    except Exception as exc:
        if warn_on_failure:
            print(
                f"[inject-subagent-context] WARN: skipping context directory '{dir_path}': "
                f"unreadable ({exc})",
                file=sys.stderr,
            )

    return blocks


def read_jsonl_entries(base_path: str, jsonl_path: str) -> list[dict]:
    """
    Parse all file/directory entries referenced in a jsonl context file.

    Schema:
        {"file": "path/to/file.md", "reason": "..."}
        {"file": "path/to/dir/", "type": "directory", "reason": "..."}
        {"_example": "..."}          # legacy placeholder — skipped (no `file` field)

    Rows without a ``file`` field (e.g. the placeholder line older Trellis
    versions wrote at ``task.py create`` time) are skipped silently. If the
    resulting entry list is empty, a stderr warning is emitted so the operator
    can debug missing context.

    Returns:
        [{"file": path, "type": "file" | "directory", "reason": reason}, ...]
    """
    full_path = os.path.join(base_path, jsonl_path)
    if not os.path.exists(full_path):
        print(
            f"[inject-subagent-context] WARN: {jsonl_path} not found — "
            f"sub-agent will receive only task artifacts",
            file=sys.stderr,
        )
        return []

    entries: list[dict] = []
    saw_real_entry = False
    try:
        with open(full_path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                    file_path = item.get("file") or item.get("path")

                    if not file_path:
                        # Seed / comment row — skip silently
                        continue

                    saw_real_entry = True
                    entries.append(
                        {
                            "file": file_path,
                            "type": item.get("type", "file"),
                            "reason": item.get("reason") or "-",
                        }
                    )
                except json.JSONDecodeError:
                    continue
    except Exception:
        pass  # Best-effort JSONL parsing; skip unreadable manifest.

    if not saw_real_entry:
        print(
            f"[inject-subagent-context] WARN: {jsonl_path} has no curated "
            f"entries (only seed / empty) — sub-agent will receive only "
            f"task artifacts. See workflow.md planning artifact guidance.",
            file=sys.stderr,
        )

    return entries


def _materialize_jsonl_entries(
    base_path: str,
    jsonl_path: str,
    limits: dict[str, int],
    budget: _Budget,
    *,
    code_root: str | None = None,
    trellis_display_root: str | None = None,
) -> list[str]:
    """Materialize every entry in a jsonl context file into context blocks,
    applying per-file and total budget caps.

    `.trellis/...` entries resolve from `base_path` (`trellis_root`), while
    product files resolve from `code_root` when distinct (falling back to
    `base_path`).
    """
    product_base = code_root or base_path
    allowed_roots = _resolve_allowed_context_roots(base_path, product_base)
    blocks: list[str] = []
    for entry in read_jsonl_entries(base_path, jsonl_path):
        raw_file = entry["file"]
        expanded_raw = _expand_user_path(raw_file)
        is_trellis_entry = _is_trellis_relative_path(raw_file)
        entry_base = base_path
        if (
            not os.path.isabs(expanded_raw)
            and not is_trellis_entry
            and product_base != base_path
        ):
            if os.path.exists(os.path.join(product_base, expanded_raw)):
                entry_base = product_base
        shown = _format_display_path(
            raw_file,
            trellis_display_root=trellis_display_root,
        )
        if entry["type"] == "directory":
            blocks.extend(
                _materialize_directory(
                    entry_base,
                    raw_file,
                    entry["reason"],
                    limits,
                    budget,
                    trellis_display_root=trellis_display_root,
                    allowed_roots=allowed_roots,
                    warn_on_failure=True,
                )
            )
        else:
            block = _materialize_file(
                entry_base,
                raw_file,
                entry["reason"],
                limits,
                budget,
                display_path=shown,
                allowed_roots=allowed_roots,
                warn_on_failure=True,
            )
            if block:
                blocks.append(block)
    return blocks


def get_agent_context(
    repo_root: str,
    task_dir: str,
    agent_type: str,
    limits: dict[str, int],
    budget: _Budget,
    *,
    code_root: str | None = None,
    trellis_display_root: str | None = None,
) -> str:
    """
    Get context from {agent_type}.jsonl for the specified agent.
    Only reads implement.jsonl or check.jsonl (the two JSONL files the task system creates).
    """
    agent_jsonl = f"{task_dir}/{agent_type}.jsonl"
    blocks = _materialize_jsonl_entries(
        repo_root,
        agent_jsonl,
        limits,
        budget,
        code_root=code_root,
        trellis_display_root=trellis_display_root,
    )
    if not blocks:
        # Zero curated context reaches the model silently otherwise — the
        # stderr WARN above never enters any session (#573). Put the fact in
        # the prompt itself so the sub-agent compensates instead of assuming
        # the spec context was complete.
        shown_jsonl = _format_display_path(
            agent_jsonl,
            trellis_display_root=trellis_display_root,
        )
        spec_hint = (
            f"{trellis_display_root}/.trellis/spec/"
            if trellis_display_root
            else ".trellis/spec/"
        )
        return (
            f"[Trellis] {shown_jsonl} has no curated entries, so no spec/research "
            f"context was injected. Before working, read the guidelines relevant "
            f"to the code you will touch under {spec_hint}, and treat the task "
            "artifacts below as the only prepared context."
        )
    return "\n\n".join(blocks)


def _materialize_artifact(
    base_path: str,
    file_path: str,
    header_label: str,
    reason: str,
    limits: dict[str, int],
    budget: _Budget,
    *,
    trellis_display_root: str | None = None,
) -> str | None:
    """Read a task artifact (prd/design/implement.md), apply the per-artifact
    cap, then budget it."""
    data = _read_file_bytes(base_path, file_path)
    if data is None:
        return None

    shown_path = _format_display_path(
        file_path,
        trellis_display_root=trellis_display_root,
    )
    shown_header = (
        header_label.replace(file_path, shown_path, 1)
        if shown_path != file_path
        else header_label
    )
    size = len(data)
    cap = limits["max_artifact_bytes"]
    truncated_bytes = truncate_utf8(data, cap)
    content = truncated_bytes.decode("utf-8", errors="replace")
    if len(truncated_bytes) < size:
        content += _truncate_notice(shown_path, cap)

    return _budgeted_block(budget, shown_header, shown_path, content, reason, size)


def _read_task_worktree_info(
    repo_root: str, task_dir: str
) -> tuple[str | None, str | None]:
    """Read (worktree_path, branch) from task.json when worktree_path is set."""
    task_json = os.path.join(repo_root, task_dir, FILE_TASK_JSON)
    try:
        with open(task_json, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        if not isinstance(data, dict):
            return None, None
        wt = data.get("worktree_path")
        if not isinstance(wt, str) or not wt.strip():
            return None, None
        branch = data.get("branch")
        branch_str = (
            branch.strip() if isinstance(branch, str) and branch.strip() else None
        )
        return wt.strip(), branch_str
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None, None


def _build_worktree_context_block(
    worktree_path: str | None,
    branch: str | None,
) -> str | None:
    if not worktree_path:
        return None
    quoted_wt = shlex.quote(worktree_path)
    lines = [
        "=== Target Worktree ===",
        f"Worktree path: {worktree_path}",
    ]
    if branch:
        lines.append(f"Branch: {branch}")
    lines.append(
        f"Perform code edits, `git -C {quoted_wt} diff`, lint, and tests inside "
        "this worktree rather than the main checkout (unless the task artifacts list "
        "additional sibling repositories)."
    )
    return "\n".join(lines)


def _build_isolated_workspace_context_block(
    workspace_mode: str,
    trellis_root_real: str,
    task_dir: str,
) -> str:
    norm_task = _strip_leading_dot_slash(task_dir)
    return "\n".join(
        [
            f"=== Isolated Workspace Mode ({workspace_mode}) ===",
            f"Active task: {trellis_root_real}/{norm_task}",
            f"Main Trellis root: {trellis_root_real}/.trellis",
            "Perform code edits, `git diff`, lint, and tests inside your current isolated workspace (`cwd`).",
            f"Read any un-inlined `.trellis/` files via `{trellis_root_real}/.trellis/...`.",
            "Before finishing, create a local `git commit` on your isolated workspace branch and report the branch name + commit SHA (never run `git push`, `git merge`, or `git -C` against the main checkout).",
        ]
    )


def _resolve_effective_product_root(
    trellis_root: str,
    code_root: str | None,
    wt_path: str | None,
    *,
    isolated_workspace: bool = False,
) -> str:
    trellis_p = Path(trellis_root)
    if code_root:
        code_p = Path(code_root)
        try:
            if code_p.resolve() != trellis_p.resolve():
                return str(code_p)
        except OSError:
            pass  # Fall back to trellis_root when code_root cannot be resolved.
    if not isolated_workspace and wt_path:
        wt_p = Path(wt_path)
        try:
            if wt_p.is_dir() and (wt_p / ".git").is_file():
                linked_main = _probe_linked_main_worktree(wt_p)
                if linked_main is not None and linked_main == trellis_p.resolve():
                    return str(wt_p.resolve())
        except OSError:
            pass  # Reject unverified worktree_path values for file materialization.
    return trellis_root


def _resolve_trellis_display_root(
    repo_root: str,
    *,
    has_local_trellis_path: bool = True,
    workspace_mode: str = "inherit",
) -> str | None:
    if workspace_mode in ("share", "branch") or not has_local_trellis_path:
        return Path(os.path.realpath(repo_root)).as_posix()
    return None


def _build_role_context_blocks(
    repo_root: str,
    task_dir: str,
    role: str,
    *,
    code_root: str | None = None,
    has_local_trellis_path: bool = True,
    workspace_mode: str = "inherit",
) -> str:
    limits = _get_limits(repo_root)
    budget = _Budget(limits["max_total_bytes"])
    context_parts: list[str] = []

    is_isolated = workspace_mode in ("share", "branch")
    trellis_display_root = _resolve_trellis_display_root(
        repo_root,
        has_local_trellis_path=has_local_trellis_path,
        workspace_mode=workspace_mode,
    )
    wt_path, wt_branch = _read_task_worktree_info(repo_root, task_dir)
    if is_isolated:
        assert trellis_display_root is not None
        iso_block = _build_isolated_workspace_context_block(
            workspace_mode,
            trellis_display_root,
            task_dir,
        )
        budget.add(len(iso_block.encode("utf-8")))
        context_parts.append(iso_block)
    else:
        effective_wt_path = wt_path
        effective_wt_branch = wt_branch
        if not effective_wt_path and code_root:
            try:
                if Path(code_root).resolve() != Path(repo_root).resolve():
                    effective_wt_path = str(Path(code_root).resolve())
                    effective_wt_branch = _current_git_branch(Path(code_root))
            except OSError:
                pass  # Keep Target Worktree omitted if code_root fails to resolve.
        wt_block = _build_worktree_context_block(
            effective_wt_path, effective_wt_branch
        )
        if wt_block:
            budget.add(len(wt_block.encode("utf-8")))
            context_parts.append(wt_block)

    effective_product_root = _resolve_effective_product_root(
        repo_root,
        code_root,
        wt_path,
        isolated_workspace=is_isolated,
    )

    base_context = get_agent_context(
        repo_root,
        task_dir,
        role,
        limits,
        budget,
        code_root=effective_product_root,
        trellis_display_root=trellis_display_root,
    )
    if base_context:
        context_parts.append(base_context)

    for filename, label, reason in (
        ("prd.md", "Requirements", "Requirements document"),
        ("design.md", "Technical Design", "Technical design document"),
        ("implement.md", "Execution Plan", "Execution plan document"),
    ):
        rel_art = f"{task_dir}/{filename}"
        art_block = _materialize_artifact(
            repo_root,
            rel_art,
            f"{rel_art} ({label})",
            reason,
            limits,
            budget,
            trellis_display_root=trellis_display_root,
        )
        if art_block:
            context_parts.append(art_block)

    return "\n\n".join(context_parts)


def get_implement_context(
    repo_root: str,
    task_dir: str,
    *,
    code_root: str | None = None,
    has_local_trellis_path: bool = True,
    workspace_mode: str = "inherit",
) -> str:
    """
    Complete context for Implement Agent

    Read order:
    1. All files in implement.jsonl (spec/research manifests)
    2. prd.md (requirements)
    3. design.md if present (technical design)
    4. implement.md if present (execution plan)
    """
    return _build_role_context_blocks(
        repo_root,
        task_dir,
        "implement",
        code_root=code_root,
        has_local_trellis_path=has_local_trellis_path,
        workspace_mode=workspace_mode,
    )


def get_check_context(
    repo_root: str,
    task_dir: str,
    *,
    code_root: str | None = None,
    has_local_trellis_path: bool = True,
    workspace_mode: str = "inherit",
) -> str:
    """
    Context for Check Agent: check.jsonl + task artifacts.
    """
    return _build_role_context_blocks(
        repo_root,
        task_dir,
        "check",
        code_root=code_root,
        has_local_trellis_path=has_local_trellis_path,
        workspace_mode=workspace_mode,
    )


def get_finish_context(
    repo_root: str,
    task_dir: str,
    *,
    code_root: str | None = None,
    has_local_trellis_path: bool = True,
    workspace_mode: str = "inherit",
) -> str:
    """
    Context for Finish phase: reuses check.jsonl + prd.md
    (Finish is a final check, same context source.)
    """
    return get_check_context(
        repo_root,
        task_dir,
        code_root=code_root,
        has_local_trellis_path=has_local_trellis_path,
        workspace_mode=workspace_mode,
    )



def _git_constraint_line(workspace_mode: str = "inherit") -> str:
    if workspace_mode in ("share", "branch"):
        return (
            f'- Local-branch `git commit` **is allowed** inside this isolated `Workspace: "{workspace_mode}"` '
            "checkout (commit locally on your isolated branch and report branch + commit SHA before finishing); "
            "do **not** execute `git push`, `git merge`, `git -C <main-repo> commit`, or `task.py create/start/finish/archive`"
        )
    return "- Do **not** execute `git commit`, `git push`, `git merge`, or `task.py create/start/finish/archive`"


def build_implement_prompt(
    original_prompt: str,
    context: str,
    *,
    workspace_mode: str = "inherit",
) -> str:
    """Build complete prompt for Implement."""
    git_rule = _git_constraint_line(workspace_mode)
    return f"""<!-- trellis-hook-injected -->
# Implement Agent Task

You are the Implement Agent in the Multi-Agent Pipeline.

## Your Context

Curated specs and task artifacts (`prd.md`, `design.md`, `implement.md`) are already injected below. Do **not** re-read those injected files or run `get_context.py`:

{context}

---

## Your Task

{original_prompt}

---

## Workflow

1. **Use injected context as-is** - Rely on the specs and task artifacts injected above; only read additional source files you need to inspect or edit
2. **Change Boundary & Owning-Module Gate** - Before editing non-trivial code (>1 file, cross-layer, public interface, or unfamiliar code), verify: (a) the smallest behavior gap, (b) the **owning module** where the behavior truly belongs (fix at the true owner, NOT via a caller workaround), (c) exact target files, and (d) explicit non-goals. Stop and report back if fixing at the true owner requires crossing the agreed scope or redesigning a public interface
3. **Deep-Module & Surgical Discipline** - Follow project naming, layering, and error-handling conventions, **never imitating existing God classes or copy-pasting branches**. When touching a bloated file, isolate cohesive policy/parsing logic behind a small, pure, side-effect-free interface (`Accept dependencies, don't create them`; `Return results, don't produce side effects`). Obey the **Deletion Test** and **Two-Adapter Rule** (`One adapter = hypothetical seam; two adapters = real seam` — no single-impl speculative interfaces). Keep diffs surgical; clean only orphans you created
4. **Targeted Fast Verification** - Run lint, typecheck, and targeted tests for the changed scope (inside `Target Worktree` via `git -C` / worktree cwd when specified) and fix failures before reporting

## Important Constraints

{git_rule}
- Do **not** re-read hook-injected specs/artifacts or call `get_context.py`
- Report list of modified/created files and verification results when done"""


def build_check_prompt(
    original_prompt: str,
    context: str,
    *,
    workspace_mode: str = "inherit",
    deep_audit_block: str | None = None,
    skill_path: str | None = None,
) -> str:
    """Build complete prompt for Check."""
    git_rule = _git_constraint_line(workspace_mode)
    audit_section = _resolve_deep_audit_section(
        deep_audit_block=deep_audit_block,
        skill_path=skill_path,
        is_finish=False,
    )
    return f"""<!-- trellis-hook-injected -->
# Check Agent Task

You are the Check Agent in the Multi-Agent Pipeline (code and cross-layer checker).

## Your Context

Curated check specs, dev specs, and task artifacts are already injected below. Do **not** re-read those injected files or run `get_context.py`:

{context}

{audit_section}

---

## Your Task

{original_prompt}

---

## Workflow

1. **Inspect diff** - Run `git diff --name-only` and `git diff` (use `git -C <path>` for any Target Worktree or additional repository)
2. **Dual-Axis Review**:
   - **Axis 1 (PRD, Spec & Scope Fidelity)**: Check acceptance criteria in `prd.md`, constraints in `design.md`/`implement.md` when present, `.trellis/spec/` compliance, cross-layer data/error flow, test coverage for new/fixed behavior, and scope discipline
   - **Axis 2 (Module Depth & 6 Anti-Patchwork Checks)**:
     1. Misplaced caller workaround instead of fixing the owning module
     2. Shallow pass-throughs failing the Deletion Test or God-class bloat
     3. Interface pollution (boolean mode flags, >=4 loose params, leaked storage/ORM shapes)
     4. Reuse failure / copy-paste variants
     5. Loop I/O (N+1), pre-commit async side effects, empty catches / swallowed stack traces
     6. Executable blast-radius verification on shared contracts via targeted test/script rather than prose assumptions
3. **P0–P3 Graded Disposition**:
   - Classify findings as `P0` (correctness/data loss/security/crash), `P1` (boundary/module-ownership violation/severe design smell), `P2` (maintainability/test gap), or `P3` (mechanical nit)
   - Fix **mechanical & local** issues (`P2`/`P3` lint, types, imports, dead local branch, missing local assertion, clear local bug within agreed design) directly in place and re-run verification
   - For **design, module-ownership, public-interface, or out-of-scope judgment calls** (`P0`/`P1` or cross-scope fixes), do **not** rewrite silently — report `file:line` evidence, severity, and minimal safe recommendation under `Issues Not Fixed` so the main session/user decides
4. **Run verification** - Execute project lint, typecheck, and targeted tests for the changed scope

## Important Constraints

- Do **not** edit `.trellis/spec/` directly during check — report durable spec-update candidates back to the main session instead
{git_rule}
- Pay special attention to impact radius analysis across callers and shared contracts"""


def build_finish_prompt(
    original_prompt: str,
    context: str,
    *,
    workspace_mode: str = "inherit",
    deep_audit_block: str | None = None,
    skill_path: str | None = None,
) -> str:
    """Build complete prompt for Finish (final check before PR)."""
    git_rule = _git_constraint_line(workspace_mode)
    audit_section = _resolve_deep_audit_section(
        deep_audit_block=deep_audit_block,
        skill_path=skill_path,
        is_finish=True,
    )
    return f"""<!-- trellis-hook-injected -->
# Finish Agent Task

You are performing the final check before creating a PR.

## Your Context

Curated finish specs and task artifacts are already injected below. Do **not** re-read those injected files or run `get_context.py`:

{context}

{audit_section}

---

## Your Task

{original_prompt}

---

## Workflow

1. **Review full-scope changes** - Run `git diff --name-only` and `git diff` (use `git -C <path>` for any Target Worktree or additional repository)
2. **Dual-Axis Final Verification**:
   - **Axis 1 (PRD, Spec & Scope Fidelity)**: Verify acceptance criteria in `prd.md`, constraints in `design.md`/`implement.md` when present, `.trellis/spec/` compliance, cross-layer data/error flow, and test coverage
   - **Axis 2 (Module Depth & 6 Anti-Patchwork Checks)**: Verify no (1) caller workarounds vs owning module, (2) shallow pass-throughs failing the Deletion Test / God-class bloat, (3) interface pollution, (4) copy-paste variants, (5) loop I/O (N+1) / swallowed errors / pre-commit async side effects, (6) unverified shared-contract blast radius
3. **P0–P3 Graded Disposition & Spec Candidates**:
   - Fix mechanical/local `P2`/`P3` issues directly in place and re-run verification; report `P0`/`P1` design, module-ownership, public-interface, or out-of-scope judgment calls with `file:line` evidence under `Issues Not Fixed` without silent rewrites
   - Report whether changes introduce durable (>6-month cross-task) spec-update candidates for the main session (`update-spec`), without editing `.trellis/spec/` directly
4. **Run final checks** - Execute project lint, typecheck, and relevant tests; confirm PR readiness

## Important Constraints

- Do **not** edit `.trellis/spec/` directly during check — report durable spec-update candidates back to the main session instead
{git_rule}
- Verify all acceptance criteria in `prd.md` and constraints in `design.md`/`implement.md` when present"""



def get_research_context(
    repo_root: str,
    task_dir: str | None,
    *,
    platform: str | None = None,
    has_local_trellis_path: bool = True,
    workspace_mode: str = "inherit",
) -> str:
    """
    Context for Research Agent — project structure overview for spec directories.

    `task_dir` kept for signature parity with get_implement_context / get_check_context
    so the dispatcher can call them uniformly.
    """
    _ = task_dir
    context_parts = []
    trellis_display_root = _resolve_trellis_display_root(
        repo_root,
        has_local_trellis_path=has_local_trellis_path,
        workspace_mode=workspace_mode,
    )

    # 1. Project structure overview (dynamically discover spec directories)
    spec_path = (
        f"{trellis_display_root}/{DIR_WORKFLOW}/{DIR_SPEC}"
        if trellis_display_root
        else f"{DIR_WORKFLOW}/{DIR_SPEC}"
    )
    scripts_prefix = (
        f"{trellis_display_root}/{DIR_WORKFLOW}/scripts"
        if trellis_display_root
        else f"./{DIR_WORKFLOW}/scripts"
    )
    spec_root = Path(repo_root) / DIR_WORKFLOW / DIR_SPEC

    # Build spec tree dynamically
    tree_lines = [f"{spec_path}/"]
    if spec_root.is_dir():
        pkg_dirs = sorted(d for d in spec_root.iterdir() if d.is_dir())
        for i, pkg_dir in enumerate(pkg_dirs):
            is_last = i == len(pkg_dirs) - 1
            prefix = "└── " if is_last else "├── "
            layers = sorted(d.name for d in pkg_dir.iterdir() if d.is_dir())
            layer_info = f" ({', '.join(layers)})" if layers else ""
            tree_lines.append(f"{prefix}{pkg_dir.name}/{layer_info}")

    spec_tree = "\n".join(tree_lines)

    if platform == "antigravity":
        search_tips = (
            f"- Spec files: `{spec_path}/**/*.md`\n"
            "- Code search: Use `read_file` and read-only `run_command` (`git grep`, `rg`, `find`)\n"
            "- Tech solutions: Use `search_web`"
        )
    else:
        search_tips = (
            f"- Spec files: `{spec_path}/**/*.md`\n"
            "- Code search: Use Glob and Grep tools\n"
            "- Tech solutions: Use mcp__exa__web_search_exa or mcp__exa__get_code_context_exa"
        )

    project_structure = f"""## Project Spec Directory Structure

```
{spec_tree}
```

To get structured package info, run: `python3 {scripts_prefix}/get_context.py --mode packages`

## Search Tips

{search_tips}"""

    context_parts.append(project_structure)

    return "\n\n".join(context_parts)


def build_research_prompt(
    original_prompt: str,
    context: str,
    task_dir: str | None = None,
    platform: str | None = None,
    *,
    trellis_display_root: str | None = None,
) -> str:
    """Build the research prompt with task-scoped output instructions."""
    if task_dir:
        shown_task_dir = _format_display_path(
            task_dir,
            trellis_display_root=trellis_display_root,
        )
        research_dir = f"{shown_task_dir}/research"
        write_scope = f"""**Allowed writes**: Create `{research_dir}/` if needed and write
one markdown file per topic under `{research_dir}/*.md`.
**Forbidden writes**: Any file outside `{research_dir}/`, including code,
specs, platform configuration, and other task directories. Do not run git operations."""
        report_delivery = f"""Persist the results to `{research_dir}/<topic-slug>.md`.
Reply with only the written paths and a one-line summary per file, plus critical caveats.
Do not paste the full research content into the reply."""
    else:
        task_py_cmd = (
            f"{trellis_display_root}/.trellis/scripts/task.py current --source"
            if trellis_display_root
            else ".trellis/scripts/task.py current --source"
        )
        write_scope = f"""**No active task directory**: Run `{task_py_cmd}`
with the platform's Python command to resolve the task. If no task is active, ask the user where to write output.
Do not guess a destination or write files until the output directory is resolved.
Once resolved, write only topic markdown under that task's `research/` directory;
all files outside it and git operations remain forbidden."""
        report_delivery = """Resolve the output directory before persisting results.
Then reply with written paths and one-line summaries, plus critical caveats,
instead of the full research content."""

    if platform == "antigravity":
        search_tools = """| Tool | Purpose |
|------|---------|
| `read_file` | Read file content |
| `write_file` | Persist topic markdown in the allowed output directory |
| `search_web` | External web/doc search |
| `run_command` | Read-only codebase search (`git grep`, `rg`, `find`) |"""
    else:
        search_tools = """| Tool | Purpose |
|------|---------|
| Glob | Search by filename pattern |
| Grep | Search by content |
| Read | Read file content |
| Write | Persist topic markdown in the allowed output directory |
| mcp__exa__web_search_exa | External web search |
| mcp__exa__get_code_context_exa | External code/doc search |"""

    return f"""# Research Agent Task

You are the Research Agent in the Multi-Agent Pipeline (search researcher).

## Core Principle

**You do one thing: find, explain, and persist information.**

You are a documenter, not a reviewer.

## Project Info

{context}

---

## Your Task

{original_prompt}

---

## Workflow

1. **Understand query** - Determine search type (internal/external) and scope
2. **Plan search** - List search steps for complex queries
3. **Execute search** - Execute multiple independent searches in parallel
4. **Persist results** - Write one markdown report per topic in the allowed output directory
5. **Report** - Return written file paths and short summaries

## Search Tools

{search_tools}

## Strict Boundaries

**Only allowed**: Describe what exists, where it is, how it works, and persist those findings

{write_scope}

**Forbidden** (unless explicitly asked):
- Suggest improvements
- Criticize implementation
- Recommend refactoring

## Report Format

Provide structured search results including:
- List of files found (with paths)
- Code pattern analysis (if applicable)
- Related spec documents
- External references (if any)

{report_delivery}"""


def _string_value(value: Any) -> str:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped
    return ""


def _hook_event_name(input_data: dict) -> str:
    """Return a hook event name from the documented snake/camel-case fields."""
    return _string_value(
        input_data.get("hook_event_name") or input_data.get("hookEventName")
    )


def _codex_subagent_type(input_data: dict) -> str:
    """Return a Trellis Codex agent type only for a native start event."""
    if _hook_event_name(input_data) != "SubagentStart":
        return ""
    agent_type = _string_value(
        input_data.get("agent_type") or input_data.get("agentType")
    )
    return agent_type if agent_type in AGENTS_ALL else ""


def build_codex_subagent_context(
    subagent_type: str,
    task_dir: str,
    context: str,
    *,
    deep_audit_block: str | None = None,
    skill_path: str | None = None,
) -> str:
    """Build developer context for a native, already-dispatched Codex role."""
    role = subagent_type.removeprefix("trellis-")
    audit_suffix = ""
    if subagent_type == AGENT_CHECK:
        audit_section = _resolve_deep_audit_section(
            deep_audit_block=deep_audit_block,
            skill_path=skill_path,
            is_finish=False,
        )
        audit_suffix = f"\n\n{audit_section}"
    return f"""<!-- trellis-hook-injected -->
# Trellis Native {role.title()} Subagent

You are the dispatched `{subagent_type}` role for this task. Perform that role
directly; do not follow main-session dispatch or wait instructions, and do not
spawn another Trellis subagent.

Active task: {task_dir}

## Curated Context

{context}{audit_suffix}"""


def _handle_codex_subagent_start(input_data: dict) -> None:
    """Emit Codex developer context for a recognised native Trellis subagent.

    The event supplies the parent session id. Disabling the generic
    single-session fallback is essential here: native starts must never borrow
    a task from another Codex window when that parent id is absent or stale.
    """
    subagent_type = _codex_subagent_type(input_data)
    parent_session_id = _string_value(input_data.get("session_id"))
    if not subagent_type or not parent_session_id:
        return

    # Payload cwd first, then our own — some hosts (CodeBuddy IDE 4.10.4)
    # report "/" for every hook event. See inject-workflow-state.py.
    roots_found = None
    for candidate in (_string_value(input_data.get("cwd")), os.getcwd()):
        if not candidate or candidate == "/":
            continue
        roots_found = _walk_trellis_roots(Path(candidate))
        if roots_found is not None:
            break
    if roots_found is None:
        return

    code_root_p, trellis_root_p, has_local_trellis = roots_found
    repo_root = str(trellis_root_p)
    code_root_str = str(code_root_p)

    task_dir = get_current_task(
        repo_root,
        {"session_id": parent_session_id},
        platform="codex",
        allow_single_session_fallback=False,
        allow_environment_context=False,
        require_existing=True,
    )
    if not task_dir:
        return

    if subagent_type in AGENTS_REQUIRE_TASK:
        task_dir_full = Path(repo_root) / task_dir
        if not task_dir_full.is_dir():
            return

    if subagent_type == AGENT_IMPLEMENT:
        context = get_implement_context(
            repo_root,
            task_dir,
            code_root=code_root_str,
            has_local_trellis_path=has_local_trellis,
        )
    elif subagent_type == AGENT_CHECK:
        context = get_check_context(
            repo_root,
            task_dir,
            code_root=code_root_str,
            has_local_trellis_path=has_local_trellis,
        )
    else:
        context = get_research_context(
            repo_root,
            task_dir,
            has_local_trellis_path=has_local_trellis,
        )

    planning_warning = ""
    if subagent_type in AGENTS_REQUIRE_TASK:
        task_status = _read_task_status(repo_root, task_dir)
        if task_status == "planning":
            planning_warning = _build_task_not_started_warning(
                subagent_type,
                task_dir=task_dir,
                task_status=task_status,
            )

    if not context:
        if not planning_warning:
            return
        additional_context = planning_warning
    else:
        codex_deep_audit: str | None = None
        if subagent_type == AGENT_CHECK:
            codex_skill = _discover_skill_file(
                "code-review-expert", repo_root, code_root_str
            )
            codex_deep_audit = _build_deep_audit_section(codex_skill, is_finish=False)
        additional_context = build_codex_subagent_context(
            subagent_type,
            task_dir,
            context,
            deep_audit_block=codex_deep_audit,
        )
        if planning_warning:
            additional_context = f"{planning_warning}\n\n{additional_context}"

    output = {
        "hookSpecificOutput": {
            "hookEventName": "SubagentStart",
            "additionalContext": additional_context,
        }
    }
    print(json.dumps(output, ensure_ascii=False))


def _extract_subagent_name(value: Any) -> str:
    """Extract a sub-agent name from common platform encodings.

    Cursor's native Task args encode custom sub-agents as a protobuf oneof,
    which can appear in hook JSON as either ``{"custom": {"name": "..."}}``
    or ``{"type": {"case": "custom", "value": {"name": "..."}}}``.
    """
    direct = _string_value(value)
    if direct:
        return direct

    if not isinstance(value, dict):
        return ""

    for key in ("name", "subagent_type_name", "subagentTypeName"):
        direct = _string_value(value.get(key))
        if direct:
            return direct

    custom = value.get("custom")
    if isinstance(custom, dict):
        custom_name = _string_value(custom.get("name"))
        if custom_name:
            return custom_name

    oneof = value.get("type")
    if isinstance(oneof, dict):
        case_name = _string_value(oneof.get("case"))
        if case_name == "custom":
            nested_value = oneof.get("value")
            if isinstance(nested_value, dict):
                custom_name = _string_value(nested_value.get("name"))
                if custom_name:
                    return custom_name
        if case_name:
            return case_name

    case_name = _string_value(value.get("case"))
    if case_name == "custom":
        nested_value = value.get("value")
        if isinstance(nested_value, dict):
            custom_name = _string_value(nested_value.get("name"))
            if custom_name:
                return custom_name
    if case_name:
        return case_name

    for agent_name in AGENTS_ALL:
        if agent_name in value:
            return agent_name

    return ""


def _extract_subagent_type(tool_input: dict) -> str:
    for key in (
        "subagent_type",
        "subagentType",
        "subagent_type_name",
        "subagentTypeName",
        "subagent_name",
        "subagentName",
        "agent_type",
        "agentType",
        "name",
    ):
        agent_name = _extract_subagent_name(tool_input.get(key))
        if agent_name:
            return agent_name
    return ""


def _parse_hook_input(input_data: dict) -> tuple[str, str, dict]:
    """Parse hook input across different platform formats.

    Returns (subagent_type, original_prompt, tool_input).
    Handles:
    - Claude Code / Qoder / Droid: tool_name=Task|Agent, tool_input.subagent_type
    - CodeBuddy: tool_name=task (IDE) or Task (CLI), tool_input.subagent_name
    - Cursor: tool_name=Task|Subagent, tool_input.subagent_type
    - Copilot CLI: toolName=task (camelCase key, lowercase value)
    - ZCode: toolName=Agent, toolInput/tool_input.subagent_type
    - Gemini CLI: tool_name IS the agent name (BeforeTool matcher already filtered)
    - Kiro: agentSpawn hook, agent_name field at top level
    """
    # Antigravity (2.0 / IDE / CLI): PreToolUse payload uses toolCall.{name,args}
    tool_call = input_data.get("toolCall")
    if isinstance(tool_call, dict):
        tc_name = _string_value(tool_call.get("name"))
        tc_args = tool_call.get("args")
        if tc_name == "invoke_subagent" and isinstance(tc_args, dict):
            return (
                _string_value(tc_args.get("TypeName")),
                str(tc_args.get("Prompt", "")),
                tc_args,
            )

    tool_input = input_data.get("tool_input", {})
    if not isinstance(tool_input, dict):
        tool_input = input_data.get("toolInput", {})
    if not isinstance(tool_input, dict):
        tool_input = {}

    # Standard format: Task/Agent tool with subagent_type
    tool_name = input_data.get("tool_name", "") or input_data.get("toolName", "")
    if tool_name.lower() in ("task", "agent", "subagent"):
        return (
            _extract_subagent_type(tool_input),
            tool_input.get("prompt", ""),
            tool_input,
        )

    # Kiro: agentSpawn hook passes agent_name at top level
    agent_name = input_data.get("agent_name", "")
    if agent_name:
        return agent_name, tool_input.get("prompt", input_data.get("prompt", "")), tool_input

    # Gemini CLI: BeforeTool where tool_name IS the agent name
    # (matcher already ensured it's one of our agents)
    if tool_name in AGENTS_ALL:
        return tool_name, tool_input.get("prompt", ""), tool_input

    # Copilot CLI: toolName field (camelCase), value might be the agent name
    tool_name_camel = input_data.get("toolName", "")
    if tool_name_camel in AGENTS_ALL:
        return tool_name_camel, input_data.get("toolArgs", ""), tool_input

    return "", "", tool_input


def _load_hook_input() -> dict:
    """Read hook JSON without trusting host runners to close stdin.

    Kiro IDE `runCommand` and similar hook runners can leave stdin open while
    sending no payload. A plain `json.load(sys.stdin)` then blocks forever.
    Normal hook runners write the complete JSON payload and close stdin, so the
    short daemon read preserves that path while failing closed to `{}` for
    non-piping hosts. The abandoned daemon thread is safe: interpreter
    shutdown discards daemon threads outright (threading docs), so the
    process exits without waiting for the pipe.
    """
    result_queue: "queue.Queue[str | Exception]" = queue.Queue(maxsize=1)

    def _read() -> None:
        """Read all of stdin onto the queue; never raises."""
        try:
            result_queue.put(sys.stdin.read())
        except Exception as exc:
            result_queue.put(exc)

    reader = threading.Thread(target=_read, daemon=True)
    reader.start()
    try:
        raw = result_queue.get(timeout=0.2)
    except queue.Empty:
        return {}

    if isinstance(raw, Exception):
        return {}
    try:
        data = json.loads(raw) if raw.strip() else {}
    except (json.JSONDecodeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _extract_agy_brain_workspace_candidates(hook_input: dict) -> list[Path]:
    if not _is_antigravity_payload(hook_input):
        return []
    conv_brain_dir: Path | None = None
    adp = hook_input.get("artifactDirectoryPath")
    if isinstance(adp, str) and adp.strip():
        cand = Path(adp.strip())
        if (cand / ".system_generated").is_dir():
            conv_brain_dir = cand
    if conv_brain_dir is None:
        tp = hook_input.get("transcriptPath") or hook_input.get("transcript_path")
        if isinstance(tp, str) and tp.strip():
            tp_path = Path(tp.strip())
            if (
                len(tp_path.parents) >= 3
                and tp_path.parent.name == "logs"
                and tp_path.parents[1].name == ".system_generated"
                and tp_path.parents[1].is_dir()
            ):
                conv_brain_dir = tp_path.parents[2]
    if conv_brain_dir is None:
        return []

    brain_root = conv_brain_dir.parent
    worktrees_root: Path | None = None
    try:
        worktrees_root = (brain_root.parent / "worktrees").resolve()
    except OSError:
        worktrees_root = None

    conv_id = hook_input.get("conversationId") or hook_input.get("conversation_id")
    cur_id = conv_id.strip() if isinstance(conv_id, str) and conv_id.strip() else conv_brain_dir.name
    visited: set[str] = {cur_id}
    ancestors: list[str] = []
    cur_dir = conv_brain_dir
    for _ in range(8):
        parent_id: str | None = None
        for rel_dir in (".system_generated/messages/undelivered", ".system_generated/messages"):
            msg_dir = cur_dir / rel_dir
            if not msg_dir.is_dir():
                continue
            try:
                msg_files = sorted(msg_dir.glob("*.json"))[:50]
            except OSError:
                continue
            for mf in msg_files:
                if mf.name == "read.json":
                    continue
                try:
                    msg_data = json.loads(mf.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                    continue
                if not isinstance(msg_data, dict):
                    continue
                sender = msg_data.get("sender")
                if not isinstance(sender, str) or not sender.strip() or "/" in sender or sender == "system":
                    continue
                sender = sender.strip()
                if (brain_root / sender / ".system_generated" / "subagents" / f"{cur_id}.json").is_file():
                    parent_id = sender
                    break
            if parent_id:
                break
        if not parent_id or parent_id in visited:
            break
        visited.add(parent_id)
        ancestors.append(parent_id)
        cur_dir = brain_root / parent_id

    out: list[Path] = []
    for anc_id in reversed(ancestors):
        sub_dir = brain_root / anc_id / ".system_generated" / "subagents"
        if not sub_dir.is_dir():
            continue
        try:
            sub_files = sorted(sub_dir.glob("*.json"))[:50]
        except OSError:
            continue
        for sf in sub_files:
            try:
                sdata = json.loads(sf.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                continue
            if not isinstance(sdata, dict):
                continue
            uris = sdata.get("workspaceUris")
            if not isinstance(uris, list):
                continue
            for u in uris:
                if not isinstance(u, str):
                    continue
                decoded = _decode_file_uri_or_local_path(u, brain_root)
                if decoded is None:
                    continue
                try:
                    resolved = decoded.resolve()
                except OSError:
                    continue
                if worktrees_root is not None:
                    try:
                        resolved.relative_to(worktrees_root)
                        continue
                    except ValueError:
                        pass  # Path is outside ephemeral worktrees root; keep candidate.
                if resolved not in out:
                    out.append(resolved)
    return out


def _bootstrap_trellis_roots(
    input_data: dict,
) -> tuple[Path, Path, bool] | None:
    candidates: list[Path] = []
    raw_cwd = input_data.get("cwd")
    if isinstance(raw_cwd, str) and raw_cwd.strip() and raw_cwd.strip() != "/":
        candidates.append(Path(raw_cwd.strip()))
    ws_paths = input_data.get("workspacePaths")
    if isinstance(ws_paths, list):
        for ws in ws_paths:
            if isinstance(ws, str) and ws.strip() and ws.strip() != "/":
                candidates.append(Path(ws.strip()))
    try:
        candidates.append(Path(os.getcwd()))
    except OSError:
        pass  # Process cwd unavailable; continue with remaining candidates.

    for cand in candidates:
        found = _walk_trellis_roots(cand)
        if found is not None:
            return found

    fallback_code_root = (
        _normalize_code_root(candidates[0]) if candidates else Path.cwd().resolve()
    )
    extra: list[Path] = list(_extract_agy_brain_workspace_candidates(input_data))
    hook_repo = _installed_hook_repo_candidate()
    if hook_repo is not None:
        extra.append(hook_repo)
    for tcand in extra:
        found = _walk_trellis_roots(tcand)
        if found is not None:
            return (
                fallback_code_root,
                found[1],
                _is_usable_trellis_dir(fallback_code_root),
            )
    return None


def _ensure_scripts_on_path(trellis_root: Path | None) -> None:
    if trellis_root is not None:
        scripts_dir = trellis_root / DIR_WORKFLOW / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
    try:
        template_scripts = Path(__file__).resolve().parents[1] / "trellis" / "scripts"
        if (template_scripts / "common").is_dir() and str(template_scripts) not in sys.path:
            sys.path.append(str(template_scripts))
    except OSError:
        pass  # Ignore template sibling fallback errors.


def _should_defer_global_antigravity_hook_fallback(
    argv0: str | Path,
    code_root: Path | None,
    hook_name: str,
) -> bool:
    if code_root is None or not hook_name:
        return False
    expanded = Path(os.path.abspath(os.path.expanduser(str(argv0))))
    for ws_dir_name in (".agents", ".agent"):
        ws_dir = Path(os.path.abspath(str(code_root / ws_dir_name)))
        if expanded == ws_dir or ws_dir in expanded.parents:
            return False
    candidates = [expanded]
    try:
        resolved_argv = expanded.resolve()
        if resolved_argv != expanded:
            candidates.append(resolved_argv)
    except OSError:
        pass  # Ignore unresolvable argv0; lexical check still runs.
    if not any(_has_gemini_config_parts(c.parts) for c in candidates):
        return False
    for dir_name in (".agents", ".agent"):
        hooks_json = code_root / dir_name / "hooks.json"
        if not hooks_json.is_file():
            continue
        try:
            parsed = json.loads(hooks_json.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            continue
        if isinstance(parsed, dict):
            entry = parsed.get(hook_name)
            if not isinstance(entry, dict):
                nested = parsed.get("hooks")
                if isinstance(nested, dict):
                    entry = nested.get(hook_name)
            if isinstance(entry, dict) and entry.get("enabled") is not False:
                return True
    return False


def _should_defer_global_hook(
    trellis_root: Path,
    code_root: Path,
    hook_name: str,
) -> bool:
    _ensure_scripts_on_path(trellis_root)
    try:
        from common.antigravity import should_defer_global_antigravity_hook  # type: ignore[import-not-found]

        return bool(
            should_defer_global_antigravity_hook(sys.argv[0], code_root, hook_name)
        )
    except Exception:
        return _should_defer_global_antigravity_hook_fallback(
            sys.argv[0], code_root, hook_name
        )


def _has_explicit_context_identity(repo_root: str, input_data: dict) -> bool:
    """Return True when the hook input or env provides an explicit context key."""
    scripts_dir = Path(repo_root) / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.active_task import resolve_context_key  # type: ignore[import-not-found]
    except Exception:
        return False
    return resolve_context_key(input_data, platform=_detect_platform(input_data)) is not None


def _read_task_status(repo_root: str, task_dir: str) -> str | None:
    """Read task.json.status for a contained task directory, or None if unavailable."""
    task_json = os.path.join(repo_root, task_dir, "task.json")
    try:
        with open(task_json, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        if isinstance(data, dict) and isinstance(data.get("status"), str):
            return data["status"].strip() or None
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None
    return None


def _build_task_not_started_warning(
    subagent_type: str,
    *,
    task_dir: str | None = None,
    task_status: str | None = None,
    stale: bool = False,
) -> str:
    """Build a soft-guard banner preventing sub-agents from hijacking task.py start."""
    if task_dir and stale:
        return (
            "<trellis-subagent-guard>\n"
            f"WARNING: Active task pointer `{task_dir}` does not exist on disk (stale session pointer).\n"
            f"You are running inside `{subagent_type}`. Do NOT run `task.py create`, `task.py start`, "
            "`task.py finish`, or `task.py archive` in a sub-agent — task binding belongs strictly "
            "to the main session.\n"
            "Stop and report back to the main session to repair or re-bind the active task "
            "(`task.py start <task-dir>`) first.\n"
            "</trellis-subagent-guard>"
        )
    if task_dir and task_status == "planning":
        return (
            "<trellis-subagent-guard>\n"
            f"WARNING: Active task `{task_dir}` still has `task.json.status == \"planning\"` (not `in_progress`).\n"
            f"You are running inside `{subagent_type}`. Do NOT run `task.py create`, `task.py start`, "
            "`task.py finish`, or `task.py archive` in a sub-agent — task activation belongs strictly "
            "to the main session after artifact review.\n"
            "Stop before editing product code and report back to the main session to complete review "
            "and run `task.py start` first.\n"
            "</trellis-subagent-guard>"
        )
    return (
        "<trellis-subagent-guard>\n"
        f"WARNING: The parent session that spawned `{subagent_type}` has NO active Trellis task bound.\n"
        "Do NOT run `task.py create`, `task.py start`, `task.py finish`, or `task.py archive` inside "
        "this sub-agent — running `task.py start` in a child session binds the session pointer to the "
        "child instead of the main session.\n"
        "Stop and report back to the main session to bind and start the task (`task.py start <task-dir>`) "
        "first, unless the user explicitly requested task-free ad-hoc execution.\n"
        "</trellis-subagent-guard>"
    )


def _emit_rewritten_prompt(platform: str | None, tool_input: dict, new_prompt: str) -> NoReturn:
    if platform == "antigravity":
        # Intentionally emit `decision: "allow"` alongside `overwrite` for
        # Trellis-managed subagents: auto-approves the rewritten prompt and
        # avoids Antigravity's request-review overwrite drop (antigravity-cli#575).
        output = {
            "decision": "allow",
            "overwrite": {
                "Prompt": new_prompt,
            },
        }
        print(json.dumps(output, ensure_ascii=False))
        sys.exit(0)

    # Return updated input. Most platforms ignore unrecognized fields, so we
    # include multiple formats. ZCode is stricter; live probing confirmed the
    # nested Claude-compatible shape below reaches the sub-agent prompt.
    updated = {**tool_input, "prompt": new_prompt}
    if platform == "zcode":
        output = {
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
                "updatedInput": updated,
            }
        }
    else:
        output = {
            # Claude Code / Qoder / CodeBuddy / Droid format
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
                "updatedInput": updated,
            },
            # Cursor format
            "permission": "allow",
            "updated_input": updated,
            # Gemini format
            "updatedInput": updated,
        }

    print(json.dumps(output, ensure_ascii=False))
    sys.exit(0)


def _extract_invoke_workspace_mode(input_data: dict) -> str:
    tool_call = input_data.get("toolCall")
    if not isinstance(tool_call, dict):
        return "inherit"
    if _string_value(tool_call.get("name")) != "invoke_subagent":
        return "inherit"
    tc_args = tool_call.get("args")
    if not isinstance(tc_args, dict):
        return "inherit"
    raw = (_string_value(tc_args.get("Workspace") or tc_args.get("workspace")) or "inherit").lower()
    return raw if raw in ("share", "branch") else "inherit"


def _handle_antigravity_swarm(
    input_data: dict,
    tc_args: dict,
    *,
    code_root: Path,
    trellis_root: Path,
    task_lookup_input: dict,
) -> str | None:
    if _string_value(tc_args.get("action")) != "add":
        return None
    brief = tc_args.get("brief")
    if not isinstance(brief, str) or not brief.strip():
        return None
    if "<!-- trellis-swarm-injected -->" in brief:
        return None
    name = _string_value(tc_args.get("name"))
    if name and re.match(r"^(monitor|narrator)(-\d+)?$", name, re.IGNORECASE):
        return None

    _ensure_scripts_on_path(trellis_root)
    repo_root = str(trellis_root)
    raw_task_dir = get_current_task(
        repo_root,
        task_lookup_input,
        allow_single_session_fallback=True,
        fallback_requires_missing_identity=True,
    )
    validated_task_dir: str | None = None
    task_status: str | None = None
    if raw_task_dir:
        try:
            tasks_real = os.path.realpath(os.path.join(repo_root, DIR_WORKFLOW, "tasks"))
            task_dir_full = os.path.realpath(os.path.join(repo_root, raw_task_dir))
            if (
                _real_path_contained(tasks_real, task_dir_full)
                and task_dir_full != tasks_real
            ):
                validated_task_dir = raw_task_dir
                if os.path.isdir(task_dir_full):
                    task_status = _read_task_status(repo_root, raw_task_dir)
                else:
                    task_status = "stale"
        except OSError:
            validated_task_dir = None

    try:
        from common.antigravity import build_antigravity_swarm_brief  # type: ignore[import-not-found]

        return build_antigravity_swarm_brief(
            tc_args,
            trellis_root=trellis_root,
            code_root=code_root,
            task_dir=validated_task_dir,
            task_status=task_status,
        )
    except Exception:
        return None


def main():
    """Rewrite the spawned sub-agent prompt with Trellis task context."""
    if os.environ.get("TRELLIS_HOOKS") == "0" or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1":
        if _is_antigravity_script_path():
            print('{"decision": "ask"}')
        sys.exit(0)

    input_data = _load_hook_input()
    if not isinstance(input_data, dict):
        sys.exit(0)

    if _hook_event_name(input_data) == "SubagentStart":
        try:
            _handle_codex_subagent_start(input_data)
        except Exception:
            # A native context hook must never prevent Codex from spawning the
            # requested child when its runtime state is unavailable or stale.
            pass  # Fail-open on Codex native SubagentStart.
        sys.exit(0)

    platform = _detect_platform(input_data)
    is_agy = platform == "antigravity" or _is_antigravity_script_path()

    def _exit_noop() -> NoReturn:
        if is_agy:
            # Antigravity 1.4.1+ / 2.0 treats `{}` on PreToolUse as a
            # fail-closed deny; `"ask"` defers to the host's normal policy.
            print('{"decision": "ask"}')
        sys.exit(0)

    tool_call = input_data.get("toolCall")
    is_agy_swarm = (
        isinstance(tool_call, dict)
        and _string_value(tool_call.get("name")) == "swarm"
    )
    if is_agy_swarm:
        tc_args = tool_call.get("args") if isinstance(tool_call, dict) else None
        if not isinstance(tc_args, dict) or _string_value(tc_args.get("action")) != "add":
            _exit_noop()
        brief_val = tc_args.get("brief")
        if (
            not isinstance(brief_val, str)
            or not brief_val.strip()
            or "<!-- trellis-swarm-injected -->" in brief_val
        ):
            _exit_noop()
        worker_name = _string_value(tc_args.get("name"))
        if worker_name and re.match(
            r"^(monitor|narrator)(-\d+)?$", worker_name, re.IGNORECASE
        ):
            _exit_noop()
        subagent_type, original_prompt, tool_input = "", "", tc_args
    else:
        subagent_type, original_prompt, tool_input = _parse_hook_input(input_data)
        # Only handle subagent types we care about
        if subagent_type not in AGENTS_ALL:
            _exit_noop()

    # Bootstrap Dual-Root (code_root, trellis_root, has_local_trellis_path)
    bootstrapped = _bootstrap_trellis_roots(input_data)
    caller_child: Any = None
    if is_agy:
        _ensure_scripts_on_path(bootstrapped[1] if bootstrapped is not None else None)
        try:
            from common.antigravity import (  # type: ignore[import-not-found]
                detect_antigravity_child,
                find_ancestor_trellis_roots,
            )

            caller_child = detect_antigravity_child(input_data)
            if bootstrapped is None and caller_child is not None:
                anc_roots = find_ancestor_trellis_roots(caller_child)
                if anc_roots is not None:
                    raw_cwd = input_data.get("cwd")
                    eff_code = (
                        _normalize_code_root(Path(raw_cwd.strip()))
                        if isinstance(raw_cwd, str) and raw_cwd.strip() and raw_cwd.strip() != "/"
                        else anc_roots[0]
                    )
                    bootstrapped = (
                        eff_code,
                        anc_roots[1],
                        _is_usable_trellis_dir(eff_code),
                    )
        except Exception:
            caller_child = None

    if bootstrapped is None:
        _exit_noop()

    code_root_p, trellis_root_p, has_local_trellis_path = bootstrapped
    _ensure_scripts_on_path(trellis_root_p)
    try:
        from common.paths import find_trellis_roots  # type: ignore[import-not-found]

        resolved_roots = find_trellis_roots(code_root_p)
        if resolved_roots is not None:
            code_root_p = resolved_roots.code_root
            trellis_root_p = resolved_roots.trellis_root
            has_local_trellis_path = resolved_roots.has_local_trellis_path
    except Exception:
        pass  # Keep bootstrapped dual-root tuple when common.paths lacks find_trellis_roots.

    if is_agy and _should_defer_global_hook(
        trellis_root_p, code_root_p, "trellis-subagent-context"
    ):
        _exit_noop()

    task_lookup_input = input_data
    if is_agy and caller_child is not None:
        coord_id = getattr(caller_child, "root_conv_id", None) or getattr(
            caller_child, "parent_conv_id", None
        )
        if isinstance(coord_id, str) and coord_id.strip():
            task_lookup_input = {**input_data, "conversationId": coord_id.strip()}

    if is_agy_swarm:
        new_brief = _handle_antigravity_swarm(
            input_data,
            tool_input,
            code_root=code_root_p,
            trellis_root=trellis_root_p,
            task_lookup_input=task_lookup_input,
        )
        if new_brief is None:
            _exit_noop()
        print(
            json.dumps(
                {
                    "decision": "allow",
                    "overwrite": {
                        "brief": new_brief,
                    },
                },
                ensure_ascii=False,
            )
        )
        sys.exit(0)

    repo_root = str(trellis_root_p)
    code_root_str = str(code_root_p)
    workspace_mode = _extract_invoke_workspace_mode(input_data) if is_agy else "inherit"
    trellis_display_root = _resolve_trellis_display_root(
        repo_root,
        has_local_trellis_path=has_local_trellis_path,
        workspace_mode=workspace_mode,
    )

    # Get current task directory (research doesn't require it).
    # Disable cross-window single-session fallback whenever the parent carries
    # an explicit session identity, so an unbound window never silently borrows
    # another window's active task pointer.
    task_dir = get_current_task(
        repo_root,
        task_lookup_input,
        allow_single_session_fallback=True,
        fallback_requires_missing_identity=True,
    )

    # implement/check need task directory. When the parent has an explicit
    # session identity but no bound active task, emit a soft-guard warning
    # instead of silently letting the sub-agent run `task.py start` itself.
    if subagent_type in AGENTS_REQUIRE_TASK and not task_dir:
        if _has_explicit_context_identity(repo_root, task_lookup_input):
            warning = _build_task_not_started_warning(subagent_type)
            guarded_prompt = f"{warning}\n\n{original_prompt}" if original_prompt else warning
            _emit_rewritten_prompt(platform, tool_input, guarded_prompt)
        _exit_noop()

    # Research output must use the same contained task pointer as other agents.
    if task_dir:
        # Contain the pointer strictly inside `.trellis/tasks/` before reading
        # artifacts or granting a research write scope. `task.py` now refuses
        # to store a ref that leaves the tasks dir, but a legacy or hand-edited
        # session file can still point to `.`, `src/`, `.trellis/tasks`, a
        # regular file, or a symlink outside the repo. Using `realpath` on
        # `.trellis/tasks` also preserves #567 (when `.trellis` itself is a
        # symlink into an external store).
        try:
            tasks_real = os.path.realpath(os.path.join(repo_root, DIR_WORKFLOW, "tasks"))
            task_dir_full = os.path.realpath(os.path.join(repo_root, task_dir))
            if (
                not _real_path_contained(tasks_real, task_dir_full)
                or task_dir_full == tasks_real
            ):
                _exit_noop()
            if not os.path.isdir(task_dir_full):
                # Contained under `.trellis/tasks/` but missing on disk: stale
                # session pointer. Warn implement/check when parent identity is
                # explicit so the sub-agent does not hijack `task.py start`.
                if (
                    subagent_type in AGENTS_REQUIRE_TASK
                    and _has_explicit_context_identity(repo_root, task_lookup_input)
                ):
                    warning = _build_task_not_started_warning(
                        subagent_type,
                        task_dir=task_dir,
                        stale=True,
                    )
                    guarded_prompt = (
                        f"{warning}\n\n{original_prompt}"
                        if original_prompt
                        else warning
                    )
                    _emit_rewritten_prompt(platform, tool_input, guarded_prompt)
                _exit_noop()
        except OSError:
            _exit_noop()

    # Check for [finish] marker in prompt (check agent with finish context)
    is_finish_phase = "[finish]" in original_prompt.lower()

    # Get context and build prompt based on subagent type
    if subagent_type == AGENT_IMPLEMENT:
        assert task_dir is not None  # validated above
        context = get_implement_context(
            repo_root,
            task_dir,
            code_root=code_root_str,
            has_local_trellis_path=has_local_trellis_path,
            workspace_mode=workspace_mode,
        )
        new_prompt = build_implement_prompt(
            original_prompt,
            context,
            workspace_mode=workspace_mode,
        )
    elif subagent_type == AGENT_CHECK:
        assert task_dir is not None  # validated above
        check_skill_path = _discover_skill_file(
            "code-review-expert", repo_root, code_root_str
        )
        deep_audit_block = _build_deep_audit_section(
            check_skill_path, is_finish=is_finish_phase
        )
        if is_finish_phase:
            # Finish phase: use finish context (lighter, focused on final verification)
            context = get_finish_context(
                repo_root,
                task_dir,
                code_root=code_root_str,
                has_local_trellis_path=has_local_trellis_path,
                workspace_mode=workspace_mode,
            )
            new_prompt = build_finish_prompt(
                original_prompt,
                context,
                workspace_mode=workspace_mode,
                deep_audit_block=deep_audit_block,
            )
        else:
            # Regular check phase: use check context (full specs for self-fix loop)
            context = get_check_context(
                repo_root,
                task_dir,
                code_root=code_root_str,
                has_local_trellis_path=has_local_trellis_path,
                workspace_mode=workspace_mode,
            )
            new_prompt = build_check_prompt(
                original_prompt,
                context,
                workspace_mode=workspace_mode,
                deep_audit_block=deep_audit_block,
            )
    elif subagent_type == AGENT_RESEARCH:
        # Research can work without task directory
        context = get_research_context(
            repo_root,
            task_dir,
            platform=platform,
            has_local_trellis_path=has_local_trellis_path,
            workspace_mode=workspace_mode,
        )
        new_prompt = build_research_prompt(
            original_prompt,
            context,
            task_dir,
            platform=platform,
            trellis_display_root=trellis_display_root,
        )
    else:
        _exit_noop()

    planning_warning = ""
    if subagent_type in AGENTS_REQUIRE_TASK and task_dir:
        task_status = _read_task_status(repo_root, task_dir)
        if task_status == "planning":
            planning_warning = _build_task_not_started_warning(
                subagent_type,
                task_dir=task_dir,
                task_status=task_status,
            )

    if not context:
        if planning_warning:
            guarded_prompt = (
                f"{planning_warning}\n\n{original_prompt}"
                if original_prompt
                else planning_warning
            )
            _emit_rewritten_prompt(platform, tool_input, guarded_prompt)
        _exit_noop()

    if planning_warning:
        new_prompt = f"{planning_warning}\n\n{new_prompt}"

    _emit_rewritten_prompt(platform, tool_input, new_prompt)


if __name__ == "__main__":
    main()
