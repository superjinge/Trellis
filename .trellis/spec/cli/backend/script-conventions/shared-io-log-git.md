# Script Conventions — Shared Modules (`io`, `log`, `git`)

## Shared Module API Reference

### `common/io.py` — File I/O

The single source of truth for all JSON file operations. Replaces 8 duplicated `_read_json_file` and 5 duplicated `_write_json_file` functions. It also owns `write_text_atomic`, the same never-truncate-in-place guarantee for the Markdown state files (`journal-*.md`, `index.md`) that hold durable session state.

| Function | Signature | Returns | Error Behavior |
|----------|-----------|---------|----------------|
| `read_json` | `(path: Path) -> dict \| None` | Parsed dict, or `None` | Returns `None` on `FileNotFoundError`, `JSONDecodeError`, `OSError`, `UnicodeDecodeError` |
| `read_json_checked` | `(path: Path) -> tuple[dict \| None, str \| None]` | `(data, None)`, or `(None, reason)` | `reason` is one of the `JSON_READ_*` constants; compare against the constant, never the literal (see the value table below) |
| `describe_json_read_failure` | `(path: Path, reason: str \| None) -> tuple[str, str]` | `(what happened, what to do)` | Never raises; unknown reasons get a generic pair |
| `write_json` | `(path: Path, data: dict) -> bool` | `True` on success | Returns `False` on `OSError`, `IOError` |
| `write_text_atomic` | `(path: Path, text: str) -> bool` | `True` on success | Returns `False` on `OSError`; unlinks the temp file and re-raises on `BaseException` (Ctrl-C) |

`read_json_checked` reason constants and the values they carry:

| Constant | Value | Raised by |
|----------|-------|-----------|
| `JSON_READ_MISSING` | `"missing"` | `FileNotFoundError` |
| `JSON_READ_UNDECODABLE` | `"undecodable"` | `UnicodeDecodeError` — the bytes are not UTF-8 |
| `JSON_READ_UNREADABLE` | `"unreadable"` | any other `OSError` (permissions, I/O) |
| `JSON_READ_INVALID` | `"invalid"` | `json.JSONDecodeError` |
| `JSON_READ_NOT_OBJECT` | `"not-object"` | parsed, but the top level is not a dict |
| `JSON_READ_EMPTY` | `"empty"` | parsed to `{}` — carries none of the fields callers read |

**Contracts**:
- Always uses `encoding="utf-8"` and `ensure_ascii=False`
- `write_json` outputs with `indent=2` (pretty-printed)
- Callers must check return value — no exceptions are raised
- **Tolerant vs safety-sensitive reads.** `read_json` is for *optional* reads
  only: it collapses missing, invalid and unreadable into one `None`, so a
  caller cannot report which happened. Any caller that is about to overwrite
  the file it just read, or whose failure the user must act on, uses
  `read_json_checked` + `describe_json_read_failure` and prints both the file
  and the failure class. Exiting non-zero with empty output — the pre-0.6.14
  behavior of `task.py set-branch` / `set-base-branch` / `set-scope` /
  `set-meta` on a corrupt `task.json` — is not an acceptable failure mode.
- **Every `write_json` return is checked.** A success message printed after an
  unchecked write is a false report: writes are atomic, so a failed write left
  the old content in place and the user believes the new value landed.
  Safety-sensitive writes fail the command (non-zero exit, naming the file and
  which side of a two-file change did land); genuinely optional writes warn on
  stderr. `task.py list` staying silent about a task it skipped counts as a
  safety failure too — the task disappears from every listing with no
  diagnostic, so `tasks.py:load_task` warns on stderr for a `task.json` that
  exists but cannot be loaded (a directory with no `task.json` stays silent).
- Session runtime files go through `write_json` as well: `active_task.py`'s
  private `_write_json` only adds the `mkdir(parents=True)` the runtime
  directory needs and then delegates, so session pointers get the same
  never-truncate-in-place guarantee as `task.json`.
