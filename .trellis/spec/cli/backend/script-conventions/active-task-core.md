# Script Conventions — `common/active_task.py` Core

All current-task consumers must call `common/active_task.py` instead of reading `.trellis/.current-task` directly.

## Resolution Order

1. Derive a context key (`resolve_context_key`):
   1. `TRELLIS_CONTEXT_ID` override (complete key; never prepend platform name, never store a task path).
   2. Payload `session_id` / `sessionId` / `sessionID`, Cursor `conversation_id`, or transcript path fallback.
   3. Platform-native session env var (scoped to detected platform).
   4. Shell ticket for matching AI-run `task.py` command (checked **last**).
2. Read `.trellis/.runtime/sessions/<session-key>.json` (created lazily on write).
3. Missing context key or session task → no active task.
4. Session task points at a missing dir → return stale session state (never fall back to `.current-task`).

No researched platform exports a session id into shell children, so env tables are the exception; shell tickets are the primary bridge for most platforms (see `active-task-tickets-and-env.md`).

### Core API

| Function | Contract |
| --- | --- |
| `resolve_context_key(platform_input, platform)` | Resolves context key per order above |
| `resolve_active_task(repo_root, platform_input=None, platform=None) -> ActiveTask` | Returns `ActiveTask(task_path, source_type, context_key, stale)` |
| `set_active_task(task_path, repo_root, platform_input=None, platform=None) -> ActiveTask \| None` | Writes session file when context key exists; else returns `None` |
| `clear_active_task(repo_root, platform_input=None, platform=None) -> ActiveTask` | Deletes ONLY the session file that supplied the resolved active task |

### Host Context Injection Bridges

- **Claude Code**: `session-start.py` appends `export TRELLIS_CONTEXT_ID=<context-key>` to `CLAUDE_ENV_FILE` (deduped on last matching export).
- **OpenCode**: `tool.execute.before` prefixes Bash commands lacking `TRELLIS_CONTEXT_ID` using the host shell dialect: POSIX (`export TRELLIS_CONTEXT_ID=<key>;`) when `MSYSTEM`, `MINGW_PREFIX`, `OSTYPE=msys|mingw|cygwin`, `SHELL=...bash`, or `OPENCODE_GIT_BASH_PATH` is present; PowerShell (`$env:TRELLIS_CONTEXT_ID = '<key>';`) otherwise on Windows. Prefix precedes compound commands (`&&`).
- **Pi Agent**: TS extension reads `ctx.sessionManager.getSessionId()` and prefixes `tool_call` Bash commands with `export TRELLIS_CONTEXT_ID=<key>;`.

### Session Filename Shapes

- `TRELLIS_CONTEXT_ID=session-demo` → `session-demo.json`
- `CLAUDE_CODE_SESSION_ID=cc-a` → `claude_cc-a.json`
- `CODEX_THREAD_ID=thread-a` → `codex_thread-a.json`
- `CURSOR_CONVERSATION_ID=conv-a` → `cursor_conv-a.json`
- OpenCode plugin `sessionID=oc-a` → `opencode_oc-a.json` (via `TRELLIS_CONTEXT_ID` prefix)
- Transcript fallback → `<platform>_transcript_<sha256-prefix>.json`
- ZCode aliases to `claude` via `_CONTEXT_KEY_PLATFORM_ALIASES` (so `CLAUDE_SESSION_ID` in a zcode-detected session yields `claude_<id>`, matching its hooks). Purged vendor names in `regression.test.ts` `PURGED_ENV_NAMES` resolve nothing for their purged platform.

## Command Contracts

- **`task.py create "<title>" [--slug <slug>] [--description <text>] [--no-start]`**:
  - Creates files under `.trellis/tasks/<date-slug>/`; never writes `.current-task`.
  - Strips `--description`; empty/whitespace stores `""` and warns on stderr (initial `prd.md` goal falls back to `TBD.`).
  - Without `--no-start` and with a context key, activates the task and prints path + `Source: session:<key>` to stderr.
  - With `--no-start`, leaves existing session pointer untouched and prints skip notice.
  - Without context key, creates no `.trellis/.runtime/`.
  - If `task.json` write fails: print nothing to stdout, exit 1, remove created dir.
  - Seeds `implement.jsonl` / `check.jsonl` when a configured platform uses them. For `.codex/`, gated by `get_codex_dispatch_mode()` (`auto` default and `sub-agent` alias seed JSONL; `inline` does not).
