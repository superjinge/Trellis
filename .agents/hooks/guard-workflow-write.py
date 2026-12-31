#!/usr/bin/env python3
"""PreToolUse write guardrail for Trellis workflow files and default selectors.

Intercepts file-write/edit tool calls on Claude Code (`Write|Edit|MultiEdit`)
and Antigravity (`write_file|edit_file`) before changes hit disk:

1. Non-target paths exit immediately (<5ms) with a host-appropriate no-op:
   - Claude Code: zero stdout, exit 0
   - Antigravity: `{"decision": "ask"}` (Antigravity 1.4.1+/2.0 treats `{}` as
     fail-closed deny; `"ask"` defers to the host's normal policy).
2. `.trellis/workflow.md`:
   - If prospective content fails workflow contract validation, emits `deny`.
   - If tracked in `.trellis/.template-hashes.json`, emits `ask` (mapped to
     `force_ask` on Antigravity) guiding the user/agent to create a variant
     under `.trellis/workflows/<id>.md`.
3. `.trellis/config.yaml` (`default_workflow`) & `.trellis/.developer` (`workflow=`):
   - Unrelated edits pass through silently.
   - Changing the default workflow id validates that the id matches
     `[A-Za-z0-9_-]+`, `.trellis/workflows/<id>.md` exists, and passes
     `common.workflow_check` (otherwise `deny`); even when valid, emits `ask`
     (`force_ask` on Antigravity) so the user explicitly confirms switching.
4. `.trellis/workflows/*`:
   - Enforces filename `^[A-Za-z0-9_-]+\\.md$` directly under `.trellis/workflows/`
     (blocks `*.custom.md`, nested paths, and symlinks escaping the library).
   - Validates prospective content via `common.workflow_check.check_workflow_content`.
     Any `error` emits `deny` with actionable diagnostics.
"""
from __future__ import annotations

import json
import os
import queue
import re
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

# Force UTF-8 on stdin/stdout/stderr on Windows.
if sys.platform.startswith("win"):
    import io as _io

    for _stream_name in ("stdin", "stdout", "stderr"):
        _stream = getattr(sys, _stream_name, None)
        if _stream is None:
            continue
        if hasattr(_stream, "reconfigure"):
            try:
                _stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
            except Exception:
                pass  # Optional Windows stream setup; keep hook non-fatal.
        elif hasattr(_stream, "detach"):
            try:
                setattr(
                    sys,
                    _stream_name,
                    _io.TextIOWrapper(_stream.detach(), encoding="utf-8", errors="replace"),
                )
            except Exception:
                pass  # Optional Windows stream setup; keep hook non-fatal.


DIR_WORKFLOW = ".trellis"
WORKFLOW_ID_RE = re.compile(r"^[A-Za-z0-9_-]+$")
WORKFLOW_FILENAME_RE = re.compile(r"^[A-Za-z0-9_-]+\.md$")
DEFAULT_WORKFLOW_LINE_RE = re.compile(r"^default_workflow\s*:\s*(.*)$", re.MULTILINE)
DEVELOPER_WORKFLOW_LINE_RE = re.compile(r"^workflow\s*=\s*(.*)$", re.MULTILINE)


def _string_value(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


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


def _emit_noop(is_antigravity: bool) -> int:
    if is_antigravity:
        print('{"decision": "ask"}')
    return 0


def _emit_decision(is_antigravity: bool, decision: str, reason: str) -> int:
    if is_antigravity:
        # Antigravity PreToolUse treats "ask" as deferring to cached Always Allow;
        # "force_ask" bypasses cached approvals so confirmation prompts actually fire.
        agy_decision = "force_ask" if decision == "ask" else decision
        print(
            json.dumps(
                {"decision": agy_decision, "reason": reason},
                ensure_ascii=False,
            )
        )
    else:
        print(
            json.dumps(
                {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": decision,
                        "permissionDecisionReason": reason,
                    }
                },
                ensure_ascii=False,
            )
        )
    return 0


def _load_hook_input() -> dict[str, Any]:
    result_queue: "queue.Queue[str | Exception]" = queue.Queue(maxsize=1)

    def _read() -> None:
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


