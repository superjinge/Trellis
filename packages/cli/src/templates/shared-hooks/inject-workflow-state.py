#!/usr/bin/env python3
"""Trellis per-turn breadcrumb hook (UserPromptSubmit / BeforeAgent equivalent).

Runs on every user prompt. Resolves the active task through Trellis'
session-aware active task resolver and emits a short <workflow-state>
block reminding the main AI what task is active and its expected flow.

The emitted ``hookEventName`` field is platform-aware: most hosts expect
``UserPromptSubmit`` (Claude Code naming, also accepted by Cursor / Qoder /
CodeBuddy / Droid / Codex / Copilot wiring), but Gemini CLI 0.40.x renamed
its per-turn event to ``BeforeAgent`` and its schema validator rejects the
legacy name. ``_detect_platform`` picks the right value at runtime.
Breadcrumb text is pulled exclusively from workflow.md
[workflow-state:STATUS] tag blocks — workflow.md is the single source of
truth. There are no fallback dicts in this script: when workflow.md is
missing or a tag is absent, the breadcrumb degrades to a generic
"Refer to workflow.md for current step." line so users see (and fix)
the broken state instead of the hook silently masking it.

Which platforms register this hook is decided by SHARED_HOOKS_BY_PLATFORM
in templates/shared-hooks/index.ts — currently Claude, Codex, Gemini,
Qoder, Copilot, CodeBuddy, Droid, Kiro, Trae and ZCode. That table is the
source of truth; each listed platform's collect<Platform>Templates() pulls
this file into its template map through collectSharedHooks(), and a single
writer puts that map on disk at init time. Kiro wires this via the CLI
custom agent's ``hooks.userPromptSubmit`` and the IDE ``.kiro.hook``
``promptSubmit`` event; its output branch emits a plain-text breadcrumb
(Kiro adds hook stdout directly to the conversation context).

Silent exit 0 case (no output):
  - No .trellis/ directory found (not a Trellis project)

When a session points at a task directory whose task.json is missing, malformed,
or missing a usable status, the hook emits a task_error breadcrumb instead of
misreporting the session as having no active task.
"""
from __future__ import annotations

import os
import sys

