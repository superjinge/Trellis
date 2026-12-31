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

import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
import queue
import threading
from pathlib import Path

# Force UTF-8 on stdin/stdout/stderr on Windows. Default codepage there is
# cp936 / cp1252 / etc. — non-ASCII content (Chinese task names, prd snippets)
# both in stdin (hook payload from host CLI) and stdout (our emitted blocks)
# raises UnicodeDecodeError / UnicodeEncodeError. Equivalent to `python -X utf8`
# but applied per-stream so we don't depend on host CLI's command wiring.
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
                pass  # Optional Windows stream setup; keep hook startup non-fatal.
        elif hasattr(_stream, "detach"):
            try:
                setattr(sys, _stream_name, _io.TextIOWrapper(_stream.detach(), encoding="utf-8", errors="replace"))
            except Exception:
                pass  # Optional Windows stream setup; keep hook startup non-fatal.
from typing import Optional


# Bootstrap notice for Codex while the session has no active task. Codex does not
# get the full SessionStart overview; this short reminder points the main session
# at the start skill once and leaves the per-turn state block compact.
CODEX_NO_TASK_BOOTSTRAP_NOTICE = """<trellis-bootstrap>
If you have not already loaded Trellis context this session, read the `trellis-start` skill once.
</trellis-bootstrap>"""


# ---------------------------------------------------------------------------
# CWD-robust Trellis root discovery (fixes hook-path-robustness for this hook)
# ---------------------------------------------------------------------------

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
    trellis_dir = cur / ".trellis"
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
            if main_root is not None and (main_root / ".trellis").is_dir():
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


def find_trellis_root(start: Path) -> Optional[Path]:
    """Walk up from start to find directory containing .trellis/.

    Handles CWD drift: subdirectory launches, monorepo packages, linked git
    worktrees, etc. Returns None if no .trellis/ found (silent no-op).
    """
    found = _walk_trellis_roots(start)
    return found[1] if found is not None else None


# ---------------------------------------------------------------------------
# Active task discovery
# ---------------------------------------------------------------------------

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
    if isinstance(input_data.get("cursor_version"), str):
        return "cursor"
    if _is_antigravity_payload(input_data):
        return "antigravity"
    # CLAUDE_PROJECT_DIR is a compatibility alias that several hosts set
    # alongside their own variable — CodeBuddy, ZCode and Trae all do. It must
    # therefore be checked LAST, or every one of them is detected as claude and
    # the context key becomes `claude_<their-session-id>`. That key does not
    # match the session file `task.py start` wrote under the host's real name,
    # so every turn reports no_task while the pointer exists on disk.
    # Observed on CodeBuddy IDE 4.10.4: session file `codebuddy_ae54840e….json`
    # alongside marker `update-check-claude_ae54840e….marker`, same id.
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


def _resolve_active_task(root: Path, input_data: dict):
    scripts_dir = root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.active_task import resolve_active_task  # type: ignore[import-not-found]
    except ImportError as exc:
        if exc.name not in ("common", "common.active_task"):
            print(
                f"[inject-workflow-state] Warning: failed to import common.active_task ({exc}).",
                file=sys.stderr,
            )
        from types import SimpleNamespace

        return SimpleNamespace(
            task_path=None,
            source_type="none",
            context_key=None,
            stale=False,
            source="none",
        )

    return resolve_active_task(root, input_data, platform=_detect_platform(input_data))


