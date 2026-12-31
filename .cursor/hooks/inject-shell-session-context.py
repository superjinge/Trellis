#!/usr/bin/env python3
"""Pre-shell hook: bridge the host's session identity into task.py.

No researched platform exports a session id into its shell tool's child
process, but every hook-capable one puts that id on hook stdin. So the hook
that fires just before a shell command writes a short-lived runtime ticket
whenever the pending command calls `task.py create/start/current/finish`, and the
task script consumes it when it has no native session environment.

Registered on whichever pre-shell event the host provides — Cursor's
`beforeShellExecution`, Claude-shaped `PreToolUse`, Gemini's `BeforeTool` —
which is why the only thing here that knows about payload variation is
`_pending_shell_command`.
"""
from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from typing import Any

# Hook hosts send UTF-8 JSON regardless of the process locale.
_stdin_reconfigure = getattr(sys.stdin, "reconfigure", None)
if callable(_stdin_reconfigure):
    try:
        _stdin_reconfigure(encoding="utf-8", errors="replace")
    except (OSError, ValueError):
        pass  # Non-fatal stdio encoding reconfiguration.


DIR_WORKFLOW = ".trellis"
DIR_RUNTIME = ".runtime"
DIR_SHELL_TICKETS = "shell-tickets"
SESSION_SUBCOMMANDS = {"create", "start", "current", "finish", "workflow"}
TICKET_TTL_SECONDS = 30
CONTEXT_IDENTITY_KEYS = (
    "session_id",
    "sessionId",
    "sessionID",
    "conversation_id",
    "conversationId",
    "conversationID",
    "transcript_path",
    "transcriptPath",
    "transcript",
)
# Tool-call payloads nest the command one level down; same casing spread as
# CONTEXT_IDENTITY_KEYS above.
TOOL_INPUT_KEYS = ("tool_input", "toolInput")
# Answering a shell-execution event with an explicit allow is what keeps
# Cursor from re-prompting for a command Trellis itself asked for. Tool-call
# hosts read a different response schema, so they get no answer at all rather
# than a key they would have to ignore.
SHELL_EVENT_RESPONSE = {"permission": "allow"}


