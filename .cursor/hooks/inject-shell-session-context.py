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

import hashlib
import json
import os
import queue
import shlex
import sys
import threading
import time
from pathlib import Path
from typing import Any

# Hook hosts send UTF-8 JSON regardless of the process locale.
_stdin_reconfigure = getattr(sys.stdin, "reconfigure", None)
if callable(_stdin_reconfigure):
    try:
        _stdin_reconfigure(encoding="utf-8", errors="replace")
    except (OSError, ValueError):
        pass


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


def _resolve_trellis_root(hook_input: dict[str, Any]) -> Path | None:
    """Locate the project root, trying the payload cwd and then our own.

    Hosts disagree about what `cwd` means. CodeBuddy IDE 4.10.4 sends `"/"` for
    every PreToolUse event, so trusting the payload alone finds no `.trellis`
    and the bridge silently does nothing — the hook is invoked, writes no
    ticket, and `task.py start` degrades. Observed with a wildcard probe:

        {"cwd": "/", "tool_name": "Bash", "tool_input": {"command": "ls …"}}

    The hook's own cwd is reliable where the payload is not: hosts launch it
    from the project root, which is why a relative `command` in settings.json
    resolves at all. Try the payload first (it is right on hosts that set it,
    and survives a host that runs hooks from elsewhere), then fall back.
    """
    candidates: list[Path] = []
    payload_cwd = _string_value(hook_input.get("cwd"))
    if payload_cwd:
        candidates.append(Path(payload_cwd))
    ws_paths = hook_input.get("workspacePaths")
    if isinstance(ws_paths, list) and ws_paths:
        first_ws = _string_value(ws_paths[0])
        if first_ws:
            candidates.append(Path(first_ws))
    try:
        candidates.append(Path(os.getcwd()))
    except OSError:
        pass

    for candidate in candidates:
        root = _find_trellis_root(candidate)
        if root is not None:
            return root
    return None


def _find_trellis_root(start: Path) -> Path | None:
    current = start.resolve()
    while True:
        if (current / DIR_WORKFLOW).is_dir():
            return current
        if current == current.parent:
            return None
        current = current.parent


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
    if isinstance(hook_input, dict) and (
        isinstance(hook_input.get("workspacePaths"), list)
        or isinstance(hook_input.get("artifactDirectoryPath"), str)
        or isinstance(hook_input.get("toolCall"), dict)
    ):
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
    return bool(token) and token[0] in ";|&<>()"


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


def _extract_task_subcommands(command: str) -> list[dict[str, str]]:
    try:
        lexer = shlex.shlex(command, posix=os.name != "nt", punctuation_chars=True)
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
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
                pass


def _has_context_identity(hook_input: dict[str, Any]) -> bool:
    return any(_string_value(hook_input.get(key)) for key in CONTEXT_IDENTITY_KEYS)


def _write_ticket(
    root: Path,
    hook_input: dict[str, Any],
    context_key: str,
    command: str,
    platform_name: str | None,
    subcommands: list[dict[str, str]],
) -> None:
    now = time.time()
    ticket_dir = _runtime_ticket_dir(root)
    ticket_dir.mkdir(parents=True, exist_ok=True)
    _cleanup_expired_tickets(ticket_dir, now)

    digest = hashlib.sha256(
        f"{context_key}\0{command}\0{now}".encode("utf-8"),
    ).hexdigest()[:16]
    ticket_path = ticket_dir / f"{int(now * 1000)}-{digest}.json"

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
        # The resolved project root, not the payload's cwd. The consumer
        # rejects a ticket whose cwd is outside the repo, and CodeBuddy IDE
        # 4.10.4 reports "/" for every PreToolUse event — a ticket carrying
        # that is written correctly and then discarded on arrival. Recording
        # the root we actually resolved keeps the containment check meaningful
        # without trusting a field the host may not populate.
        "cwd": str(root),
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


def _is_antigravity_payload(hook_input: dict[str, Any]) -> bool:
    return (
        isinstance(hook_input.get("workspacePaths"), list)
        or isinstance(hook_input.get("artifactDirectoryPath"), str)
        or isinstance(hook_input.get("toolCall"), dict)
    )


def _is_antigravity_script_path() -> bool:
    return any(part in (".agents", ".agent") for part in Path(sys.argv[0]).parts)


def _mentions_trellis_session_script(command: str) -> bool:
    """Fast-path pre-filter before shlex/root work: True if command mentions a session script."""
    return (
        "task.py" in command
        or "get_context.py" in command
        or "add_session.py" in command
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
    if not _mentions_trellis_session_script(command):
        if response is not None:
            print(json.dumps(response, ensure_ascii=False))
            return 0
        return _exit_noop(is_antigravity)

    subcommands = _extract_task_subcommands(command)
    if not subcommands:
        return _exit_noop(is_antigravity)

    root = _resolve_trellis_root(hook_input)
    if root is None:
        return _exit_noop(is_antigravity)

    if not _has_context_identity(hook_input):
        return _exit_noop(is_antigravity)

    platform_name = _host_platform_name(hook_input)
    resolve_context_key = _load_active_task_resolver(root)
    context_key = resolve_context_key(hook_input, platform=platform_name)
    if not context_key:
        return _exit_noop(is_antigravity)

    try:
        _write_ticket(root, hook_input, context_key, command, platform_name, subcommands)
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
