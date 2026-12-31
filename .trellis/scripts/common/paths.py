#!/usr/bin/env python3
"""
Common path utilities for Trellis workflow.

Provides:
    TrellisRoots           - Dual-root container (code_root vs trellis_root)
    find_trellis_roots     - Discover (code_root, trellis_root) from a path
    resolve_roots          - Resolve TrellisRoots with cwd fallback
    get_code_root          - Get active code checkout / worktree root
    get_repo_root          - Get repository root directory holding .trellis/
    get_developer          - Get developer name
    get_workspace_dir      - Get developer workspace directory
    get_tasks_dir          - Get tasks directory
    get_active_journal_file - Get current journal file
"""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from urllib.parse import unquote, urlparse

from .git import main_worktree_root


# =============================================================================
# Path Constants (change here to rename directories)
# =============================================================================

# Directory names
DIR_WORKFLOW = ".trellis"
DIR_WORKSPACE = "workspace"
DIR_TASKS = "tasks"
DIR_ARCHIVE = "archive"
DIR_SPEC = "spec"
DIR_SCRIPTS = "scripts"

# File names
FILE_DEVELOPER = ".developer"
FILE_CURRENT_TASK = ".current-task"
FILE_TASK_JSON = "task.json"
FILE_JOURNAL_PREFIX = "journal-"

# Environment override for the developer identity, ahead of the .developer file.
ENV_DEVELOPER = "TRELLIS_DEVELOPER"

# Appended to every "no developer set" error so the two non-obvious sources are
# discoverable from the failure itself.
DEVELOPER_HINT = (
    f"  Or set {ENV_DEVELOPER}=<your-name> in the environment.\n"
    f"  A linked git worktree inherits {DIR_WORKFLOW}/{FILE_DEVELOPER} from its "
    f"main checkout — run init_developer.py there to cover every worktree."
)


# =============================================================================
# Repository & Worktree Dual-Root Resolution
# =============================================================================

_ORIGIN_SECTION_RE = re.compile(
    r'^\s*\[\s*remote\s+"origin"\s*\]\s*(?:[#;].*)?$',
    re.IGNORECASE,
)
_ANY_SECTION_RE = re.compile(r"^\s*\[")
_URL_LINE_RE = re.compile(r"^\s*url\s*=\s*(.+?)\s*$", re.IGNORECASE)


@dataclass(frozen=True)
class TrellisRoots:
    """Resolved code checkout root and `.trellis/` metadata root."""

    code_root: Path
    trellis_root: Path
    has_local_trellis_path: bool = True
    is_shared_main_trellis: bool = False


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
    """Return True when `cur / .trellis` is a usable project Trellis directory.

    Excludes global Trellis stores (such as `~/.trellis/{channels,spec-inject}`)
    and empty/uninitialized `.trellis/` gitlink stubs inside linked worktrees or
    submodules (`.git` regular file), letting Step 2 fall back cleanly to
    `main_worktree_root(cur)`.
    """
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


def _is_symlink_to_main_worktree_trellis(cur: Path) -> bool:
    """Return True when a linked worktree's `.trellis` symlink targets `main_root/.trellis`.

    Spawns 0 git subprocesses when `.trellis` is not a symlink or `.git` is a directory.
    """
    trellis_entry = cur / DIR_WORKFLOW
    if not trellis_entry.is_symlink() or not (cur / ".git").is_file():
        return False
    main_root = main_worktree_root(cur)
    if main_root is None:
        return False
    try:
        return (main_root / DIR_WORKFLOW).resolve() == trellis_entry.resolve()
    except OSError:
        return False


def _normalize_code_root(start: Path) -> Path:
    """Walk upward from `start` to the nearest usable `.trellis` or `.git` root."""
    try:
        resolved_start = start.resolve()
    except OSError:
        return start
    cur = resolved_start
    while True:
        if _is_usable_trellis_dir(cur) or (cur / ".git").exists():
            return cur
        if cur == cur.parent:
            return resolved_start
        cur = cur.parent


normalize_code_root = _normalize_code_root


