#!/usr/bin/env python3
"""Shared runtime helpers for Trellis Python hook entrypoints.

Co-located alongside the five platform-independent hook scripts so every
entrypoint shares one implementation for stdio setup, stdin reading, platform
detection, workspace/worktree root discovery, Antigravity global-hook deferral,
active-task resolution, and workflow-selection helpers.

Safety constraints:
- Uses `from __future__ import annotations` for Python 3.9 compatibility.
- Avoids runtime PEP 604 unions (`isinstance(x, A | B)`).
- Never uses untyped broad base-exception catches or empty `except: pass` blocks.
- Never reads legacy sessionless current-task state.
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any, Callable

DIR_WORKFLOW = ".trellis"

TRELLIS_PROJECT_MARKERS = frozenset(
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
TRELLIS_GLOBAL_ONLY_ENTRIES = frozenset({"channels", "spec-inject", ".DS_Store"})

_DEFAULT_CHILD_AGENT_TYPES = frozenset(
    {
        "trellis-implement",
        "trellis-check",
        "trellis-research",
        "worker",
        "swarm_worker",
    }
)


def configure_windows_utf8(
    streams: tuple[str, ...] = ("stdin", "stdout", "stderr"),
) -> None:
    """Force UTF-8 on selected stdio streams on Windows."""
    if not sys.platform.startswith("win"):
        return
    import io as _io

    for stream_name in streams:
        stream = getattr(sys, stream_name, None)
        if stream is None:
            continue
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
            except Exception:
                continue  # Optional Windows stream setup; keep hook non-fatal.
        elif hasattr(stream, "detach"):
            try:
                setattr(
                    sys,
                    stream_name,
                    _io.TextIOWrapper(
                        stream.detach(), encoding="utf-8", errors="replace"
                    ),
                )
            except Exception:
                continue  # Optional Windows stream setup; keep hook non-fatal.


def configure_stdin_utf8() -> None:
    """Best-effort UTF-8 reconfiguration for hook stdin regardless of locale."""
    reconfigure = getattr(sys.stdin, "reconfigure", None)
    if callable(reconfigure):
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except (OSError, ValueError):
            return  # Non-fatal stdio encoding reconfiguration.


def optional_string_value(value: Any) -> str | None:
    """Return a stripped non-empty string, or None."""
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


def string_value(value: Any) -> str:
    """Return a stripped string, or empty string when not a string."""
    if isinstance(value, str):
        return value.strip()
    return ""


def hook_event_name(input_data: dict[str, Any]) -> str:
    """Extract normalized hook event name across vendor payload schemas."""
    for key in ("hook_event_name", "hookEventName", "event"):
        val = input_data.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def has_gemini_config_parts(parts: tuple[str, ...]) -> bool:
    """Return True when path parts contain `.gemini/config`."""
    for idx in range(len(parts) - 1):
        if parts[idx] == ".gemini" and parts[idx + 1] == "config":
            return True
    return False


def is_antigravity_script_path(argv0: str | Path | None = None) -> bool:
    """Return True when the invoked hook script lives under an Antigravity dir."""
    raw = Path(argv0 if argv0 is not None else sys.argv[0])
    candidates = [raw]
    try:
        candidates.append(raw.resolve())
    except OSError:
        candidates = [raw]  # Unresolvable argv0; inspect lexical components only.
    for candidate in candidates:
        parts = candidate.parts
        if ".agents" in parts or ".agent" in parts or has_gemini_config_parts(parts):
            return True
    return False


def is_antigravity_payload(hook_input: dict[str, Any]) -> bool:
    """Return True when hook stdin matches Antigravity's payload shape."""
    return (
        isinstance(hook_input.get("workspacePaths"), list)
        or isinstance(hook_input.get("artifactDirectoryPath"), str)
        or isinstance(hook_input.get("toolCall"), dict)
        or hook_input.get("hookEventName") in ("PreInvocation", "PostInvocation")
    )