def get_active_task(
    root: Path, input_data: dict
) -> tuple[str, str, str] | None:
    """Return active task data, a task-record error, or no task pointer.

    ``(task_id, "task_error", source)`` is distinct from ``None``: a session
    pointer can exist even when its task record is missing or unreadable, and
    that state needs a diagnostic breadcrumb rather than the normal ``no_task``
    prompt.
    """
    active = _resolve_active_task(root, input_data)
    if not active.task_path:
        return None

    task_dir = Path(active.task_path)
    if not task_dir.is_absolute():
        task_dir = root / task_dir
    if active.stale:
        return task_dir.name, f"stale_{active.source_type}", active.source

    task_json = task_dir / "task.json"
    if not task_json.is_file():
        return task_dir.name, "task_error", active.source
    try:
        data = json.loads(task_json.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return task_dir.name, "task_error", active.source
    if not isinstance(data, dict):
        return task_dir.name, "task_error", active.source

    task_id = data.get("id") or task_dir.name
    status = data.get("status", "")
    if not isinstance(status, str) or not status:
        return task_dir.name, "task_error", active.source
    return task_id, status, active.source


# ---------------------------------------------------------------------------
# Breadcrumb loading: parse workflow.md, fall back to hardcoded defaults
# ---------------------------------------------------------------------------

# Supports STATUS values with letters, digits, underscores, hyphens
# (so "in-review" / "blocked-by-team" work alongside "in_progress").
_TAG_RE = re.compile(
    r"\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n(.*?)\n\s*\[/workflow-state:\1\]",
    re.DOTALL,
)

def _resolve_workflow_md(root: Path, input_data: dict) -> Path:
    """Resolve the active task's workflow file, falling back to the global one.

    The per-task resolution rule lives in common.workflow_selection inside
    .trellis/scripts. Older installed projects may not ship that module, and
    hooks must never crash the session — ANY failure (import error, old
    scripts tree, resolver bug) falls back to the global workflow.md.
    """
    try:
        scripts_dir = root / ".trellis" / "scripts"
        if str(scripts_dir) not in sys.path:
            sys.path.insert(0, str(scripts_dir))
        from common.workflow_selection import resolve_workflow_md  # type: ignore[import-not-found]

        return resolve_workflow_md(
            root, input_data, platform=_detect_platform(input_data)
        )
    except Exception:
        return root / ".trellis" / "workflow.md"


def _workflow_rel_path(root: Path, workflow_path: Path) -> str:
    try:
        return workflow_path.resolve().relative_to(root.resolve()).as_posix()
    except (OSError, ValueError):
        try:
            return workflow_path.relative_to(root).as_posix()
        except ValueError:
            return ".trellis/workflow.md"


def _workflow_id_from_rel(workflow_rel: str) -> str | None:
    prefix = ".trellis/workflows/"
    if workflow_rel.startswith(prefix) and workflow_rel.endswith(".md"):
        candidate = workflow_rel[len(prefix):-len(".md")]
        if candidate and "/" not in candidate:
            return candidate
    return None


def _get_workflow_selection_warning(root: Path, task_dir: Path | None) -> str | None:
    scripts_dir = root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_selection import get_workflow_selection_warning  # type: ignore[import-not-found]

        warning = get_workflow_selection_warning(root, task_dir)
        return warning if isinstance(warning, str) and warning.strip() else None
    except Exception:
        return None


def _get_workflow_health_error(root: Path, workflow_path: Path) -> str | None:
    scripts_dir = root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.workflow_check import get_cached_workflow_health  # type: ignore[import-not-found]

        health = get_cached_workflow_health(root, workflow_path)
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
    except (ImportError, AttributeError):
        return None
    except Exception:
        return None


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
        workflow = _resolve_workflow_md(root, input_data)
    if not workflow.is_file():
        return {}
    try:
        content = workflow.read_text(encoding="utf-8")
    except OSError:
        return {}

    result: dict[str, str] = {}
    for match in _TAG_RE.finditer(content):
        status = match.group(1)
        body = match.group(2).strip()
        if body:
            result[status] = body
    return result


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
    task_id: Optional[str],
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
            workflow_id = _workflow_id_from_rel(workflow_rel)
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

def _load_hook_input() -> dict:
    """Read hook JSON without trusting host runners to close stdin.

    Kiro IDE `runCommand` and similar hook runners can leave stdin open while
    sending no payload. A plain `json.load(sys.stdin)` then blocks forever.
    Normal hook runners write the complete JSON payload and close stdin, so the
    short daemon read preserves that path while failing closed to `{}` for
    non-piping hosts.
    """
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
            buf = b""
            bytes_scanned = 0
            while pos > 0 and bytes_scanned < max_scan_bytes:
                read_len = min(chunk_size, pos, max_scan_bytes - bytes_scanned)
                pos -= read_len
                bytes_scanned += read_len
                fh.seek(pos)
                buf = fh.read(read_len) + buf
                parts = buf.split(b"\n")
                at_scan_start = pos == 0 or bytes_scanned >= max_scan_bytes
                line_offsets: list[tuple[int, bytes]] = []
                cursor = pos
                for idx, part in enumerate(parts):
                    if not at_scan_start and idx == 0:
                        cursor += len(part) + 1
                        continue
                    line_offsets.append((cursor, part))
                    cursor += len(part) + 1
                buf = b"" if at_scan_start else parts[0]
                for line_offset, raw_line in reversed(line_offsets):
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
    ):
        _record(rel, path)

    if ".trellis/.developer" not in entries:
        wt_base = code_root or root
        if (wt_base / ".git").is_file():
            main_root = _probe_linked_main_worktree(wt_base)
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
    last_user_input_hash = (
        hashlib.sha256(last_input_str.encode("utf-8")).hexdigest()[:16]
        if last_input_str is not None
        else None
    )
    return conv_id.strip(), user_turn_step, last_user_input_hash