def _strip_git_config_value(raw: str) -> str:
    in_quote = False
    escaped = False
    out: list[str] = []
    for ch in raw:
        if escaped:
            out.append(ch)
            escaped = False
            continue
        if ch == "\\":
            escaped = True
            continue
        if ch == '"':
            in_quote = not in_quote
            continue
        if not in_quote and ch in ("#", ";"):
            break
        out.append(ch)
    return "".join(out).strip()


def _parse_local_git_url(raw_url: str, base_dir: Path) -> Path | None:
    """Convert a local path or `file://` git remote URL to an existing `Path`."""
    cleaned = raw_url.strip()
    if not cleaned:
        return None
    lower = cleaned.lower()
    if lower.startswith(("http://", "https://", "ssh://", "git://", "git@")):
        return None
    if lower.startswith("file://"):
        parsed = urlparse(cleaned)
        if parsed.netloc and parsed.netloc.lower() != "localhost":
            return None
        decoded = unquote(parsed.path)
        if not decoded:
            return None
        if sys.platform.startswith("win") and re.match(r"^/[A-Za-z]:[\\/]", decoded):
            decoded = decoded[1:]
        candidate = Path(decoded)
    else:
        # Reject SCP-like `user@host:org/repo.git` syntax (while allowing Windows `C:\...`).
        colon_idx = cleaned.find(":")
        slash_idx = min(
            idx for idx in (cleaned.find("/"), cleaned.find("\\"), len(cleaned)) if idx >= 0
        )
        if colon_idx != -1 and colon_idx < slash_idx:
            if not (sys.platform.startswith("win") and colon_idx == 1 and cleaned[0].isalpha()):
                return None
        candidate = Path(os.path.expanduser(cleaned))
        if not candidate.is_absolute():
            candidate = base_dir / candidate

    try:
        resolved = candidate.resolve()
    except OSError:
        return None
    if not resolved.exists():
        return None
    if resolved.name == ".git" and resolved.is_dir():
        return resolved.parent
    return resolved


def _probe_local_clone_trellis_root(repo_dir: Path) -> Path | None:
    """Inspect `.git/objects/info/alternates` and `[remote "origin"]` for a local Trellis origin."""
    git_dir = repo_dir / ".git"
    alternates_file = git_dir / "objects" / "info" / "alternates"
    if alternates_file.is_file():
        try:
            alt_lines = alternates_file.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            alt_lines = []
        for raw_line in alt_lines:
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
            if not alt_resolved.exists():
                continue
            origin_cand = (
                alt_resolved.parent.parent
                if alt_resolved.name == "objects" and alt_resolved.parent.name == ".git"
                else alt_resolved
            )
            origin_roots = find_trellis_roots(origin_cand, _allow_clone_probe=False)
            if origin_roots is not None:
                return origin_roots.trellis_root

    config_file = git_dir / "config"
    if config_file.is_file():
        try:
            cfg_lines = config_file.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            cfg_lines = []
        in_origin = False
        for raw_line in cfg_lines:
            if _ORIGIN_SECTION_RE.match(raw_line):
                in_origin = True
                continue
            if _ANY_SECTION_RE.match(raw_line):
                in_origin = False
                continue
            if not in_origin:
                continue
            url_match = _URL_LINE_RE.match(raw_line)
            if not url_match:
                continue
            url_val = _strip_git_config_value(url_match.group(1))
            local_origin = _parse_local_git_url(url_val, repo_dir)
            if local_origin is None:
                continue
            origin_roots = find_trellis_roots(local_origin, _allow_clone_probe=False)
            if origin_roots is not None:
                return origin_roots.trellis_root

    return None


def _installed_script_trellis_root() -> Path | None:
    """Return `<repo>` when `paths.py` lives at `<repo>/.trellis/scripts/common/paths.py`."""
    candidates = [Path(os.path.abspath(__file__))]
    try:
        resolved_self = Path(__file__).resolve()
        if resolved_self != candidates[0]:
            candidates.append(resolved_self)
    except OSError:
        pass

    for here in candidates:
        if (
            len(here.parents) >= 4
            and here.parents[1].name == DIR_SCRIPTS
            and here.parents[2].name == DIR_WORKFLOW
        ):
            root_cand = here.parents[3]
            if (root_cand / DIR_WORKFLOW / DIR_SCRIPTS).is_dir():
                try:
                    return root_cand.resolve()
                except OSError:
                    return root_cand
    return None