def detect_platform(
    input_data: dict[str, Any],
    script_path: str | Path | None = None,
    *,
    check_subagent_start: bool = False,
) -> str | None:
    """Detect the host AI CLI platform from payload, env, or script path."""
    if check_subagent_start and hook_event_name(input_data) == "SubagentStart":
        return "codex"
    if isinstance(input_data.get("cursor_version"), str):
        return "cursor"
    if is_antigravity_payload(input_data):
        return "antigravity"
    # CLAUDE_PROJECT_DIR is a compatibility alias that several hosts set
    # alongside their own variable — CodeBuddy, ZCode and Trae all do. It must
    # therefore be checked LAST, or every one of them is detected as claude and
    # the context key becomes `claude_<their-session-id>`.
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
    resolved_argv0 = script_path if script_path is not None else sys.argv[0]
    if is_antigravity_script_path(resolved_argv0):
        return "antigravity"
    script_parts = set(Path(resolved_argv0).parts)
    if ".claude" in script_parts:
        return "claude"
    if ".cursor" in script_parts:
        return "cursor"
    if ".codex" in script_parts:
        return "codex"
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
    if ".trae" in script_parts:
        return "trae"
    if ".zcode" in script_parts:
        return "zcode"
    return None


def load_hook_input(timeout: float = 0.2) -> dict[str, Any]:
    """Read hook JSON without trusting host runners to close stdin.

    Kiro IDE `runCommand` and similar hook runners can leave stdin open while
    sending no payload. On POSIX we probe readability with `select` first (zero
    thread/queue overhead on the fast path), falling back to a short
    daemon-thread read on Windows or non-selectable streams.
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
                ready, _, _ = select.select([fd], [], [], timeout)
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
            raw = result_queue.get(timeout=timeout)
        except queue.Empty:
            return {}

    if isinstance(raw, Exception):
        return {}
    try:
        data = json.loads(raw) if raw.strip() else {}
    except (json.JSONDecodeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def is_usable_trellis_dir(cur: Path) -> bool:
    """Return True when `cur/.trellis` represents a project workflow store."""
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
        return bool(entries & TRELLIS_PROJECT_MARKERS)
    if (cur / ".git").is_file():
        non_ds = entries - {".DS_Store"}
        return bool(non_ds) and not non_ds.issubset(TRELLIS_GLOBAL_ONLY_ENTRIES)
    if entries and entries.issubset(TRELLIS_GLOBAL_ONLY_ENTRIES):
        return not bool(entries - {".DS_Store"})
    return True


def probe_linked_main_worktree(cur: Path) -> Path | None:
    """Return the main repository root when `cur` is a linked Git worktree."""
    import subprocess
    import threading

    results: list[subprocess.CompletedProcess[str] | None] = [None, None]
    failed: list[bool] = [False]

    def _run_one(slot: int, args: list[str]) -> None:
        try:
            results[slot] = subprocess.run(
                args,
                cwd=str(cur),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=2,
            )
        except (OSError, subprocess.TimeoutExpired):
            failed[0] = True

    worker = threading.Thread(
        target=_run_one,
        args=(
            1,
            [
                "git",
                "-c",
                "i18n.logOutputEncoding=UTF-8",
                "rev-parse",
                "--show-toplevel",
            ],
        ),
        daemon=True,
    )
    worker.start()
    _run_one(
        0,
        [
            "git",
            "-c",
            "i18n.logOutputEncoding=UTF-8",
            "worktree",
            "list",
            "--porcelain",
        ],
    )
    worker.join(timeout=2.5)
    res_list, res_top = results[0], results[1]
    if failed[0] or res_list is None or res_top is None:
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


def decode_file_uri_or_local_path(raw: str, base_dir: Path) -> Path | None:
    """Decode a `file://` URI or local path string relative to `base_dir`."""
    val = raw.strip()
    if not val:
        return None
    if val.startswith("file://"):
        import re
        from urllib.parse import unquote, urlparse

        parsed = urlparse(val)
        decoded = unquote(parsed.path or "")
        if sys.platform.startswith("win") and re.match(r"^/[A-Za-z]:/", decoded):
            decoded = decoded[1:]
        return Path(decoded) if decoded else None
    if "://" in val:
        return None
    if "@" in val and ":" in val:
        import re

        if re.match(r"^[^/\\]+@[^/\\]+:", val):
            return None
    p = Path(val)
    return p if p.is_absolute() else (base_dir / p)


def probe_local_clone_origin(cur: Path) -> Path | None:
    """Probe Git alternates and local origin URLs for a parent Trellis root."""
    git_dir = cur / ".git"
    if not git_dir.is_dir():
        return None
    origin_candidates: list[Path] = []
    alt_file = git_dir / "objects" / "info" / "alternates"
    if alt_file.is_file():
        try:
            for raw_line in alt_file.read_text(
                encoding="utf-8", errors="replace"
            ).splitlines():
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
            origin_candidates = []  # Optional alternates probe; continue to config.

    cfg_file = git_dir / "config"
    if cfg_file.is_file():
        try:
            in_origin = False
            for raw_line in cfg_file.read_text(
                encoding="utf-8", errors="replace"
            ).splitlines():
                stripped = raw_line.strip()
                if stripped.startswith("[") and stripped.endswith("]"):
                    in_origin = stripped.lower() == '[remote "origin"]'
                    continue
                if in_origin and "=" in stripped:
                    k, v = stripped.split("=", 1)
                    if k.strip().lower() == "url":
                        raw_url = v.strip().strip("\"'")
                        local_p = decode_file_uri_or_local_path(raw_url, cur)
                        if local_p is not None:
                            if local_p.name == ".git":
                                local_p = local_p.parent
                            origin_candidates.append(local_p)
        except OSError:
            return None  # Optional git config probe; fail open if unreadable.

    for cand in origin_candidates:
        try:
            if not cand.is_dir():
                continue
        except OSError:
            continue
        walked = walk_trellis_roots(cand, allow_clone_probe=False)
        if walked is not None:
            return walked[1]
    return None


def walk_trellis_roots(
    start: Path,
    *,
    allow_clone_probe: bool = True,
) -> tuple[Path, Path, bool] | None:
    """Walk upward from `start` returning `(code_root, trellis_root, has_local_trellis)`."""
    try:
        cur = start.resolve()
    except OSError:
        return None
    while True:
        if is_usable_trellis_dir(cur):
            return (cur, cur, True)
        if (cur / ".git").is_file():
            main_root = probe_linked_main_worktree(cur)
            if main_root is not None and (main_root / DIR_WORKFLOW).is_dir():
                return (cur, main_root, False)
        if allow_clone_probe and (cur / ".git").is_dir():
            origin_trellis = probe_local_clone_origin(cur)
            if origin_trellis is not None:
                return (cur, origin_trellis, False)
        if cur == cur.parent:
            return None
        cur = cur.parent


def find_trellis_root(start: Path) -> Path | None:
    """Return the resolved Trellis root enclosing `start`, or None."""
    found = walk_trellis_roots(start)
    return found[1] if found is not None else None


def normalize_code_root(start: Path) -> Path:
    """Walk upward to the nearest usable `.trellis` or `.git` boundary."""
    try:
        cur = start.resolve()
    except OSError:
        return start
    base = cur
    while True:
        if is_usable_trellis_dir(cur) or (cur / ".git").exists():
            return cur
        if cur == cur.parent:
            return base
        cur = cur.parent


def installed_hook_repo_candidate(argv0: str | Path | None = None) -> Path | None:
    """Infer repository root from an installed `<repo>/.<plat>/hooks/<hook>.py` path."""
    raw = Path(argv0 if argv0 is not None else sys.argv[0])
    paths: list[Path] = [Path(os.path.abspath(str(raw)))]
    try:
        resolved = raw.resolve()
        if resolved not in paths:
            paths.append(resolved)
    except OSError:
        paths = paths[:1]  # Ignore unresolvable argv0; lexical path still checked.
    for candidate in paths:
        parents = candidate.parents
        if len(parents) >= 3 and parents[0].name == "hooks":
            plat_dir = parents[1].name
            if (
                plat_dir == "copilot"
                and len(parents) >= 4
                and parents[2].name == ".github"
            ):
                return parents[3]
            if plat_dir.startswith(".") and plat_dir not in (".", ".."):
                return parents[2]
    return None


def extract_agy_brain_workspace_candidates(hook_input: dict[str, Any]) -> list[Path]:
    """Recover ancestor workspace paths from Antigravity brain subagent metadata."""
    if not is_antigravity_payload(hook_input):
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
    cur_id = (
        conv_id.strip()
        if isinstance(conv_id, str) and conv_id.strip()
        else conv_brain_dir.name
    )
    visited: set[str] = {cur_id}
    ancestors: list[str] = []
    cur_dir = conv_brain_dir
    for _ in range(8):
        parent_id: str | None = None
        for rel_dir in (
            ".system_generated/messages/undelivered",
            ".system_generated/messages",
        ):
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
                if (
                    not isinstance(sender, str)
                    or not sender.strip()
                    or "/" in sender
                    or sender == "system"
                ):
                    continue
                sender = sender.strip()
                if (
                    brain_root
                    / sender
                    / ".system_generated"
                    / "subagents"
                    / f"{cur_id}.json"
                ).is_file():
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
                decoded = decode_file_uri_or_local_path(u, brain_root)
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
                        resolved = resolved  # Outside ephemeral worktrees root; keep.
                if resolved not in out:
                    out.append(resolved)
    return out


def collect_input_path_candidates(input_data: dict[str, Any]) -> list[Path]:
    """Collect candidate workspace paths from hook stdin `cwd`, `workspacePaths`, and process cwd."""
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
        return candidates  # Process cwd unavailable; continue with remaining candidates.
    return candidates


def bootstrap_trellis_roots(
    candidates: list[Path],
    hook_input: dict[str, Any],
    script_path: str | Path | None = None,
    *,
    extra_candidates: list[Path] | None = None,
) -> tuple[Path, Path, bool] | None:
    """Resolve `(code_root, trellis_root, has_local_trellis)` with AGY/hook fallbacks."""
    for cand in candidates:
        found = walk_trellis_roots(cand)
        if found is not None:
            return found

    fallback_code_root = (
        normalize_code_root(candidates[0]) if candidates else Path.cwd().resolve()
    )
    extra: list[Path] = list(extra_candidates or [])
    extra.extend(extract_agy_brain_workspace_candidates(hook_input))
    hook_repo = installed_hook_repo_candidate(script_path)
    if hook_repo is not None:
        extra.append(hook_repo)
    for tcand in extra:
        found = walk_trellis_roots(tcand)
        if found is not None:
            return (
                fallback_code_root,
                found[1],
                is_usable_trellis_dir(fallback_code_root),
            )
    return None


def ensure_scripts_on_path(
    trellis_root: Path | None,
    script_path: str | Path | None = None,
) -> bool:
    """Ensure `<trellis_root>/.trellis/scripts` (and template sibling fallback) is importable."""
    added = False
    if trellis_root is not None:
        scripts_dir = trellis_root / DIR_WORKFLOW / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
            added = True
    anchor = Path(script_path) if script_path is not None else Path(__file__)
    try:
        template_scripts = anchor.resolve().parents[1] / "trellis" / "scripts"
        if (
            (template_scripts / "common").is_dir()
            and str(template_scripts) not in sys.path
        ):
            sys.path.append(str(template_scripts))
            added = True
    except OSError:
        return added  # Ignore template sibling fallback errors.
    return added


def should_defer_global_antigravity_hook_fallback(
    argv0: str | Path,
    code_root: Path | None,
    hook_name: str,
) -> bool:
    """Fallback check deferring global `~/.gemini/config/hooks/*` when workspace hook is enabled."""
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
        candidates = [expanded]  # Ignore unresolvable argv0; lexical check still runs.
    if not any(has_gemini_config_parts(c.parts) for c in candidates):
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


def should_defer_global_hook(
    trellis_root: Path | None,
    code_root: Path | None,
    hook_name: str,
    script_path: str | Path | None = None,
) -> bool:
    """Return True when a global Antigravity hook should defer to the workspace hook."""
    argv0 = script_path if script_path is not None else sys.argv[0]
    if code_root is None or not argv0:
        return False
    raw_argv = Path(os.path.expanduser(str(argv0)))
    argv_candidates = [raw_argv]
    try:
        resolved_argv = raw_argv.resolve()
        if resolved_argv != raw_argv:
            argv_candidates.append(resolved_argv)
    except OSError:
        argv_candidates = [raw_argv]  # Unresolvable argv0; lexical check still runs.
    if not any(has_gemini_config_parts(c.parts) for c in argv_candidates):
        return False
    ensure_scripts_on_path(trellis_root, argv0)
    try:
        from common.antigravity import should_defer_global_antigravity_hook  # type: ignore[import-not-found]

        return bool(
            should_defer_global_antigravity_hook(argv0, code_root, hook_name)
        )
    except Exception:
        return should_defer_global_antigravity_hook_fallback(
            argv0, code_root, hook_name
        )


def is_antigravity_child_session(
    trellis_root: Path | None,
    hook_input: dict[str, Any],
    *,
    fallback_check: Callable[[dict[str, Any]], bool] | None = None,
) -> bool:
    """Return True when an Antigravity payload belongs to a child/subagent session."""
    ensure_scripts_on_path(trellis_root)
    try:
        from common.antigravity import detect_antigravity_child  # type: ignore[import-not-found]

        return detect_antigravity_child(hook_input) is not None
    except Exception:
        if fallback_check is not None:
            return fallback_check(hook_input)
        for key in ("agent_type", "subagent_type", "agent"):
            val = hook_input.get(key)
            if (
                isinstance(val, str)
                and val.strip().lower() in _DEFAULT_CHILD_AGENT_TYPES
            ):
                return True
        return False


def resolve_active_task(
    repo_root: Path,
    input_data: dict[str, Any],
    script_path: str | Path | None = None,
    *,
    fail_open: bool = False,
    warn_prefix: str | None = None,
) -> Any:
    """Resolve the active task via `common.active_task.resolve_active_task`."""
    scripts_dir = repo_root / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    if fail_open:
        try:
            from common.active_task import resolve_active_task as _resolve  # type: ignore[import-not-found]
        except ImportError as exc:
            from types import SimpleNamespace

            if warn_prefix and exc.name not in ("common", "common.active_task"):
                print(
                    f"[{warn_prefix}] Warning: failed to import common.active_task ({exc}).",
                    file=sys.stderr,
                )
            return SimpleNamespace(
                task_path=None,
                source_type="none",
                context_key=None,
                stale=False,
                source="none",
            )
        return _resolve(
            repo_root,
            input_data,
            platform=detect_platform(input_data, script_path),
        )
    from common.active_task import resolve_active_task as _resolve  # type: ignore[import-not-found]

    return _resolve(
        repo_root,
        input_data,
        platform=detect_platform(input_data, script_path),
    )


def resolve_workflow_md(
    root: Path,
    input_data: dict[str, Any],
    script_path: str | Path | None = None,
) -> Path:
    """Resolve the active task's workflow file, falling back to `.trellis/workflow.md`."""
    try:
        scripts_dir = root / DIR_WORKFLOW / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        from common.workflow_selection import resolve_workflow_md as _resolve  # type: ignore[import-not-found]

        return _resolve(
            root, input_data, platform=detect_platform(input_data, script_path)
        )
    except Exception:
        return root / DIR_WORKFLOW / "workflow.md"


