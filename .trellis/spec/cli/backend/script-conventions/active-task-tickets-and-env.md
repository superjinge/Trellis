# Script Conventions — Shell-Ticket Bridge, Session Env & Data Models

## Shell-Ticket Bridge

No researched platform exports a session id into its shell tool's child process, but every hook-capable host sends it on hook stdin. So the pre-shell hook writes a short-lived ticket and `task.py` reads it back.

- Writer: `templates/shared-hooks/inject-shell-session-context.py` (`_pending_shell_command`, `_host_platform_name`, `_extract_task_subcommands`).
- Reader: `common/active_task.py:_lookup_shell_ticket_context_key()`.
- Path: `.trellis/.runtime/shell-tickets/<epoch-ms>-<sha256-16>.json`. Legacy `.trellis/.runtime/cursor-shell/` is **read-only** for in-flight upgrade safety and never written.

### Contracts

- **Registration**: registered on Cursor `beforeShellExecution`, Claude-shaped `PreToolUse`, or Gemini `BeforeTool`. `_pending_shell_command` is the sole payload-shape adapter: top-level `command`, or `tool_input.command` / `toolInput.command` (ordered fallback, not a platform switch).
- **Response envelope**: shell-execution hosts (Cursor) receive `{"permission": "allow"}`; tool-call hosts receive no answer.
- **Context key source**: `_host_platform_name()` derives the platform from the deepest dotted segment of `sys.argv[0]` (`.cursor/hooks/` → `cursor`, `.factory/hooks/` → `factory`) so ticket keys match the platform's other hooks.
- **Ticket fields**: `platform` (debug metadata **only** — never gate acceptance on it), `context_key`, `conversation_id`, `session_id`, `generation_id`, `cwd`, `command`, `subcommands` (only `start` / `current` / `finish`), `created_at_epoch`, `expires_at_epoch`.
- **Four required acceptance rules** (`_matching_ticket_context_key`):
  1. Fresh within `SHELL_TICKET_TTL_SECONDS` (30 s; stale tickets rejected and swept on next write).
  2. Ticket `cwd` resolves inside `repo_root`.
  3. Running `task.py` subcommand matches a ticketed subcommand (`start` skips option flags such as `--switch` / `--allow-empty-context` and honors `--` to extract `task_ref`).
  4. **Exactly one** distinct fresh context key across both ticket dirs. ≥2 matching keys reject **all** candidates without consuming (degrade rather than guess).
- **Atomic write & consume-on-match**: tickets write via same-dir temp + `os.replace`. When 1 distinct key matches, `_lookup_shell_ticket_context_key` atomically claims the ticket via `os.replace` to `.claimed-<pid>-*`, pops only the matched `subcommands[idx]` (writing remaining chained subcommands back atomically, or unlinking when empty), and caches the claimed key per `(pid, argv, trellis_root, code_root)` inside one process so repeated `resolve_context_key()` calls stay consistent.
- **Stale session GC**: `_prune_stale_sessions` runs in `set_active_task` and `_resolve_single_session_fallback` (bounded scan), pruning sessions older than `SESSION_STALE_TTL_SECONDS` (7d) or corrupt/missing-task sessions older than `SESSION_MISSING_TASK_GC_SECONDS` (24h).
- **Precedence**: checked **last** in `resolve_context_key`, after env tables, ungated by platform name.
- Edge cases: `TRELLIS_HOOKS=0` / `TRELLIS_DISABLE_HOOKS=1` no-ops; malformed/non-dict JSON, missing command, `shlex.split` error, or missing session/conversation/transcript id writes no ticket.

Tests: exact computed key match; separate rejection cases for stale/wrong-repo/wrong-subcommand/two-candidates (`resolve_context_key() is None` + no session file); payload shape + response envelope delta; `_host_platform_name` on `.cursor/hooks/` and `.factory/hooks/`; legacy `cursor-shell/` read.

## Session Env Var Provenance

`common/active_task.py` tables: `_ENV_SESSION_KEYS`, `_ENV_CONVERSATION_KEYS`, `_ENV_TRANSCRIPT_KEYS` — tuples of `(platform_name, (env_var, ...))`. `_iter_env_keys` filters strictly by detected platform (allowing ZCode to list `CLAUDE_CODE_SESSION_ID` without colliding with Claude).