def find_trellis_roots(
    start_path: Path | None = None,
    *,
    _allow_clone_probe: bool = True,
) -> TrellisRoots | None:
    """Discover `(code_root, trellis_root)` walking upward from `start_path` (or CWD).

    Handles:
      1. Direct / tracked / symlinked `.trellis/` directory (0 subprocesses unless symlinked worktree)
      2. Linked git worktree `.git` file fallback via `main_worktree_root(cur)` before ascending
      3. Local git clone (`Workspace: "branch"` / `--shared`) via `alternates` or `origin` URL
      4. Installed `.trellis/scripts/` location fallback when `start_path is None`
    """
    try:
        cur = (start_path or Path.cwd()).resolve()
    except OSError:
        return None

    while True:
        if _is_usable_trellis_dir(cur):
            return TrellisRoots(
                code_root=cur,
                trellis_root=cur,
                has_local_trellis_path=True,
                is_shared_main_trellis=_is_symlink_to_main_worktree_trellis(cur),
            )

        if (cur / ".git").is_file():
            main_root = main_worktree_root(cur)
            if main_root is not None and (main_root / DIR_WORKFLOW).is_dir():
                return TrellisRoots(
                    code_root=cur,
                    trellis_root=main_root,
                    has_local_trellis_path=False,
                    is_shared_main_trellis=True,
                )

        if _allow_clone_probe and (cur / ".git").is_dir():
            clone_trellis_root = _probe_local_clone_trellis_root(cur)
            if clone_trellis_root is not None:
                return TrellisRoots(
                    code_root=cur,
                    trellis_root=clone_trellis_root,
                    has_local_trellis_path=False,
                    is_shared_main_trellis=True,
                )

        if cur == cur.parent:
            break
        cur = cur.parent

    if start_path is None:
        script_root = _installed_script_trellis_root()
        if script_root is not None:
            code_root = _normalize_code_root(Path.cwd())
            has_local = code_root == script_root and _is_usable_trellis_dir(code_root)
            is_shared = (
                code_root != script_root
                or _is_symlink_to_main_worktree_trellis(code_root)
            )
            return TrellisRoots(
                code_root=code_root,
                trellis_root=script_root,
                has_local_trellis_path=has_local,
                is_shared_main_trellis=is_shared,
            )

    return None


def resolve_roots(start_path: Path | None = None) -> TrellisRoots:
    """Resolve `TrellisRoots` from `start_path` (or CWD), falling back to resolved start/CWD."""
    found = find_trellis_roots(start_path)
    if found is not None:
        return found
    fallback = (start_path or Path.cwd()).resolve()
    return TrellisRoots(
        code_root=fallback,
        trellis_root=fallback,
        has_local_trellis_path=_is_usable_trellis_dir(fallback),
        is_shared_main_trellis=False,
    )


def get_code_root(start_path: Path | None = None) -> Path:
    """Return the active code checkout / worktree root."""
    return resolve_roots(start_path).code_root


def get_repo_root(start_path: Path | None = None) -> Path:
    """Find the repository root holding `.trellis/` (`resolve_roots(start_path).trellis_root`)."""
    return resolve_roots(start_path).trellis_root


# =============================================================================
# Developer
# =============================================================================

def _read_developer_file(dev_file: Path) -> str | None:
    """Read the `name=` field out of a .developer file, or None."""
    if not dev_file.is_file():
        return None

    try:
        content = dev_file.read_text(encoding="utf-8")
    except (OSError, IOError):
        return None

    for line in content.splitlines():
        if line.startswith("name="):
            return line.split("=", 1)[1].strip() or None

    return None