def workflow_id_from_rel(workflow_rel: str) -> str | None:
    """Extract workflow id from `.trellis/workflows/<id>.md`, or None."""
    prefix = ".trellis/workflows/"
    if workflow_rel.startswith(prefix) and workflow_rel.endswith(".md"):
        candidate = workflow_rel[len(prefix) : -len(".md")]
        if candidate and "/" not in candidate:
            return candidate
    return None


def get_workflow_selection_warning(
    repo_root: Path,
    task_dir: Path | None,
) -> str | None:
    """Return any workflow-selection warning string for `task_dir`, or None."""
    scripts_dir = repo_root / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_selection import get_workflow_selection_warning as _warn  # type: ignore[import-not-found]

        warning = _warn(repo_root, task_dir)
        return warning if isinstance(warning, str) and warning.strip() else None
    except Exception:
        return None


def get_workflow_health_error(
    repo_root: Path,
    workflow_path: Path,
) -> str | None:
    """Return a concise workflow-health error summary, or None when healthy."""
    scripts_dir = repo_root / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_check import get_cached_workflow_health  # type: ignore[import-not-found]

        health = get_cached_workflow_health(repo_root, workflow_path)
        if not isinstance(health, dict) or health.get("ok", True):
            return None
        errors = health.get("errors")
        if not isinstance(errors, list) or not errors:
            return None
        parts: list[str] = []
        for err in errors[:3]:
            if isinstance(err, dict):
                code = str(err.get("code") or "ERR")
                msg = str(err.get("message") or "").strip()
                parts.append(f"{code}: {msg}" if msg else code)
        extra = f" (+{len(errors) - 3} more)" if len(errors) > 3 else ""
        return "; ".join(parts) + extra if parts else None
    except Exception:
        return None