- **`task.py start <task-dir>`**:
  - Writes session file if context key exists; else degraded mode (no `.runtime`, no `.current-task`, hints session identity / `TRELLIS_CONTEXT_ID`).
  - If `task.json` is corrupt or status write fails: still set session pointer, run `after_start` hooks, warn on stderr, exit 0.
- **`task.py finish`**:
  - Deletes ONLY `.runtime/sessions/<ActiveTask.context_key>.json` — the file returned by `resolve_active_task` (handles sole-session fallback too).
  - Never delete `resolve_context_key()` blindly (would miss fallback key), never bulk-clear, never touch `.current-task`.
  - Missing exact match with ≥2 sessions, or empty/malformed exact file, deletes nothing.
- **`task.py archive <task>`**:
  - Calls `is_within_tasks_dir(task_dir_abs, repo_root)` (`task_utils.py`); refuses non-direct children (including already-archived tasks) with exit 1.
  - Deletes every session file referencing the archived task before moving it.
  - If status write or child re-parent write fails, move nothing, name the affected file/child, exit 1.
  - Missing local `task.json.branch` prints yellow warning; does not block.
- **`task.py rename <old> <new-slug>`**:
  - Refuses archived tasks and conflicting active/archived/current names (exit 1, nothing touched).
  - Strips task's own date prefix with a warning; rejects a different date prefix.
  - If any write fails, dir stays at old name; completed steps are idempotent for retry.
- **`task.py current [--source] [--json]`**:
  - `--json`: single line `{current_task, source, stale}` (`ensure_ascii=False`). Exit 0 if active, exit 1 if `current_task` is `null`.
  - Active task fields: `{dir, id, title, status, parent, children, branch, base_branch}`. Unreadable `task.json` emits nulls plus `error: {file, reason, message}` (from `read_json_checked`); absent when healthy; exit stays 0.
- **`task.py list [--mine] [--status <status>] [--json]`**:
  - Single pass over `iter_active_tasks()` shared by human and JSON output.
  - `--json`: `{tasks: [{dir, id, title, status, display_status, priority, assignee, parent, children, package}]}`.
  - `--mine --json` with no developer: stderr `{"error": "No developer set", "hint": ...}` (`paths.DEVELOPER_HINT`), exit 1.
  - Corrupt `task.json` is skipped with stderr warning naming file and reason; other tasks still list (exit 0).
  - `display_status` (`_display_status()`) is display-only: shows `"active"` for a `"planning"` parent when any child is past `planning`; never mutates `task.json.status`.
- **`set-branch` / `set-base-branch` / `set-scope` / `set-meta`**:
  - Corrupt/unreadable `task.json` or write failure names file + failure class on stderr, exits 1, leaves file untouched (never prints `✓`).

## Containment Chokepoints

- **`resolve_task_dir(target_dir, repo_root)`** (`task_utils.py`): single containment chokepoint for every task-dir CLI arg. Resolves symlinks and rejects anything not strictly under `.trellis/tasks/` (archived tasks under `archive/<YYYY-MM>/` included), unknown names, and ambiguous `-<name>` suffixes (lists all matches). Prints one error to stderr and returns `None`; callers exit 1 without a duplicate "Task not found" on stdout or custom containment checks. See [Filesystem Safety](../filesystem-safety.md#2-path--name-safety--validate-at-the-chokepoint-before-pathjoin).
- **`task.py create --slug`** and **`task.py add-context <dir> <file>`**: reject `/`, `\`, or `..` (exit 1) rather than sanitizing.
- Non-UTF-8 `task.json` returns `JSON_READ_UNDECODABLE` ("not valid UTF-8 text" with re-save remedy), never a traceback.

## Required Coverage

Verify: `create` activation + source output; `create --no-start` preserves pointer; blank `--description` warning/`""`; no-context `create`/`start` leave no `.runtime`/`.current-task`; `TRELLIS_CONTEXT_ID` and platform-scoped env keys; stale session makes no `.current-task` fallback; `finish` exact match (sibling preserved), sole fallback, multi-session no-op, malformed exact file no-op; containment rejections and `--slug`/`add-context` traversal rejection; `current --json`/`list --json` error shapes.