- `write_json` is atomic: it writes to a temp file in `path.parent`
  (`tempfile.mkstemp`) then `os.replace(tmp, path)`. It never
  `path.write_text()`s over the target in place. A crash or Ctrl-C mid-write
  leaves the existing file intact instead of truncated. On failure the tmp
  file is unlinked; a `BaseException` (e.g. `KeyboardInterrupt`) is re-raised,
  while `OSError`/`IOError` from the write itself are caught and return
  `False` as before. This matters for `task.json`: a truncated file reads
  back as `None` from `read_json`, which makes the task silently vanish from
  `task.py list`. See [Filesystem Safety](../filesystem-safety.md#1-atomic-writes--never-truncate-a-state-file-in-place).

### `common/log.py` — Terminal Output

| Export | Type | Description |
|--------|------|-------------|
| `Colors` | class | ANSI codes: `RED`, `GREEN`, `YELLOW`, `BLUE`, `CYAN`, `DIM`, `NC` |
| `colored(text, color)` | function | Wrap text with color + reset |
| `log_info(msg)` | function | `[INFO]` prefix (blue) |
| `log_success(msg)` | function | `[SUCCESS]` prefix (green) |
| `log_warn(msg)` | function | `[WARN]` prefix (yellow) |
| `log_error(msg)` | function | `[ERROR]` prefix (red) |

All `log_*` functions print to **stdout** (not stderr). Use `print(..., file=sys.stderr)` for stderr output.

### `common/git.py` — Git Command Wrapper

```python
def run_git(args: list[str], cwd: Path | None = None) -> tuple[int, str, str]
```

- Prepends `git -c i18n.logOutputEncoding=UTF-8` to all commands (cross-platform UTF-8)
- Uses `encoding="utf-8", errors="replace"` for subprocess output
- Returns `(1, "", error_message)` on exception (never raises)
- Backward-compatible alias in `git_context.py`: `_run_git_command = run_git`

```python
def resolve_default_branch(repo_root: Path) -> str | None
def branch_exists_locally(branch: str, repo_root: Path) -> bool
def current_branch_name(repo_root: Path) -> str | None
def has_git_remote(repo_root: Path) -> bool
```

- `resolve_default_branch()` tries the local `refs/remotes/origin/HEAD`
  symbolic ref first (no network access), then falls back to
  `git remote show origin` (`HEAD branch: <name>`, which may hit the network
  but also repairs a missing/stale symbolic-ref). Returns `None` when neither
  resolves — callers fall back to their own pre-existing behavior.
- `task_store.py:cmd_create` stamps `task.json.base_branch` from
  `resolve_default_branch()`, falling back to the checked-out branch
  (`git branch --show-current`, or `"main"`) only when the default can't be
  resolved. This fixes creating a task from a feature branch mis-recording
  that feature branch as the PR target (#399).
- `branch_exists_locally()` checks `git rev-parse --verify --quiet
  refs/heads/<branch>`. `task_context.py:cmd_validate` and
  `task_store.py:cmd_archive` call it against `task.json.branch` and print a
  yellow warning (not a failure/block) when the recorded branch no longer
  exists locally — the common case is the branch was already merged and
  deleted upstream.
- `current_branch_name()` returns `git branch --show-current` or `None`;
  detached HEAD and "not a git repository" both come back as `None`, and
  callers must treat them the same — there is no branch worth recording.
- `has_git_remote()` (`git remote`, non-empty) is only used as half of the
  PR-backed predicate below.

```python
def main_worktree_root(repo_root: Path) -> Path | None
```

- Returns the main working tree's root when `repo_root` is a **linked** git
  worktree, and `None` in the main working tree itself, outside a git
  repository, and for a linked worktree of a bare repo.
- The main root comes from the **first record of
  `git worktree list --porcelain`**, compared against `rev-parse
  --show-toplevel` (equal means this *is* the main working tree). A `bare`
  attribute on that first record is the bare case.
- Do **not** re-derive this from the `.git` layout by taking the parent of
  `--git-common-dir`. For a bare repo nested in an unrelated checkout
  (`~/repos/project.git` under a `~/repos` that is itself a repo) that parent
  is a real checkout with a real `.developer`, so the wrong answer is
  indistinguishable from the right one and identity leaks between
  repositories. Covered by `[worktree-identity] a bare repo nested inside an
  unrelated checkout does not leak that checkout's identity`.
- Memoized per `repo_root` for the life of the process: a checkout cannot
  become a worktree mid-run, and the answer costs two subprocesses on a path
  that is consulted several times per command.

#### Developer identity resolution

`.trellis/.developer` is gitignored on purpose — it carries a personal
identity and **no tracked file may carry one**. A fresh `git worktree add`
therefore has no identity file, so `paths.get_developer()` resolves in a fixed
order, first hit wins:

1. `TRELLIS_DEVELOPER` environment variable (non-empty after strip).
2. `.trellis/.developer` in this checkout.
3. `.trellis/.developer` in the main checkout, when this is a linked worktree
   (`main_worktree_root()`).

A CLI `--assignee` overrides all three — it is applied by the command before
`get_developer()` is consulted. Step 3 **reads and never copies**: writing the
inherited name into the worktree would go stale and shadow later changes in
the main checkout. Steps 2 and 3 are skipped entirely when step 1 hits, so no
git subprocess runs on the common path.

Every "no developer set" error appends `paths.DEVELOPER_HINT`, which names the
env var and the worktree-inheritance behavior — the two sources a user cannot
guess from `init_developer.py` alone.

#### `task.json.branch` lifecycle

`branch` names the feature branch the work was done on; `base_branch` names
the branch a PR targets. They must differ for PR-backed work.

- `task.py start` (`task.py:_record_start_state`) records
  `current_branch_name()` into `branch` **only when the field is empty**, in
  the same read/write that flips `planning → in_progress`. An explicit
  `set-branch` therefore survives re-starting a task. On detached HEAD or
  outside git it prints a note and records nothing; the start still succeeds.
  When the recorded branch equals `base_branch` it is written anyway (the
  value is true) and a warning says archive will refuse that shape.
- `task.py archive` (`task_store.py:_validate_branch_metadata`) runs before
  any mutation and refuses, exit 1, when either
  (a) `branch` is empty while `base_branch` is set **and** the repo has a
  remote — the pragmatic definition of "PR-backed": a task created expecting a
  PR whose branch was simply never written down; or
  (b) `branch == base_branch`.
  Both errors name the repair command (`task.py set-branch` /
  `set-base-branch`) — hand-editing `task.json` is never the documented path.
  `--skip-branch-validation` bypasses both for tasks that were never
  PR-backed; it does not suppress the stale-branch warning.
- Local-only repos (no remote) and tasks without a `base_branch` skip the
  missing-branch check entirely.
- Note how wide (a) actually is: `cmd_create` stamps `base_branch` on every
  task, so in a repo with a remote the predicate reduces to "every task must
  have a `branch`". Tasks created before start-time recording landed carry
  `branch: null` and are refused until repaired — repair with `set-branch`,
  or pass `--skip-branch-validation` per archive.
- Repairing an **already-archived** task works the same way, but the bare task
  name no longer resolves; pass the archive path explicitly:
  `task.py set-branch .trellis/tasks/archive/<YYYY-MM>/<task> <branch>`.