if (
    __name__ == "__main__"
    and (
        os.environ.get("TRELLIS_HOOKS") == "0"
        or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1"
    )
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
        sys.stdout.write("{}\n")
    sys.exit(0)

import json
from pathlib import Path

_HOOK_DIR = str(Path(__file__).resolve().parent)
if _HOOK_DIR not in sys.path:
    sys.path.insert(0, _HOOK_DIR)
import _hook_runtime as _rt  # type: ignore[import-not-found]
_rt.configure_windows_utf8()


# Bootstrap notice for Codex while the session has no active task. Codex does not
# get the full SessionStart overview; this short reminder points the main session
# at the start skill once and leaves the per-turn state block compact.
CODEX_NO_TASK_BOOTSTRAP_NOTICE = """<trellis-bootstrap>
If you have not already loaded Trellis context this session, read the `trellis-start` skill once.
</trellis-bootstrap>"""


# ---------------------------------------------------------------------------
# Active task discovery
# ---------------------------------------------------------------------------


def get_active_task(
    root: Path,
    input_data: dict,
    *,
    active: object | None = None,
) -> tuple[str, str, str] | None:
    """Return active task data, a task-record error, or no task pointer.

    ``(task_id, "task_error", source)`` is distinct from ``None``: a session
    pointer can exist even when its task record is missing or unreadable, and
    that state needs a diagnostic breadcrumb rather than the normal ``no_task``
    prompt.
    """
    resolved_active = (
        active
        if active is not None
        else _rt.resolve_active_task(
            root, input_data, fail_open=True, warn_prefix="inject-workflow-state"
        )
    )
    if not resolved_active.task_path:
        return None

    task_dir = Path(resolved_active.task_path)
    if not task_dir.is_absolute():
        task_dir = root / task_dir
    if resolved_active.stale:
        return task_dir.name, f"stale_{resolved_active.source_type}", resolved_active.source

    task_json = task_dir / "task.json"
    if not task_json.is_file():
        return task_dir.name, "task_error", resolved_active.source
    try:
        data = json.loads(task_json.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return task_dir.name, "task_error", resolved_active.source
    if not isinstance(data, dict):
        return task_dir.name, "task_error", resolved_active.source

    task_id = data.get("id") or task_dir.name
    status = data.get("status", "")
    if not isinstance(status, str) or not status:
        return task_dir.name, "task_error", resolved_active.source
    return task_id, status, resolved_active.source


# ---------------------------------------------------------------------------
# Breadcrumb loading: parse workflow.md, fall back to hardcoded defaults
# ---------------------------------------------------------------------------

# Supports STATUS values with letters, digits, underscores, hyphens
# (so "in-review" / "blocked-by-team" work alongside "in_progress").
_OPEN_TAG_PREFIX = "[workflow-state:"
_TAG_ID_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"
)


def _extract_workflow_state_blocks(content: str) -> dict[str, str]:
    """Linear-time parser equivalent to matching non-overlapping
    ``[workflow-state:ID]\\s*\\n(.*?)\\n\\s*[/workflow-state:ID]`` blocks.

    Avoids DOTALL regex backtracking on large or malformed workflow files and
    skips tags with no closing marker in O(N) total work.
    """
    result: dict[str, str] = {}
    missing_close: set[str] = set()
    prefix_len = len(_OPEN_TAG_PREFIX)
    content_len = len(content)
    pos = 0

    while pos < content_len:
        start = content.find(_OPEN_TAG_PREFIX, pos)
        if start == -1:
            break
        id_start = start + prefix_len
        id_end = content.find("]", id_start)
        if id_end == -1:
            break
        status = content[id_start:id_end]
        if not status or not all(ch in _TAG_ID_CHARS for ch in status):
            pos = id_start
            continue
        if status in missing_close:
            pos = id_end + 1
            continue

        cur = id_end + 1
        first_nl = -1
        while cur < content_len and content[cur].isspace():
            if content[cur] == "\n":
                first_nl = cur
                break
            cur += 1
        if first_nl == -1:
            pos = id_end + 1
            continue

        close_tag = f"[/workflow-state:{status}]"
        search_from = first_nl + 1
        matched_end = -1
        matched_body = ""
        found_any_close = False
        while True:
            close_idx = content.find(close_tag, search_from)
            if close_idx == -1:
                break
            found_any_close = True
            last_nl = content.rfind("\n", first_nl + 1, close_idx)
            if last_nl != -1:
                gap = content[last_nl + 1 : close_idx]
                if not gap or gap.isspace():
                    matched_body = content[first_nl + 1 : last_nl].strip()
                    matched_end = close_idx + len(close_tag)
                    break
            search_from = close_idx + len(close_tag)

        if matched_end == -1:
            if not found_any_close:
                missing_close.add(status)
            pos = id_end + 1
            continue

        if matched_body:
            result[status] = matched_body
        pos = matched_end

    return result


def _workflow_rel_path(root: Path, workflow_path: Path) -> str:
    try:
        return workflow_path.relative_to(root).as_posix()
    except ValueError:
        try:
            return workflow_path.resolve().relative_to(root.resolve()).as_posix()
        except (OSError, ValueError):
            return ".trellis/workflow.md"


def load_breadcrumbs(
    root: Path, input_data: dict, workflow: Path | None = None
) -> dict[str, str]:
    """Parse the resolved workflow file for [workflow-state:STATUS] blocks.

    Returns {status: body_text}. The workflow file is the single source of
    truth — there are no fallback dicts in this script. Missing tags
    (or a missing/unreadable workflow file) emit a loud contract diagnostic
    in build_breadcrumb so users see the broken state and fix the active
    workflow file, rather than the hook silently masking the issue.
    The active task's per-task workflow selection (task.json `workflow`
    field) is honored via _resolve_workflow_md; without a selection this
    reads the global .trellis/workflow.md exactly as before.
    """
    if workflow is None:
        workflow = _rt.resolve_workflow_md(root, input_data)
    if not workflow.is_file():
        return {}
    try:
        content = workflow.read_text(encoding="utf-8")
    except OSError:
        return {}

    return _extract_workflow_state_blocks(content)


def _read_trellis_config(root: Path) -> dict:
    """Load .trellis/config.yaml via the bundled trellis_config helper.

    The helper lives in .trellis/scripts/common; the hook lives outside the
    scripts tree, so we extend sys.path before importing.
    """
    scripts_dir = root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.trellis_config import read_trellis_config  # type: ignore[import-not-found]
    except Exception:
        return {}
    try:
        return read_trellis_config(root)
    except Exception:
        return {}


DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD = "no-trellis"


def _resolve_skip_keyword(config: dict) -> str:
    """Read `prompt_injection.skip_keyword` from parsed .trellis/config.yaml.

    Mirrors `common.config.get_prompt_injection_config()`. Defaults to
    "no-trellis"; "" disables the escape hatch entirely. A non-string value
    falls back to the default.
    """
    if isinstance(config, dict):
        section = config.get("prompt_injection")
        if isinstance(section, dict):
            raw = section.get("skip_keyword", DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD)
            if isinstance(raw, str):
                return raw
    return DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD


def prompt_has_skip_keyword(prompt: str, keyword: str) -> bool:
    """Case-insensitive, word-boundary match of `keyword` in `prompt`.

    Hyphen counts as a word char so "no-trellisx" / "xno-trellis" /
    "foo-no-trellis" don't match, but punctuation/whitespace boundaries do.
    Empty keyword never matches (disables the escape hatch).
    """
    if not keyword or not isinstance(prompt, str):
        return False
    if keyword.lower() not in prompt.lower():
        return False
    import re

    pattern = r"(?<![\w-])" + re.escape(keyword) + r"(?![\w-])"
    return re.search(pattern, prompt, re.IGNORECASE) is not None


def _resolve_codex_dispatch_mode(config: dict) -> str:
    """Normalize `codex.dispatch_mode` from .trellis/config.yaml to "auto" or "inline".

    Defaults to `auto`. The legacy `sub-agent` value is an alias for `auto`.
    Any other explicit value (including invalid ones) falls back to `inline`
    without per-turn warnings. Shared by `_codex_mode_banner` (the per-turn
    banner) and `resolve_breadcrumb_key` (the breadcrumb tag key) so the two
    stay in lockstep.
    """
    mode = "auto"
    if isinstance(config, dict):
        codex_cfg = config.get("codex")
        if isinstance(codex_cfg, dict):
            cfg_mode = str(codex_cfg.get("dispatch_mode", mode)).strip().lower()
            if cfg_mode == "inline":
                mode = "inline"
            elif cfg_mode in ("auto", "sub-agent"):
                mode = "auto"
            else:
                mode = "inline"
    return mode


def _codex_mode_banner(config: dict) -> str:
    """Emit a `<codex-mode>` banner for the additionalContext payload.

    Reads `codex.dispatch_mode` from .trellis/config.yaml; defaults to
    `auto`, which dispatches Trellis sub-agents using native Codex context
    injection with a child-side fallback. This does not rely on inherited
    parent transcripts: `fork_turns` remains caller-controlled, and
    fresh-history sub-agents still receive their explicit delegated task and
    inherited session configuration. `inline` is an explicit opt-out; the
    legacy `sub-agent` value is an alias for `auto`. Invalid explicit values
    fall back to `inline` without per-turn warnings. The banner makes the
    active mode explicit to Codex AI per turn, complementing the workflow-state
    body which is per-status. Mode tells AI which dispatch protocol to follow;
    workflow-state tells AI what step it's at.
    """
    mode = _resolve_codex_dispatch_mode(config)
    if mode == "auto":
        meaning = (
            "auto: implement/check work defaults to Trellis sub-agents; native Codex "
            "context injection is preferred and child-side loading is the fallback. "
            "The main session still coordinates, clarifies, updates specs, commits, and finishes."
        )
    else:
        meaning = (
            "inline: the main session implements/checks directly; "
            "do not dispatch implement/check sub-agents."
        )
    return f"<codex-mode>{meaning}</codex-mode>"


def resolve_breadcrumb_key(
    status: str, platform: str | None, config: dict
) -> str:
    """Pick the breadcrumb tag key based on Codex dispatch_mode.

    Codex defaults to ``auto`` and therefore uses the ordinary ``<status>``
    breadcrumb for native SubagentStart dispatch with child-side fallback;
    it does not depend on an inherited parent transcript. ``inline`` selects
    the parallel ``<status>-inline`` tag; ``sub-agent`` remains an alias for
    ``auto``. Invalid explicit values fall back to inline without per-turn
    warnings.

    Non-codex platforms return the plain status unchanged.
    """
    if platform == "codex":
        mode = _resolve_codex_dispatch_mode(config)
        return f"{status}-inline" if mode == "inline" else status
    return status


def build_breadcrumb(
    task_id: str | None,
    status: str,
    templates: dict[str, str],
    source: str | None = None,
    breadcrumb_key: str | None = None,
    workflow_rel: str = ".trellis/workflow.md",
    alerts: list[str] | None = None,
) -> str:
    """Build the <workflow-state>...</workflow-state> block.

    - Known status (tag present in active workflow) → detailed template body
    - Unknown status (no tag, or workflow file missing) → loud contract
      diagnostic naming the active workflow path, missing status, and
      `task.py workflow-check` command (plus generic fallback pointer)
    - `no_task` pseudo-status (task_id is None) → header omits task info
    """
    lookup_key = breadcrumb_key or status
    body = templates.get(lookup_key)
    if body is None and lookup_key != status:
        body = templates.get(status)
    if body is None:
        if status == "stale" or status.startswith("stale_"):
            body = (
                "Active task pointer is stale (task directory no longer exists). "
                "Run `python3 ./.trellis/scripts/task.py finish` to clear the stale "
                "session pointer before starting or creating a task."
            )
        else:
            workflow_id = _rt.workflow_id_from_rel(workflow_rel)
            check_cmd = (
                f"python3 ./.trellis/scripts/task.py workflow-check {workflow_id}"
                if workflow_id
                else "python3 ./.trellis/scripts/task.py workflow-check"
            )
            body = (
                f"[WORKFLOW CONTRACT BROKEN] {workflow_rel} is missing "
                f"[workflow-state:{lookup_key}] (or mismatched closing tag). "
                f"Run: {check_cmd}\n"
                "Refer to workflow.md for current step."
            )
    header = f"Status: {status}" if task_id is None else f"Task: {task_id} ({status})"
    lines = list(alerts or [])
    lines.append(header)
    lines.append(body)
    return "<workflow-state>\n" + "\n".join(lines) + "\n</workflow-state>"


# ---------------------------------------------------------------------------
# Entry
# ---------------------------------------------------------------------------


def _latest_antigravity_user_step(transcript_path: object) -> int | None:
    """Return the step_index (or exact byte offset) of the latest USER_INPUT
    entry in transcript.jsonl.

    Reads backwards in fixed-size chunks with a tail byte cap so huge
    transcripts stay bounded inside the synchronous PreInvocation hook.
    """
    if not isinstance(transcript_path, str) or not transcript_path.strip():
        return None
    path = Path(transcript_path.strip())
    if not path.is_file():
        return None

    chunk_size = 65536
    max_scan_bytes = 2 * 1024 * 1024
    try:
        with path.open("rb") as fh:
            fh.seek(0, os.SEEK_END)
            pos = fh.tell()
            carry = b""
            bytes_scanned = 0
            while pos > 0 and bytes_scanned < max_scan_bytes:
                read_len = min(chunk_size, pos, max_scan_bytes - bytes_scanned)
                pos -= read_len
                bytes_scanned += read_len
                fh.seek(pos)
                chunk = fh.read(read_len)
                window = chunk + carry if carry else chunk
                parts = window.split(b"\n")
                at_scan_start = pos == 0 or bytes_scanned >= max_scan_bytes
                start_idx = 0 if at_scan_start else 1
                line_end = pos + len(window)
                for idx in range(len(parts) - 1, start_idx - 1, -1):
                    raw_line = parts[idx]
                    line_offset = line_end - len(raw_line)
                    line_end = line_offset - 1
                    if b"USER_INPUT" not in raw_line:
                        continue
                    try:
                        entry = json.loads(
                            raw_line.decode("utf-8", errors="replace").strip()
                        )
                    except (json.JSONDecodeError, ValueError):
                        continue
                    if isinstance(entry, dict) and entry.get("type") == "USER_INPUT":
                        step_idx = entry.get("step_index")
                        if isinstance(step_idx, int) and not isinstance(step_idx, bool):
                            return step_idx
                        return line_offset
                carry = b"" if at_scan_start else parts[0]
    except OSError:
        return None
    return None


def _resolve_session_task_json(
    root_real: Path,
    workflow_real: Path,
    task_ref: str,
) -> Path | None:
    """Resolve a session JSON's `current_task` ref to a contained task.json path."""
    normalized = task_ref.strip().replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]
    if not normalized:
        return None

    path_obj = Path(normalized)
    if path_obj.is_absolute():
        candidate = path_obj
    elif normalized.startswith(".trellis/"):
        candidate = root_real / normalized
    elif normalized.startswith("tasks/"):
        candidate = root_real / ".trellis" / normalized
    else:
        candidate = root_real / ".trellis" / "tasks" / normalized

    try:
        resolved = candidate.resolve()
    except OSError:
        return None

    contained = False
    for base in (root_real, workflow_real):
        try:
            resolved.relative_to(base)
            contained = True
            break
        except ValueError:
            continue
    if not contained:
        return None

    task_json = resolved / "task.json"
    return task_json if task_json.is_file() else None


