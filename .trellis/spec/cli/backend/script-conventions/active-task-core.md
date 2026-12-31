# Script Conventions — `common/active_task.py` Core

### `common/active_task.py` — Active Task Resolver

All current-task consumers must use the active task resolver instead of reading
`.trellis/.current-task` directly. The resolver is the single source of truth
for session/window scoped task state:

1. Derive a context key, in this order (`resolve_context_key`, `:468-509`):
   `TRELLIS_CONTEXT_ID`; then session / conversation / transcript ids from the
   hook payload; then a platform-native session environment variable for the
   detected platform; then a shell ticket for a matching AI-run `task.py`
   command.
2. Read `.trellis/.runtime/sessions/<session-key>.json`.
3. If no context key or no session task is present, return no active task.
4. If a session task exists but the task directory is stale, return stale
   session state.

The env branch is the exception, not a peer alternative. **No researched
platform exports a session id into a shell child** (2026-08-05 audit of all 21;
`inject-shell-session-context.py:3-8`, `active_task.py:59-64`), so for most
platforms the ticket — checked *last* — is the path that actually fires.

| Function | Purpose |
|----------|---------|
| `resolve_context_key(platform_input, platform)` | Accepts `session_id` / `sessionId` / `sessionID`, Cursor `conversation_id`, and transcript path fallbacks |
| `resolve_active_task(repo_root, platform_input, platform)` | Returns an `ActiveTask` with `task_path`, `source_type`, `context_key`, and `stale` |
| `set_active_task(...)` | Writes session runtime state when a context key exists; returns `None` without a context key |
| `clear_active_task(...)` | Deletes the session file that supplied the resolved active task; returns no active task without a context key |

`TRELLIS_CONTEXT_ID` is a context-key override for subprocesses. It is not a
second task pointer and must never store a task path. A plain AI-run shell
command cannot infer the current conversation/window unless the host process
exports session identity in its environment or the command is launched with
`TRELLIS_CONTEXT_ID`; without that identity, `task.py start` fails and explains
how to provide a session runtime. For Claude Code, SessionStart receives
`CLAUDE_ENV_FILE`; Trellis must append `export TRELLIS_CONTEXT_ID=<context-key>`
there so later Bash tools inherit the same session identity. For OpenCode,
`tool.execute.before` must prefix Bash commands with
`TRELLIS_CONTEXT_ID` from plugin session identity when the command does not
already set it, because OpenCode exports no session identity into a
shell child at all. The prefix must match the host shell: use
`export TRELLIS_CONTEXT_ID=<context-key>;` for POSIX shells and
`$env:TRELLIS_CONTEXT_ID = '<context-key>';` for Windows PowerShell. Keep the
assignment before the user's command so compound commands like
`task.py start && task.py current` keep the same context for every command in
the Bash invocation.
Do not choose this prefix from OS alone. On Windows, Git Bash / MSYS2 still
parse POSIX syntax, so OpenCode must treat `MSYSTEM`, `MINGW_PREFIX`,
`OSTYPE=msys|mingw|cygwin`, `SHELL=...bash`, or `OPENCODE_GIT_BASH_PATH` as
POSIX-shell signals and use the PowerShell prefix only when no such signal is
present.
`session-start.py` is not a reliable shell environment bridge on any platform.
The general mechanism is the shell ticket — see "Shell-ticket bridge" below.
For Pi Agent, the generated TypeScript extension must read the real session id
from `ctx.sessionManager.getSessionId()` and mutate Bash tool calls in
`tool_call` by prefixing `export TRELLIS_CONTEXT_ID=<context-key>;`. The Python
resolver then sees the explicit `TRELLIS_CONTEXT_ID` override; Pi does not need
a `.current-task` fallback or a Python hook directory.

#### Scenario: Active Task Runtime Lifecycle

##### 1. Scope / Trigger

- Trigger: any change to `task.py create/start/current/finish`, hook
  current-task injection, statusline current-task display, plugin active-task
  display, or platform session identity handling.