def _antigravity_marker_path(root: Path, conv_id: str) -> Path:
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
    candidates: list[Path],
    hook_input: dict,
) -> tuple[Path, Path, bool] | None:
    for cand in candidates:
        found = _walk_trellis_roots(cand)
        if found is not None:
            return found

    fallback_code_root = (
        _normalize_code_root(candidates[0]) if candidates else Path.cwd().resolve()
    )
    extra: list[Path] = list(_extract_agy_brain_workspace_candidates(hook_input))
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
    scripts_dir = trellis_root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.antigravity import should_defer_global_antigravity_hook  # type: ignore[import-not-found]

        return bool(
            should_defer_global_antigravity_hook(sys.argv[0], code_root, hook_name)
        )
    except Exception:
        return _should_defer_global_antigravity_hook_fallback(
            sys.argv[0], code_root, hook_name
        )


def _is_antigravity_child_session(trellis_root: Path, data: dict) -> bool:
    scripts_dir = trellis_root / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    try:
        from common.antigravity import detect_antigravity_child  # type: ignore[import-not-found]

        return detect_antigravity_child(data) is not None
    except Exception:
        for key in ("agent_type", "subagent_type", "agent"):
            val = data.get(key)
            if isinstance(val, str) and val.strip().lower() in {
                "trellis-implement",
                "trellis-check",
                "trellis-research",
                "worker",
                "swarm_worker",
            }:
                return True
        return False


def main() -> int:
    if os.environ.get("TRELLIS_HOOKS") == "0" or os.environ.get("TRELLIS_DISABLE_HOOKS") == "1":
        if _is_antigravity_script_path():
            print("{}")
        return 0

    data = _load_hook_input()
    platform = _detect_platform(data)
    is_agy = platform == "antigravity" or _is_antigravity_script_path()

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

    bootstrapped = _bootstrap_trellis_roots(candidates, data)
    if bootstrapped is None:
        if is_agy:
            print("{}")
        return 0  # not a Trellis project

    code_root, root, has_local_trellis_path = bootstrapped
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

    if is_agy and _should_defer_global_hook(root, code_root, "trellis-workflow-state"):
        print("{}")
        return 0

    if is_agy and _is_antigravity_child_session(root, data):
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

    workflow_path = _resolve_workflow_md(root, data)
    workflow_rel = _workflow_rel_path(root, workflow_path)
    workflow_id = _workflow_id_from_rel(workflow_rel)
    templates = load_breadcrumbs(root, data, workflow=workflow_path)
    active_resolved = _resolve_active_task(root, data)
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
    selection_warning = _get_workflow_selection_warning(root, active_task_dir)
    if selection_warning:
        alerts.append(
            f"[!WORKFLOW-CONFIG-ERROR] {selection_warning}. "
            "Run: python3 ./.trellis/scripts/task.py workflow-check"
        )
    health_error = _get_workflow_health_error(root, workflow_path)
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

    task = get_active_task(root, data)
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
