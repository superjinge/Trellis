# Script Conventions — Git Interaction & Staging Safety

All auto-staging / auto-committing of `.trellis/` paths must go through `common/safe_commit.py`.

## Absolute Prohibition: Never Blanket-Stage

NEVER run `git add -A`, `git add .`, or `git add .trellis/` — in any language, script, release step, or ad-hoc human/AI commit. Always stage by precise path.

Unscoped `.trellis/` staging is a bug class across three triggers:
1. Session auto-commit (`add_session.py:_auto_commit_workspace`) → `safe_trellis_paths_to_add`.
2. Release pre-commit (`release.js`) → precise pathspec excluding `.trellis/`.
3. Ad-hoc human/AI commit → `git status`, then `git add <path>` per file.

Two of the three bypass `safe_commit.py`; the repository-wide rule closes those hatches.

### Parity Invariant

When given `task_name`, a staging helper MUST NOT run `tasks_dir.iterdir()`. It stages only the named task dir (active or archived) plus explicitly passed children.

- Both `safe_trellis_paths_to_add(..., task_name=...)` and `safe_archive_paths_to_add(..., task_name=...)` obey this. Legacy `task_name=None` branches are dormant; live callers pass `task_name`.
- When current task cannot be resolved (0 or ≥2 parallel sessions), `add_session.py:_auto_commit_workspace` does NOT fall back to the wide scan — it filters out every `.trellis/tasks/` path and stages only the developer's journal/index.

## Canonical Helpers

| Helper | Source | Purpose |
| --- | --- | --- |
| `safe_trellis_paths_to_add(repo_root, task_name=None)` | `templates/trellis/scripts/common/safe_commit.py` | Developer journal files + `index.md`, plus ONLY `task_name` dir when passed |
| `safe_archive_paths_to_add(repo_root, task_name=None, modified_children=None, archived_task_dir=None)` | `templates/trellis/scripts/common/safe_commit.py` | Exact `archived_task_dir` + explicitly passed `modified_children` dirs |
| `safe_git_add(paths, repo_root)` | `templates/trellis/scripts/common/safe_commit.py` | Single plain `git add -- <paths>`; never `-f`. Returns `(success, used_force=False, stderr)` |
| `print_gitignore_warning(paths)` | `templates/trellis/scripts/common/safe_commit.py` | Single source of truth for `.gitignore` warning + AI-defense negative example |
| `get_session_auto_commit(repo_root)` | `templates/trellis/scripts/common/config.py` | Reads `session_auto_commit` from `.trellis/config.yaml` (default `True`) |

Live callers: `add_session.py:_auto_commit_workspace`, `task_store.py:_auto_commit_archive`.

## No `git add -f` Retry Anywhere

- Wide `git add -f .trellis/` pulls in `.trellis/.backup-*/`, `.trellis/worktrees/`, `.trellis/.template-hashes.json`, `.trellis/.runtime/`, and caches — strictly forbidden.
- Narrow auto `-f` is also forbidden: gitignoring `.trellis/` is explicit user intent.
- `safe_git_add` runs `git add -- <paths>` once with no retry and no `-f`. `used_force` stays `False` in all code paths (signature compat only).
- Whitelist includes only paths existing on disk.
- On `ignored by` stderr, call `print_gitignore_warning(paths)`. It MUST contain the literal negative example so AI agents do not reinvent `-f`:
  ```text
  [WARN] Do NOT use `git add -f .trellis/` — it pulls in backups, worktrees,
  [WARN] and runtime caches that should never be committed.
  ```

### `session_auto_commit` Gate

Read exclusively via `get_session_auto_commit(repo_root)` (never a custom YAML reader):
- `true` (default): stage and commit via helpers above.
- `false`: write files to disk, skip all `git` subprocesses, exit 0.

## Archive Destination Scope

`safe_archive_paths_to_add(repo_root, task_name=None, modified_children=None, archived_task_dir=None) -> list[str]` accepts the concrete destination `Path` returned by the archive move; `_auto_commit_archive(task_name, repo_root, archived_task_dir, modified_children=None) -> bool` forwards it.

- Convert `archived_task_dir.relative_to(repo_root).as_posix()`. Never re-read the clock after moving, and never fall back to `.trellis/tasks/archive`.
- Other archived tasks' staged and unstaged edits stay untouched with their original index state.
- Tracked source: source deletions and exact destination commit together. Never-tracked source: commit only destination paths (no moved-away source pathspec).
- Commit error contract: `task.py archive` returns success on skipped/blocked commit only when source was untracked. If tracked files moved and the bookkeeping commit fails, exit non-zero ("Resolve `git status` before continuing").

