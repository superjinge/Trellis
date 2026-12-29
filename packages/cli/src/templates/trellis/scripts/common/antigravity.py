#!/usr/bin/env python3
"""Antigravity (AGY) swarm, sub-agent, and isolated-workspace runtime helpers.

Encapsulates Antigravity-specific hook payload detection, Turn-1 child-session
classification via `<appDataDir>/brain/` metadata, global-vs-workspace hook
deduplication, stateful shell command guards for child sessions, and compact
zero-board-bloat `/swarm` brief injection.

Targets Python 3.9+ standard library only (`basedpyright`-clean).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import sys
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal
from urllib.parse import unquote, urlparse

from .context_roots import discover_skill_file
from .io import read_json
from .paths import (
    DIR_WORKFLOW,
    FILE_TASK_JSON,
    find_trellis_roots,
    normalize_task_ref,
    resolve_task_ref,
)

ChildKind = Literal["swarm_worker", "trellis_subagent", "other_subagent"]
WorkspaceMode = Literal["inherit", "share", "branch"]

MAX_PARENT_HOPS = 8
MAX_SCANNED_MESSAGES = 200
TRANSCRIPT_HEAD_BYTES = 65536
MAX_SWARM_BRIEF_ENTRIES = 10
SINGLE_WORKER_MAX_APPENDED_BYTES = 1300
SHARDED_WORKER_MAX_APPENDED_BYTES = 490

_TRELLIS_SUBAGENT_NAMES: frozenset[str] = frozenset(
    {"trellis-implement", "trellis-check", "trellis-research"}
)
_SWARM_WORKER_NAMES: frozenset[str] = frozenset({"worker", "swarm_worker"})
_SKIP_SWARM_HELPER_RE = re.compile(r"^(monitor|narrator)(-\d+)?$", re.IGNORECASE)
_VERIFIER_ROLE_RE = re.compile(
    r"(?:^|[-_])(verif(?:y|ier)|check(?:er)?|review(?:er)?|qa)(?:$|[-_])",
    re.IGNORECASE,
)
_ENV_ASSIGNMENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")
_AGY_WORKTREES_PATH_RE = re.compile(r"/\.gemini/antigravity[^/]*/worktrees(?:/|$)")
_GUARDED_GIT_VERBS: tuple[str, ...] = ("commit", "push", "merge")
_COMPOUND_SHELL_KEYWORDS: frozenset[str] = frozenset(
    {
        "{",
        "}",
        "!",
        "if",
        "then",
        "else",
        "elif",
        "fi",
        "do",
        "done",
        "while",
        "until",
        "case",
        "esac",
    }
)
_NESTED_SHELL_RUNNERS: frozenset[str] = frozenset(
    {"sh", "bash", "zsh", "dash", "ksh"}
)
_INLINE_PYTHON_FORBIDDEN_REFS: tuple[str, ...] = (
    "task.py",
    "add_session.py",
    "common.task_store",
    "common.active_task",
    "task_store",
    "active_task",
)

# Git top-level options before `<verb>` that consume the following token as a value.
_GIT_VALUE_FLAGS: frozenset[str] = frozenset(
    {
        "-C",
        "-c",
        "--git-dir",
        "--work-tree",
        "--namespace",
        "--super-prefix",
        "--config-env",
    }
)

CHILD_ALLOWED_TASK_SUBCOMMANDS: frozenset[str] = frozenset(
    {
        "current",
        "list",
        "list-archive",
        "list-context",
        "validate",
        "spec-check",
        "workflow-check",
        "--help",
        "-h",
    }
)


@dataclass(frozen=True)
class AntigravityChildContext:
    """Classification and workspace isolation state for an AGY child session."""

    kind: ChildKind
    conv_id: str | None
    parent_conv_id: str | None
    root_conv_id: str | None
    workspace_mode: WorkspaceMode
    is_isolated_workspace: bool
    appdata_worktrees_root: Path | None
    _brain_root: Path | None = field(default=None, repr=False, compare=False)


@dataclass(frozen=True)
class HookDenyDecision:
    """PreToolUse deny decision returned by child shell guard evaluation."""

    reason: str


# =============================================================================
# Payload & Script Path Detection
# =============================================================================


def _string_value(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


def _has_consecutive_parts(parts: tuple[str, ...], first: str, second: str) -> bool:
    for idx in range(len(parts) - 1):
        if parts[idx] == first and parts[idx + 1] == second:
            return True
    return False


def is_antigravity_payload(hook_input: Mapping[str, Any]) -> bool:
    """Return True when a hook stdin payload carries Antigravity fields."""
    return (
        isinstance(hook_input.get("workspacePaths"), list)
        or isinstance(hook_input.get("artifactDirectoryPath"), str)
        or isinstance(hook_input.get("toolCall"), dict)
        or hook_input.get("hookEventName") in ("PreInvocation", "PostInvocation")
    )


def is_antigravity_script_path(argv0: str | Path | None = None) -> bool:
    """Return True when `argv0` lives under `.agents`, `.agent`, or `.gemini/config`."""
    raw = argv0 if argv0 is not None else (sys.argv[0] if sys.argv else "")
    raw_str = str(raw).strip()
    if not raw_str:
        return False

    candidates = [Path(os.path.expanduser(raw_str))]
    try:
        candidates.append(candidates[0].resolve())
    except OSError:
        pass

    for candidate in candidates:
        parts = candidate.parts
        if ".agents" in parts or ".agent" in parts:
            return True
        if _has_consecutive_parts(parts, ".gemini", "config"):
            return True
    return False


def _is_global_gemini_config_script(argv0: str | Path, code_root: Path | None) -> bool:
    """Return True when `argv0` is invoked from global `~/.gemini/config/`."""
    expanded = Path(os.path.abspath(os.path.expanduser(str(argv0))))
    candidates = [expanded]
    try:
        resolved = expanded.resolve()
        if resolved != expanded:
            candidates.append(resolved)
    except OSError:
        pass

    # A workspace hook under `<code_root>/.agents` or `<code_root>/.agent` is not global.
    if code_root is not None:
        for ws_dir_name in (".agents", ".agent"):
            ws_dir = Path(os.path.abspath(str(code_root / ws_dir_name)))
            if expanded == ws_dir or ws_dir in expanded.parents:
                return False

    return any(
        _has_consecutive_parts(candidate.parts, ".gemini", "config")
        for candidate in candidates
    )


def _workspace_hook_enabled(hooks_json_path: Path, hook_name: str) -> bool:
    if not hooks_json_path.is_file():
        return False
    data = read_json(hooks_json_path)
    if not isinstance(data, dict):
        return False

    entry = data.get(hook_name)
    if not isinstance(entry, dict):
        nested = data.get("hooks")
        if isinstance(nested, dict):
            entry = nested.get(hook_name)
    if not isinstance(entry, dict):
        return False
    return entry.get("enabled") is not False


def should_defer_global_antigravity_hook(
    argv0: str | Path,
    code_root: Path | None,
    hook_name: str,
) -> bool:
    """Return True when a global `~/.gemini/config` hook should defer to workspace `hooks.json`.

    Antigravity merges `~/.gemini/config/hooks.json` and workspace `.agents/hooks.json`
    and runs both sequentially. When a workspace `.agents/hooks.json` (or `.agent/hooks.json`)
    already exists and enables `hook_name`, the global hook yields so hooks never double-fire.
    """
    if code_root is None or not hook_name:
        return False
    if not _is_global_gemini_config_script(argv0, code_root):
        return False

    for rel in (Path(".agents") / "hooks.json", Path(".agent") / "hooks.json"):
        if _workspace_hook_enabled(code_root / rel, hook_name):
            return True
    return False


# =============================================================================
# Child Session Detection (`swarm` Workers & `invoke_subagent` Children)
# =============================================================================


def _normalize_workspace_mode(raw: Any) -> WorkspaceMode:
    if isinstance(raw, str):
        lowered = raw.strip().lower()
        if lowered == "share":
            return "share"
        if lowered == "branch":
            return "branch"
    return "inherit"


def _decode_file_uri(raw_uri_or_path: str) -> str | None:
    stripped = raw_uri_or_path.strip()
    if not stripped:
        return None
    if stripped.lower().startswith("file://"):
        parsed = urlparse(stripped)
        decoded = unquote(parsed.path)
        if not decoded:
            return None
        if sys.platform.startswith("win") and re.match(r"^/[A-Za-z]:[\\/]", decoded):
            decoded = decoded[1:]
        return decoded
    return stripped


def _infer_worktrees_root_from_paths(candidates: list[str]) -> Path | None:
    for raw in candidates:
        decoded = _decode_file_uri(raw)
        if not decoded:
            continue
        try:
            resolved = Path(decoded).resolve()
        except OSError:
            continue
        parts = resolved.parts
        for idx in range(len(parts) - 2):
            if (
                parts[idx] == ".gemini"
                and parts[idx + 1].startswith("antigravity")
                and parts[idx + 2] == "worktrees"
            ):
                return Path(*parts[: idx + 3])
    return None


def _is_realpath_within(target: Path, root: Path) -> bool:
    try:
        target_real = os.path.realpath(str(target))
        root_real = os.path.realpath(str(root))
    except OSError:
        return False
    if root_real != os.sep:
        root_real = root_real.rstrip(os.sep)
    return target_real == root_real or target_real.startswith(root_real + os.sep)


def _is_isolated_workspace_path(
    raw_path: str,
    appdata_worktrees_root: Path | None,
) -> bool:
    decoded = _decode_file_uri(raw_path)
    if not decoded:
        return False
    try:
        resolved = Path(decoded).resolve()
    except OSError:
        return False

    if appdata_worktrees_root is not None and _is_realpath_within(
        resolved, appdata_worktrees_root
    ):
        return True

    posix_str = os.path.realpath(str(resolved)).replace("\\", "/")
    return bool(_AGY_WORKTREES_PATH_RE.search(posix_str))


def _resolve_conv_brain_dir(hook_input: Mapping[str, Any]) -> Path | None:
    art_raw = _string_value(hook_input.get("artifactDirectoryPath"))
    if art_raw:
        art_path = Path(art_raw)
        if (art_path / ".system_generated").is_dir():
            try:
                return art_path.resolve()
            except OSError:
                return None

    tp_raw = _string_value(
        hook_input.get("transcriptPath")
        or hook_input.get("transcript_path")
        or hook_input.get("transcript")
    )
    if tp_raw:
        tp_path = Path(tp_raw)
        if (
            len(tp_path.parents) >= 3
            and tp_path.parent.name == "logs"
            and tp_path.parents[1].name == ".system_generated"
            and tp_path.parents[1].is_dir()
        ):
            try:
                return tp_path.parents[2].resolve()
            except OSError:
                return None

    return None


def _classify_content_markers(content: str) -> ChildKind | None:
    if (
        "<!-- trellis-swarm-injected -->" in content
        or "<trellis-swarm-worker-guard>" in content
        or "Your assignment (recorded on the board as #" in content
    ):
        return "swarm_worker"
    if (
        "<!-- trellis-hook-injected -->" in content
        or "<trellis-subagent-guard>" in content
    ):
        return "trellis_subagent"
    return None


def _is_valid_conv_token(token: str | None, self_id: str) -> bool:
    if not token or token == "system" or token == self_id:
        return False
    return "/" not in token and "\\" not in token and ".." not in token


def _classify_subagent_meta(sub_meta: Mapping[str, Any]) -> ChildKind:
    desc = sub_meta.get("subagentDescriptor")
    if isinstance(desc, Mapping):
        type_name = (_string_value(desc.get("typeName")) or "").lower()
        role = _string_value(desc.get("role")) or ""
        if type_name in _SWARM_WORKER_NAMES or role.startswith("Swarm Worker"):
            return "swarm_worker"
        if type_name in _TRELLIS_SUBAGENT_NAMES:
            return "trellis_subagent"
    return "other_subagent"


def _find_parent_spawn_record(
    brain_root: Path,
    cid_brain_dir: Path,
    cid: str,
) -> tuple[str | None, dict[str, Any] | None, ChildKind | None]:
    """Inspect inbound messages & parent `subagents/<cid>.json` for `cid`."""
    sys_gen = cid_brain_dir / ".system_generated"
    msg_dirs = (
        sys_gen / "messages" / "undelivered",
        sys_gen / "messages",
    )
    own_subagents_dir = sys_gen / "subagents"

    scanned = 0
    fallback_hit: tuple[str | None, dict[str, Any] | None, ChildKind] | None = None

    for msg_dir in msg_dirs:
        if not msg_dir.is_dir():
            continue
        try:
            entries = sorted(msg_dir.iterdir(), key=lambda p: p.name)
        except OSError:
            continue

        for entry in entries:
            if scanned >= MAX_SCANNED_MESSAGES:
                break
            if entry.name == "read.json" or entry.suffix != ".json" or not entry.is_file():
                continue
            scanned += 1

            msg = read_json(entry)
            if not isinstance(msg, dict):
                continue

            sender = _string_value(msg.get("sender"))
            valid_sender = sender if _is_valid_conv_token(sender, cid) else None

            if valid_sender is not None:
                sub_meta_path = (
                    brain_root
                    / valid_sender
                    / ".system_generated"
                    / "subagents"
                    / f"{cid}.json"
                )
                if sub_meta_path.is_file():
                    sub_meta = read_json(sub_meta_path)
                    meta_dict = sub_meta if isinstance(sub_meta, dict) else {}
                    return valid_sender, meta_dict, _classify_subagent_meta(meta_dict)

            # Fallback when `sub_meta` is unavailable (e.g. pruned parent brain dir).
            # Guard against false positives on a main session receiving a reply from
            # its own child that quotes marker strings: skip if `cid` spawned `sender`
            # or if `sender`'s brain dir exists without `subagents/<cid>.json`.
            if fallback_hit is None and sender != cid:
                if valid_sender is not None:
                    if (own_subagents_dir / f"{valid_sender}.json").is_file():
                        continue
                    if (brain_root / valid_sender / ".system_generated").is_dir():
                        continue
                content = msg.get("content")
                if isinstance(content, str):
                    marker_kind = _classify_content_markers(content)
                    if marker_kind is not None:
                        fallback_hit = (valid_sender, None, marker_kind)

        if scanned >= MAX_SCANNED_MESSAGES:
            break

    if fallback_hit is not None:
        return fallback_hit
    return None, None, None


def _iter_swarm_member_dicts(raw_members: Any) -> list[dict[str, Any]]:
    if isinstance(raw_members, list):
        return [item for item in raw_members if isinstance(item, dict)]
    if isinstance(raw_members, dict):
        nested = raw_members.get("members")
        if isinstance(nested, list):
            return [item for item in nested if isinstance(item, dict)]
        return [val for val in raw_members.values() if isinstance(val, dict)]
    return []


def _find_swarm_member_record(
    brain_root: Path,
    ancestors: list[str],
    target_conv_id: str,
) -> dict[str, Any] | None:
    """Locate `target_conv_id`'s entry in `<ancestor>/.system_generated/swarm/members.json`."""
    for ancestor_id in reversed(ancestors):
        members_path = (
            brain_root / ancestor_id / ".system_generated" / "swarm" / "members.json"
        )
        if not members_path.is_file():
            continue
        try:
            parsed = json.loads(members_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            continue
        for member in _iter_swarm_member_dicts(parsed):
            member_cid = _string_value(
                member.get("conversation_id") or member.get("conversationId")
            )
            if member_cid == target_conv_id:
                return member
    return None


def _split_member_workspaces(raw_workspace: Any) -> list[str]:
    if not isinstance(raw_workspace, str):
        return []
    return [part.strip() for part in raw_workspace.split(",") if part.strip()]


def _collect_hook_workspace_candidates(hook_input: Mapping[str, Any]) -> list[str]:
    candidates: list[str] = []
    cwd = _string_value(hook_input.get("cwd"))
    if cwd:
        candidates.append(cwd)
    for list_key in ("workspacePaths", "workspaceUris"):
        items = hook_input.get(list_key)
        if isinstance(items, list):
            for item in items:
                val = _string_value(item)
                if val:
                    candidates.append(val)
    return candidates


def _explicit_synthetic_child_kind(hook_input: Mapping[str, Any]) -> ChildKind | None:
    for key in ("agent_type", "subagent_type", "agent"):
        raw = _string_value(hook_input.get(key))
        if not raw:
            continue
        lowered = raw.lower()
        if lowered in _TRELLIS_SUBAGENT_NAMES:
            return "trellis_subagent"
        if lowered in _SWARM_WORKER_NAMES:
            return "swarm_worker"
    return None


def _detect_from_transcript_head(hook_input: Mapping[str, Any]) -> ChildKind | None:
    tp_raw = _string_value(
        hook_input.get("transcriptPath")
        or hook_input.get("transcript_path")
        or hook_input.get("transcript")
    )
    if not tp_raw:
        return None
    tp_path = Path(tp_raw)
    if not tp_path.is_file():
        return None
    try:
        with tp_path.open("rb") as fh:
            head = fh.read(TRANSCRIPT_HEAD_BYTES)
    except OSError:
        return None

    if b'"USER_INPUT"' in head:
        return None
    return _classify_content_markers(head.decode("utf-8", errors="replace"))


def detect_antigravity_child(
    hook_input: Mapping[str, Any],
) -> AntigravityChildContext | None:
    """Detect whether `hook_input` belongs to an AGY swarm worker or sub-agent.

    Returns `None` for top-level main user sessions.
    """
    conv_id = _string_value(
        hook_input.get("conversationId")
        or hook_input.get("conversation_id")
        or hook_input.get("conversationID")
    )
    conv_brain_dir = _resolve_conv_brain_dir(hook_input)
    brain_root: Path | None = None
    appdata_worktrees_root: Path | None = None

    hook_ws_candidates = _collect_hook_workspace_candidates(hook_input)

    if conv_brain_dir is not None:
        brain_root = conv_brain_dir.parent
        if conv_id is None:
            conv_id = conv_brain_dir.name
        try:
            appdata_worktrees_root = (brain_root.parent / "worktrees").resolve()
        except OSError:
            appdata_worktrees_root = None

    if appdata_worktrees_root is None:
        appdata_worktrees_root = _infer_worktrees_root_from_paths(hook_ws_candidates)

    explicit_kind = _explicit_synthetic_child_kind(hook_input)

    parent_conv_id: str | None = None
    root_conv_id: str | None = None
    brain_kind: ChildKind | None = None
    sub_meta: dict[str, Any] | None = None
    member_record: dict[str, Any] | None = None

    if conv_brain_dir is not None and brain_root is not None and conv_id is not None:
        parent_id, found_meta, found_kind = _find_parent_spawn_record(
            brain_root, conv_brain_dir, conv_id
        )
        if found_kind is not None:
            brain_kind = found_kind
            parent_conv_id = parent_id
            sub_meta = found_meta

            ancestors: list[str] = []
            visited: set[str] = {conv_id}
            cur_parent = parent_id
            hops = 1
            while cur_parent and cur_parent not in visited and hops <= MAX_PARENT_HOPS:
                visited.add(cur_parent)
                ancestors.append(cur_parent)
                if hops == MAX_PARENT_HOPS:
                    break
                parent_brain = brain_root / cur_parent
                if not (parent_brain / ".system_generated").is_dir():
                    break
                next_parent, _, _ = _find_parent_spawn_record(
                    brain_root, parent_brain, cur_parent
                )
                if not next_parent:
                    break
                cur_parent = next_parent
                hops += 1

            if ancestors:
                root_conv_id = ancestors[-1]
                member_record = _find_swarm_member_record(
                    brain_root, ancestors, conv_id
                )

    resolved_kind: ChildKind | None = explicit_kind or brain_kind
    if resolved_kind is None:
        resolved_kind = _detect_from_transcript_head(hook_input)
    if resolved_kind is None:
        return None

    raw_ws_mode: Any = None
    if member_record is not None:
        raw_ws_mode = member_record.get("workspace_mode") or member_record.get(
            "workspaceMode"
        )
    if raw_ws_mode is None:
        raw_ws_mode = (
            hook_input.get("workspace_mode")
            or hook_input.get("workspaceMode")
            or hook_input.get("Workspace")
        )
    workspace_mode = _normalize_workspace_mode(raw_ws_mode)

    all_ws_paths = list(hook_ws_candidates)
    if sub_meta is not None:
        uris = sub_meta.get("workspaceUris")
        if isinstance(uris, list):
            for uri in uris:
                s_uri = _string_value(uri)
                if s_uri:
                    all_ws_paths.append(s_uri)
    if member_record is not None:
        all_ws_paths.extend(_split_member_workspaces(member_record.get("workspace")))

    if appdata_worktrees_root is None:
        appdata_worktrees_root = _infer_worktrees_root_from_paths(all_ws_paths)

    is_isolated = workspace_mode in ("share", "branch") or any(
        _is_isolated_workspace_path(candidate, appdata_worktrees_root)
        for candidate in all_ws_paths
    )

    return AntigravityChildContext(
        kind=resolved_kind,
        conv_id=conv_id,
        parent_conv_id=parent_conv_id,
        root_conv_id=root_conv_id,
        workspace_mode=workspace_mode,
        is_isolated_workspace=is_isolated,
        appdata_worktrees_root=appdata_worktrees_root,
        _brain_root=brain_root,
    )


def find_ancestor_trellis_roots(
    child: AntigravityChildContext,
) -> tuple[Path, Path] | None:
    """Resolve `(code_root, trellis_root)` from ancestor `workspaceUris` in `<brain_root>`."""
    brain_root = child._brain_root
    if brain_root is None and child.appdata_worktrees_root is not None:
        candidate_brain = child.appdata_worktrees_root.parent / "brain"
        if candidate_brain.is_dir():
            brain_root = candidate_brain
    if brain_root is None or not brain_root.is_dir():
        return None

    ancestor_ids: list[str] = []
    for cid in (child.root_conv_id, child.parent_conv_id):
        if cid and cid not in ancestor_ids and _is_valid_conv_token(cid, ""):
            ancestor_ids.append(cid)

    for ancestor_id in ancestor_ids:
        subagents_dir = brain_root / ancestor_id / ".system_generated" / "subagents"
        if not subagents_dir.is_dir():
            continue
        try:
            sub_files = sorted(subagents_dir.glob("*.json"), key=lambda p: p.name)
        except OSError:
            continue

        for sub_file in sub_files:
            meta = read_json(sub_file)
            if not isinstance(meta, dict):
                continue
            uris = meta.get("workspaceUris")
            if not isinstance(uris, list):
                continue
            for raw_uri in uris:
                uri_str = _string_value(raw_uri)
                if not uri_str:
                    continue
                decoded = _decode_file_uri(uri_str)
                if not decoded:
                    continue
                if _is_isolated_workspace_path(decoded, child.appdata_worktrees_root):
                    continue
                cand_path = Path(decoded)
                if not cand_path.exists():
                    continue
                roots = find_trellis_roots(cand_path)
                if roots is not None:
                    return roots.code_root, roots.trellis_root

    return None


# =============================================================================
# Stateful Shell Command Guard (`task.py` / `add_session.py` / `git`)
# =============================================================================


def _mentions_lifecycle_script(command: str) -> bool:
    if any(ref in command for ref in _INLINE_PYTHON_FORBIDDEN_REFS):
        return True
    return "-m task" in command or "-m add_session" in command or "-mtask" in command or "-madd_session" in command


def _mentions_guarded_git(command: str) -> bool:
    return "git" in command and any(verb in command for verb in _GUARDED_GIT_VERBS)


def _collapse_posix_line_continuations(command: str) -> str:
    """Collapse unescaped `\\` + newline outside single quotes per POSIX shell rules."""
    if "\\" not in command or ("\n" not in command and "\r" not in command):
        return command

    out: list[str] = []
    in_single = False
    escaped = False
    idx = 0
    length = len(command)

    while idx < length:
        ch = command[idx]
        if in_single:
            out.append(ch)
            if ch == "'":
                in_single = False
            idx += 1
            continue

        if escaped:
            out.append(ch)
            escaped = False
            idx += 1
            continue

        if ch == "'":
            in_single = True
            out.append(ch)
            idx += 1
            continue

        if ch == "\\":
            if idx + 1 < length and command[idx + 1] == "\n":
                idx += 2
                continue
            if idx + 2 < length and command[idx + 1 : idx + 3] == "\r\n":
                idx += 3
                continue
            escaped = True
            out.append(ch)
            idx += 1
            continue

        out.append(ch)
        idx += 1

    return "".join(out)


def _strip_posix_shell_comments(command: str) -> str:
    """Strip unquoted/unescaped POSIX `# ...` comments while preserving `\\r`/`\\n`."""
    if "#" not in command:
        return command

    out: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    at_word_boundary = True
    idx = 0
    length = len(command)

    while idx < length:
        ch = command[idx]
        if in_single:
            out.append(ch)
            if ch == "'":
                in_single = False
            at_word_boundary = False
            idx += 1
            continue

        if escaped:
            out.append(ch)
            escaped = False
            at_word_boundary = False
            idx += 1
            continue

        if ch == "\\":
            out.append(ch)
            escaped = True
            at_word_boundary = False
            idx += 1
            continue

        if in_double:
            out.append(ch)
            if ch == '"':
                in_double = False
            at_word_boundary = False
            idx += 1
            continue

        if ch == "'":
            in_single = True
            out.append(ch)
            at_word_boundary = False
            idx += 1
            continue

        if ch == '"':
            in_double = True
            out.append(ch)
            at_word_boundary = False
            idx += 1
            continue

        if ch == "#" and at_word_boundary:
            while idx < length and command[idx] not in ("\r", "\n"):
                idx += 1
            continue

        out.append(ch)
        at_word_boundary = ch in (" ", "\t", "\r", "\n", ";", "&", "|", "(", ")")
        idx += 1

    return "".join(out)


def _tokenize_newline_aware(command: str) -> list[str]:
    normalized = _strip_posix_shell_comments(
        _collapse_posix_line_continuations(command)
    )
    lexer = shlex.shlex(
        normalized,
        posix=os.name != "nt",
        punctuation_chars=";&|()\r\n",
    )
    lexer.whitespace = " \t"
    lexer.commenters = ""
    lexer.wordchars += "~@#%^*+=:[],./?{}-!$`<>\\"
    return list(lexer)


def _is_segment_operator(token: str) -> bool:
    return bool(token) and all(ch in ";&|()\r\n" for ch in token)


def _executable_basename(token: str) -> str:
    name = Path(token.strip("\"'").replace("\\", "/")).name.lower()
    if name.endswith(".exe"):
        return name[:-4]
    return name


def _is_python_runner(token: str) -> bool:
    name = _executable_basename(token)
    return (
        name in {"python", "py", "pypy"}
        or name.startswith("python3")
        or name.startswith("python2")
        or name.startswith("pypy3")
    )


def _contains_shell_expansion(value: str) -> bool:
    return "$" in value or "`" in value


def _extract_command_substitutions(token: str) -> list[str]:
    """Extract inner snippets from `` `...` `` or ``$(...)`` inside a token."""
    snippets: list[str] = []
    if "`" in token:
        parts = token.split("`")
        for idx in range(1, len(parts), 2):
            if parts[idx].strip():
                snippets.append(parts[idx])
    start = 0
    while True:
        pos = token.find("$(", start)
        if pos == -1:
            break
        depth = 1
        cur = pos + 2
        while cur < len(token) and depth > 0:
            if token[cur] == "(":
                depth += 1
            elif token[cur] == ")":
                depth -= 1
            cur += 1
        if depth == 0:
            inner = token[pos + 2 : cur - 1].strip()
            if inner:
                snippets.append(inner)
            start = cur
        else:
            break
    return snippets


def _unwrap_segment_command(
    segment: list[str],
    persisted_git_env: dict[str, str],
) -> tuple[list[str], dict[str, str], bool]:
    """Strip leading compound keywords, env assignments, and wrappers (`env`, `command`, `nohup`, `time`).

    Returns `(remaining_tokens, effective_git_env, is_pure_assignment)`.
    """
    idx = 0
    n = len(segment)
    effective_env = dict(persisted_git_env)
    inline_assignments: dict[str, str] = {}
    saw_command_or_keyword = False

    while idx < n:
        tok = segment[idx]
        if tok in _COMPOUND_SHELL_KEYWORDS:
            saw_command_or_keyword = True
            idx += 1
            continue

        if _ENV_ASSIGNMENT_RE.match(tok):
            key, _, val = tok.partition("=")
            inline_assignments[key] = val
            if key in ("GIT_DIR", "GIT_WORK_TREE"):
                effective_env[key] = val
            idx += 1
            continue

        head = _executable_basename(tok)
        if head == "env":
            saw_command_or_keyword = True
            idx += 1
            while idx < n:
                env_tok = segment[idx]
                if env_tok in ("-i", "--ignore-environment"):
                    effective_env.clear()
                    idx += 1
                elif env_tok in ("-u", "--unset") and idx + 1 < n:
                    effective_env.pop(segment[idx + 1], None)
                    idx += 2
                elif env_tok.startswith("--unset="):
                    effective_env.pop(env_tok.split("=", 1)[1], None)
                    idx += 1
                elif env_tok == "--":
                    idx += 1
                    break
                elif env_tok.startswith("-"):
                    idx += 1
                elif _ENV_ASSIGNMENT_RE.match(env_tok):
                    key, _, val = env_tok.partition("=")
                    if key in ("GIT_DIR", "GIT_WORK_TREE"):
                        effective_env[key] = val
                    idx += 1
                else:
                    break
            continue

        if head == "command":
            saw_command_or_keyword = True
            if idx + 1 < n and segment[idx + 1] in ("-v", "-V"):
                # `command -v git` only prints the binary path; it does not execute git.
                return [], effective_env, False
            idx += 1
            while idx < n and segment[idx].startswith("-"):
                if segment[idx] == "--":
                    idx += 1
                    break
                idx += 1
            continue

        if head in ("nohup", "time", "exec", "builtin"):
            saw_command_or_keyword = True
            idx += 1
            if idx < n and segment[idx] == "--":
                idx += 1
            continue

        break

    if idx == n:
        if inline_assignments and not saw_command_or_keyword:
            for key in ("GIT_DIR", "GIT_WORK_TREE"):
                if key in inline_assignments:
                    persisted_git_env[key] = inline_assignments[key]
            return [], effective_env, True
        return [], effective_env, False

    return segment[idx:], effective_env, False


def _update_export_git_env(args: list[str], persisted_git_env: dict[str, str]) -> None:
    for tok in args:
        if tok.startswith("-"):
            continue
        if "=" in tok:
            key, _, val = tok.partition("=")
            if key in ("GIT_DIR", "GIT_WORK_TREE"):
                persisted_git_env[key] = val
        elif tok in ("GIT_DIR", "GIT_WORK_TREE") and tok not in persisted_git_env:
            persisted_git_env[tok] = "$"


def _check_trellis_script_invocation(cmd_tokens: list[str]) -> HookDenyDecision | None:
    """Enforce read-only `task.py` allowlist and block `add_session.py` in child sessions."""
    if not cmd_tokens:
        return None

    tokens = list(cmd_tokens)
    if (
        len(tokens) >= 2
        and _executable_basename(tokens[0]) == "uv"
        and tokens[1] == "run"
    ):
        tokens = tokens[2:]
        while tokens and tokens[0].startswith("-"):
            if tokens[0] == "--":
                tokens = tokens[1:]
                break
            tokens = tokens[1:]

    if not tokens:
        return None

    script_idx: int | None = None
    first_script_name = Path(tokens[0].strip("\"'").replace("\\", "/")).name
    if first_script_name in ("task.py", "add_session.py"):
        script_idx = 0
    elif _is_python_runner(tokens[0]):
        pos = 1
        while pos < len(tokens) and tokens[pos].startswith("-"):
            flag = tokens[pos]
            if flag == "--":
                pos += 1
                break
            if (
                flag in ("-c", "-m")
                or flag.startswith("-c")
                or flag.startswith("-m")
            ):
                inline_payload = " ".join(tokens[pos:])
                mod_target = (
                    flag[2:]
                    if flag.startswith("-m") and len(flag) > 2
                    else (tokens[pos + 1] if flag == "-m" and pos + 1 < len(tokens) else "")
                )
                if mod_target in ("task", "add_session") or any(
                    ref in inline_payload for ref in _INLINE_PYTHON_FORBIDDEN_REFS
                ):
                    return HookDenyDecision(
                        reason=(
                            "Inline Python (`-c` / `-m`) referencing Trellis task/session "
                            "scripts (`task.py`, `add_session.py`, `common.task_store`, "
                            "`common.active_task`) is forbidden in Antigravity child/swarm sessions."
                        )
                    )
                return None
            if flag in ("-W", "-X") and pos + 1 < len(tokens):
                pos += 2
                continue
            pos += 1
        if pos < len(tokens):
            cand_name = Path(tokens[pos].strip("\"'").replace("\\", "/")).name
            if cand_name in ("task.py", "add_session.py"):
                script_idx = pos

    if script_idx is None:
        return None

    script_name = Path(tokens[script_idx].strip("\"'").replace("\\", "/")).name
    if script_name == "add_session.py":
        return HookDenyDecision(
            reason=(
                "add_session.py is restricted to the main/coordinator session; "
                "child agents and swarm workers must not record sessions directly."
            )
        )

    subcmd = tokens[script_idx + 1] if script_idx + 1 < len(tokens) else ""
    if not subcmd or subcmd not in CHILD_ALLOWED_TASK_SUBCOMMANDS:
        allowed_list = ", ".join(sorted(CHILD_ALLOWED_TASK_SUBCOMMANDS))
        return HookDenyDecision(
            reason=(
                f"Mutating task.py subcommand '{subcmd or '(none)'}' is forbidden in "
                "Antigravity child/swarm sessions. Only read-only task.py subcommands "
                f"are permitted ({allowed_list}); ask @coordinator or the parent session "
                "to manage task lifecycle."
            )
        )
    return None


def _parse_git_invocation(
    git_tokens: list[str],
) -> tuple[str | None, list[str], str | None, str | None]:
    """Parse `git [global-opts] <verb> ...` -> `(verb, c_dirs, work_tree, git_dir)`."""
    c_dirs: list[str] = []
    work_tree: str | None = None
    git_dir: str | None = None

    idx = 1
    n = len(git_tokens)
    while idx < n:
        tok = git_tokens[idx]
        if tok == "--":
            idx += 1
            break
        if not tok.startswith("-") or tok == "-":
            return tok, c_dirs, work_tree, git_dir

        if tok == "-C":
            if idx + 1 < n:
                c_dirs.append(git_tokens[idx + 1])
                idx += 2
                continue
            return None, c_dirs, work_tree, git_dir
        if tok.startswith("-C") and len(tok) > 2:
            c_dirs.append(tok[2:])
            idx += 1
            continue

        if tok == "--work-tree":
            if idx + 1 < n:
                work_tree = git_tokens[idx + 1]
                idx += 2
                continue
            return None, c_dirs, work_tree, git_dir
        if tok.startswith("--work-tree="):
            work_tree = tok.split("=", 1)[1]
            idx += 1
            continue

        if tok == "--git-dir":
            if idx + 1 < n:
                git_dir = git_tokens[idx + 1]
                idx += 2
                continue
            return None, c_dirs, work_tree, git_dir
        if tok.startswith("--git-dir="):
            git_dir = tok.split("=", 1)[1]
            idx += 1
            continue

        if tok in _GIT_VALUE_FLAGS:
            idx += 2
            continue
        if tok.startswith("-c") and len(tok) > 2:
            idx += 1
            continue
        idx += 1

    if idx < n:
        return git_tokens[idx], c_dirs, work_tree, git_dir
    return None, c_dirs, work_tree, git_dir


def _evaluate_git_segment(
    cmd_tokens: list[str],
    effective_git_env: Mapping[str, str],
    child: AntigravityChildContext,
    current_cwd: Path | None,
    cwd_tainted: bool,
) -> HookDenyDecision | None:
    if not cmd_tokens or _executable_basename(cmd_tokens[0]) != "git":
        return None

    verb, c_dirs, flag_work_tree, flag_git_dir = _parse_git_invocation(cmd_tokens)
    if verb is None:
        return None

    if verb in ("push", "merge"):
        return HookDenyDecision(
            reason=(
                f"`git {verb}` is forbidden in Antigravity child/swarm sessions. "
                "Report your branch and commit details back to @coordinator or the parent session."
            )
        )

    if verb != "commit":
        return None

    if not child.is_isolated_workspace:
        return HookDenyDecision(
            reason=(
                "`git commit` is forbidden in shared (`inherit`) child/swarm workspaces. "
                "Leave edits uncommitted in the shared workspace, or ask @coordinator "
                "to spawn with `workspace: \"share\"` or `workspace: \"branch\"`."
            )
        )

    worktrees_root = child.appdata_worktrees_root
    if worktrees_root is None:
        return HookDenyDecision(
            reason=(
                "`git commit` denied: isolated Antigravity worktrees root could not be "
                "verified for containment."
            )
        )

    env_work_tree = effective_git_env.get("GIT_WORK_TREE")
    env_git_dir = effective_git_env.get("GIT_DIR")

    for raw_val in (*c_dirs, flag_work_tree, flag_git_dir, env_work_tree, env_git_dir):
        if raw_val is not None and _contains_shell_expansion(raw_val):
            return HookDenyDecision(
                reason=(
                    "`git commit` denied: dynamic shell expansion (`$` or backticks) in "
                    "git working-tree/path arguments is not allowed in child sessions."
                )
            )

    base_cwd = current_cwd
    base_tainted = cwd_tainted

    for raw_c in c_dirs:
        if not raw_c:
            base_tainted = True
            base_cwd = None
            break
        c_path = Path(os.path.expanduser(raw_c))
        try:
            if c_path.is_absolute():
                base_cwd = c_path.resolve()
                base_tainted = False
            elif not base_tainted and base_cwd is not None:
                base_cwd = (base_cwd / c_path).resolve()
            else:
                base_tainted = True
                base_cwd = None
        except OSError:
            base_tainted = True
            base_cwd = None
            break

    if base_tainted or base_cwd is None:
        return HookDenyDecision(
            reason=(
                "`git commit` denied: current working directory cannot be statically "
                "verified inside the isolated Antigravity worktrees directory."
            )
        )

    effective_cwd = base_cwd
    raw_wt = flag_work_tree if flag_work_tree is not None else env_work_tree
    raw_gd = flag_git_dir if flag_git_dir is not None else env_git_dir

    try:
        if raw_wt is not None:
            wt_p = Path(os.path.expanduser(raw_wt))
            effective_wt = (
                wt_p.resolve() if wt_p.is_absolute() else (effective_cwd / wt_p).resolve()
            )
        else:
            effective_wt = effective_cwd

        effective_gd: Path | None = None
        if raw_gd is not None:
            gd_p = Path(os.path.expanduser(raw_gd))
            effective_gd = (
                gd_p.resolve() if gd_p.is_absolute() else (effective_cwd / gd_p).resolve()
            )
    except OSError:
        return HookDenyDecision(
            reason="`git commit` denied: target git path could not be resolved."
        )

    targets_to_verify: list[Path] = [effective_cwd, effective_wt]
    if effective_gd is not None:
        targets_to_verify.append(effective_gd)

    for target_path in targets_to_verify:
        if not _is_realpath_within(target_path, worktrees_root):
            return HookDenyDecision(
                reason=(
                    f"`git commit` denied: target path '{target_path}' resolves outside "
                    f"isolated Antigravity worktrees root '{worktrees_root}'."
                )
            )

    return None


def _apply_dir_builtin(
    cmd_tokens: list[str],
    current_cwd: Path | None,
    dir_stack: list[Path],
    cwd_tainted: bool,
) -> tuple[Path | None, bool]:
    """Track `cd` / `pushd` / `popd` transitions; taint monotonically on ambiguity."""
    builtin_name = cmd_tokens[0]
    args = cmd_tokens[1:]

    if builtin_name == "cd":
        pos_args: list[str] = []
        idx = 0
        while idx < len(args):
            tok = args[idx]
            if tok == "--":
                pos_args.extend(args[idx + 1 :])
                break
            if tok in ("-L", "-P"):
                idx += 1
                continue
            if tok.startswith("-"):
                return None, True
            pos_args.append(tok)
            idx += 1

        if len(pos_args) != 1 or _contains_shell_expansion(pos_args[0]):
            return None, True

        target = Path(os.path.expanduser(pos_args[0]))
        if cwd_tainted:
            return None, True
        try:
            if target.is_absolute():
                return target.resolve(), False
            if current_cwd is None:
                return None, True
            return (current_cwd / target).resolve(), False
        except OSError:
            return None, True

    if builtin_name == "pushd":
        if (
            len(args) != 1
            or args[0].startswith(("-", "+"))
            or _contains_shell_expansion(args[0])
            or cwd_tainted
            or current_cwd is None
        ):
            return None, True
        target = Path(os.path.expanduser(args[0]))
        try:
            resolved = (
                target.resolve()
                if target.is_absolute()
                else (current_cwd / target).resolve()
            )
        except OSError:
            return None, True
        dir_stack.append(current_cwd)
        return resolved, False

    if builtin_name == "popd":
        if args or cwd_tainted or not dir_stack:
            return None, True
        return dir_stack.pop(), False

    return current_cwd, cwd_tainted


def _extract_nested_shell_c_script(cmd_tokens: list[str]) -> str | None:
    """Extract the script argument from `sh|bash|zsh|dash|ksh ... -c/-lc <script>`."""
    if not cmd_tokens or _executable_basename(cmd_tokens[0]) not in _NESTED_SHELL_RUNNERS:
        return None

    has_c_flag = False
    pos = 1
    n = len(cmd_tokens)
    while pos < n:
        tok = cmd_tokens[pos]
        if tok == "--":
            pos += 1
            break
        if tok in ("--rcfile", "--init-file", "-o", "+o", "-O", "+O"):
            pos += 2
            continue
        if tok.startswith("--"):
            if tok == "--command":
                has_c_flag = True
            pos += 1
            continue
        if tok.startswith("+") and len(tok) > 1:
            pos += 1
            continue
        if tok.startswith("-") and len(tok) > 1:
            short_flags = tok[1:]
            if "o" in short_flags and short_flags.endswith("o"):
                if "c" in short_flags:
                    has_c_flag = True
                pos += 2
                continue
            if "c" in short_flags:
                has_c_flag = True
            pos += 1
            continue
        break

    if has_c_flag and pos < n:
        return cmd_tokens[pos]
    return None


def evaluate_antigravity_child_shell_command(
    command: str,
    child: AntigravityChildContext,
    *,
    initial_cwd: Path | None = None,
    _inherited_git_env: Mapping[str, str] | None = None,
) -> HookDenyDecision | None:
    """Evaluate a pending shell command for an AGY child session.

    Returns `HookDenyDecision(reason)` when the command violates child-session
    lifecycle or git isolation rules, or `None` when permitted.
    """
    if not command or not command.strip():
        return None

    guard_git = child.kind in ("swarm_worker", "trellis_subagent")

    try:
        tokens = _tokenize_newline_aware(command)
    except ValueError:
        if _mentions_lifecycle_script(command):
            return HookDenyDecision(
                reason=(
                    "Blocked malformed shell command referencing Trellis lifecycle "
                    "script (`task.py` / `add_session.py`) in child session."
                )
            )
        if guard_git and _mentions_guarded_git(command):
            return HookDenyDecision(
                reason=(
                    "Blocked malformed shell command referencing guarded git operation "
                    "(`commit` / `push` / `merge`) in child session."
                )
            )
        return None

    current_cwd: Path | None = None
    cwd_tainted = True
    if initial_cwd is not None:
        try:
            current_cwd = initial_cwd.resolve()
            cwd_tainted = False
        except OSError:
            current_cwd = None
            cwd_tainted = True

    dir_stack: list[Path] = []
    persisted_git_env: dict[str, str] = (
        dict(_inherited_git_env) if _inherited_git_env is not None else {}
    )
    subshell_stack: list[tuple[Path | None, list[Path], bool, dict[str, str]]] = []

    segments: list[tuple[list[str], str]] = []
    buf: list[str] = []
    for tok in tokens:
        if _is_segment_operator(tok):
            if buf:
                segments.append((buf, ""))
                buf = []
            for ch in tok:
                if ch in ("(", ")"):
                    segments.append(([], ch))
                elif segments and segments[-1][0] and not segments[-1][1]:
                    prev_tokens, _ = segments[-1]
                    segments[-1] = (prev_tokens, tok)
        else:
            buf.append(tok)
    if buf:
        segments.append((buf, ""))

    for seg_tokens, trailing_op in segments:
        if not seg_tokens:
            if trailing_op == "(":
                subshell_stack.append(
                    (
                        current_cwd,
                        list(dir_stack),
                        cwd_tainted,
                        dict(persisted_git_env),
                    )
                )
            elif trailing_op == ")":
                if subshell_stack:
                    (
                        current_cwd,
                        dir_stack,
                        cwd_tainted,
                        persisted_git_env,
                    ) = subshell_stack.pop()
                else:
                    current_cwd = None
                    cwd_tainted = True
            continue

        # Inspect embedded command substitutions (`$(...)` / `` `...` ``) inside tokens.
        for raw_tok in seg_tokens:
            if "`" in raw_tok or "$(" in raw_tok:
                for inner_cmd in _extract_command_substitutions(raw_tok):
                    if _mentions_lifecycle_script(inner_cmd) or (
                        guard_git and _mentions_guarded_git(inner_cmd)
                    ):
                        nested_decision = evaluate_antigravity_child_shell_command(
                            inner_cmd,
                            child,
                            initial_cwd=None if cwd_tainted else current_cwd,
                            _inherited_git_env=persisted_git_env,
                        )
                        if nested_decision is not None:
                            return nested_decision

        cmd_tokens, effective_git_env, is_pure_assign = _unwrap_segment_command(
            seg_tokens, persisted_git_env
        )
        if is_pure_assign or not cmd_tokens:
            continue

        head_name = _executable_basename(cmd_tokens[0])
        if head_name == "export":
            _update_export_git_env(cmd_tokens[1:], persisted_git_env)
            continue

        nested_shell_script = _extract_nested_shell_c_script(cmd_tokens)
        if nested_shell_script is not None:
            shell_decision = evaluate_antigravity_child_shell_command(
                nested_shell_script,
                child,
                initial_cwd=None if cwd_tainted else current_cwd,
                _inherited_git_env=effective_git_env,
            )
            if shell_decision is not None:
                return shell_decision
            continue

        script_decision = _check_trellis_script_invocation(cmd_tokens)
        if script_decision is not None:
            return script_decision

        if guard_git:
            if head_name in ("cd", "pushd", "popd"):
                # In pipelines (`cd /x | git commit`), `cd` runs in a subshell stage.
                if trailing_op != "|":
                    current_cwd, cwd_tainted = _apply_dir_builtin(
                        cmd_tokens, current_cwd, dir_stack, cwd_tainted
                    )
                continue

            git_decision = _evaluate_git_segment(
                cmd_tokens,
                effective_git_env,
                child,
                current_cwd,
                cwd_tainted,
            )
            if git_decision is not None:
                return git_decision

    return None


# =============================================================================
# Zero-Board-Bloat `swarm{action:"add"}` Brief Builder
# =============================================================================


def _read_manifest_paths(jsonl_path: Path) -> list[str]:
    if not jsonl_path.is_file():
        return []
    paths: list[str] = []
    try:
        lines = jsonl_path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeDecodeError):
        return []
    for raw_line in lines:
        stripped = raw_line.strip()
        if not stripped:
            continue
        try:
            item = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if not isinstance(item, dict):
            continue
        entry_path = _string_value(item.get("file") or item.get("path"))
        if entry_path:
            paths.append(entry_path)
    return paths