def _compute_antigravity_state_fingerprint(
    root: Path,
    *,
    code_root: Path | None = None,
) -> str:
    """Hash sorted (rel_path, st_mtime_ns, st_size) tuples for Trellis workflow state."""
    import hashlib
    import stat

    trellis_dir = root / ".trellis"
    entries: dict[str, tuple[int, int]] = {}

    def _record(rel_path: str, path: Path) -> None:
        try:
            st = path.stat()
        except OSError:
            return  # Fail-open: skip missing or transient files.
        if stat.S_ISREG(st.st_mode):
            entries[rel_path] = (st.st_mtime_ns, st.st_size)

    for rel, path in (
        (".trellis/config.yaml", trellis_dir / "config.yaml"),
        (".trellis/.developer", trellis_dir / ".developer"),
        (".trellis/workflow.md", trellis_dir / "workflow.md"),
        (".trellis/.runtime/workflow-health.json", trellis_dir / ".runtime" / "workflow-health.json"),
    ):
        _record(rel, path)

    if ".trellis/.developer" not in entries:
        wt_base = code_root or root
        if (wt_base / ".git").is_file():
            main_root = _rt.probe_linked_main_worktree(wt_base)
            if main_root is not None:
                _record(".trellis/.developer", main_root / ".trellis" / ".developer")

    workflows_dir = trellis_dir / "workflows"
    try:
        if workflows_dir.is_dir():
            for wf_path in workflows_dir.glob("*.md"):
                _record(f".trellis/workflows/{wf_path.name}", wf_path)
    except OSError:
        pass  # Fail-open: skip unreadable workflows directory.

    sessions_dir = trellis_dir / ".runtime" / "sessions"
    try:
        root_real = root.resolve()
        workflow_real = trellis_dir.resolve()
    except OSError:
        root_real = root
        workflow_real = trellis_dir

    try:
        if sessions_dir.is_dir():
            for session_path in sessions_dir.glob("*.json"):
                _record(f".trellis/.runtime/sessions/{session_path.name}", session_path)
                try:
                    raw = json.loads(session_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError, UnicodeDecodeError):
                    continue
                if not isinstance(raw, dict):
                    continue
                current_task = raw.get("current_task")
                if not isinstance(current_task, str) or not current_task.strip():
                    continue
                task_json = _resolve_session_task_json(
                    root_real, workflow_real, current_task
                )
                if task_json is None:
                    continue
                try:
                    rel_task = task_json.relative_to(root_real).as_posix()
                except ValueError:
                    rel_task = f".trellis/tasks/{task_json.parent.name}/task.json"
                _record(rel_task, task_json)
    except OSError:
        pass  # Fail-open: skip unreadable runtime sessions directory.

    ordered = sorted(
        (rel, mtime_ns, size) for rel, (mtime_ns, size) in entries.items()
    )
    digest_input = json.dumps(ordered, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(digest_input).hexdigest()[:16]


def _antigravity_turn_identity(
    data: dict,
) -> tuple[str, int | None, str | None] | None:
    """Return (conv_id, user_turn_step, last_user_input_hash) or None if conv_id missing."""
    conv_id = data.get("conversationId") or data.get("conversation_id")
    if not isinstance(conv_id, str) or not conv_id.strip():
        return None

    transcript_path = (
        data.get("transcriptPath")
        or data.get("transcript_path")
        or data.get("transcript")
    )
    user_turn_step = _latest_antigravity_user_step(transcript_path)

    last_input = data.get("lastUserInput")
    last_input_str = (
        last_input if isinstance(last_input, str) and last_input.strip() else None
    )
    last_user_input_hash: str | None = None
    if last_input_str is not None:
        import hashlib

        last_user_input_hash = hashlib.sha256(
            last_input_str.encode("utf-8")
        ).hexdigest()[:16]
    return conv_id.strip(), user_turn_step, last_user_input_hash


def _antigravity_marker_path(root: Path, conv_id: str) -> Path:
    import hashlib

    safe_conv = hashlib.sha256(conv_id.encode("utf-8")).hexdigest()[:16]
    return root / ".trellis" / ".runtime" / f"agy-preinvocation-{safe_conv}.json"


def _read_antigravity_marker(marker_path: Path) -> dict | None:
    try:
        if not marker_path.is_file():
            return None
        parsed = json.loads(marker_path.read_text(encoding="utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return None


def _write_antigravity_marker(marker_path: Path, payload: dict) -> None:
    sig_payload = json.dumps(payload, sort_keys=True)
    tmp_path = marker_path.with_name(f".{marker_path.name}.{os.getpid()}.tmp")
    try:
        marker_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path.write_text(sig_payload, encoding="utf-8")
        os.replace(tmp_path, marker_path)
    except OSError:
        try:
            tmp_path.unlink()
        except OSError:
            pass  # Best-effort cleanup of temp dedup marker.


def _should_skip_antigravity_repeat(
    root: Path,
    data: dict,
    breadcrumb: str,
    *,
    turn_identity: tuple[str, int | None, str | None] | None = None,
    state_fingerprint: str | None = None,
    existing_marker: dict | None = None,
) -> bool:
    """Deduplicate PreInvocation within a single user turn while still firing
    immediately when workflow state changes mid-turn.

    Antigravity fires PreInvocation before each model step inside a tool loop
    and increments `initialNumSteps` on every model step, so keying on
    `initialNumSteps` breaks deduplication in real sessions. Instead, key each
    injection on:
    - `userTurnStep`: latest `USER_INPUT` step_index from `transcriptPath`
      (distinguishes consecutive turns even with identical user text), falling
      back to `lastUserInputHash` when `transcriptPath` is unavailable;
    - `stateFingerprint`: stat fingerprint of workflow/session/task files so
      unchanged turns fast-exit before `load_breadcrumbs` / health checks;
    - `breadcrumbHash`: hash of the rendered `<workflow-state>` block so
      unrelated file edits still deduplicate while mid-turn transitions
      (`no_task` -> `planning` -> `in_progress`) inject immediately.
    """
    resolved_turn = turn_identity if turn_identity is not None else _antigravity_turn_identity(data)
    if resolved_turn is None:
        return False

    import hashlib

    conv_id, user_turn_step, last_user_input_hash = resolved_turn
    resolved_fp = (
        state_fingerprint
        if state_fingerprint is not None
        else _compute_antigravity_state_fingerprint(root)
    )
    breadcrumb_hash = hashlib.sha256(breadcrumb.encode("utf-8")).hexdigest()[:16]
    marker_path = _antigravity_marker_path(root, conv_id)
    marker = existing_marker if existing_marker is not None else _read_antigravity_marker(marker_path)

    new_payload = {
        "breadcrumbHash": breadcrumb_hash,
        "lastUserInputHash": last_user_input_hash,
        "stateFingerprint": resolved_fp,
        "userTurnStep": user_turn_step,
    }

    if (
        marker is not None
        and marker.get("breadcrumbHash") == breadcrumb_hash
        and marker.get("lastUserInputHash") == last_user_input_hash
        and marker.get("userTurnStep") == user_turn_step
    ):
        if marker.get("stateFingerprint") != resolved_fp:
            _write_antigravity_marker(marker_path, new_payload)
        return True

    _write_antigravity_marker(marker_path, new_payload)

    # Opportunistically prune expired agy-preinvocation-*.json markers (>7 days)
    # in a bounded small batch so `.trellis/.runtime/` never grows unboundedly.
    _prune_stale_antigravity_markers(marker_path.parent, exclude=marker_path.name)
    return False


_AGY_MARKER_TTL_SECONDS = 7 * 24 * 60 * 60
_AGY_MARKER_PRUNE_BATCH = 50


def _prune_stale_antigravity_markers(
    runtime_dir: Path,
    *,
    exclude: str | None = None,
    ttl_seconds: int = _AGY_MARKER_TTL_SECONDS,
) -> None:
    import time

    try:
        cutoff = time.time() - ttl_seconds
        checked = 0
        for candidate in runtime_dir.glob("agy-preinvocation-*.json"):
            if checked >= _AGY_MARKER_PRUNE_BATCH:
                break
            if exclude and candidate.name == exclude:
                continue
            checked += 1
            try:
                if candidate.stat().st_mtime < cutoff:
                    candidate.unlink()
            except OSError:
                continue
    except OSError:
        pass  # Best-effort pruning of stale dedup markers; never fail hook.


def main() -> int:
    if os.environ.get("TRELLIS_HOOKS") == "0" or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1":
        if _rt.is_antigravity_script_path():
            print("{}")
        return 0

    data = _rt.load_hook_input()
    platform = _rt.detect_platform(data)
    is_agy = platform == "antigravity" or _rt.is_antigravity_script_path()

    candidates: list[Path] = []
    cwd_str = data.get("cwd")
    if isinstance(cwd_str, str) and cwd_str.strip() and cwd_str.strip() != "/":
        candidates.append(Path(cwd_str.strip()))
    ws_paths = data.get("workspacePaths")
    if isinstance(ws_paths, list):
        for ws in ws_paths:
            if isinstance(ws, str) and ws.strip() and ws.strip() != "/":
                candidates.append(Path(ws.strip()))
    try:
        candidates.append(Path(os.getcwd()))
    except OSError:
        pass  # Process cwd unavailable; continue with remaining candidates.

    bootstrapped = _rt.bootstrap_trellis_roots(candidates, data)
    if bootstrapped is None:
        if is_agy:
            print("{}")
        return 0  # not a Trellis project

    code_root, root, has_local_trellis_path = bootstrapped

    if is_agy and _rt.should_defer_global_hook(root, code_root, "trellis-workflow-state"):
        print("{}")
        return 0

    scripts_dir = root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.paths import find_trellis_roots  # type: ignore[import-not-found]

        resolved_roots = find_trellis_roots(code_root)
        if resolved_roots is not None:
            code_root = resolved_roots.code_root
            root = resolved_roots.trellis_root
            has_local_trellis_path = resolved_roots.has_local_trellis_path
    except Exception:
        pass  # Keep bootstrapped dual-root tuple when common.paths lacks find_trellis_roots.

    if is_agy and _rt.is_antigravity_child_session(root, data):
        print("{}")
        return 0

    config = _read_trellis_config(root)
    prompt_text = data.get("prompt") or data.get("lastUserInput") or ""
    if prompt_has_skip_keyword(prompt_text, _resolve_skip_keyword(config)):
        if is_agy:
            print("{}")
        return 0  # user opted out of the per-turn breadcrumb for this turn

    agy_turn: tuple[str, int | None, str | None] | None = None
    agy_state_fingerprint: str | None = None
    agy_marker: dict | None = None
    if platform == "antigravity":
        agy_turn = _antigravity_turn_identity(data)
        if agy_turn is not None:
            conv_id, user_turn_step, last_user_input_hash = agy_turn
            agy_state_fingerprint = _compute_antigravity_state_fingerprint(
                root, code_root=code_root
            )
            agy_marker = _read_antigravity_marker(
                _antigravity_marker_path(root, conv_id)
            )
            if (
                agy_marker is not None
                and agy_marker.get("stateFingerprint") == agy_state_fingerprint
                and agy_marker.get("userTurnStep") == user_turn_step
                and agy_marker.get("lastUserInputHash") == last_user_input_hash
            ):
                print("{}")
                return 0

    workflow_path = _rt.resolve_workflow_md(root, data)
    workflow_rel = _workflow_rel_path(root, workflow_path)
    workflow_id = _rt.workflow_id_from_rel(workflow_rel)
    templates = load_breadcrumbs(root, data, workflow=workflow_path)
    active_resolved = _rt.resolve_active_task(root, data, fail_open=True, warn_prefix="inject-workflow-state")
    active_task_dir: Path | None = None
    if active_resolved.task_path:
        candidate_dir = Path(active_resolved.task_path)
        active_task_dir = candidate_dir if candidate_dir.is_absolute() else (root / candidate_dir)

    alerts: list[str] = []
    if not has_local_trellis_path:
        alerts.append(
            f"[Worktree] Code root: {code_root.as_posix()} | "
            f"Shared Trellis: {(root / '.trellis').as_posix()}"
        )
    selection_warning = _rt.get_workflow_selection_warning(root, active_task_dir)
    if selection_warning:
        alerts.append(
            f"[!WORKFLOW-CONFIG-ERROR] {selection_warning}. "
            "Run: python3 ./.trellis/scripts/task.py workflow-check"
        )
    health_error = _rt.get_workflow_health_error(root, workflow_path)
    if health_error:
        check_cmd = (
            f"python3 ./.trellis/scripts/task.py workflow-check {workflow_id}"
            if workflow_id
            else "python3 ./.trellis/scripts/task.py workflow-check"
        )
        alerts.append(
            f"[!WORKFLOW-CONTRACT-ERROR] {workflow_rel}: {health_error}. "
            f"Run: {check_cmd}"
        )

    task = get_active_task(root, data, active=active_resolved)
    if task is None:
        # No active task — still emit a breadcrumb nudging AI toward
        # trellis-brainstorm + task.py create when user describes real work.
        no_task_key = resolve_breadcrumb_key("no_task", platform, config)
        breadcrumb = build_breadcrumb(
            None,
            "no_task",
            templates,
            breadcrumb_key=no_task_key,
            workflow_rel=workflow_rel,
            alerts=alerts,
        )
    else:
        task_id, status, source = task
        status_key = resolve_breadcrumb_key(status, platform, config)
        source_for_breadcrumb = None if platform == "codex" else source
        breadcrumb = build_breadcrumb(
            task_id,
            status,
            templates,
            source_for_breadcrumb,
            breadcrumb_key=status_key,
            workflow_rel=workflow_rel,
            alerts=alerts,
        )
    if platform == "codex":
        parts: list[str] = []
        if task is None:
            parts.append(CODEX_NO_TASK_BOOTSTRAP_NOTICE)
        parts.append(_codex_mode_banner(config))
        parts.append(breadcrumb)
        breadcrumb = "\n\n".join(parts)

    # Kiro (CLI userPromptSubmit / IDE promptSubmit) adds a hook's stdout
    # directly to the conversation context — no JSON envelope. Emit the bare
    # breadcrumb text. Conditionally isolated: all other platforms keep the
    # hookSpecificOutput JSON path below unchanged.
    if platform == "kiro":
        print(breadcrumb)
        return 0

    if platform == "antigravity":
        if _should_skip_antigravity_repeat(
            root,
            data,
            breadcrumb,
            turn_identity=agy_turn,
            state_fingerprint=agy_state_fingerprint,
            existing_marker=agy_marker,
        ):
            print("{}")
            return 0
        print(
            json.dumps(
                {
                    "injectSteps": [
                        {
                            "systemMessage": {
                                "systemMessage": breadcrumb,
                            }
                        }
                    ]
                },
                ensure_ascii=False,
            )
        )
        return 0

    # Gemini CLI 0.40.x rejects "UserPromptSubmit" — its per-turn event is
    # named "BeforeAgent". Other platforms (Claude/Cursor/Qoder/CodeBuddy/
    # Droid/Codex/Copilot) accept the original Claude-style name.
    hook_event_name = (
        "BeforeAgent" if platform == "gemini" else "UserPromptSubmit"
    )

    output = {
        "hookSpecificOutput": {
            "hookEventName": hook_event_name,
            "additionalContext": breadcrumb,
        }
    }
    print(json.dumps(output))
    return 0


if __name__ == "__main__":
    sys.exit(main())