- Reason: current-task state is a cross-platform runtime contract. A direct
  `.current-task` read or an eager `.runtime` write can reintroduce multi-window
  task pollution.

##### 2. Signatures

- `python3 .trellis/scripts/task.py create "<title>" [--slug <slug>] [--description <text>] [--no-start]`
- `python3 .trellis/scripts/task.py start <task-dir>`
- `python3 .trellis/scripts/task.py current [--source] [--json]`
- `python3 .trellis/scripts/task.py list [--mine] [--status <status>] [--json]`
- `python3 .trellis/scripts/task.py finish`
- `resolve_active_task(repo_root, platform_input=None, platform=None) -> ActiveTask`
- `set_active_task(task_path, repo_root, platform_input=None, platform=None) -> ActiveTask | None`
- `clear_active_task(repo_root, platform_input=None, platform=None) -> ActiveTask`

##### 3. Contracts

- `task.py create` always creates task-owned files under
  `.trellis/tasks/<date-slug>/`. It must never write `.trellis/.current-task`.
- `task.py create` normalizes `--description` with `.strip()` before writing
  `task.json` and `prd.md`. Missing or whitespace-only descriptions are stored
  as `""` and emit a warning on stderr.
- Unless `--no-start` is passed, `task.py create` best-effort activates the new
  task for the current session when a context key is available. This writes
  `.trellis/.runtime/sessions/<session-key>.json` and prints both the activated
  task and `Source: session:<key>` on stderr.
- `task.py create --no-start` must not change any session pointer, even when a
  context key is available. It prints a skip notice and leaves existing session
  runtime state untouched.
- `task.py create` without a context key creates the task and does not create
  `.trellis/.runtime/`.
- `task.py create` creates `implement.jsonl` / `check.jsonl` only when the
  repo has a platform configured that consumes those files. For `.codex/`,
  this is gated by `get_codex_dispatch_mode()`: the default is
  `codex.dispatch_mode: auto` (native `SubagentStart` context injection with
  a child-side pull fallback), which seeds JSONL like every other sub-agent
  platform. `sub-agent` is a backwards-compatible alias for `auto`. Setting
  `codex.dispatch_mode: inline` opts out and loads context through skills
  instead, so JSONL is not seeded.
- `task.py start` writes session-local state only when a context key is
  available. Otherwise it enters degraded mode: no session pointer is persisted,
  `.trellis/.current-task` is not written, and `task.json.status` may still move
  from `planning` to `in_progress`.
- Session state is stored at
  `.trellis/.runtime/sessions/<session-key>.json`. The runtime directory is
  created lazily by the JSON write path.
- Context filenames are derived from the resolved context key:
  - `TRELLIS_CONTEXT_ID=session-demo` -> `session-demo.json`
  - `CLAUDE_CODE_SESSION_ID=cc-a` -> `claude_cc-a.json`
  - `CODEX_THREAD_ID=thread-a` -> `codex_thread-a.json`
  - `CURSOR_CONVERSATION_ID=conv-a` -> `cursor_conv-a.json` (`_context_key`
    ignores the session/conversation distinction; only `transcript` changes the
    shape)
  - OpenCode plugin `sessionID=oc-a` -> `opencode_oc-a.json` (via the plugin's
    `TRELLIS_CONTEXT_ID` prefix — OpenCode has no env-table entry)
  - shell ticket -> whatever key the writing hook computed, unchanged
  - transcript fallback -> `<platform>_transcript_<sha256-prefix>.json`

  Only names that appear in `active_task.py`'s env tables, **for the platform
  the resolver detected**, can produce a filename this way. Twelve names were
  removed on 2026-08-05 as names no vendor ever set (`CODEX_SESSION_ID`,
  `CURSOR_SESSION_ID`, `OPENCODE_RUN_ID`, `PI_SESSION_ID` … — the full list is
  `PURGED_ENV_NAMES` in `regression.test.ts`) and resolve nothing for the
  platform they were removed from. Platform scoping matters here:
  `CLAUDE_SESSION_ID` was deleted from the **claude** entry but survives as
  ZCode's second-choice fallback, so it still resolves in a zcode-detected
  session — and yields `claude_<id>`, because `_CONTEXT_KEY_PLATFORM_ALIASES`
  maps `zcode` → `claude` so both paths of a ZCode session land on one runtime
  filename.