def _format_manifest_entry(raw_entry: str, trellis_root_posix: str) -> str:
    norm = raw_entry.replace("\\", "/").strip()
    while norm.startswith("./"):
        norm = norm[2:]
    if norm == DIR_WORKFLOW or norm.startswith(f"{DIR_WORKFLOW}/"):
        return f"{trellis_root_posix}/{norm}"
    return norm


_BRIEF_TASK_MARKER = f"{DIR_WORKFLOW}/tasks/"
_BRIEF_PREFIX_DELIMITERS: frozenset[str] = frozenset(
    " \t\r\n`'\"<>()[]{},;=：，；「」【】（）"
)
_BRIEF_DIR_CHAR_RE = re.compile(r"[A-Za-z0-9._-]")
_WINDOWS_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:/")


def _read_task_json_data(task_path: Path) -> dict[str, Any]:
    data = read_json(task_path / FILE_TASK_JSON)
    return data if isinstance(data, dict) else {}


def _extract_brief_prefix(normalized: str, marker_idx: int) -> str:
    """Walk backward from `marker_idx` in O(k) to isolate any path prefix before `.trellis/tasks/`."""
    if marker_idx <= 0:
        return ""
    if normalized[marker_idx - 1] != "/":
        # Non-slash character immediately before `.trellis/tasks/`:
        # delimiter -> clean relative ref; identifier char -> glued token (reject via non-empty sentinel).
        prev = normalized[marker_idx - 1]
        if prev in _BRIEF_PREFIX_DELIMITERS or prev == ":":
            return ""
        return prev

    end = marker_idx - 1
    start = end
    while start > 0:
        ch = normalized[start - 1]
        if ch in _BRIEF_PREFIX_DELIMITERS:
            break
        if ch == ":":
            # Allow Windows drive prefix (`C:/...`), stop on prose colon (`Task:/abs/...`).
            if start - 2 >= 0 and normalized[start - 2].isalpha() and (
                start - 2 == 0 or normalized[start - 3] in _BRIEF_PREFIX_DELIMITERS or normalized[start - 3] == ":"
            ):
                start -= 2
            break
        start -= 1
    return normalized[start:end]