def get_developer(repo_root: Path | None = None) -> str | None:
    """Get the developer name for this checkout.

    Resolution order, first hit wins (a CLI `--assignee` flag overrides all of
    it, before this function is ever called):

        1. The ``TRELLIS_DEVELOPER`` environment variable.
        2. ``.trellis/.developer`` in this checkout.
        3. ``.trellis/.developer`` in the main checkout, when this checkout is a
           linked git worktree.

    Step 3 exists because `.developer` is gitignored on purpose — it carries a
    personal identity and no tracked file should. A fresh `git worktree add`
    therefore starts with no identity file of its own, which used to make every
    task.py command fail until init_developer.py was re-run per worktree. The
    main checkout's file is read, never copied: a copy would go stale and shadow
    later changes made in the main checkout.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        Developer name or None if not initialized.
    """
    env_name = os.environ.get(ENV_DEVELOPER, "").strip()
    if env_name:
        return env_name

    if repo_root is None:
        roots = resolve_roots()
        candidates: list[Path] = [roots.code_root]
        if roots.trellis_root != roots.code_root:
            candidates.append(roots.trellis_root)
        main_root = main_worktree_root(roots.code_root)
        if main_root is not None and main_root not in candidates:
            candidates.append(main_root)
        for cand in candidates:
            found = _read_developer_file(cand / DIR_WORKFLOW / FILE_DEVELOPER)
            if found:
                return found
        return None

    local = _read_developer_file(repo_root / DIR_WORKFLOW / FILE_DEVELOPER)
    if local:
        return local

    main_root = main_worktree_root(repo_root)
    if main_root is None:
        return None

    return _read_developer_file(main_root / DIR_WORKFLOW / FILE_DEVELOPER)


def _read_developer_workflow_file(dev_file: Path) -> str | None:
    """Read the `workflow=` field out of a .developer file, or None."""
    if not dev_file.is_file():
        return None

    try:
        content = dev_file.read_text(encoding="utf-8")
    except (OSError, IOError):
        return None

    for line in content.splitlines():
        if line.startswith("workflow="):
            return line.split("=", 1)[1].strip() or None

    return None


def get_developer_workflow(repo_root: Path | None = None) -> str | None:
    """Get the personal workflow override from the .developer file.

    Reads an optional ``workflow=<id>`` line from the gitignored ``.developer``
    file — the per-developer, git-excluded override that outranks the
    team-shared ``default_workflow`` in config.yaml. Linked git worktrees fall
    back to the main checkout's ``.developer`` file, mirroring
    ``get_developer``. Returns None when absent/blank. Never raises.
    """
    if repo_root is None:
        roots = resolve_roots()
        candidates: list[Path] = [roots.code_root]
        if roots.trellis_root != roots.code_root:
            candidates.append(roots.trellis_root)
        main_root = main_worktree_root(roots.code_root)
        if main_root is not None and main_root not in candidates:
            candidates.append(main_root)
        for cand in candidates:
            found = _read_developer_workflow_file(cand / DIR_WORKFLOW / FILE_DEVELOPER)
            if found:
                return found
        return None

    local = _read_developer_workflow_file(repo_root / DIR_WORKFLOW / FILE_DEVELOPER)
    if local:
        return local

    main_root = main_worktree_root(repo_root)
    if main_root is None:
        return None

    return _read_developer_workflow_file(main_root / DIR_WORKFLOW / FILE_DEVELOPER)


def check_developer(repo_root: Path | None = None) -> bool:
    """Check if developer is initialized.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        True if developer is initialized.
    """
    return get_developer(repo_root) is not None


# =============================================================================
# Tasks Directory
# =============================================================================

def get_tasks_dir(repo_root: Path | None = None) -> Path:
    """Get tasks directory path.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        Path to tasks directory.
    """
    if repo_root is None:
        repo_root = get_repo_root()
    return repo_root / DIR_WORKFLOW / DIR_TASKS


# =============================================================================
# Workspace Directory
# =============================================================================

def get_workspace_dir(repo_root: Path | None = None) -> Path | None:
    """Get developer workspace directory.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        Path to workspace directory or None if developer not set.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    developer = get_developer(repo_root)
    if developer:
        return repo_root / DIR_WORKFLOW / DIR_WORKSPACE / developer
    return None


# =============================================================================
# Journal File
# =============================================================================

def get_active_journal_file(repo_root: Path | None = None) -> Path | None:
    """Get the current active journal file.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        Path to active journal file or None if not found.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    workspace_dir = get_workspace_dir(repo_root)
    if workspace_dir is None or not workspace_dir.is_dir():
        return None

    latest: Path | None = None
    highest = 0

    for f in workspace_dir.glob(f"{FILE_JOURNAL_PREFIX}*.md"):
        if not f.is_file():
            continue

        # Extract number from filename
        name = f.stem  # e.g., "journal-1"
        match = re.search(r"(\d+)$", name)
        if match:
            num = int(match.group(1))
            if num > highest:
                highest = num
                latest = f

    return latest


