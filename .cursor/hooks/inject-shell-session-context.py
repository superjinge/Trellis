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

import os
import sys

if __name__ == "__main__" and os.name != "nt":
    if (
        os.environ.get("TRELLIS_HOOKS") == "0"
        or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1"
    ):
        _argv0_off = sys.argv[0].replace("\\", "/")
        _is_agy_off = (
            "/.agents/" in _argv0_off
            or _argv0_off.startswith(".agents/")
            or "/.agent/" in _argv0_off
            or _argv0_off.startswith(".agent/")
            or "/.gemini/config/" in _argv0_off
        )
        if not _is_agy_off:
            try:
                _real_off = os.path.realpath(sys.argv[0]).replace("\\", "/")
                _is_agy_off = (
                    "/.agents/" in _real_off
                    or "/.agent/" in _real_off
                    or "/.gemini/config/" in _real_off
                )
            except OSError:
                _is_agy_off = False  # Unresolvable argv0; rely on lexical path check.
        if _is_agy_off:
            sys.stdout.write('{"decision": "ask"}\n')
        sys.exit(0)
    try:
        _pre_fd = sys.stdin.fileno()
    except (AttributeError, OSError, ValueError):
        _pre_fd = -1
    if _pre_fd >= 0:
        import select as _select

        try:
            _pre_ready, _, _ = _select.select([_pre_fd], [], [], 0.2)
        except (OSError, ValueError):
            _pre_ready = [_pre_fd]
        if not _pre_ready:
            _pre_raw = ""
        else:
            _pre_buf = getattr(sys.stdin, "buffer", None)
            try:
                _pre_raw = (
                    _pre_buf.read().decode("utf-8", "replace")
                    if _pre_buf is not None
                    else sys.stdin.read()
                )
            except Exception:
                _pre_raw = ""
        _pre_low = _pre_raw.lower()
        _is_agy = (
            '"workspacepaths"' in _pre_low
            or '"toolcall"' in _pre_low
            or '"artifactdirectorypath"' in _pre_low
            or '"preinvocation"' in _pre_low
        )
        _has_session_script = (
            "task.py" in _pre_raw
            or "get_context.py" in _pre_raw
            or "add_session.py" in _pre_raw
        )
        _has_agy_guard = _is_agy and (
            ("git" in _pre_raw and ("commit" in _pre_raw or "push" in _pre_raw or "merge" in _pre_raw))
            or "python" in _pre_low
            or "pypy" in _pre_low
            or "task_store" in _pre_raw
            or "active_task" in _pre_raw
            or "-m task" in _pre_raw
            or "-mtask" in _pre_raw
            or "-m add_session" in _pre_raw
            or "-madd_session" in _pre_raw
        )
        if not _has_session_script and not _has_agy_guard:
            if _is_agy:
                sys.stdout.write('{"decision": "ask"}\n')
                sys.exit(0)
            if (
                '"command"' in _pre_raw
                and '"tool_input"' not in _pre_raw
                and '"toolInput"' not in _pre_raw
                and '"toolCall"' not in _pre_raw
            ):
                # Preserve Cursor beforeShellExecution allow envelope on fast exit.
                sys.stdout.write('{"permission": "allow"}\n')
                sys.exit(0)
            sys.exit(0)
        import io as _io

        sys.stdin = _io.StringIO(_pre_raw)

import json
from pathlib import Path
from typing import Any

_HOOK_DIR = str(Path(__file__).resolve().parent)
if _HOOK_DIR not in sys.path:
    sys.path.insert(0, _HOOK_DIR)
import _hook_runtime as _rt  # type: ignore[import-not-found]
_rt.configure_stdin_utf8()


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