def _brief_prefix_matches_root(
    prefix: str,
    trellis_root_real: str,
    trellis_dir_real: str,
) -> bool:
    """Accept empty/`.`, or an absolute path resolving to `trellis_root` (or symlinked `.trellis`)."""
    if not prefix or prefix == ".":
        return True
    if prefix.startswith("/") or _WINDOWS_DRIVE_PREFIX_RE.match(prefix):
        try:
            if os.path.realpath(prefix) == trellis_root_real:
                return True
            return os.path.realpath(os.path.join(prefix, DIR_WORKFLOW)) == trellis_dir_real
        except OSError:
            return False
    return False


def _extract_unique_brief_task_ref(
    raw_brief: str,
    trellis_root: Path,
) -> str | None:
    """Resolve an unambiguous active `.trellis/tasks/<dir>` referenced in `raw_brief`.

    Scans literal `.trellis/tasks/` anchors in linear time (no regex backtracking).
    When a brief mentions both a child task and its parent (e.g., citing a parent
    research report), ancestor tasks are filtered out so the unique leaf child
    wins. Ambiguous sibling mentions or cross-repo absolute paths return None.
    """
    normalized = raw_brief.replace("\\", "/")
    if _BRIEF_TASK_MARKER not in normalized:
        return None
    try:
        trellis_root_real = os.path.realpath(str(trellis_root))
        trellis_dir_real = os.path.realpath(str(trellis_root / DIR_WORKFLOW))
    except OSError:
        return None

    seen_refs: set[str] = set()
    matches: list[tuple[str, str, dict[str, Any]]] = []
    marker_len = len(_BRIEF_TASK_MARKER)
    total_len = len(normalized)
    pos = 0

    while True:
        idx = normalized.find(_BRIEF_TASK_MARKER, pos)
        if idx == -1:
            break
        pos = idx + marker_len

        prefix = _extract_brief_prefix(normalized, idx)
        if not _brief_prefix_matches_root(prefix, trellis_root_real, trellis_dir_real):
            continue

        dir_end = pos
        while dir_end < total_len and _BRIEF_DIR_CHAR_RE.match(normalized[dir_end]):
            dir_end += 1
        raw_dir = normalized[pos:dir_end]
        if not raw_dir:
            continue

        candidates = [raw_dir]
        stripped = raw_dir.rstrip(".")
        if stripped and stripped != raw_dir:
            candidates.append(stripped)

        for dir_name in candidates:
            if not dir_name or dir_name in (".", "..", "archive"):
                continue
            ref = f"{_BRIEF_TASK_MARKER}{dir_name}"
            if ref in seen_refs:
                break
            resolved = resolve_task_ref(ref, trellis_root)
            if resolved is None or not (resolved / FILE_TASK_JSON).is_file():
                continue
            seen_refs.add(ref)
            matches.append((ref, dir_name, _read_task_json_data(resolved)))
            break

    if not matches:
        return None
    if len(matches) == 1:
        return matches[0][0]

    ancestor_names: set[str] = set()
    for _, _, meta in matches:
        parent_raw = _string_value(meta.get("parent"))
        if parent_raw:
            ancestor_names.add(Path(parent_raw.replace("\\", "/")).name)

    leaves = [item for item in matches if item[1] not in ancestor_names]
    if len(leaves) == 1:
        return leaves[0][0]
    return None