def count_lines(file_path: Path) -> int:
    """Count lines in a file.

    Args:
        file_path: Path to file.

    Returns:
        Number of lines, or 0 if file doesn't exist.
    """
    if not file_path.is_file():
        return 0

    try:
        return len(file_path.read_text(encoding="utf-8").splitlines())
    except (OSError, IOError):
        return 0


# =============================================================================
# Current Task Management
# =============================================================================

def normalize_task_ref(task_ref: str) -> str:
    """Normalize a task ref for stable runtime storage.

    Stored refs should prefer repo-relative POSIX paths like
    `.trellis/tasks/03-27-my-task`, even on Windows. Absolute paths are preserved
    unless they can later be converted back to repo-relative form by callers.
    """
    normalized = task_ref.strip()
    if not normalized:
        return ""

    path_obj = Path(normalized)
    if path_obj.is_absolute():
        return str(path_obj)

    normalized = normalized.replace("\\", "/")
    while normalized.startswith("./"):
        normalized = normalized[2:]

    if normalized.startswith(f"{DIR_TASKS}/"):
        return f"{DIR_WORKFLOW}/{normalized}"

    return normalized


def resolve_task_ref(task_ref: str, repo_root: Path | None = None) -> Path | None:
    """Resolve a task ref to an absolute task directory path inside the repo.

    Returns None when the ref resolves outside `repo_root`. Every reader of the
    active task — `task.py`, the shared hooks, the platform extensions — comes
    through here, so containment is enforced at this one point rather than at
    each call site.

    It matters because a ref is not always something the user typed. It round
    trips through the session pointer under `.trellis/.runtime/sessions/`, and
    `..` segments used to survive that trip intact: `_canonical_task_ref`
    compares lexically, and a lexical `relative_to` accepts
    `<root>/.trellis/tasks/../../../elsewhere` because the string does start
    with the root. The ref was then stored verbatim and replayed on every later
    turn, so `task.py start .trellis/tasks/../../../elsewhere` both rewrote that
    directory's `task.json` and fed its files to the model.

    Resolving here also normalises the path, so callers get a ref without `..`
    to store.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    if "\x00" in task_ref:
        return None

    normalized = normalize_task_ref(task_ref)
    if not normalized:
        return None

    try:
        root = repo_root.resolve()
    except (OSError, RuntimeError, ValueError):
        return None

    try:
        path_obj = Path(normalized)
    except ValueError:
        return None
    if path_obj.is_absolute():
        candidate = path_obj
    elif normalized.startswith(f"{DIR_WORKFLOW}/"):
        candidate = root / path_obj
    else:
        candidate = root / DIR_WORKFLOW / DIR_TASKS / path_obj

    # resolve() collapses `..` and follows symlinks, so a task directory that
    # links outside the repo is refused too. Both sides are resolved because
    # repo_root itself may sit behind a symlink (/tmp on macOS does).
    try:
        resolved = candidate.resolve()
        workflow_real = (root / DIR_WORKFLOW).resolve()
    except (OSError, RuntimeError, ValueError):
        return None

    try:
        resolved.relative_to(root)
        return resolved
    except ValueError:
        pass

    # `.trellis` may itself be a symlink into a store outside the repo (#567).
    # The workflow dir's own real location is then a second legitimate
    # containment base: a ref through that link never left the workflow tree.
    # A ref that escapes BOTH bases (traversal, absolute path elsewhere, a
    # task dir symlinked out of the tree) is still refused.
    try:
        rel = resolved.relative_to(workflow_real)
    except ValueError:
        return None

    # Map back to the in-repo (lexical) form so callers store the same
    # repo-relative ref as in the non-symlinked layout.
    return root / DIR_WORKFLOW / rel


def get_current_task(
    repo_root: Path | None = None,
    platform_input: dict | None = None,
    platform: str | None = None,
) -> str | None:
    """Get current task directory path (relative to repo_root).

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        Relative path to current task directory or None.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    from .active_task import resolve_active_task

    return resolve_active_task(repo_root, platform_input, platform).task_path


