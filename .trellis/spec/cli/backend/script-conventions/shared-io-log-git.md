# Script Conventions — Shared Modules (`io`, `log`, `git`)

## `common/io.py` — File I/O

Single source of truth for JSON operations and atomic Markdown state writes (`journal-*.md`, `index.md`). Always uses `encoding="utf-8"`, `ensure_ascii=False`, `indent=2`, and never raises on I/O errors.

| Function | Signature | Behavior |
| --- | --- | --- |
| `read_json` | `(path: Path) -> dict \| None` | Optional reads only; collapses missing/invalid/unreadable/non-UTF-8 into `None` |
| `read_json_checked` | `(path: Path) -> tuple[dict \| None, str \| None]` | Returns `(data, None)` or `(None, reason)` using `JSON_READ_*` constants |
| `describe_json_read_failure` | `(path: Path, reason: str \| None) -> tuple[str, str]` | Returns `(what_happened, remedy)`; never raises |
| `write_json` | `(path: Path, data: dict) -> bool` | Atomic temp file in `path.parent` + `os.replace`; returns `False` on `OSError`/`IOError` |
| `write_text_atomic` | `(path: Path, text: str) -> bool` | Same atomic guarantee for text; unlinks temp and re-raises `BaseException` (Ctrl-C) |

`read_json_checked` constants (compare against constants, never literals):
- `JSON_READ_MISSING` (`"missing"`) — `FileNotFoundError`
- `JSON_READ_UNDECODABLE` (`"undecodable"`) — `UnicodeDecodeError` (non-UTF-8 bytes)
- `JSON_READ_UNREADABLE` (`"unreadable"`) — other `OSError`
- `JSON_READ_INVALID` (`"invalid"`) — `json.JSONDecodeError`
- `JSON_READ_NOT_OBJECT` (`"not-object"`) — valid JSON, non-dict root
- `JSON_READ_EMPTY` (`"empty"`) — `{}`

Contracts:
- **Tolerant vs safety-sensitive reads**: any caller overwriting a file it read or reporting an actionable error uses `read_json_checked` + `describe_json_read_failure`, naming file and failure class.
- **Always check `write_json` return**: atomic failure leaves old content intact, so unchecked writes print false success. Safety-sensitive writes exit non-zero naming the file (and which side of a two-file write landed).
- `tasks.py:load_task` warns on stderr when an existing `task.json` fails to load (absent `task.json` stays silent).
- `active_task.py`'s `_write_json` ensures parent dirs exist and delegates to `write_json`.
- See [Filesystem Safety](../filesystem-safety.md#1-atomic-writes--never-truncate-a-state-file-in-place).

## `common/log.py` — Terminal Output

Exports `Colors` (`RED`, `GREEN`, `YELLOW`, `BLUE`, `CYAN`, `DIM`, `NC`), `colored(text, color)`, and `log_info` / `log_success` / `log_warn` / `log_error`. All `log_*` write to **stdout**; use `print(..., file=sys.stderr)` for stderr.

## `common/git.py` — Git Command Wrapper

```python
def run_git(args: list[str], cwd: Path | None = None, timeout: float | None = None) -> tuple[int, str, str]
```

Prepends `git -c i18n.logOutputEncoding=UTF-8`, decodes `utf-8` with `errors="replace"`, and returns `(1, "", str(e))` on exception (never raises). `git_context.py` aliases `_run_git_command = run_git`. Also provides `run_git_retry_index_lock` (bounded ~1.5 s backoff for transient `.git/index.lock`), `stderr_indicates_index_lock`, `index_lock_path`, and `current_head_commit`.

### Branch & Remote Helpers

- `resolve_default_branch(repo_root) -> str | None`: checks local `refs/remotes/origin/HEAD` first (no network), then falls back to `git remote show origin` (may hit network). `task_store.py:cmd_create` stamps `task.json.base_branch` from it, falling back to `git branch --show-current` or `"main"`.
- `branch_exists_locally(branch, repo_root) -> bool`: `rev-parse --verify --quiet refs/heads/<branch>`. Missing branch emits a yellow warning (non-blocking) in `validate` and `archive`.
- `current_branch_name(repo_root) -> str | None`: `git branch --show-current`; detached HEAD and non-git both return `None`.
- `has_git_remote(repo_root) -> bool`: `git remote` non-empty.

### `main_worktree_root(repo_root: Path) -> Path | None`

Returns the main working tree's root for a **linked** worktree; returns `None` for the main working tree itself, non-git dirs, and linked worktrees of a bare repo.

- **`O(1)` fast path**: when both `GIT_DIR` and `GIT_WORK_TREE` are unset and `(repo_root / ".git").is_dir()` is true, memoize and return `None` immediately with zero git subprocesses. (A bare repo or linked worktree has no `.git` directory inside the working tree — linked worktrees use a `.git` file — so this preserves bare-repo safety.)
- **Fallback probe** (`_probe_main_worktree_root`): parses the first record of `git worktree list --porcelain` against `rev-parse --show-toplevel` (equal → main checkout; `bare` attribute on first record → `None`). Never derive the main root as `parent(--git-common-dir)`: a bare repo nested inside an unrelated checkout (`~/repos/project.git` under repo `~/repos`) leaks that checkout's `.developer`.
- Memoized per `repo_root` for the process lifetime.

## Developer Identity Resolution

`.trellis/.developer` is gitignored. `paths.get_developer()` resolves first hit wins (CLI `--assignee` overrides all three):
1. `TRELLIS_DEVELOPER` env var (non-empty after strip) — skips steps 2–3 (zero git calls).
2. `.trellis/.developer` in current checkout.
3. `.trellis/.developer` in `main_worktree_root()` (read-only — **never copy** into the worktree, which goes stale).

All "no developer set" errors append `paths.DEVELOPER_HINT`.

## `task.json.branch` Lifecycle

- **`task.py start`** (`_record_start_state`): writes `current_branch_name()` into `branch` only when empty (preserves explicit `set-branch`), atomically with `planning → in_progress`. Detached HEAD / non-git prints a note and continues. If `branch == base_branch`, writes it anyway and warns that `archive` will refuse.
- **`task.py archive`** (`task_store.py:_validate_branch_metadata`): refuses (exit 1) before any mutation if:
  1. `branch` is empty while `base_branch` is set **and** `has_git_remote(repo_root)` is true (since `cmd_create` stamps `base_branch`, this covers every task in a repo with a remote); or
  2. `branch == base_branch`.
- Both errors name `task.py set-branch` / `set-base-branch` (never suggest hand-editing JSON). `--skip-branch-validation` bypasses both checks (does not suppress stale-branch warning).
- Repair an archived task by passing its full archive path: `task.py set-branch .trellis/tasks/archive/<YYYY-MM>/<task> <branch>`.