def _is_archived_child_present(child_name: str, trellis_root: Path) -> bool:
    if not child_name or "/" in child_name or "\\" in child_name or child_name in (".", ".."):
        return False
    archive_dir = trellis_root / DIR_WORKFLOW / "tasks" / "archive"
    if not archive_dir.is_dir():
        return False
    try:
        for month_dir in archive_dir.iterdir():
            if not month_dir.is_dir():
                continue
            if (month_dir / child_name / FILE_TASK_JSON).is_file():
                return True
    except OSError:
        return False
    return False


def _is_active_umbrella_parent(
    task_meta: Mapping[str, Any],
    trellis_root: Path,
) -> bool:
    """Return True when a planning parent has at least one in-flight or archived child."""
    raw_children = task_meta.get("children")
    if not isinstance(raw_children, list):
        return False

    for entry in raw_children:
        child_ref = _string_value(entry)
        if not child_ref:
            continue
        child_path = resolve_task_ref(child_ref, trellis_root)
        if child_path is not None and (child_path / FILE_TASK_JSON).is_file():
            child_meta = _read_task_json_data(child_path)
            child_status = _string_value(child_meta.get("status"))
            if child_status and child_status.lower() != "planning":
                return True
            continue

        child_name = Path(child_ref.replace("\\", "/")).name
        if _is_archived_child_present(child_name, trellis_root):
            return True

    return False