def get_current_task_abs(
    repo_root: Path | None = None,
    platform_input: dict | None = None,
    platform: str | None = None,
) -> Path | None:
    """Get current task directory absolute path.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        Absolute path to current task directory or None.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    relative = get_current_task(repo_root, platform_input, platform)
    if relative:
        return resolve_task_ref(relative, repo_root)
    return None


def get_current_task_source(
    repo_root: Path | None = None,
    platform_input: dict | None = None,
    platform: str | None = None,
) -> tuple[str, str | None, str | None]:
    """Get active task source as (`source`, `context_key`, `task_path`)."""
    if repo_root is None:
        repo_root = get_repo_root()

    from .active_task import get_current_task_source as _get_source

    return _get_source(repo_root, platform_input, platform)


def set_current_task(
    task_path: str,
    repo_root: Path | None = None,
    platform_input: dict | None = None,
    platform: str | None = None,
) -> bool:
    """Set current task in session scope.

    Args:
        task_path: Task directory path (relative to repo_root).
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        True on success, False on error.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    from .active_task import set_active_task

    return set_active_task(
        task_path,
        repo_root,
        platform_input=platform_input,
        platform=platform,
    ) is not None


def clear_current_task(
    repo_root: Path | None = None,
    platform_input: dict | None = None,
    platform: str | None = None,
) -> bool:
    """Clear current task in session scope.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        True on success.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    from .active_task import clear_active_task

    clear_active_task(
        repo_root,
        platform_input=platform_input,
        platform=platform,
    )
    return True


def has_current_task(repo_root: Path | None = None) -> bool:
    """Check if has current task.

    Args:
        repo_root: Repository root path. Defaults to auto-detected.

    Returns:
        True if current task is set.
    """
    return get_current_task(repo_root) is not None


# =============================================================================
# Task ID Generation
# =============================================================================

def generate_task_date_prefix() -> str:
    """Generate task ID based on date (MM-DD format).

    Returns:
        Date prefix string (e.g., "01-21").
    """
    return datetime.now().strftime("%m-%d")


# =============================================================================
# Monorepo / Package Paths
# =============================================================================


def get_spec_dir(package: str | None = None, repo_root: Path | None = None) -> Path:
    """Get the spec directory path.

    Single-repo: .trellis/spec
    Monorepo with package: .trellis/spec/<package>

    Uses lazy import to avoid circular dependency with config.py.
    """
    if repo_root is None:
        repo_root = get_repo_root()

    from .config import get_spec_base

    base = get_spec_base(package, repo_root)
    return repo_root / DIR_WORKFLOW / base


def get_package_path(
    package: str,
    repo_root: Path | None = None,
    *,
    code_root: Path | None = None,
) -> Path | None:
    """Get a package's source directory absolute path from config.

    Reads `config.yaml` from `trellis_root` (`repo_root`) and joins the
    configured package path onto `code_root`.

    Returns:
        Absolute path to the package directory, or None if not found.
    """
    if repo_root is None and code_root is None:
        roots = resolve_roots()
        trellis_root = roots.trellis_root
        effective_code_root = roots.code_root
    elif repo_root is None and code_root is not None:
        roots = resolve_roots(code_root)
        trellis_root = roots.trellis_root
        effective_code_root = code_root
    else:
        assert repo_root is not None
        trellis_root = repo_root
        effective_code_root = code_root if code_root is not None else repo_root

    from .config import get_packages

    packages = get_packages(trellis_root)
    if not packages or package not in packages:
        return None

    info = packages[package]
    if isinstance(info, dict):
        rel_path = info.get("path", package)
    else:
        rel_path = str(info)

    return effective_code_root / rel_path


# =============================================================================
# Main Entry (for testing)
# =============================================================================

if __name__ == "__main__":
    repo = get_repo_root()
    print(f"Repository root: {repo}")
    print(f"Developer: {get_developer(repo)}")
    print(f"Tasks dir: {get_tasks_dir(repo)}")
    print(f"Workspace dir: {get_workspace_dir(repo)}")
    print(f"Journal file: {get_active_journal_file(repo)}")
    print(f"Current task: {get_current_task(repo)}")