def _extract_tool_call(
    hook_input: dict[str, Any],
) -> tuple[str, dict[str, Any]]:
    tool_call = hook_input.get("toolCall")
    if isinstance(tool_call, dict):
        name = _string_value(tool_call.get("name")) or ""
        args = tool_call.get("args")
        return name, args if isinstance(args, dict) else {}

    name = _string_value(hook_input.get("tool_name") or hook_input.get("toolName")) or ""
    for key in ("tool_input", "toolInput"):
        args = hook_input.get(key)
        if isinstance(args, dict):
            return name, args
    return name, {}


def _extract_target_path(args: dict[str, Any]) -> str | None:
    for key in ("Path", "file_path", "filePath", "path", "TargetFile", "target_file"):
        val = _string_value(args.get(key))
        if val:
            return val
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


def _find_trellis_root(start: Path) -> Path | None:
    found = _walk_trellis_roots(start)
    return found[1] if found is not None else None


def _anchor_target_path(raw_target: str, hook_input: dict[str, Any]) -> Path:
    tpath = Path(raw_target)
    if tpath.is_absolute():
        return tpath
    payload_cwd = _string_value(hook_input.get("cwd"))
    if payload_cwd and payload_cwd != "/":
        base = Path(payload_cwd)
    else:
        try:
            base = Path(os.getcwd())
        except OSError:
            return tpath
    return Path(os.path.normpath(str(base / tpath)))


def _trusted_workspace_roots(hook_input: dict[str, Any]) -> list[Path]:
    out: list[Path] = []
    payload_cwd = _string_value(hook_input.get("cwd"))
    if payload_cwd and payload_cwd != "/":
        out.append(Path(payload_cwd))
    ws_paths = hook_input.get("workspacePaths")
    if isinstance(ws_paths, list):
        for ws in ws_paths:
            ws_val = _string_value(ws)
            if ws_val and ws_val != "/":
                out.append(Path(ws_val))
    return out


def _is_trusted_scripts_root(resolved_root: Path, hook_input: dict[str, Any]) -> bool:
    """Only execute `resolved_root/.trellis/scripts/common/workflow_check.py` when
    the repo belongs to the active session's cwd/workspacePaths (or when the
    payload carries neither, e.g. standalone unit tests)."""
    trusted = _trusted_workspace_roots(hook_input)
    if not trusted:
        return True
    try:
        target_real = resolved_root.resolve()
    except OSError:
        return False
    for cand in trusted:
        walked = _walk_trellis_roots(cand)
        if walked is None:
            continue
        try:
            if walked[1].resolve() == target_real:
                return True
        except OSError:
            continue
    return False


def _resolve_repo_roots(
    hook_input: dict[str, Any],
    target_path: str,
) -> tuple[Path, Path] | None:
    anchored = _anchor_target_path(target_path, hook_input)
    trusted = _trusted_workspace_roots(hook_input)
    # 1. Prefer the trusted workspace/cwd entry that actually contains `anchored`
    #    (longest prefix wins) so multi-workspace writes hit the exact target repo.
    matched_ws: list[tuple[int, Path]] = []
    for ws in trusted:
        try:
            anchored_real = anchored.resolve()
            ws_real = ws.resolve()
            if _is_within(anchored_real, ws_real) or _is_within(anchored, ws):
                matched_ws.append((len(str(ws_real)), ws))
        except OSError:
            continue
    for _, ws in sorted(matched_ws, key=lambda pair: pair[0], reverse=True):
        found = _walk_trellis_roots(ws)
        if found is not None:
            return (found[0], found[1])

    candidates: list[Path] = [anchored.parent]
    candidates.extend(trusted)
    try:
        candidates.append(Path(os.getcwd()))
    except OSError:
        pass  # Fallback cwd unavailable; continue with remaining candidates.

    for candidate in candidates:
        found = _walk_trellis_roots(candidate)
        if found is not None:
            return (found[0], found[1])
    return None


def _resolve_repo_root(hook_input: dict[str, Any], target_path: str) -> Path | None:
    roots = _resolve_repo_roots(hook_input, target_path)
    return roots[1] if roots is not None else None


def _is_within(child: Path, parent: Path) -> bool:
    try:
        child.relative_to(parent)
        return True
    except ValueError:
        return False


def _has_symlink_inside_trellis(repo_root: Path, rel_posix: str) -> bool:
    """Return True if any path component strictly below `.trellis` is a symlink."""
    parts = [p for p in rel_posix.split("/") if p]
    if not parts or parts[0] != DIR_WORKFLOW:
        return False
    cur = repo_root / DIR_WORKFLOW
    for part in parts[1:]:
        cur = cur / part
        try:
            if cur.is_symlink():
                return True
        except OSError:
            return True
    return False


