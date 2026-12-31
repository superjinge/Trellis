# Script Conventions — Git Interaction & Staging Safety

## Git interaction in scripts

Scripts that auto-stage / auto-commit `.trellis/` paths must go through the
canonical `common/safe_commit.py` helpers. Hand-rolled `git add -A` /
`git add -f` calls have caused real-user data incidents and are forbidden.

### Absolute prohibition: never blanket-stage (`git add -A` / `git add .` / `git add .trellis/`)

> **In this repository, NEVER run `git add -A`, `git add .`, or `git add .trellis/`
> — in any language, any script, any person, any AI. Always stage by precise path.**

Staging `.trellis/` is only ever allowed via one of two precise routes:

1. **`common/safe_commit.py`'s precise allowlist** — for all Python auto-commits
   (`add_session.py`, `task.py archive`).
2. **`release.js`'s precise pathspec** — for release commits. The pre-release
   sweep MUST exclude `.trellis/` (see `release-process.md`).

For a human/AI assembling an ad-hoc commit: `git status` first, then
`git add <path>` per file. Never blanket-stage.

#### Why: "unscoped `.trellis` staging" is a bug CLASS, not one bug (#303)

The same defect — auto-staging more of `.trellis/` than the current scope —
recurs across **three independent triggers**, and a fix to one does not
propagate to the others:

| Trigger | Site | Staging route |
|---|---|---|
| Session auto-commit | `add_session.py:_auto_commit_workspace` | `safe_trellis_paths_to_add` (Python) |
| Release pre-commit | `release.js` "chore: pre-release updates" | `git add -A` pathspec (Node) |
| Ad-hoc human/AI commit | manual `git add -A` / `git add .` | none — pure behavior |