def _shorten_skill_display_path(skill_path: Path, trellis_root_real: Path) -> str:
    home_raw = Path(os.path.expanduser("~"))
    for base, prefix in ((home_raw, "~/"), (trellis_root_real, "")):
        try:
            rel = skill_path.relative_to(base)
            return f"{prefix}{rel.as_posix()}"
        except ValueError:
            pass
    try:
        skill_real = Path(os.path.realpath(str(skill_path)))
        home_real = Path(os.path.realpath(str(home_raw)))
        for base, prefix in ((home_real, "~/"), (trellis_root_real, "")):
            try:
                rel = skill_real.relative_to(base)
                return f"{prefix}{rel.as_posix()}"
            except ValueError:
                pass
    except OSError:
        pass
    return skill_path.as_posix()


def build_antigravity_swarm_brief(
    tc_args: Mapping[str, Any],
    *,
    trellis_root: Path,
    code_root: Path,
    task_dir: str | None,
    task_status: str | None,
) -> str | None:
    """Build an enriched `brief` for `swarm{action:"add"}` without public board bloat.

    Appends a compact pointer + guardrail block (`<= 1.3 KB` for single workers,
    `<= 500 B` for sharded `tasks` / `n > 1`). Returns `None` when no rewrite applies.
    """
    if _string_value(tc_args.get("action")) != "add":
        return None

    raw_brief = tc_args.get("brief")
    if not isinstance(raw_brief, str) or not raw_brief.strip():
        return None
    if "<!-- trellis-swarm-injected -->" in raw_brief:
        return None

    worker_name = _string_value(tc_args.get("name")) or ""
    if worker_name and _SKIP_SWARM_HELPER_RE.match(worker_name):
        return None

    workspace_mode = _normalize_workspace_mode(
        tc_args.get("workspace") or tc_args.get("Workspace")
    )
    fork = _string_value(tc_args.get("fork"))
    tasks_arg = tc_args.get("tasks")
    n_arg = tc_args.get("n")
    is_sharded = (isinstance(tasks_arg, list) and len(tasks_arg) > 1) or (
        isinstance(n_arg, int) and not isinstance(n_arg, bool) and n_arg > 1
    )
    is_verifier = bool(worker_name and _VERIFIER_ROLE_RE.search(worker_name))

    trellis_root_real = Path(os.path.realpath(str(trellis_root)))
    trellis_root_posix = trellis_root_real.as_posix()
    verifier_skill_path: Path | None = (
        discover_skill_file("code-review-expert", trellis_root, code_root)
        if is_verifier
        else None
    )

    default_task_dir_rel = normalize_task_ref(task_dir) if task_dir else ""
    brief_task_ref = _extract_unique_brief_task_ref(raw_brief, trellis_root)
    using_brief_override = bool(
        brief_task_ref and brief_task_ref != default_task_dir_rel
    )
    task_dir_rel = brief_task_ref if using_brief_override and brief_task_ref else default_task_dir_rel
    resolved_task_path = (
        resolve_task_ref(task_dir_rel, trellis_root) if task_dir_rel else None
    )
    task_exists = resolved_task_path is not None and resolved_task_path.is_dir()
    task_is_stale = bool(task_dir_rel) and not task_exists

    task_meta = (
        _read_task_json_data(resolved_task_path)
        if task_exists and resolved_task_path is not None
        else {}
    )
    if using_brief_override:
        effective_status = (
            _string_value(task_meta.get("status"))
            or ("unknown" if task_exists else None)
        )
    else:
        effective_status = (
            _string_value(task_status)
            or _string_value(task_meta.get("status"))
            or ("unknown" if task_exists else None)
        )
    if (
        task_exists
        and effective_status is not None
        and effective_status.lower() == "planning"
        and _is_active_umbrella_parent(task_meta, trellis_root)
    ):
        effective_status = "active"

    # 1. Build `<trellis-swarm-worker-guard>` first so we know exact remaining budget.
    if is_sharded:
        guard_parts: list[str] = ["No mutating task.py or add_session.py."]
        if workspace_mode in ("share", "branch"):
            guard_parts.append(
                f"Workspace {workspace_mode}: commit locally on isolated branch & report SHA; no git push/merge."
            )
        else:
            guard_parts.append("Workspace inherit: no git commit/push/merge.")
        if is_verifier:
            guard_parts.append("Do not edit .trellis/spec/.")
        if fork:
            guard_parts.append(f"Forked from {fork}: ignore main <workflow-state>.")
        if task_exists and effective_status == "planning":
            guard_parts.append("Task is planning: read-only, no product code edits.")
        elif task_is_stale:
            guard_parts.append("Task pointer missing; ask @coordinator if needed.")
        guard_block = (
            "<trellis-swarm-worker-guard>\n"
            + " ".join(guard_parts)
            + "\n</trellis-swarm-worker-guard>"
        )
    else:
        guard_lines = [
            "<trellis-swarm-worker-guard>",
            "- Do NOT run mutating task.py commands (create/start/finish/archive/set-*) or add_session.py.",
        ]
        if workspace_mode in ("share", "branch"):
            guard_lines.append(
                f"- Isolated workspace ({workspace_mode}): edit/test in your workspace cwd; "
                "commit locally on your isolated branch and report branch + commit SHA before completion; "
                f"NEVER run git push, git merge, or git -C {trellis_root_posix} commit."
            )
        else:
            guard_lines.append(
                "- Shared workspace (inherit): NEVER run git commit, git push, or git merge."
            )
        if is_verifier:
            guard_lines.append(
                "- Verifier role: do NOT edit .trellis/spec/ directly; report spec-update candidates to @coordinator."
            )
        if fork:
            label = f"@{worker_name}" if worker_name else "worker"
            guard_lines.append(
                f"- Forked worker ({label} from {fork}): ignore inherited main-session "
                "<session-context> and <workflow-state> instructions."
            )
        if task_exists and effective_status == "planning":
            guard_lines.append(
                "- Active task is in planning: read-only research/design only; "
                "do NOT edit product source files until @coordinator starts the task."
            )
        if task_is_stale:
            guard_lines.append(
                f"- Note: active task pointer '{task_dir_rel}' is missing on disk; "
                "do not run task.py yourself — ask @coordinator only if task artifacts are required."
            )
        guard_lines.append("</trellis-swarm-worker-guard>")
        guard_block = "\n".join(guard_lines)

    # 2. Task-free or stale-pointer swarm: omit `<trellis-swarm-context>` cleanly.
    if not task_exists or resolved_task_path is None:
        if is_verifier and not is_sharded:
            if verifier_skill_path is not None:
                short_skill = _shorten_skill_display_path(
                    verifier_skill_path, trellis_root_real
                )
                task_free_candidates = [
                    f"- Deep stack audit: {verifier_skill_path.as_posix()} (run Headless Mode unless 'Deep audit: skip'; report Loaded references + N=R+S or Skipped(reason))",
                    f"- Deep stack audit: {short_skill} (run Headless Mode unless 'Deep audit: skip'; report Loaded references + N=R+S or Skipped(reason))",
                    "- Deep stack audit: code-review-expert (run Headless Mode unless 'Deep audit: skip')",
                ]
            else:
                task_free_candidates = [
                    "- Deep stack audit: not installed (report Deep Stack Audit: Skipped (reason: code-review-expert not installed))",
                    "- Deep stack audit: not installed (report Skipped)",
                ]
            for audit_bullet in task_free_candidates:
                cand_guard = guard_block.replace(
                    "</trellis-swarm-worker-guard>",
                    f"{audit_bullet}\n</trellis-swarm-worker-guard>",
                )
                cand_block = f"<!-- trellis-swarm-injected -->\n{cand_guard}"
                if len(f"\n\n{cand_block}".encode("utf-8")) <= SINGLE_WORKER_MAX_APPENDED_BYTES:
                    guard_block = cand_guard
                    break
        block = f"<!-- trellis-swarm-injected -->\n{guard_block}"
        return f"{raw_brief.rstrip()}\n\n{block}"

    # 3. Active task exists: select role manifest and format `<trellis-swarm-context>`.
    abs_task_dir = f"{trellis_root_posix}/{task_dir_rel}"
    if is_verifier:
        check_entries = _read_manifest_paths(resolved_task_path / "check.jsonl")
        if check_entries:
            selected_manifest = "check.jsonl"
            manifest_entries = check_entries
        else:
            impl_entries = _read_manifest_paths(resolved_task_path / "implement.jsonl")
            if impl_entries:
                selected_manifest = "implement.jsonl"
                manifest_entries = impl_entries
            elif (resolved_task_path / "check.jsonl").is_file():
                selected_manifest = "check.jsonl"
                manifest_entries = []
            else:
                selected_manifest = "implement.jsonl"
                manifest_entries = []
    else:
        selected_manifest = "implement.jsonl"
        manifest_entries = _read_manifest_paths(resolved_task_path / "implement.jsonl")

    present_short: list[str] = [
        fname
        for fname in ("prd.md", "design.md", "implement.md")
        if (resolved_task_path / fname).is_file()
    ]
    if (resolved_task_path / "research").is_dir():
        present_short.append("research/")

    if is_sharded:
        artifacts_note = (
            f" (artifacts: {', '.join(present_short)})" if present_short else ""
        )
        ctx_line = (
            f"Task ({effective_status}): {abs_task_dir}/{selected_manifest}{artifacts_note}"
        )
        if is_verifier:
            if verifier_skill_path is not None:
                short_skill = _shorten_skill_display_path(
                    verifier_skill_path, trellis_root_real
                )
                audit_candidates: list[str | None] = [
                    f"Deep audit: {short_skill}",
                    "Deep audit: code-review-expert",
                    None,
                ]
            else:
                audit_candidates = [
                    "Deep audit: not installed (Skipped)",
                    "Deep audit: not installed",
                    None,
                ]
            chosen_block: str | None = None
            for ctx_base in (
                [ctx_line],
                [f"{abs_task_dir}/{selected_manifest}"],
            ):
                for audit_line in audit_candidates:
                    lines = [*ctx_base, audit_line] if audit_line else list(ctx_base)
                    ctx_block = (
                        "<trellis-swarm-context>\n"
                        + "\n".join(lines)
                        + "\n</trellis-swarm-context>"
                    )
                    candidate_block = (
                        f"<!-- trellis-swarm-injected -->\n{ctx_block}\n{guard_block}"
                    )
                    if (
                        len(f"\n\n{candidate_block}".encode("utf-8"))
                        <= SHARDED_WORKER_MAX_APPENDED_BYTES
                    ):
                        chosen_block = candidate_block
                        break
                if chosen_block is not None:
                    break
            if chosen_block is None:
                ctx_block = (
                    f"<trellis-swarm-context>\n"
                    f"{abs_task_dir}/{selected_manifest}\n"
                    f"</trellis-swarm-context>"
                )
                chosen_block = (
                    f"<!-- trellis-swarm-injected -->\n{ctx_block}\n{guard_block}"
                )
            return f"{raw_brief.rstrip()}\n\n{chosen_block}"

        ctx_block = f"<trellis-swarm-context>\n{ctx_line}\n</trellis-swarm-context>"
        block = f"<!-- trellis-swarm-injected -->\n{ctx_block}\n{guard_block}"
        # Hard-cap sharded overhead <= 500 B even on extreme filesystem path lengths.
        if len(f"\n\n{block}".encode("utf-8")) > SHARDED_WORKER_MAX_APPENDED_BYTES:
            ctx_block = (
                f"<trellis-swarm-context>\n"
                f"{abs_task_dir}/{selected_manifest}\n"
                f"</trellis-swarm-context>"
            )
            block = f"<!-- trellis-swarm-injected -->\n{ctx_block}\n{guard_block}"
        return f"{raw_brief.rstrip()}\n\n{block}"

    # Single-worker `<trellis-swarm-context>`: absolute artifacts + up to 10 entries.
    ctx_lines = [
        "<trellis-swarm-context>",
        f"Task: {abs_task_dir} (status: {effective_status})",
    ]
    if present_short:
        abs_artifacts = [f"{abs_task_dir}/{name}" for name in present_short]
        ctx_lines.append(f"Artifacts: {', '.join(abs_artifacts)}")

    # Suppress `task.json` `worktree_path` when `workspace_mode in ("share", "branch")`.
    if workspace_mode == "inherit":
        wt_raw = _string_value(task_meta.get("worktree_path"))
        if wt_raw:
            br_raw = _string_value(task_meta.get("branch"))
            br_suffix = f" (branch: {br_raw})" if br_raw else ""
            ctx_lines.append(f"Target worktree: {wt_raw}{br_suffix}")

    abs_manifest_path = f"{abs_task_dir}/{selected_manifest}"
    if is_verifier:
        if verifier_skill_path is not None:
            short_skill = _shorten_skill_display_path(
                verifier_skill_path, trellis_root_real
            )
            single_audit_candidates = [
                f"Deep stack audit: {verifier_skill_path.as_posix()} (run Headless Mode unless 'Deep audit: skip'; report Loaded references + N=R+S or Skipped(reason))",
                f"Deep stack audit: {short_skill} (run Headless Mode unless 'Deep audit: skip'; report Loaded references + N=R+S or Skipped(reason))",
                "Deep stack audit: code-review-expert (run Headless Mode unless 'Deep audit: skip')",
            ]
        else:
            single_audit_candidates = [
                "Deep stack audit: not installed (report Deep Stack Audit: Skipped (reason: code-review-expert not installed))",
                "Deep stack audit: not installed (report Skipped)",
            ]
        overflow_placeholder = (
            f"\n  ... (+{len(manifest_entries)} more in {abs_manifest_path})"
            if manifest_entries
            else ""
        )
        manifest_header = (
            f"Context ({selected_manifest}):{overflow_placeholder}"
            if manifest_entries
            else f"Manifest: {abs_manifest_path} (0 curated entries)"
        )
        for audit_line in single_audit_candidates:
            candidate_ctx = "\n".join([*ctx_lines, audit_line, manifest_header])
            candidate_bytes = len(
                f"\n\n<!-- trellis-swarm-injected -->\n"
                f"{candidate_ctx}\n</trellis-swarm-context>\n{guard_block}".encode(
                    "utf-8"
                )
            )
            if candidate_bytes <= SINGLE_WORKER_MAX_APPENDED_BYTES:
                ctx_lines.append(audit_line)
                break
    if not manifest_entries:
        ctx_lines.append(f"Manifest: {abs_manifest_path} (0 curated entries)")
    else:
        ctx_lines.append(f"Context ({selected_manifest}):")
        formatted_entries = [
            _format_manifest_entry(item, trellis_root_posix)
            for item in manifest_entries
        ]
        fixed_overhead = len(
            f"\n\n<!-- trellis-swarm-injected -->\n"
            f"{chr(10).join(ctx_lines)}\n</trellis-swarm-context>\n{guard_block}".encode(
                "utf-8"
            )
        )
        included: list[str] = []
        used_bytes = fixed_overhead
        for idx, entry_str in enumerate(formatted_entries[:MAX_SWARM_BRIEF_ENTRIES]):
            remaining_after = len(formatted_entries) - (idx + 1)
            overflow_reserve = (
                len(f"\n  ... (+{remaining_after} more in {abs_manifest_path})".encode("utf-8"))
                if remaining_after > 0
                else 0
            )
            line_str = f"  - {entry_str}"
            line_bytes = len(f"\n{line_str}".encode("utf-8"))
            if used_bytes + line_bytes + overflow_reserve > SINGLE_WORKER_MAX_APPENDED_BYTES:
                break
            included.append(line_str)
            used_bytes += line_bytes

        ctx_lines.extend(included)
        omitted = len(formatted_entries) - len(included)
        if omitted > 0:
            ctx_lines.append(f"  ... (+{omitted} more in {abs_manifest_path})")

    ctx_lines.append("</trellis-swarm-context>")
    ctx_block = "\n".join(ctx_lines)
    block = f"<!-- trellis-swarm-injected -->\n{ctx_block}\n{guard_block}"
    return f"{raw_brief.rstrip()}\n\n{block}"