## Session Recording State Machine (`add_session.py`)

Key functions: `parse_commit_tokens`, `parse_subject_overrides`, `resolve_commit_subject`, `build_commit_evidence`, `escape_markdown_cell`, `compute_record_fingerprint`, `render_marker`, `classify_record`, `resolve_next_session`, `_auto_commit_workspace`.

CLI flags: repeatable `--commit-subject OID=SUBJECT`, optional `--idempotency-key <key>`.

### Commit Evidence Contract

- `--commit` tokens must match `^[0-9a-fA-F]{7,40}$`; `--commit -` records `(No commits - planning session)` with no git resolution.
- Resolve each OID with `git show -s --format=%s <oid>^{commit} --` (argv, never shell; peeled to `commit` so hex refs cannot resolve to trees).
- Unresolved OID fails before touching journal or index unless given a 1:1 non-empty `--commit-subject OID=SUBJECT`. Extra/duplicate/empty overrides exit 1. Escape `|` and newlines via `escape_markdown_cell`. Never substitute `(see git log)` or generic placeholders.

### Fingerprint & Idempotency Contract

- v2 marker: `<!-- trellis-session: v=2 fp=<16-hex-sha256> -->` directly under `## Session N:`.
- Hash normalized semantic inputs (developer, title, summary, package, branch, resolved commits + subjects, changes, extra content, tests, next steps, idempotency key). **Calendar date is excluded** so retries across midnight still match; v1 unversioned markers remain readable via the entry's `**Date**:` line but are never written.
- Marker matches only **uncommitted** entries in this worktree. Once present in `git show HEAD:<journal>`, an identical run without `--idempotency-key` starts a new session with next `generation` (generation 0 omits the field). With `--idempotency-key` (`[A-Za-z0-9._-]{1,64}`), an already-committed match exits 0 ("already recorded").

### One-Way Transitions & Error Matrix

`classify_record` states: `absent` → atomically append marked entry → `journal-recorded` → write index row → `index-recorded` → scoped stage & commit → `committed`. Both writes use `io.write_text_atomic` ([Filesystem Safety](../filesystem-safety.md#1-atomic-writes--never-truncate-a-state-file-in-place)).

- Ambiguous duplicate marker, marker without `## Session N:` heading, or missing index row when `Total Sessions` already passed it → exit 1, change nothing.
- `_auto_commit_workspace` returns `COMMIT_DONE`, `COMMIT_SKIPPED`, `COMMIT_BLOCKED`, or `COMMIT_FAILED`.
  - `COMMIT_SKIPPED` (`session_auto_commit: false`) and `COMMIT_BLOCKED` (gitignored `.trellis/` or not a git repo) exit 0.
  - `COMMIT_FAILED` exits 1 and prints `[BLOCKED] Checkpoint:` naming session, journal file, and resumability.
  - After a reported-successful commit, verify the marker exists in `HEAD:<journal>`; otherwise emit the same checkpoint and exit 1.

### Cross-Branch Session Numbering

`resolve_next_session` returns `max(...) + 1` across working tree (index `Total Sessions` + all local `journal-*.md` headings) and recorded refs from `for-each-ref` (HEAD, local default branch, other local heads, remote-tracking refs), capped at `MAX_CONVERGENCE_REFS`, read via a single `git grep`. Resolve default branch locally only (`refs/remotes/origin/HEAD`, then `main`/`master`) — never call `resolve_default_branch`'s network `git remote show origin` fallback on this hot path.

## Required Tests

- `add-session.integration.test.ts` (real `python3` + real git repos): subject resolution/escaping, unresolved-OID fail-before-write (journal byte-unchanged), `--commit-subject`, `--commit -`, `session_auto_commit: false`, rotation, fault injection + retry convergence at append/index/commit, committed repeat → new session, `--idempotency-key` no-op, concurrent-branch numbering, malformed marker, staging scope staying inside current task dir.
- `task-archive-scope.integration.test.ts`: other archived tasks' staged/unstaged edits stay outside HEAD with original index state; never-tracked task still auto-commits.
- `safe_commit` invariants: excludes `.backup-*`, `worktrees/`, `.template-hashes.json`, `.runtime`, `.cache/`; `used_force` is never `True`; warning contains ``Do NOT use `git add -f .trellis/` ``.