v0.5.14 fixed only the `task.py archive` symptom (`safe_archive_paths_to_add`).
The session helper kept the wide `tasks_dir.iterdir()` scan, and the release
script + ad-hoc human/AI commits never went through the Python layer at all —
so the class re-surfaced (#303 plus 3 live recurrences in one session). Two of
the three triggers (release, ad-hoc) bypass `safe_commit.py` entirely; the
prohibition above is what closes those two escape hatches.

#### Parity invariant (enforced by code + tests)

> **Any staging helper, when given a `task_name`, MUST NOT do a
> `tasks_dir.iterdir()` full scan over all task dirs.** It stages ONLY the
> named task dir (active or archived) plus explicitly-passed children.

This holds for both `safe_trellis_paths_to_add(..., task_name=...)` and
`safe_archive_paths_to_add(..., task_name=...)`. The legacy no-`task_name`
wide branches exist only for backwards-compat and are dormant: every live
caller passes `task_name`. When the current task cannot be resolved (0 or ≥2
parallel sessions), `add_session.py:_auto_commit_workspace` does NOT fall back
to the wide scan — it stages only the developer's journal/index and skips
every task dir, so the parallel-window case can never silently re-open the
wide scope.

### Canonical helpers

| Helper | Source | Purpose |
|---|---|---|
| `safe_trellis_paths_to_add(repo_root, task_name=None)` | `templates/trellis/scripts/common/safe_commit.py:safe_trellis_paths_to_add` | Path whitelist for `add_session.py` — current developer's journal files + index.md, and (when `task_name` is passed) ONLY the current task dir. Callers MUST pass `task_name` so parallel-window dirty task dirs never leak into the session commit (#303). |
| `safe_archive_paths_to_add(repo_root, task_name=None, modified_children=None, archived_task_dir=None)` | `templates/trellis/scripts/common/safe_commit.py:safe_archive_paths_to_add` | Path whitelist for `task.py archive` — exact archive destination + explicitly-passed `modified_children` task dirs (parent/child relationship updates). Callers MUST pass `task_name` and `archived_task_dir`. |
| `safe_git_add(paths, repo_root)` | `templates/trellis/scripts/common/safe_commit.py:safe_git_add` | Plain `git add -- <paths>`; never `-f`. Returns `(success, used_force=False, stderr)` |
| `print_gitignore_warning(paths)` | `templates/trellis/scripts/common/safe_commit.py:print_gitignore_warning` | Single source of truth for the "ignored by .gitignore" warning, including the AI-defense negative example |
| `get_session_auto_commit(repo_root)` | `templates/trellis/scripts/common/config.py:get_session_auto_commit` | Reads `session_auto_commit` from `.trellis/config.yaml` (default `True`) |

Callers using this contract: `add_session.py:_auto_commit_workspace` and
`task_store.py:_auto_commit_archive` (invoked from `task.py archive`).

### Scenario: Archive destination scope (#630)

#### 1. Scope / Trigger

`task.py archive` must preserve edits in every other archived task, including
edits already staged by the developer. A pathspec-scoped commit still leaks
unrelated edits if the pathspec names the whole archive root.

#### 2. Signatures

`safe_archive_paths_to_add(repo_root, task_name=None, modified_children=None,
archived_task_dir=None) -> list[str]` accepts the destination `Path` returned by
the archive move. `_auto_commit_archive(task_name, repo_root,
archived_task_dir, modified_children=None) -> bool` forwards that path.

#### 3. Contracts

With `task_name`, stage only `archived_task_dir` plus explicitly modified child
task directories. The destination is converted to a repo-relative POSIX
pathspec. Source deletions remain the caller's responsibility. The legacy
no-`task_name` mode retains its wider scope; live archive callers pass both
the task name and destination. Never infer the destination month by reading
the clock again after the move.

#### 4. Validation & Error Matrix

| Condition | Required behavior |
| --- | --- |
| Another archived task has staged edits | Excluded from archive commit; edits remain staged |
| Another archived task has unstaged edits | Excluded from staging and commit; edits remain unstaged |
| Source task was tracked | Source deletions and exact destination land together |
| Source task was never tracked | Commit only destination paths; no moved-away source pathspec (#629) |
| No destination passed in scoped helper mode | Do not fall back to staging the archive root |

#### 5. Good / Base / Bad Cases

Base: archiving task-a commits its move and updated task metadata. Good:
task-b's archived PRD stays dirty with its original index state. Bad: staging
`.trellis/tasks/archive` also captures task-b's unrelated PRD edits.

#### 6. Tests Required

`task-archive-scope.integration.test.ts` uses real temporary git repositories
to assert that both staged and unstaged archived-task edits stay outside HEAD
and retain their index state, and that a never-tracked task still auto-commits.
Existing archive tests cover tracked source deletions and active task scope.

#### 7. Wrong vs Correct

Wrong: append `.trellis/tasks/archive` when `task_name` is known. Correct:
append `archived_task_dir.relative_to(repo_root).as_posix()` using the concrete
destination already returned by the move.

### Anti-pattern: AI-invented `git add -f .trellis/`

A real user incident (pre-0.5.10): a project's `.gitignore` listed `.trellis/`
as a company-wide template. When the auto-commit hit `ignored by .gitignore`,
the AI agent driving the workflow "fixed" the failure by retrying with
`git add -f .trellis/`. That fan-out included every ignored subtree
(`.trellis/.backup-*/`, `.trellis/worktrees/`, `.trellis/.template-hashes.json`,
`.trellis/.runtime/`), committing 548 files / 83474 lines of caches and
backups before anyone noticed.

The root cause is generic fallback hint text in scripts, e.g. "run
`git add .trellis && git commit`" — AI agents see "ignored by" and reinvent
`-f` to bypass `.gitignore`, even when no human author would do that.

### Anti-pattern: scripts auto-`-f`-ing on narrow paths

0.5.10's first attempt at fixing the AI-invented `-f` was to have scripts
themselves run `git add -f` against a narrow whitelist (journal files, task
dirs). That was reverted in 0.5.11 because it still violates user `.gitignore`
intent — putting `.trellis/` in `.gitignore` is an explicit signal "do not
track this." A script silently bypassing that with `-f`, even on a narrow
path list, is unacceptable.

The wider-grain `git add -f .trellis/` stays forbidden, AND the narrow-grain
auto `-f` is gone. There is no `-f` retry anywhere in the auto-commit path.

### Pattern: path whitelist + plain `git add` + warn-and-skip

```python
# add_session.py / task.py archive
from common.safe_commit import (
    safe_trellis_paths_to_add,
    safe_git_add,
    print_gitignore_warning,
)
from common.config import get_session_auto_commit

def _auto_commit_workspace(repo_root: Path) -> str:
    # Returns COMMIT_DONE / COMMIT_SKIPPED / COMMIT_BLOCKED / COMMIT_FAILED.
    # The caller turns COMMIT_FAILED into a non-zero exit + checkpoint; see
    # "Session recording is a resumable state machine" below.
    if not get_session_auto_commit(repo_root):
        print("[OK] session_auto_commit: false — skipping git stage/commit.",
              file=sys.stderr)
        return COMMIT_SKIPPED

    # Scope staging to the CURRENT task only (#303) — never iterdir all tasks.
    current = get_current_task(repo_root)
    if current:
        paths = safe_trellis_paths_to_add(repo_root, task_name=Path(current).name)
    else:
        # Task unknown (0 / >=2 parallel sessions): stage journal/index only,
        # drop every task dir — do NOT re-open the wide scan.
        paths = [
            p for p in safe_trellis_paths_to_add(repo_root, task_name=None)
            if not p.startswith(".trellis/tasks/")
        ]
    if not paths:
        return

    success, _, err = safe_git_add(paths, repo_root)  # plain `git add --`, no -f
    if not success:
        if "ignored by" in err.lower():
            print_gitignore_warning(paths)        # canonical warning text
        else:
            print(f"[WARN] git add failed: {err.strip()}", file=sys.stderr)
        return

    # ... `git diff --cached --quiet` then `git commit -m <message>`
```

Behavior contract:

- Whitelist is built only from paths that exist on disk; never pass
  non-existent arguments to `git`.
- `safe_git_add` runs `git add -- <paths>` exactly once. No retry, no `-f`.
- On `ignored by` failure → call `print_gitignore_warning(paths)`.
  `add_session.py` returns `COMMIT_BLOCKED` and still exits 0: a gitignored
  `.trellis/` is the user telling git to stay out of this tree, which is the
  same configured skip as `session_auto_commit: false`, not a failure worth
  retrying. `task.py archive` returns success only when the archived source
  was not tracked; if tracked task files were moved and the archive commit
  cannot be created, `archive` exits non-zero so callers do not continue to
  journal over dirty deletes.
- On any other failure → log the stderr and return `COMMIT_FAILED`. Do not
  re-attempt with different flags. `add_session.py` exits non-zero and prints
  the resume checkpoint.
- `task.py archive` is stricter than `add_session.py`: when `session_auto_commit`
  is enabled and the source task had tracked files, the archive move must be
  accompanied by a successful bookkeeping commit. A failed commit leaves the
  move on disk but exits non-zero with a "Resolve `git status` before
  continuing" message.
- `used_force` in `safe_git_add`'s return tuple is kept for signature
  compatibility but is always `False`. Do not introduce a code path that
  sets it to `True`.

### Scenario: Session recording is a resumable state machine

#### 1. Scope / Trigger

Any change to `add_session.py`'s rendering, journal append, index update,
auto-commit, or session numbering. Recording used to be three unguarded steps
in a row: append, update index, best-effort commit. A crash or a failed commit
between them left a half-recorded session that the next identical run happily
appended a *second* time, and the commit table rendered `(see git log)` for
every hash because no code ever asked git what the commit said.

#### 2. Signatures

```python
# add_session.py
def parse_commit_tokens(commit: str) -> tuple[list[str], str | None]
def parse_subject_overrides(values: list[str] | None) -> tuple[dict[str, str], str | None]
def resolve_commit_subject(repo_root: Path, oid: str) -> str | None
def build_commit_evidence(repo_root, tokens, overrides) -> tuple[list[tuple[str, str]], str | None]
def escape_markdown_cell(text: str) -> str
def compute_record_fingerprint(...) -> str          # 16 hex chars
def render_marker(fingerprint: str) -> str          # HTML comment
def classify_record(repo_root, dev_dir, index_file, marker
    ) -> tuple[str, Path | None, int | None, str | None]
def resolve_next_session(repo_root, dev_dir, index_file) -> int
def _auto_commit_workspace(repo_root: Path) -> str
```

New CLI surface: `--commit-subject OID=SUBJECT` (repeatable) and
`--idempotency-key <key>`.

#### 3. Contracts

**Accurate commit evidence, or no write at all.** Every `--commit` token is a
bounded hex OID (`^[0-9a-fA-F]{7,40}$`); anything else is rejected. Each OID is
resolved to its real subject with `git show -s --format=%s <oid>^{commit} --`
— argv, never shell interpolation, and peeled to `commit` so a hex-looking ref
name cannot resolve to a tree. An OID that does not resolve fails the command
**before the journal or index is touched**. The only escape hatch is an
explicit, one-to-one `--commit-subject <oid>=<subject>` mapping; a mapping for
an OID that is not in `--commit`, a duplicate mapping, or an empty subject is
an error. Generic prose (`(see git log)`, `not recorded`, `(Add details)`) is
never substituted — that is the whole point of the requirement.

**Record identity is a retry key, not a dedupe key.** The fingerprint is a
SHA-256 over the normalized semantic inputs (developer, title, summary,
package, branch, resolved commits *and their subjects*, changes, extra
content, tests, next steps, idempotency key), truncated to 16 hex chars, and
persisted as `<!-- trellis-session: v=2 fp=<hash> -->` on the line directly
under the `## Session N:` heading. An HTML comment renders as nothing, so the
human evidence is unchanged by its presence.

The calendar date is **not** an input. v1 mixed it in and wrote the marker
unversioned as `<!-- trellis-session: fp=<hash> -->`; a retry resumed after a
midnight rollover then recomputed a fingerprint that no longer matched the
marker already sitting in the journal, and appended a second entry for one
session. v1 markers are still read — the entry's own `**Date**:` line supplies
the date to recompute with — but never written.

The marker only matches a record that is **still uncommitted in this
worktree**: once the entry is present in `git show HEAD:<journal>`, an
identical later request is a legitimately new session and gets a new number.
That new session cannot carry the committed marker, or two entries would share
one and every later run would be ambiguous, so the run steps to the next
`generation` of the payload and fingerprints that instead. Generation 0 omits
the field, so a first-time marker is unaffected. `--idempotency-key` is the one
way to say otherwise — with a key, an already-committed match is reported and
exits 0.

**Five states, one direction.** `classify_record` returns `absent`,
`journal-recorded`, `index-recorded`, or `committed`, and the run walks them
in order:

| From | Step | To |
| --- | --- | --- |
| absent | atomically append the complete marked entry | journal-recorded |
| journal-recorded | write the exact index row | index-recorded |
| index-recorded | stage the scoped paths and commit | committed |

A retry re-enters at whichever state it finds. `journal-recorded` repairs
*only* the index row — it never appends a second entry. `index-recorded`
retries *only* the commit.

**Only a unique exact match is ever adopted.** Two entries carrying the same
marker, a marker with no `## Session N:` heading above it, or a missing index
row while `Total Sessions` already counts past this session all return an
error and change nothing. Ambiguous or malformed pending evidence is never
guessed into completion.

**A failed auto-commit is a failure.** `_auto_commit_workspace` returns
`COMMIT_DONE` / `COMMIT_SKIPPED` / `COMMIT_BLOCKED` / `COMMIT_FAILED`. On
`COMMIT_FAILED` the command exits 1 after printing a `[BLOCKED] Checkpoint:`
block naming the session, the journal file, and the fact that re-running the
identical command resumes rather than duplicates. Reporting overall success
because the append worked is what made the producer gap invisible. After a
reported-successful commit the marker is re-read from `HEAD:<journal>`; if it
is not there, the same checkpoint fires.

**Session numbers converge across branches.** The next number is
`max(...) + 1` over the working tree (index `Total Sessions` plus every
`## Session N:` heading in every local `journal-*.md`) **and** every recorded
ref. The refs come from `for-each-ref` — HEAD and the default branch first,
then the other local heads (where a parallel worktree's branch lives, which is
the case that actually collided twice on 2026-08-06), then remote-tracking
refs — capped at `MAX_CONVERGENCE_REFS` and read with a single `git grep` over
all of them, not an `ls-tree` + `show` per ref. Deriving the number from the
working tree alone lets two branches claim the same number; the
`journal-*.md merge=union` driver then merges two *different* sessions that
both call themselves N. The default branch is resolved locally only
(`refs/remotes/origin/HEAD`, then `main`/`master`) — `resolve_default_branch`
falls back to `git remote show origin`, which can block on the network, and
session recording is a hot path.

**Writes are crash-safe.** The journal append and the index rewrite both go
through `io.write_text_atomic` (temp in the same dir, then `os.replace`), so a
crash mid-write leaves the previous content rather than a half-record no retry
could classify. See
[Filesystem Safety](../filesystem-safety.md#1-atomic-writes--never-truncate-a-state-file-in-place).

#### 4. Validation & Error Matrix

| Condition | Behavior |
| --- | --- |
| `--commit` token is not 7-40 hex chars | Exit 1, names the token; nothing written |
| `--commit` OID does not resolve locally | Exit 1, names the OID and the `--commit-subject` remedy; nothing written |
| `--commit-subject` for an OID not in `--commit`, duplicated, or empty | Exit 1; nothing written |
| `--commit-subject` subject contains `\|` or newlines | Accepted; escaped for the Markdown cell |
| `--commit -` (default) | `(No commits - planning session)`; no git resolution at all |
| `--idempotency-key` outside `[A-Za-z0-9._-]{1,64}` | Exit 1; nothing written |
| Retry after a failed index update | Index row repaired, journal entry count unchanged |
| Retry after a failed auto-commit | Only the commit is retried; journal and index unchanged |
| Retry of an already-committed record, no idempotency key | New session, new number, and a next-generation marker so neither entry is ambiguous |
| Retry of an already-committed record, with idempotency key | Exit 0, reports "already recorded"; nothing written |
| Marker found in two entries | Exit 1, names the files; nothing written |
| Marker with no `## Session N:` heading above it | Exit 1, "malformed"; nothing written |
| Auto-commit fails | Exit 1 with the `[BLOCKED] Checkpoint:` block |
| `.trellis/` is gitignored | `print_gitignore_warning`, exit 0 (configured skip) |
| Not a git repository | `COMMIT_BLOCKED`, exit 0 — retry could never succeed, so it is not `COMMIT_FAILED` |
| `session_auto_commit: false` | Stops after verified journal + index, exit 0 |

#### 5. Good / Base / Bad Cases

- **Good** — a session recorded with three real OIDs renders three real
  subjects; a later interrupted run of the same command lands on the same
  fingerprint, sees the entry uncommitted with no index row, writes the row,
  commits, and exits 0 with one journal entry.
- **Base** — a planning session (`--commit -`) with auto-commit disabled.
  No git resolution, no staging, exit 0 once journal and index agree.
- **Bad** — "the append succeeded, so report success and warn about the
  commit." The next identical run then appends a second entry for a session
  the user believes is already recorded.

#### 6. Tests Required

`test/scripts/add-session.integration.test.ts`, real `python3` against real
git repos — not source-string assertions. Subject rendering and escaping,
unresolved-OID fail-before-write (assertion point: the journal file is byte
unchanged), explicit mapping accepted, planning `-`, auto-commit disabled,
rotation, fault injection at each of append / index / commit with a retry that
proves convergence, a repeated committed record producing a *new* session, the
idempotency-key no-op, concurrent-branch numbering, a malformed marker, and
the staging scope staying inside Trellis-owned paths.

#### 7. Wrong vs Correct

##### Wrong

```python
for c in commit.split(","):
    commit_table += f"\n| `{c.strip()}` | (see git log) |"
```

The table has a Message column and this fills it with an instruction to go
look somewhere else. Every consumer of the journal then reads evidence that
says nothing.

##### Correct

```python
evidence, error = build_commit_evidence(repo_root, tokens, overrides)
if error:
    print(f"Error: {error}", file=sys.stderr)
    return 1                      # before any mutation
for oid, subject in evidence:
    commit_table += f"\n| `{oid}` | {escape_markdown_cell(subject)} |"
```

### Pattern: `session_auto_commit` config gate (added 0.5.11)

```yaml
# .trellis/config.yaml
# session_auto_commit: true   # default — auto-stage + auto-commit
session_auto_commit: false    # files written, git left untouched
```

- `true` (default) — `add_session.py` and `task.py archive` stage + commit
  via the helpers above.
- `false` — early-return before touching git. Files are still written; the
  user runs `git status` / `git add` / `git commit` themselves.
- Always read via `get_session_auto_commit(repo_root)`. Do not write a custom
  YAML reader (see "Config helpers" below).

`session_auto_commit: false` is the recommended escape hatch for users whose
`.gitignore` intentionally excludes `.trellis/` and who want session data kept
local-only.

### Pattern: warning text as canonical AI-defense surface

`print_gitignore_warning` in `templates/trellis/scripts/common/safe_commit.py`
is the **single source of truth** for the "ignored by .gitignore" warning.
Any script that hits this failure mode must call this helper rather than
inlining a copy.

The warning text MUST contain the literal forbidden command as a negative
example so any AI rereading the log does not reinvent the bug:

```
[WARN] Do NOT use `git add -f .trellis/` — it pulls in backups, worktrees,
[WARN] and runtime caches that should never be committed.
```

This is the AI-defense pattern: when a script prints a warning that an AI
agent might misinterpret as "try the obvious bypass," put the bypass command
in the warning as a labeled negative example. Centralize the text in one
helper so future edits stay consistent.

### Wrong vs Correct

#### Wrong — any blanket stage (`git add -A` / `git add .` / `git add .trellis/`)

```python
# All three blanket the working tree and sweep in untracked files under
# .trellis/ — parallel-window task dirs, .trellis/.backup-*/,
# .trellis/worktrees/, runtime caches. Forbidden everywhere (#303).
subprocess.run(["git", "add", "-A"], cwd=repo_root)
subprocess.run(["git", "add", "."], cwd=repo_root)
subprocess.run(["git", "add", "-A", ".trellis/"], cwd=repo_root)
```

#### Wrong — wide `iterdir()` scope despite knowing the current task

```python
# Stages EVERY active task dir, leaking dirty parallel-window tasks into an
# unrelated commit (the original #303 body in safe_trellis_paths_to_add).
for child in sorted(tasks_dir.iterdir()):
    paths.append(f".trellis/tasks/{child.name}")
```

#### Wrong — `-f` retry on `ignored by`

```python
rc, _, err = run_git(["add", "--", *paths], cwd=repo_root)
if "ignored by" in err.lower():
    run_git(["add", "-f", "--", *paths], cwd=repo_root)  # reverted in 0.5.11
```

#### Correct — current-task-scoped whitelist + plain add + warn-and-skip

```python
current = get_current_task(repo_root)
task_name = Path(current).name if current else None
paths = safe_trellis_paths_to_add(repo_root, task_name=task_name)
success, _, err = safe_git_add(paths, repo_root)
if not success:
    if "ignored by" in err.lower():
        print_gitignore_warning(paths)
    else:
        print(f"[WARN] git add failed: {err.strip()}", file=sys.stderr)
    return
```

### Tests Required

When changing `safe_commit.py`, `add_session.py:_auto_commit_workspace`, or
`task_store.py:_auto_commit_archive`:

- `safe_trellis_paths_to_add` excludes `.trellis/.backup-*`, `.trellis/worktrees/`,
  `.trellis/.template-hashes.json`, `.trellis/.runtime`, `.trellis/.cache/`.
- `safe_git_add` returns `(False, False, stderr)` when paths are gitignored;
  `used_force` is never `True` in any returned tuple.
- `print_gitignore_warning` output contains the literal substring
  `Do NOT use \`git add -f .trellis/\``.
- `_auto_commit_*` early-returns when `session_auto_commit: false`, with no
  `git` subprocess invocations.
- **Scope-creep guard (required for both staging routes):** with two parallel
  task dirs both dirty, running the auto-commit in task-a's context must NOT
  stage or commit any `task-b` path, and `task-b` stays dirty. Mirror
  `task-archive.integration.test.ts` ("does not bundle dirty changes from
  other task dirs") for the session route in
  `add-session.integration.test.ts`.
- **Parity invariant:** `safe_trellis_paths_to_add(repo_root, task_name=...)`
  returns only the named task dir (active or archived), never the whole task
  list.

---