def _first_string(data: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        value = _rt.optional_string_value(data.get(key))
        if value:
            return value
    return None


def _resolve_trellis_roots(
    hook_input: dict[str, Any],
    *,
    extra_script_paths: list[str] | None = None,
    command: str = "",
) -> tuple[Path, Path, bool] | None:
    """Locate (code_root, trellis_root, has_local_trellis_path) for the shell event."""
    candidates = _rt.collect_input_path_candidates(hook_input)

    # Extract simple leading `cd <dir>` base so `cd /repoB && python3 .trellis/scripts/task.py`
    # resolves repoB instead of falling back to workspacePaths[0].
    cd_base: Path | None = None
    if command and command.lstrip().startswith("cd"):
        import re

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
        script_roots = _rt.walk_trellis_roots(sp.parent)
        if script_roots is not None:
            for ws_cand in candidates:
                ws_roots = _rt.walk_trellis_roots(ws_cand)
                if ws_roots is not None and ws_roots[1] == script_roots[1]:
                    return ws_roots
            return script_roots

    if cd_base is not None:
        cd_roots = _rt.walk_trellis_roots(cd_base)
        if cd_roots is not None:
            return cd_roots

    for candidate in candidates:
        found = _rt.walk_trellis_roots(candidate)
        if found is not None:
            return found

    fallback_code_root = (
        _rt.normalize_code_root(candidates[0]) if candidates else Path.cwd().resolve()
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
    extra.extend(_rt.extract_agy_brain_workspace_candidates(hook_input))
    hook_repo = _rt.installed_hook_repo_candidate()
    if hook_repo is not None:
        extra.append(hook_repo)

    for tcand in extra:
        found = _rt.walk_trellis_roots(tcand)
        if found is not None:
            return (
                fallback_code_root,
                found[1],
                _rt.is_usable_trellis_dir(fallback_code_root),
            )
    return None


def _resolve_trellis_root(hook_input: dict[str, Any]) -> Path | None:
    resolved = _resolve_trellis_roots(hook_input)
    return resolved[1] if resolved is not None else None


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
    command = _rt.optional_string_value(hook_input.get("command"))
    if command:
        return command, SHELL_EVENT_RESPONSE

    tool_call = hook_input.get("toolCall")
    if isinstance(tool_call, dict):
        tc_args = tool_call.get("args")
        if isinstance(tc_args, dict):
            command = _rt.optional_string_value(tc_args.get("CommandLine") or tc_args.get("command"))
            if command:
                # Never emit decision="allow" for Antigravity run_command —
                # that would bypass user sandbox/approval policies.
                return command, None

    for key in TOOL_INPUT_KEYS:
        tool_input = hook_input.get(key)
        if not isinstance(tool_input, dict):
            continue
        command = _rt.optional_string_value(tool_input.get("command"))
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
    if isinstance(hook_input, dict) and _rt.is_antigravity_payload(hook_input):
        return "antigravity"
    if _rt.is_antigravity_script_path():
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


def _extract_start_task_ref(tokens: list[str], start_arg_index: int) -> str | None:
    """Return the positional ``task_ref`` after ``task.py start``, skipping flags."""
    idx = start_arg_index
    after_double_dash = False
    while idx < len(tokens):
        tok = tokens[idx]
        if _is_shell_operator(tok):
            return None
        if not after_double_dash:
            if tok == "--":
                after_double_dash = True
                idx += 1
                continue
            if tok.startswith("-") and tok != "-":
                idx += 1
                continue
        return tok
    return None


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
            if name == "start":
                task_ref = _extract_start_task_ref(tokens, index + 2)
                if task_ref is not None:
                    item["task_ref"] = task_ref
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
    return any(_rt.optional_string_value(hook_input.get(key)) for key in CONTEXT_IDENTITY_KEYS)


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
    payload_cwd = _rt.optional_string_value(hook_input.get("cwd"))
    if payload_cwd and payload_cwd != "/":
        try:
            resolved_payload_cwd = Path(payload_cwd).resolve()
            if (
                resolved_payload_cwd != resolved_payload_cwd.anchor  # type: ignore[comparison-overlap]
                and str(resolved_payload_cwd) != resolved_payload_cwd.anchor
                and resolved_payload_cwd.exists()
            ):
                effective_cwd = _rt.normalize_code_root(resolved_payload_cwd)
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
        "generation_id": _rt.optional_string_value(hook_input.get("generation_id")),
        # Normalized active checkout root (code_root), matching active_task.py
        # _rt.normalize_code_root(Path.cwd()) across main checkouts, linked
        # worktrees, and Antigravity isolated "branch" clones.
        "cwd": str(effective_cwd),
        "trellis_root": str(trellis_root),
        # Kept separately so a wrong host cwd stays visible when debugging.
        "host_cwd": _rt.optional_string_value(hook_input.get("cwd")),
        "command": command,
        "subcommands": subcommands,
        "created_at_epoch": now,
        "expires_at_epoch": now + TICKET_TTL_SECONDS,
    }
    tmp_path = ticket_dir / f".{ticket_path.name}.{os.getpid()}.tmp"
    try:
        tmp_path.write_text(
            json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        os.replace(tmp_path, ticket_path)
    except BaseException:
        try:
            tmp_path.unlink()
        except OSError:
            pass  # Best-effort cleanup of temp ticket file.
        raise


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
        return _exit_noop(_rt.is_antigravity_script_path())

    hook_input = _rt.load_hook_input()
    is_antigravity = _rt.is_antigravity_payload(hook_input)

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
    raw_payload_cwd = _rt.optional_string_value(hook_input.get("cwd"))
    code_root: Path | None = (
        roots[0]
        if roots is not None
        else (
            _rt.normalize_code_root(Path(raw_payload_cwd))
            if raw_payload_cwd and raw_payload_cwd != "/"
            else None
        )
    )
    trellis_root: Path | None = roots[1] if roots is not None else None

    if trellis_root is not None:
        _rt.ensure_scripts_on_path(trellis_root)
        try:
            from common.paths import find_trellis_roots  # type: ignore[import-not-found]

            if code_root is not None:
                resolved_roots = find_trellis_roots(code_root)
                if resolved_roots is not None:
                    code_root = resolved_roots.code_root
                    trellis_root = resolved_roots.trellis_root
        except Exception:
            pass  # Keep bootstrapped roots when common.paths lacks find_trellis_roots.

    if is_antigravity and _rt.should_defer_global_hook(
        trellis_root, code_root, "trellis-shell-session-context"
    ):
        return _exit_noop(True)

    agy_child: Any = None
    if is_antigravity:
        _rt.ensure_scripts_on_path(trellis_root)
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
                        raw_cwd = _rt.optional_string_value(hook_input.get("cwd"))
                        if raw_cwd and raw_cwd != "/":
                            code_root = _rt.normalize_code_root(Path(raw_cwd))
                        else:
                            code_root = anc_roots[0]
                raw_initial_cwd = _rt.optional_string_value(hook_input.get("cwd"))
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