- `TRELLIS_CONTEXT_ID` is already a complete context key. Do not prepend a
  platform name to it.
- `task.py finish` deletes only the session file that supplied the resolved
  active task. For an exact match this is the current context key; for a
  single-session fallback it is `ActiveTask.context_key` from that fallback.
  Without a process context key, or when resolution returns no unique active
  task, it deletes nothing. It must never delete `.trellis/.current-task` or
  bulk-clear other sessions.
- `task.py archive <task>` deletes every runtime session file whose
  `current_task` points at the archived task before moving the task directory.
- `resolve_task_dir(target_dir, repo_root)` (`task_utils.py`) is the
  containment chokepoint for every command taking a task-directory argument.
  It resolves the candidate (following symlinks) and returns `None`, after
  printing an error naming the path, unless the result lands strictly under
  `.trellis/tasks/` — archived tasks under `archive/<YYYY-MM>/` included.
  Traversal (`../victim`), an absolute path outside the repo, a task dir
  symlinked elsewhere, an unknown name, and an ambiguous suffix (two tasks
  ending in `-<name>`; every match is printed) all resolve to nothing.
  Callers must handle `None`; they must not add their own containment checks.
- Before moving anything, `cmd_archive` (`task_store.py`) additionally calls
  `is_within_tasks_dir(task_dir_abs, repo_root)` (`task_utils.py`) and refuses
  with "refusing to archive ..." (exit 1) unless the resolved dir is a direct
  child of `.trellis/tasks/`, so an already-archived task is not archived
  twice. A mistyped `task.py archive src` is stopped one step earlier, by
  `resolve_task_dir`, with the same refusal wording. See
  [Filesystem Safety](../filesystem-safety.md#2-path--name-safety--validate-at-the-chokepoint-before-pathjoin).
- `task.py create --slug` is user input joined into the task directory name:
  a slug containing `/`, `\`, or `..` is rejected (exit 1) rather than
  sanitized. `task.py add-context <dir> <file>` applies the same rule to the
  JSONL filename, which is otherwise joined onto the task dir unvalidated.
- `task.py current --json` prints `{current_task, source, stale}` on one
  line (`ensure_ascii=False`); `current_task` is `null` when there is no
  active task, otherwise `{dir, id, title, status, parent, children, branch,
  base_branch}` read from that task's `task.json`. Exit 0 when a task is
  active, exit 1 when `current_task` is `null`. Human output (no `--json`)
  is unchanged. When that `task.json` cannot be read, the fields are still
  emitted as `null` and a fourth key `error` — `{file, reason, message}`,
  with `reason` from `read_json_checked` — is added so all-null output is
  distinguishable from a task whose fields genuinely are null. The key is
  absent on the healthy path, and the exit code is unchanged.
- `task.py list --json` prints `{tasks: [...]}` on one line, one object per
  task after `--mine`/`--status` filtering: `{dir, id, title, status,
  display_status, priority, assignee, parent, children, package}`. With
  `--mine --json` and no developer configured, prints `{"error": "No
  developer set", "hint": ...}` to stderr and exits 1 (mirrors the human-mode
  error; `hint` carries `paths.DEVELOPER_HINT`).
  `--json` and human `list` share one iteration pass over
  `iter_active_tasks()` — do not add a second pass for either mode.
- `display_status` (`_display_status()` in `task.py`) shows `"active"`
  instead of the stored `"planning"` for a parent task when at least one
  child's status is not `None`/`"planning"`. This is a display-only label —
  it never writes back to `task.json.status` — surfaced in both the human
  `list` line and the JSON `display_status` field (#399 item 3).

##### 4. Validation & Error Matrix

| Condition | Required behavior |
|-----------|-------------------|
| `create` without description or with whitespace-only description | Warns on stderr; stores `task.json.description == ""`; initial `prd.md` goal falls back to `TBD.` |
| `create` with context key, default mode | Task files exist; session runtime points at the new task; activation and source are printed; no `.current-task` |
| `create --no-start` with context key | Task files exist; existing session runtime is unchanged; skip notice is printed; no `.current-task` |
| `create` without context key | Task files exist; no `.runtime`; no `.current-task` |
| `create` with `.codex/` and no `codex.dispatch_mode` override (default `auto`) | Task files exist; `implement.jsonl` and `check.jsonl` exist and are empty |
| `create` with `.codex/` and `codex.dispatch_mode: inline` | Task files exist; no `implement.jsonl`; no `check.jsonl` |
| `start` without context key | Returns success in degraded mode; no `.runtime`; no `.current-task`; hints IDE/session identity or `TRELLIS_CONTEXT_ID` |
| `start` with `TRELLIS_CONTEXT_ID` | Writes `.runtime/sessions/<key>.json`; does not require `.current-task` |
| `current --source` with same context key | Prints `Source: session:<key>` |
| `current --source` without context | Prints `(none)` and `Source: none` |
| `current --json` with active task | `{current_task: {...}, source, stale}`; exit 0 |
| `current --json` with no active task | `{current_task: null, source, stale}`; exit 1 |
| `current --json` with an active task whose `task.json` is corrupt/unreadable | `{current_task: {... nulls}, source, stale, error: {file, reason, message}}`; exit 0 |
| `set-branch` / `set-base-branch` / `set-scope` / `set-meta` on a corrupt or unreadable `task.json` | Names the file and the failure class on stderr; exit 1; file untouched |
| Any of those four when the write fails | Reports the failed write instead of the `✓` line; exit 1 |
| `create` when the `task.json` write fails | No "Created task", nothing on stdout, exit 1; a directory it created is removed |
| `archive` when the status write or a child re-parent write fails | Nothing is moved; the failure and the affected child are named; exit 1 |
| `list` with one corrupt `task.json` | Other tasks still list; the skipped task is named on stderr with the reason; exit 0 |
| `start` on a task whose `task.json` is corrupt, or whose status write fails | Session pointer is still set and `after_start` hooks still run; the skipped status flip is named on stderr; exit 0 |
| `list --json --mine` with no developer configured | `{"error": "No developer set", "hint": ...}` on stderr; exit 1 |
| `list --json` / `list` with a parent whose stored status is `planning` and a child past `planning` | `display_status` (and human list label) shows `"active"`; `task.json.status` on disk stays `planning` |
| `archive` / `validate` when `task.json.branch` no longer exists locally | Prints a yellow warning; does not block archive or fail validation |
| stale session task + stale `.current-task` exists | Returns stale session state; no `.current-task` fallback |
| `finish` with an exact context-key match | Deletes only `.runtime/sessions/<exact-key>.json` |
| `finish` with a missing exact match and one fallback session | Deletes only the fallback file named by the resolved `ActiveTask.context_key` |
| `finish` with a missing exact match and multiple session files | Returns no current task and deletes nothing |
| `finish` without context key | Returns no current task; does not delete `.current-task` |
| `archive` for a task referenced by runtime sessions | Deletes those session files even when `finish` was skipped |
| `archive` on a name that is not a task under `.trellis/tasks/` (e.g. `archive src`) | Refuses with "refusing to archive ..." and exit 1; source directory is left untouched |
| Any task-dir argument that traverses out, is an outside absolute path, or is a symlink to outside the tasks dir | `resolve_task_dir` prints "refusing to use ..." naming the resolved path and returns `None`; the command exits 1 without reading or writing anything |
| A command whose task-dir argument `resolve_task_dir` refused | Exactly one message, on stderr, from `resolve_task_dir`; no second generic "Task not found" line on stdout |
| `task.json` that is not valid UTF-8 | `JSON_READ_UNDECODABLE`; reported as "not valid UTF-8 text" with a re-save remedy, never as a parse error or a traceback |
| A bare task name matching two or more `-<name>` suffixes | Every match is listed, the command exits 1; no task is picked |
| `create --slug` or `add-context <file>` containing `/`, `\`, or `..` | Rejected with exit 1 before any file is created |
| `rename` onto an existing active name, an archived name, or the task's current name | Names the conflicting location and exits 1; nothing under `.trellis/tasks/` is touched |
| `rename` of an archived task (a path under `archive/<YYYY-MM>/`) | Refuses with "is not an active task under ..." and exit 1; archived tasks keep no maintained back-references |
| `rename <new-slug>` carrying a date prefix | The task's own prefix is normalized away with a warning; a *different* prefix is an error (rename keeps the original creation date, never today's) |
| `rename` when any write fails | The task directory is still at its old name and is named on stderr; every completed step is idempotent, so re-running the identical command finishes the rename |

##### 5. Good/Base/Bad Cases

- Good: Cursor provides `conversation_id`; resolver writes
  `cursor_<conversation-id>.json` and hook/plugin output includes the
  session source (statuslines shorten it to `[session]`).
- Good: a Codex shell has a new thread id while exactly one older session file
  supplies the active task; `finish` reports `session-fallback:<old-key>` and
  deletes that old file.
- Good: the exact session file is empty or malformed while another session
  exists; `finish` reports no current task and preserves both files because no
  unique active task was resolved.
- Base: A normal shell command has no session env; `task.py create` creates the
  task without `.runtime`, and `task.py start` degrades with a session identity
  hint instead of writing `.current-task`.
- Bad: `finish` deletes the process-derived key instead of the resolved source
  key, bulk-clears sessions, or any resolver reads/writes
  `.trellis/.current-task` as an active-task fallback.

##### 6. Tests Required

- Regression tests for `create` with a context key writing session runtime and
  surfacing the session source.
- Regression tests for `create --no-start` preserving an existing session
  pointer.
- Regression tests for blank and whitespace-only `--description` warning and
  normalized `task.json.description`.
- Regression tests for `create` without a context key producing no runtime or
  current-task state.
- Regression tests for `start` without a context key degrading without creating
  `.current-task`.
- Regression tests for `TRELLIS_CONTEXT_ID` and platform-native env keys.
- Hook/statusline/plugin tests proving the resolver source is surfaced.
- Stale session tests proving no `.current-task` fallback occurs when the session task
  path is stale.
- Finish regression tests for exact-match deletion, sole-fallback deletion,
  ambiguous multi-session no-op behavior, and malformed/empty exact-session
  no-op behavior. Exact-match coverage must prove a sibling session for the
  same task remains untouched.

##### 7. Wrong vs Correct

###### Wrong

```python
# Wrong: batch creation silently moves the current session pointer and gives no
# escape hatch.
set_active_task(task_path, repo_root)
print(f"Created task: {dir_name}")
```

###### Correct

```python
if args.no_start:
    print("Skipped session activation (--no-start)", file=sys.stderr)
elif resolve_context_key():
    active = set_active_task(task_path, repo_root)
    if active:
        print(f"Activated task for this session: {active.task_path}", file=sys.stderr)
        print(f"Source: {active.source}", file=sys.stderr)
```

###### Wrong

```python
previous = resolve_active_task(repo_root, platform_input, platform)
context_path = _context_path(repo_root, resolve_context_key(platform_input, platform))
```

This leaves a sole fallback file active when the process key and resolved
source key differ.

###### Correct

```python
previous = resolve_active_task(repo_root, platform_input, platform)
if previous.context_key:
    context_path = _context_path(repo_root, previous.context_key)
```

Deletion ownership follows the resolver result and never guesses another file.