def _resolve_target(
    repo_root: Path,
    raw_target: str,
    hook_input: dict[str, Any],
) -> tuple[Path, str | None, str | None]:
    """Resolve target path logically first to prevent symlink bypasses.

    Returns ``(target_file, rel_posix, symlink_deny_reason)``.
    """
    p = Path(raw_target)
    if not p.is_absolute():
        base_str = _string_value(hook_input.get("cwd"))
        if base_str and base_str != "/":
            base = Path(base_str)
        else:
            try:
                base = Path(os.getcwd())
            except OSError:
                base = repo_root
        p = base / p

    logical_path = Path(os.path.normpath(str(p)))
    resolved_root = repo_root.resolve()
    rel_posix: str | None = None
    logical_target: Path = logical_path

    # 1. Logical path matching against repo_root (handles macOS /var vs /private/var
    #    without dereferencing symlinks inside `.trellis/`).
    for base_candidate in (repo_root, resolved_root):
        try:
            rel_posix = logical_path.relative_to(base_candidate).as_posix()
            logical_target = repo_root / rel_posix
            break
        except ValueError:
            continue

    if rel_posix is None:
        norm_str = str(logical_path).replace("\\", "/")
        marker = f"/{DIR_WORKFLOW}/"
        idx = norm_str.rfind(marker)
        if idx != -1:
            prefix = Path(norm_str[:idx] or "/")
            suffix = norm_str[idx + 1 :]
            try:
                if prefix.resolve() == resolved_root:
                    rel_posix = suffix
                    logical_target = repo_root / suffix
            except OSError:
                pass  # Prefix unresolvable; fall through to resolved containment check.
        elif norm_str.endswith(f"/{DIR_WORKFLOW}"):
            prefix = Path(norm_str[: -len(f"/{DIR_WORKFLOW}")] or "/")
            try:
                if prefix.resolve() == resolved_root:
                    rel_posix = DIR_WORKFLOW
                    logical_target = repo_root / DIR_WORKFLOW
            except OSError:
                pass  # Prefix unresolvable; fall through to resolved containment check.

    # 2. Fallback: resolved path containment (handles direct writes into a
    #    symlinked `.trellis` external store, #567).
    if rel_posix is None:
        try:
            resolved_target = logical_path.resolve()
            if _is_within(resolved_target, resolved_root):
                rel_posix = resolved_target.relative_to(resolved_root).as_posix()
                logical_target = resolved_target
            else:
                workflow_real = (repo_root / DIR_WORKFLOW).resolve()
                if _is_within(resolved_target, workflow_real):
                    rel_in_wf = resolved_target.relative_to(workflow_real).as_posix()
                    rel_posix = f"{DIR_WORKFLOW}/{rel_in_wf}"
                    logical_target = resolved_target
        except OSError:
            return logical_path, None, None

    if rel_posix is None:
        return logical_path, None, None

    # 3. Symlink containment check for protected `.trellis/` targets.
    is_protected_file = rel_posix in (
        f"{DIR_WORKFLOW}/workflow.md",
        f"{DIR_WORKFLOW}/config.yaml",
        f"{DIR_WORKFLOW}/.developer",
        f"{DIR_WORKFLOW}/.template-hashes.json",
    )
    is_workflow_lib = rel_posix.startswith(f"{DIR_WORKFLOW}/workflows/")
    if (is_protected_file or is_workflow_lib) and _has_symlink_inside_trellis(
        repo_root, rel_posix
    ):
        try:
            resolved_target = logical_target.resolve()
            trellis_real = (repo_root / DIR_WORKFLOW).resolve()
        except OSError:
            return (
                logical_target,
                rel_posix,
                f"Blocked write to unresolvable symlink '{rel_posix}'.",
            )

        if is_workflow_lib:
            workflows_dir = repo_root / DIR_WORKFLOW / "workflows"
            try:
                workflows_real = workflows_dir.resolve()
            except OSError:
                return (
                    logical_target,
                    rel_posix,
                    f"Blocked write to symlinked workflow target '{rel_posix}'.",
                )
            if not _is_within(workflows_real, trellis_real) or not _is_within(
                resolved_target, workflows_real
            ):
                return (
                    logical_target,
                    rel_posix,
                    f"Blocked write to symlinked workflow target '{rel_posix}': "
                    "symlink resolves outside .trellis/workflows/.",
                )
        else:
            if not _is_within(resolved_target, trellis_real):
                return (
                    logical_target,
                    rel_posix,
                    f"Blocked write to symlinked Trellis target '{rel_posix}': "
                    "symlink resolves outside .trellis/.",
                )

    return logical_target, rel_posix, None