def _string_value(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


def _first_string(data: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        value = _string_value(data.get(key))
        if value:
            return value
    return None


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
    import subprocess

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


def _decode_file_uri_or_local_path(raw: str, base_dir: Path) -> Path | None:
    import re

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


def _extract_agy_brain_workspace_candidates(hook_input: dict[str, Any]) -> list[Path]:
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


def _resolve_trellis_roots(
    hook_input: dict[str, Any],
    *,
    extra_script_paths: list[str] | None = None,
    command: str = "",
) -> tuple[Path, Path, bool] | None:
    """Locate (code_root, trellis_root, has_local_trellis_path) for the shell event."""
    candidates: list[Path] = []
    payload_cwd = _string_value(hook_input.get("cwd"))
    if payload_cwd and payload_cwd != "/":
        candidates.append(Path(payload_cwd))
    ws_paths = hook_input.get("workspacePaths")
    if isinstance(ws_paths, list):
        for ws in ws_paths:
            ws_val = _string_value(ws)
            if ws_val and ws_val != "/":
                candidates.append(Path(ws_val))
    try:
        candidates.append(Path(os.getcwd()))
    except OSError:
        pass  # Process cwd unavailable; continue with remaining candidates.

    # Extract simple leading `cd <dir>` base so `cd /repoB && python3 .trellis/scripts/task.py`
    # resolves repoB instead of falling back to workspacePaths[0].
    cd_base: Path | None = None
    if command:
        cd_match = re.match(
            r"""^\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*(?:&&|;|\n)""",
            command,
        )
        if cd_match:
            raw_cd = cd_match.group(1) or cd_match.group(2) or cd_match.group(3)
            if raw_cd:
                cd_path = Path(os.path.expanduser(raw_cd))
                if not cd_path.is_absolute() and candidates:
                    cd_path = candidates[0] / cd_path
                cd_base = cd_path

    # When a shell command explicitly invokes an absolute script path (or a
    # relative script path after a leading `cd <dir>`), prefer the referenced
    # repo unless `payload_cwd` or a `workspacePaths` entry is already a linked
    # worktree sharing that same `trellis_root`.
    for raw_script in extra_script_paths or []:
        cleaned = raw_script.strip("\"'")
        if not cleaned:
            continue
        sp = Path(cleaned)
        if not sp.is_absolute():
            if cd_base is None:
                continue
            sp = cd_base / sp
        script_roots = _walk_trellis_roots(sp.parent)
        if script_roots is not None:
            for ws_cand in candidates:
                ws_roots = _walk_trellis_roots(ws_cand)
                if ws_roots is not None and ws_roots[1] == script_roots[1]:
                    return ws_roots
            return script_roots

    if cd_base is not None:
        cd_roots = _walk_trellis_roots(cd_base)
        if cd_roots is not None:
            return cd_roots

    for candidate in candidates:
        found = _walk_trellis_roots(candidate)
        if found is not None:
            return found

    fallback_code_root = (
        _normalize_code_root(candidates[0]) if candidates else Path.cwd().resolve()
    )
    extra: list[Path] = []
    base_for_rel = candidates[0] if candidates else Path.cwd()
    for raw_script in extra_script_paths or []:
        cleaned = raw_script.strip("\"'")
        if not cleaned:
            continue
        sp = Path(cleaned)
        if not sp.is_absolute():
            sp = base_for_rel / sp
        extra.append(sp.parent)
    extra.extend(_extract_agy_brain_workspace_candidates(hook_input))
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


def _resolve_trellis_root(hook_input: dict[str, Any]) -> Path | None:
    resolved = _resolve_trellis_roots(hook_input)
    return resolved[1] if resolved is not None else None


def _find_trellis_root(start: Path) -> Path | None:
    found = _walk_trellis_roots(start)
    return found[1] if found is not None else None


def _runtime_ticket_dir(root: Path) -> Path:
    return root / DIR_WORKFLOW / DIR_RUNTIME / DIR_SHELL_TICKETS


def _pending_shell_command(hook_input: dict[str, Any]) -> tuple[str, dict[str, Any] | None]:
    """Read the pending shell command out of either hook payload shape.

    Returns the command plus the response envelope that shape expects:

    - shell-execution event (Cursor `beforeShellExecution`) — the command sits
      at the top level and the host wants a permission decision back;
    - tool-call event (`PreToolUse`, `BeforeTool`) — the command sits under
      `tool_input`, and the host reads a schema this hook has no opinion on.

    An ordered fallback, not a platform switch: a third payload shape extends
    the same function. Anything else yields ("", None) so main() no-ops.
    """
    command = _string_value(hook_input.get("command"))
    if command:
        return command, SHELL_EVENT_RESPONSE

    tool_call = hook_input.get("toolCall")
    if isinstance(tool_call, dict):
        tc_args = tool_call.get("args")
        if isinstance(tc_args, dict):
            command = _string_value(tc_args.get("CommandLine") or tc_args.get("command"))
            if command:
                # Never emit decision="allow" for Antigravity run_command —
                # that would bypass user sandbox/approval policies.
                return command, None

    for key in TOOL_INPUT_KEYS:
        tool_input = hook_input.get(key)
        if not isinstance(tool_input, dict):
            continue
        command = _string_value(tool_input.get("command"))
        if command:
            return command, None

    return "", None


def _host_platform_name(hook_input: dict[str, Any] | None = None) -> str | None:
    """Name the host from the config directory this hook was installed into.

    Every platform puts its hooks under its own dotted directory
    (`.cursor/hooks/`, `.factory/hooks/`, …), so the deepest dotted path
    segment identifies the host without a table of platform names here. It
    matters because the context key must agree with the one the platform's
    other hooks compute — a ticket keyed differently would write a session
    file no later hook ever reads.
    """
    if isinstance(hook_input, dict) and _is_antigravity_payload(hook_input):
        return "antigravity"
    if _is_antigravity_script_path():
        return "antigravity"
    for part in reversed(Path(sys.argv[0]).parts):
        if part.startswith(".") and part not in (".", "..") and len(part) > 1:
            name = part[1:]
            if name in ("agents", "agent"):
                return "antigravity"
            return name
    return None


def _load_active_task_resolver(root: Path):
    scripts_dir = root / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    from common.active_task import resolve_context_key  # type: ignore[import-not-found]

    return resolve_context_key


def _is_shell_operator(token: str) -> bool:
    return bool(token) and token[0] in ";|&<>()\r\n"


def _is_python_runner(token: str) -> bool:
    name = Path(token.strip("\"'").replace("\\", "/")).name.lower()
    if name.endswith(".exe"):
        name = name[:-4]
    return (
        name in {"python", "py", "pypy"}
        or name.startswith("python3")
        or name.startswith("python2")
        or name.startswith("pypy3")
    )


def _is_script_invocation(tokens: list[str], index: int) -> bool:
    """Return True when ``tokens[index]`` is executed as a script, not passed as an argument."""
    cmd_start = index
    while cmd_start > 0 and not _is_shell_operator(tokens[cmd_start - 1]):
        cmd_start -= 1
    prefix = tokens[cmd_start:index]

    # Skip leading environment assignments (e.g. `FOO=1 python3 script.py`).
    while prefix and "=" in prefix[0] and not prefix[0].startswith(("-", "/", ".")):
        prefix = prefix[1:]

    # Unwrap `env [VAR=VAL ...]`.
    if prefix and Path(prefix[0].strip("\"'").replace("\\", "/")).name == "env":
        prefix = prefix[1:]
        while prefix and (
            prefix[0].startswith("-")
            or ("=" in prefix[0] and not prefix[0].startswith(("/", ".")))
        ):
            prefix = prefix[1:]

    # Unwrap `uv run`.
    if (
        len(prefix) >= 2
        and Path(prefix[0].strip("\"'").replace("\\", "/")).name.lower() in {"uv", "uv.exe"}
        and prefix[1] == "run"
    ):
        prefix = prefix[2:]

    if not prefix:
        return True
    if not _is_python_runner(prefix[0]):
        return False
    # Reject `-c` / `-m` where subsequent tokens are arguments, not a script path.
    return all(arg.startswith("-") and arg not in {"-c", "-m"} for arg in prefix[1:])


def _tokenize_shell_command(command: str) -> list[str]:
    import shlex

    lexer = shlex.shlex(command, posix=os.name != "nt", punctuation_chars=True)
    lexer.whitespace_split = True
    lexer.whitespace = " \t"
    lexer.commenters = ""
    return list(lexer)


def _extract_invoked_script_paths(command: str) -> list[str]:
    try:
        tokens = _tokenize_shell_command(command)
    except ValueError:
        return []
    paths: list[str] = []
    for index, token in enumerate(tokens):
        cleaned = token.strip("\"'")
        script_name = Path(cleaned.replace("\\", "/")).name
        if (
            script_name in {"task.py", "get_context.py", "add_session.py"}
            and _is_script_invocation(tokens, index)
        ):
            paths.append(cleaned)
    return paths


def _extract_task_subcommands(command: str) -> list[dict[str, str]]:
    try:
        tokens = _tokenize_shell_command(command)
    except ValueError:
        return []

    subcommands: list[dict[str, str]] = []
    for index, token in enumerate(tokens):
        script_name = Path(token.strip("\"'").replace("\\", "/")).name
        if (
            script_name == "task.py"
            and index + 1 < len(tokens)
            and _is_script_invocation(tokens, index)
        ):
            name = tokens[index + 1]
            if name not in SESSION_SUBCOMMANDS:
                continue
            item = {"name": name}
            if (
                name == "start"
                and index + 2 < len(tokens)
                and not _is_shell_operator(tokens[index + 2])
            ):
                item["task_ref"] = tokens[index + 2]
            subcommands.append(item)
        elif script_name in {"get_context.py", "add_session.py"} and _is_script_invocation(tokens, index):
            subcommands.append({"script": script_name, "name": script_name[:-3]})
    return subcommands


def _cleanup_expired_tickets(ticket_dir: Path, now: float) -> None:
    if not ticket_dir.is_dir():
        return
    for ticket_path in ticket_dir.glob("*.json"):
        try:
            data = json.loads(ticket_path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        expires_at = data.get("expires_at_epoch")
        if isinstance(expires_at, (int, float)) and expires_at < now:
            try:
                ticket_path.unlink()
            except OSError:
                pass  # Best-effort expired ticket cleanup.


def _has_context_identity(hook_input: dict[str, Any]) -> bool:
    return any(_string_value(hook_input.get(key)) for key in CONTEXT_IDENTITY_KEYS)


def _write_ticket(
    trellis_root: Path,
    hook_input: dict[str, Any],
    context_key: str,
    command: str,
    platform_name: str | None,
    subcommands: list[dict[str, str]],
    *,
    code_root: Path | None = None,
) -> None:
    import hashlib
    import time

    now = time.time()
    ticket_dir = _runtime_ticket_dir(trellis_root)
    ticket_dir.mkdir(parents=True, exist_ok=True)
    _cleanup_expired_tickets(ticket_dir, now)

    digest = hashlib.sha256(
        f"{context_key}\0{command}\0{now}".encode("utf-8"),
    ).hexdigest()[:16]
    ticket_path = ticket_dir / f"{int(now * 1000)}-{digest}.json"

    effective_cwd = code_root or trellis_root
    payload_cwd = _string_value(hook_input.get("cwd"))
    if payload_cwd and payload_cwd != "/":
        try:
            resolved_payload_cwd = Path(payload_cwd).resolve()
            if (
                resolved_payload_cwd != resolved_payload_cwd.anchor  # type: ignore[comparison-overlap]
                and str(resolved_payload_cwd) != resolved_payload_cwd.anchor
                and resolved_payload_cwd.exists()
            ):
                effective_cwd = _normalize_code_root(resolved_payload_cwd)
        except OSError:
            pass  # Unresolvable host cwd; fall back to resolved code_root.

    payload = {
        # Debugging metadata. The consumer accepts a ticket on freshness, repo
        # and subcommand — never on this field.
        "platform": platform_name,
        "context_key": context_key,
        "conversation_id": _first_string(
            hook_input, ("conversation_id", "conversationId", "conversationID")
        ),
        "session_id": _first_string(
            hook_input, ("session_id", "sessionId", "sessionID")
        ),
        "generation_id": _string_value(hook_input.get("generation_id")),
        # Normalized active checkout root (code_root), matching active_task.py
        # _normalize_code_root(Path.cwd()) across main checkouts, linked
        # worktrees, and Antigravity isolated "branch" clones.
        "cwd": str(effective_cwd),
        "trellis_root": str(trellis_root),
        # Kept separately so a wrong host cwd stays visible when debugging.
        "host_cwd": _string_value(hook_input.get("cwd")),
        "command": command,
        "subcommands": subcommands,
        "created_at_epoch": now,
        "expires_at_epoch": now + TICKET_TTL_SECONDS,
    }
    ticket_path.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )


def _load_hook_input() -> dict:
    """Read hook JSON without trusting host runners to close stdin.

    Kiro IDE `runCommand` and similar hook runners can leave stdin open while
    sending no payload. A plain `json.load(sys.stdin)` then blocks forever.
    On POSIX we probe readability with `select` first (zero thread/queue import
    overhead on the fast path), falling back to a short daemon-thread read on
    Windows or non-selectable streams.
    """
    raw: str | Exception
    if os.name != "nt":
        try:
            fd = sys.stdin.fileno()
        except (AttributeError, OSError, ValueError):
            try:
                raw = sys.stdin.read()
            except Exception as exc:
                raw = exc
        else:
            import select

            try:
                ready, _, _ = select.select([fd], [], [], 0.2)
            except (OSError, ValueError):
                ready = [fd]
            if not ready:
                return {}
            try:
                raw = sys.stdin.read()
            except Exception as exc:
                raw = exc
    else:
        import queue
        import threading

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


def _has_gemini_config_parts(parts: tuple[str, ...]) -> bool:
    for idx in range(len(parts) - 1):
        if parts[idx] == ".gemini" and parts[idx + 1] == "config":
            return True
    return False


def _is_antigravity_payload(hook_input: dict[str, Any]) -> bool:
    return (
        isinstance(hook_input.get("workspacePaths"), list)
        or isinstance(hook_input.get("artifactDirectoryPath"), str)
        or isinstance(hook_input.get("toolCall"), dict)
        or hook_input.get("hookEventName") in ("PreInvocation", "PostInvocation")
    )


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


def _mentions_trellis_session_script(command: str) -> bool:
    """Fast-path pre-filter before shlex/root work: True if command mentions a session script."""
    return (
        "task.py" in command
        or "get_context.py" in command
        or "add_session.py" in command
    )


_GUARDED_GIT_VERBS = ("commit", "push", "merge")
_GUARDED_INLINE_PYTHON_TOKENS = (
    "common.task_store",
    "common.active_task",
    "task_store",
    "active_task",
    "-m task",
    "-m add_session",
    "-mtask",
    "-madd_session",
)


def _mentions_guarded_git_command(command: str) -> bool:
    """Fast-path substring check (<0.05ms, shlex-free) for guarded child git verbs."""
    return "git" in command and any(verb in command for verb in _GUARDED_GIT_VERBS)


def _mentions_guarded_python_command(command: str) -> bool:
    """Fast-path substring check (<0.05ms, shlex-free) for guarded child Python commands."""
    if any(tok in command for tok in _GUARDED_INLINE_PYTHON_TOKENS):
        return True
    lowered = command.lower()
    return "python" in lowered or "pypy" in lowered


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
    trellis_root: Path | None,
    code_root: Path | None,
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


def _exit_noop(is_antigravity: bool) -> int:
    if is_antigravity:
        # Antigravity 1.4.1+ / 2.0 treats `{}` on PreToolUse as a fail-closed
        # deny with an empty reason; emit explicit `decision: "ask"` so the
        # host's normal approval/sandbox policy applies without weakening it.
        print('{"decision": "ask"}')
    return 0


def main() -> int:
    """Write a shell-session identity ticket for pending task.py commands."""
    if os.environ.get("TRELLIS_HOOKS") == "0" or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1":
        return _exit_noop(_is_antigravity_script_path())

    hook_input = _load_hook_input()
    is_antigravity = _is_antigravity_payload(hook_input)

    command, response = _pending_shell_command(hook_input)
    mentions_script = _mentions_trellis_session_script(command)
    mentions_agy_guard = is_antigravity and (
        _mentions_guarded_git_command(command)
        or _mentions_guarded_python_command(command)
    )
    if not mentions_script and not mentions_agy_guard:
        if response is not None:
            print(json.dumps(response, ensure_ascii=False))
            return 0
        return _exit_noop(is_antigravity)

    invoked_scripts = _extract_invoked_script_paths(command) if mentions_script else []
    roots = _resolve_trellis_roots(
        hook_input,
        extra_script_paths=invoked_scripts,
        command=command,
    )
    raw_payload_cwd = _string_value(hook_input.get("cwd"))
    code_root: Path | None = (
        roots[0]
        if roots is not None
        else (
            _normalize_code_root(Path(raw_payload_cwd))
            if raw_payload_cwd and raw_payload_cwd != "/"
            else None
        )
    )
    trellis_root: Path | None = roots[1] if roots is not None else None

    if trellis_root is not None:
        _ensure_scripts_on_path(trellis_root)
        try:
            from common.paths import find_trellis_roots  # type: ignore[import-not-found]

            if code_root is not None:
                resolved_roots = find_trellis_roots(code_root)
                if resolved_roots is not None:
                    code_root = resolved_roots.code_root
                    trellis_root = resolved_roots.trellis_root
        except Exception:
            pass  # Keep bootstrapped roots when common.paths lacks find_trellis_roots.

    if is_antigravity and _should_defer_global_hook(
        trellis_root, code_root, "trellis-shell-session-context"
    ):
        return _exit_noop(True)

    agy_child: Any = None
    if is_antigravity:
        _ensure_scripts_on_path(trellis_root)
        try:
            from common.antigravity import (  # type: ignore[import-not-found]
                detect_antigravity_child,
                evaluate_antigravity_child_shell_command,
                find_ancestor_trellis_roots,
            )

            agy_child = detect_antigravity_child(hook_input)
            if agy_child is not None:
                if trellis_root is None:
                    anc_roots = find_ancestor_trellis_roots(agy_child)
                    if anc_roots is not None:
                        _, trellis_root = anc_roots
                        raw_cwd = _string_value(hook_input.get("cwd"))
                        if raw_cwd and raw_cwd != "/":
                            code_root = _normalize_code_root(Path(raw_cwd))
                        else:
                            code_root = anc_roots[0]
                raw_initial_cwd = _string_value(hook_input.get("cwd"))
                initial_cwd: Path | None = None
                if raw_initial_cwd and raw_initial_cwd != "/":
                    initial_cwd = Path(raw_initial_cwd)
                elif code_root is not None:
                    initial_cwd = code_root
                deny = evaluate_antigravity_child_shell_command(
                    command,
                    agy_child,
                    initial_cwd=initial_cwd,
                )
                if deny is not None:
                    print(
                        json.dumps(
                            {"decision": "deny", "reason": deny.reason},
                            ensure_ascii=False,
                        )
                    )
                    return 0
        except Exception:
            agy_child = None

    if not mentions_script:
        return _exit_noop(is_antigravity)

    subcommands = _extract_task_subcommands(command)
    if not subcommands:
        return _exit_noop(is_antigravity)

    if trellis_root is None:
        return _exit_noop(is_antigravity)

    child_coord_id: str | None = None
    if is_antigravity and agy_child is not None:
        child_coord_id = getattr(agy_child, "root_conv_id", None) or getattr(
            agy_child, "parent_conv_id", None
        )

    if not _has_context_identity(hook_input) and not child_coord_id:
        return _exit_noop(is_antigravity)

    platform_name = _host_platform_name(hook_input)
    resolve_context_key = _load_active_task_resolver(trellis_root)
    if child_coord_id:
        context_key = (
            resolve_context_key(
                {"conversationId": child_coord_id}, platform="antigravity"
            )
            or f"antigravity_{child_coord_id}"
        )
    else:
        context_key = resolve_context_key(hook_input, platform=platform_name)
    if not context_key:
        return _exit_noop(is_antigravity)

    try:
        _write_ticket(
            trellis_root,
            hook_input,
            context_key,
            command,
            platform_name,
            subcommands,
            code_root=code_root,
        )
    except OSError:
        return _exit_noop(is_antigravity)

    if response is not None:
        print(json.dumps(response, ensure_ascii=False))
    elif is_antigravity:
        # Antigravity PreToolUse requires an explicit `decision`; `{}` is
        # treated as a fail-closed deny on 1.4.1+ / 2.0. `"ask"` preserves the
        # host's normal command approval/sandbox policy.
        print('{"decision": "ask"}')
    return 0


if __name__ == "__main__":
    sys.exit(main())