Every entry requires a provenance comment in one of four grades:
- `REAL-verified`: observed first-hand (date, version, surface).
- `REAL but HOOK-SCOPE ONLY`: set for hooks, absent from shell child (decides if `task.py` can see it).
- `UNVERIFIED`: plausible but unconfirmed, with the exact probe command to settle it.
- `unchecked`: never researched (say so explicitly; `_ENV_TRANSCRIPT_KEYS` is unchecked).

Rules:
- Never add env names by analogy with neighbor platforms; a platform without a verified var belongs in no table (uses `TRELLIS_CONTEXT_ID` or hook/plugin bridge).
- Never delete an `UNVERIFIED` name solely to tidy up — prove absence or keep it.
- `regression.test.ts` `PURGED_ENV_NAMES` locks the 12 removed fictitious names; setting any must yield `None` for its platform.

Tests: every purged name returns no context key; positive runtime filename test per surviving name; ZCode vs Claude scoping isolation.

## `CLAUDE_ENV_FILE` Deduplication

`templates/shared-hooks/session-start.py:_last_context_key_export(env_file: str) -> str | None`.

- Append `export TRELLIS_CONTEXT_ID=<shlex.quote(key)>` ONLY when `_last_context_key_export(env_file) != export_line`.
- Compare against the **last** matching export, never "appears anywhere": shell applies later assignments, so A → B → A MUST re-append.
- Read with `errors="replace"`: non-UTF-8 bytes would otherwise raise `UnicodeDecodeError` (`ValueError`, NOT `OSError`) and escape the caller's `except OSError` guard.
- Missing file means no prior export (create it); any `OSError` is swallowed silently.

Tests (`regression.test.ts` `[env-file-dedup]`): repeat same key appends once; changed key appends; A → B → A re-appends; unreadable/unwritable is silent no-op; non-UTF-8 file does not break SessionStart.

## `common/types.py` — Typed Data Model

Two-layer model preserving unknown `task.json` fields:
- `TaskData` (`TypedDict(total=False)`): read-only type hints.
- `TaskInfo` (`dataclass(frozen=True)`): immutable view (`dir_name`, `directory`, `title`, `status`, `assignee`, `priority`, `children: tuple[str, ...]`, `parent`, `package`, `raw: dict`); `.name`, `.description`, `.branch`, `.meta` delegate to `raw`.

**Write-back rule**: always mutate `task_info.raw` (or the dict from `read_json_checked`) and pass it to `write_json()`. Never rebuild a dict from `TaskInfo` fields (drops unknown user fields).

## `common/tasks.py` — Task Data Access

| Function | Signature | Contract |
| --- | --- | --- |
| `load_task` | `(task_dir: Path) -> TaskInfo \| None` | Load one task; `None` if absent/invalid (warns on stderr when `task.json` exists but fails) |
| `iter_active_tasks` | `(tasks_dir: Path) -> Iterator[TaskInfo]` | Non-archived tasks, **sorted by dir name** (`sorted(tasks_dir.iterdir())` — frozen contract) |
| `get_all_statuses` | `(tasks_dir: Path) -> dict[str, str]` | `{dir_name: status}` map |
| `children_progress` | `(children, all_statuses, archived_names=None)` | `" [2/3 done]"` or `""` |

### Parent-Child `children` Invariant

`task.json.children` is the **historical** list of subtasks — `cmd_archive` MUST NOT prune archived children from the parent's `children`.
- `children_progress` counts a child as done **only** when `c in archived_names` (when provided) or `is_terminal_task_status(all_statuses.get(c))` (`completed`/`done`, trimmed case-insensitive); missing/typoed refs count **incomplete** (matching Swift `TaskHierarchy.childrenProgress` and `contracts/golden/task-lifecycle-v1.json`). Callers must pass `archived_names`.
- Traversal renderers (e.g. `task.py:_print_task`) guard with `if child_name in all_tasks` to skip archived entries cleanly.
- If you need active children only, derive `[c for c in t.children if c in all_statuses]` — never mutate the field.