def _apply_edit_op(text: str, old: str, new: str, replace_all: bool) -> str:
    if not old:
        return text
    if replace_all:
        return text.replace(old, new)
    return text.replace(old, new, 1)


def _compute_prospective_content(
    tool_name: str,
    args: dict[str, Any],
    target_file: Path,
) -> str | None:
    """Reconstruct the post-write/post-edit file content from tool arguments."""
    existing = ""
    if target_file.is_file():
        try:
            existing = target_file.read_text(encoding="utf-8")
        except OSError:
            existing = ""

    lower_tool = tool_name.lower()

    # Full-file write (`Write` in Claude Code, `write_file` in Antigravity)
    if lower_tool in ("write", "write_file"):
        content = args.get("content")
        if content is None:
            content = args.get("Content")
        if isinstance(content, str):
            if args.get("Append") is True or args.get("append") is True:
                return existing + content
            return content
        return None

    # Single or multi edit (`Edit`, `MultiEdit`, `edit_file`)
    edits = args.get("Edits") or args.get("edits")
    if isinstance(edits, list) and edits:
        updated = existing
        for item in edits:
            if not isinstance(item, dict):
                continue
            old = item.get("Target") if "Target" in item else item.get("old_string")
            new = item.get("Replacement") if "Replacement" in item else item.get("new_string")
            # Antigravity edit_file replaces all occurrences by default; Claude Edit defaults to 1.
            default_all = lower_tool == "edit_file"
            replace_all = bool(item.get("replace_all", default_all))
            if isinstance(old, str) and isinstance(new, str):
                updated = _apply_edit_op(updated, old, new, replace_all)
        return updated

    old = args.get("Target") if "Target" in args else args.get("old_string")
    new = args.get("Replacement") if "Replacement" in args else args.get("new_string")
    if isinstance(old, str) and isinstance(new, str):
        default_all = lower_tool == "edit_file"
        replace_all = bool(args.get("replace_all", default_all))
        return _apply_edit_op(existing, old, new, replace_all)

    return None


def _is_workflow_md_hash_tracked(repo_root: Path) -> bool:
    hash_file = repo_root / DIR_WORKFLOW / ".template-hashes.json"
    if not hash_file.is_file():
        return False
    try:
        data = json.loads(hash_file.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return False
    if not isinstance(data, dict):
        return False
    if isinstance(data.get("hashes"), dict):
        files_map = data["hashes"]
    elif isinstance(data.get("files"), dict):
        files_map = data["files"]
    else:
        files_map = data
    if not isinstance(files_map, dict):
        return False
    return ".trellis/workflow.md" in files_map


def _strip_inline_yaml_comment(value: str) -> str:
    """Strip ` # ...` inline comments while preserving `#` inside quotes."""
    in_quote: str | None = None
    for idx, ch in enumerate(value):
        if in_quote:
            if ch == in_quote:
                in_quote = None
            continue
        if ch in ('"', "'"):
            in_quote = ch
            continue
        if ch == "#" and (idx == 0 or value[idx - 1].isspace()):
            return value[:idx]
    return value


def _unquote_yaml(value: str) -> str:
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"):
        return value[1:-1]
    return value


def _extract_default_workflow_from_yaml(text: str) -> tuple[bool, str]:
    """Return (present, raw_value) for the LAST top-level `default_workflow:` in config.yaml."""
    matches = list(DEFAULT_WORKFLOW_LINE_RE.finditer(text))
    if not matches:
        return False, ""
    raw_val = _unquote_yaml(_strip_inline_yaml_comment(matches[-1].group(1)).strip()).strip()
    return True, raw_val


def _extract_developer_workflow(text: str) -> tuple[bool, str]:
    """Return (present, raw_value) for the LAST `workflow=` in .developer."""
    matches = list(DEVELOPER_WORKFLOW_LINE_RE.finditer(text))
    if not matches:
        return False, ""
    return True, matches[-1].group(1).strip()


def _check_workflow(
    repo_root: Path,
    content: str,
    *,
    filename: str | None = None,
    hook_input: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Validate workflow content via ``common.workflow_check.check_workflow_content``.

    Returns ``None`` (fail-open with stderr warning) if ``common.workflow_check``
    is unavailable in this workspace or if ``repo_root`` lies outside the active
    session's trusted workspaces.
    """
    if hook_input is not None and not _is_trusted_scripts_root(repo_root, hook_input):
        return None
    scripts_dir = repo_root / DIR_WORKFLOW / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_check import check_workflow_content  # type: ignore[import-not-found]

        result = check_workflow_content(
            content,
            filename=filename,
            repo_root=repo_root,
        )
        return result if isinstance(result, dict) else None
    except ImportError as exc:
        print(
            f"[guard-workflow-write] Warning: common.workflow_check unavailable ({exc}); skipping content check.",
            file=sys.stderr,
        )
        return None
    except Exception as exc:
        print(
            f"[guard-workflow-write] Warning: workflow_check failed ({exc}); skipping content check.",
            file=sys.stderr,
        )
        return None


def _format_errors(result: dict[str, Any], max_items: int = 6) -> str:
    errors = result.get("errors")
    if not isinstance(errors, list) or not errors:
        return "workflow contract validation failed"
    valid_errors = [err for err in errors if isinstance(err, dict)]
    if not valid_errors:
        return "workflow contract validation failed"

    # Round-robin across distinct error codes so one noisy code (e.g., 6 W03
    # missing-state errors) never hides other distinct contract codes (W04/W05/W06).
    by_code: dict[str, list[dict[str, Any]]] = {}
    for err in valid_errors:
        code = str(err.get("code") or "ERR")
        by_code.setdefault(code, []).append(err)

    selected: list[dict[str, Any]] = []
    buckets = list(by_code.values())
    idx = 0
    while len(selected) < max_items:
        added_any = False
        for bucket in buckets:
            if idx < len(bucket):
                selected.append(bucket[idx])
                added_any = True
                if len(selected) >= max_items:
                    break
        if not added_any:
            break
        idx += 1

    formatted: list[str] = []
    for err in selected:
        code = str(err.get("code") or "ERR")
        msg = str(err.get("message") or "").strip()
        line = err.get("line")
        loc = f" (line {line})" if isinstance(line, int) else ""
        formatted.append(f"[{code}]{loc} {msg}")
    remaining = len(valid_errors) - len(selected)
    if remaining > 0:
        formatted.append(f"... (+{remaining} more)")
    return "; ".join(formatted)


def _guard_default_workflow_switch(
    repo_root: Path,
    source_label: str,
    old_present: bool,
    old_val: str,
    new_present: bool,
    new_val: str,
    *,
    hook_input: dict[str, Any] | None = None,
) -> tuple[str, str] | None:
    """Validate changes to default_workflow / workflow=. Returns (decision, reason) or None."""
    if old_present == new_present and old_val == new_val:
        return None  # Unrelated edit — allow silently.

    if not new_present or not new_val:
        return (
            "ask",
            f"Removing workflow default in {source_label} (was '{old_val}') reverts to the next fallback layer. "
            "Confirm to apply.",
        )

    if not WORKFLOW_ID_RE.match(new_val):
        return (
            "deny",
            f"Invalid workflow id '{new_val}' in {source_label}: must match [A-Za-z0-9_-]+.",
        )

    variant_path = repo_root / DIR_WORKFLOW / "workflows" / f"{new_val}.md"
    if not variant_path.is_file():
        return (
            "deny",
            f"Cannot set {source_label} to '{new_val}': .trellis/workflows/{new_val}.md does not exist.",
        )

    try:
        variant_content = variant_path.read_text(encoding="utf-8")
    except OSError as exc:
        return (
            "deny",
            f"Cannot read .trellis/workflows/{new_val}.md before switching default: {exc}",
        )

    check_res = _check_workflow(
        repo_root,
        variant_content,
        filename=f".trellis/workflows/{new_val}.md",
        hook_input=hook_input,
    )
    if check_res is not None and not check_res.get("ok", False):
        return (
            "deny",
            f"Cannot switch {source_label} to '{new_val}' because .trellis/workflows/{new_val}.md "
            f"failed workflow validation: {_format_errors(check_res)}. "
            f"Fix it and verify with `python3 ./.trellis/scripts/task.py workflow-check {new_val}`.",
        )

    return (
        "ask",
        f"Switching {source_label} to '{new_val}' changes the default workflow for unpinned tasks/sessions. "
        "Confirm to apply.",
    )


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


def _is_antigravity_child_session(
    trellis_root: Path | None,
    hook_input: dict[str, Any],
) -> bool:
    _ensure_scripts_on_path(trellis_root)
    try:
        from common.antigravity import detect_antigravity_child  # type: ignore[import-not-found]

        return detect_antigravity_child(hook_input) is not None
    except Exception:
        for key in ("agent_type", "subagent_type", "agent"):
            val = hook_input.get(key)
            if isinstance(val, str) and val.strip().lower() in {
                "trellis-implement",
                "trellis-check",
                "trellis-research",
                "worker",
                "swarm_worker",
            }:
                return True
        return False


def evaluate_guard(
    hook_input: dict[str, Any],
    repo_root: Path | None = None,
    *,
    code_root: Path | None = None,
    check_global_defer: bool = False,
) -> tuple[str, str] | None:
    """Pure guardrail evaluator. Returns ``(decision, reason)`` or ``None`` for noop."""
    tool_name, args = _extract_tool_call(hook_input)
    raw_target = _extract_target_path(args)
    if not raw_target:
        return None

    # Ultra-fast lexical pre-filter (<1ms for non-.trellis files); checks both
    # target path and cwd so writes launched from inside `.trellis/` aren't missed.
    norm_raw = raw_target.replace("\\", "/")
    norm_payload_cwd = (_string_value(hook_input.get("cwd")) or "").replace("\\", "/")
    try:
        norm_proc_cwd = os.getcwd().replace("\\", "/")
    except OSError:
        norm_proc_cwd = ""
    if (
        DIR_WORKFLOW not in norm_raw
        and DIR_WORKFLOW not in norm_payload_cwd
        and DIR_WORKFLOW not in norm_proc_cwd
    ):
        return None

    resolved_root: Path
    resolved_code_root: Path
    if repo_root is None:
        roots = _resolve_repo_roots(hook_input, raw_target)
        if roots is None:
            return None
        resolved_code_root, resolved_root = roots
    else:
        resolved_root = repo_root
        resolved_code_root = code_root if code_root is not None else repo_root

    _ensure_scripts_on_path(resolved_root)
    try:
        from common.paths import find_trellis_roots  # type: ignore[import-not-found]

        if repo_root is None:
            path_roots = find_trellis_roots(resolved_code_root)
            if path_roots is not None and isinstance(
                getattr(path_roots, "code_root", None), Path
            ) and isinstance(getattr(path_roots, "trellis_root", None), Path):
                resolved_code_root = path_roots.code_root
                resolved_root = path_roots.trellis_root
    except Exception:
        pass  # Keep bootstrapped dual-root paths when common.paths lacks find_trellis_roots.

    is_antigravity = _is_antigravity_payload(hook_input) or _is_antigravity_script_path()
    if check_global_defer and is_antigravity and _should_defer_global_hook(
        resolved_root, resolved_code_root, "trellis-workflow-write-guard"
    ):
        return None

    target_file, rel_posix, symlink_deny = _resolve_target(
        resolved_root, raw_target, hook_input
    )
    if symlink_deny is None and rel_posix is None and resolved_code_root != resolved_root:
        target_file, rel_posix, symlink_deny = _resolve_target(
            resolved_code_root, raw_target, hook_input
        )
    if symlink_deny is not None:
        return ("deny", symlink_deny)
    if rel_posix is None:
        return None

    # 0. Auto-managed `.trellis/.template-hashes.json`
    if rel_posix == ".trellis/.template-hashes.json":
        return (
            "deny",
            "Blocked direct write to .trellis/.template-hashes.json — this file is "
            "auto-managed by `trellis init` / `trellis update`. Do not edit it manually.",
        )

    # 1. Global `.trellis/workflow.md`
    if rel_posix == ".trellis/workflow.md":
        prospective = _compute_prospective_content(tool_name, args, target_file)
        if prospective is not None:
            check_res = _check_workflow(
                resolved_root,
                prospective,
                filename=rel_posix,
                hook_input=hook_input,
            )
            if check_res is not None and not check_res.get("ok", False):
                return (
                    "deny",
                    f"Blocked write to .trellis/workflow.md — workflow contract violation: "
                    f"{_format_errors(check_res)}. "
                    "Run `python3 ./.trellis/scripts/task.py workflow-check` to inspect.",
                )
        if _is_workflow_md_hash_tracked(resolved_root):
            return (
                "ask",
                ".trellis/workflow.md is Trellis-managed (tracked in .trellis/.template-hashes.json). "
                "Prefer creating a variant with `trellis workflow create <id> --skip-defaults` "
                "under .trellis/workflows/<id>.md instead of editing the default workflow file directly. "
                "Confirm only if you explicitly intend to modify .trellis/workflow.md.",
            )
        return None

    # 2. `.trellis/config.yaml` (guard only default_workflow changes)
    if rel_posix == ".trellis/config.yaml":
        prospective = _compute_prospective_content(tool_name, args, target_file)
        if prospective is None:
            return None
        old_text = ""
        if target_file.is_file():
            try:
                old_text = target_file.read_text(encoding="utf-8")
            except OSError:
                old_text = ""
        old_present, old_val = _extract_default_workflow_from_yaml(old_text)
        new_present, new_val = _extract_default_workflow_from_yaml(prospective)
        switch_res = _guard_default_workflow_switch(
            resolved_root,
            ".trellis/config.yaml default_workflow",
            old_present,
            old_val,
            new_present,
            new_val,
            hook_input=hook_input,
        )
        if (
            switch_res is not None
            and switch_res[0] == "ask"
            and is_antigravity
            and _is_antigravity_child_session(resolved_root, hook_input)
        ):
            return (
                "deny",
                f"Blocked in Antigravity sub-agent/swarm worker: {switch_res[1]}",
            )
        return switch_res

    # 3. `.trellis/.developer` (guard only workflow= changes)
    if rel_posix == ".trellis/.developer":
        prospective = _compute_prospective_content(tool_name, args, target_file)
        if prospective is None:
            return None
        old_text = ""
        if target_file.is_file():
            try:
                old_text = target_file.read_text(encoding="utf-8")
            except OSError:
                old_text = ""
        old_present, old_val = _extract_developer_workflow(old_text)
        new_present, new_val = _extract_developer_workflow(prospective)
        switch_res = _guard_default_workflow_switch(
            resolved_root,
            ".trellis/.developer workflow",
            old_present,
            old_val,
            new_present,
            new_val,
            hook_input=hook_input,
        )
        if (
            switch_res is not None
            and switch_res[0] == "ask"
            and is_antigravity
            and _is_antigravity_child_session(resolved_root, hook_input)
        ):
            return (
                "deny",
                f"Blocked in Antigravity sub-agent/swarm worker: {switch_res[1]}",
            )
        return switch_res

    # 4. `.trellis/workflows/*`
    if rel_posix.startswith(".trellis/workflows/"):
        rest = rel_posix[len(".trellis/workflows/") :]
        if "/" in rest or not WORKFLOW_FILENAME_RE.match(rest):
            return (
                "deny",
                f"[W01] Blocked write to '{rel_posix}': workflow library files must live directly "
                "under .trellis/workflows/ and match ^[A-Za-z0-9_-]+\\.md$ "
                "(no subdirectories or extra dots such as *.custom.md).",
            )
        prospective = _compute_prospective_content(tool_name, args, target_file)
        if prospective is not None:
            check_res = _check_workflow(
                resolved_root,
                prospective,
                filename=rel_posix,
                hook_input=hook_input,
            )
            if check_res is not None and not check_res.get("ok", False):
                wf_id = rest[:-3]
                return (
                    "deny",
                    f"Blocked write to '{rel_posix}' — workflow contract violation: "
                    f"{_format_errors(check_res)}. "
                    f"Fix the errors and verify with `python3 ./.trellis/scripts/task.py workflow-check {wf_id}`.",
                )
        return None

    return None


def main() -> int:
    if (
        os.environ.get("TRELLIS_HOOKS") == "0"
        or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1"
    ):
        return _emit_noop(_is_antigravity_script_path())

    hook_input = _load_hook_input()
    is_antigravity = _is_antigravity_payload(hook_input) or _is_antigravity_script_path()

    outcome = evaluate_guard(hook_input, check_global_defer=True)
    if outcome is None:
        return _emit_noop(is_antigravity)
    return _emit_decision(is_antigravity, outcome[0], outcome[1])


if __name__ == "__main__":
    sys.exit(main())
