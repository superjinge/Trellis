# Script Conventions — Shell-Ticket Bridge & Session Env Contracts

#### Shell-ticket bridge

##### 1. Scope / Trigger

Cross-layer contract: session identity has to cross from a hook process (which
has it) into a shell child (which does not). This is now the primary identity
path for seven platforms, and it was written down nowhere as a general rule —
only as "what Cursor does".

The premise, from a 2026-08-05 audit of all 21 platforms: **no researched
platform exports a session id into its shell tool's child process, but every
hook-capable one puts that id on hook stdin.** So the hook that fires just
before a shell command writes a ticket, and `task.py` reads it back.

##### 2. Signatures

```python
# templates/shared-hooks/inject-shell-session-context.py — the writer
def _pending_shell_command(hook_input: dict) -> tuple[str, dict | None]
def _host_platform_name() -> str | None
def _extract_task_subcommands(command: str) -> list[dict[str, str]]

# common/active_task.py — the reader
def _lookup_shell_ticket_context_key() -> str | None   # :438
```

Ticket path: `.trellis/.runtime/shell-tickets/<epoch-ms>-<sha256-16>.json`.

##### 3. Contracts

**Registration.** `inject-shell-session-context.py` is registered on whichever
pre-shell event the host publishes: Cursor's `beforeShellExecution`,
Claude-shaped `PreToolUse`, Gemini's `BeforeTool`. `_pending_shell_command` is
the only place that knows about payload variation — it reads `command` at the
top level (shell-execution shape) or `tool_input.command` / `toolInput.command`
(tool-call shape). It is an ordered fallback, not a platform switch; a fourth
shape extends the same function.

**Response envelope.** A shell-execution host gets `{"permission": "allow"}` back
so Cursor does not re-prompt for a command Trellis itself asked for. Tool-call
hosts read a different response schema and get no answer at all, rather than a
key they would have to ignore.

**The context key comes from the install directory, not a platform table.**
`_host_platform_name()` returns the deepest dotted path segment of `sys.argv[0]`
(`.cursor/hooks/` → `cursor`, `.factory/hooks/` → `factory`). This matters more
than it looks: the ticket's context key must equal the one that platform's
*other* hooks compute. Get it wrong and `task.py start` writes a session file no
later hook ever reads — which half-works behind the single-session fallback and
breaks silently the moment a second window is open.

**Ticket payload** — `platform`, `context_key`, `conversation_id`, `session_id`,
`generation_id`, `cwd`, `command`, `subcommands`, `created_at_epoch`,
`expires_at_epoch`. The `platform` field is debugging metadata **only**; gating
acceptance on it is exactly what kept this bridge invisible to every platform
but Cursor.

**Four acceptance conditions**, all required (`_matching_ticket_context_key`):

1. Fresh — within `SHELL_TICKET_TTL_SECONDS` (30 s).
2. Written for this repo — the ticket's `cwd` resolves inside `repo_root`.
3. The `task.py` subcommand now running matches one the ticket recorded (only
   `start` / `current` / `finish` are ticketed at all).
4. **Exactly one** matching context key across all ticket dirs. Two concurrent
   windows therefore both degrade rather than one inheriting the other's
   pointer.

**Ordering.** The ticket is checked **last**, after the env tables, and is not
gated on platform name (`active_task.py:505-508`). A platform that genuinely
exports identity into the shell outranks a ticket written on its behalf.

**Two directories are read, one is written.** `shell-tickets/` is current;
`cursor-shell/` is the pre-0.6.13 name from when the bridge was Cursor-only. It
is still read so a command already in flight across an upgrade does not
silently degrade, and it is never written. There is nothing to migrate —
tickets are 30-second ephemera, so the old directory ages out by itself; the
cost is a glob on a directory that is normally absent, and the alternative
(ignore it) would land its one lost command on the platform this already worked
for.

##### 4. Validation & Error Matrix

| Condition | Behavior |
| --- | --- |
| `TRELLIS_HOOKS=0` or `TRELLIS_DISABLE_HOOKS=1` | Hook exits 0, writes nothing |
| stdin is not JSON, or not an object | Treated as `{}`; no command found; no-op |
| Payload has no recognizable command | `("", None)` → `main()` no-ops |
| Command contains no `task.py start/current/finish` | No ticket written |
| `shlex.split` raises on an unbalanced quote | No subcommands → no ticket |
| Hook payload carries no session/conversation/transcript id | No context key → no ticket |
| Ticket older than 30 s | Rejected on read; also unlinked by the next write's sweep |
| Ticket `cwd` outside this repo | Rejected |
| Subcommand mismatch | Rejected |
| Two or more distinct fresh context keys match | **All** rejected — degrade, never guess |

##### 5. Good / Base / Bad Cases

- **Good** — one Cursor window, AI runs `python3 .trellis/scripts/task.py start .trellis/tasks/x`. `beforeShellExecution` writes a ticket keyed `cursor_<conversation-id>`; `task.py` finds exactly one and writes `cursor_<conversation-id>.json`. Every later hook in that conversation reads the same file.
- **Base** — the platform has a real session env var (Codex `CODEX_THREAD_ID`). The env branch wins before the ticket is ever consulted; the ticket, if written, simply expires.
- **Bad** — two windows on the same repo both about to run `task.py current`. Two fresh keys match, the resolver returns `None`, and both degrade. That is the designed outcome: a wrong pointer is worse than no pointer.

##### 6. Tests Required

- Ticket accepted: assert the resolved context key equals the one the hook computed, not merely that *a* key resolved.
- Each rejection condition separately — stale, wrong repo, wrong subcommand, two-candidates. Assertion point is `resolve_context_key() is None`, plus the absence of a session file.
- Payload-shape coverage: top-level `command` and both `tool_input` casings, asserting the response envelope differs (`{"permission": "allow"}` vs nothing).
- `_host_platform_name` against an argv under `.cursor/hooks/` and under `.factory/hooks/` — the value ends up in the runtime filename, so it is user-visible.
- Legacy `cursor-shell/` still read.

##### 7. Wrong vs Correct

###### Wrong

```python
if ticket.get("platform") != platform_name:
    continue          # gate on who wrote it
```

This is what made the bridge Cursor-only. A ticket's provenance says nothing about whether it describes *this* command.

###### Correct

```python
if not _ticket_is_fresh(ticket, ticket_path, now): return None
if not _ticket_cwd_matches_repo(ticket, repo_root): return None
if not _pending_ticket_matches_args(ticket, repo_root): return None
return _string_value(ticket.get("context_key"))
```

Accept a ticket on its merits — fresh, right repo, right subcommand — and let the "exactly one" rule handle ambiguity.

#### Session env var names carry their provenance

##### 1. Scope / Trigger

Env wiring: `active_task.py`'s three env tables are the only place Trellis
claims a vendor sets a particular variable. On 2026-08-05 an audit of all 21
platforms deleted **12 of the 21 declared names** — none had ever existed on any
platform. They had been pattern-guessed from a `<PLATFORM>_SESSION_ID` shape no
vendor agreed to, and the uniformity of the table was their only "evidence".

The rule that came out of it currently lives as a code comment
(`active_task.py:59-64`). It is written here so it survives the next person who
adds a platform from the spec rather than from the code.

##### 2. Signatures

```python
_ENV_SESSION_KEYS:      tuple[tuple[str, tuple[str, ...]], ...]   # :66
_ENV_CONVERSATION_KEYS: tuple[tuple[str, tuple[str, ...]], ...]   # :111
_ENV_TRANSCRIPT_KEYS:   tuple[tuple[str, tuple[str, ...]], ...]   # :120
```

Each entry is `(platform_name, (env_var, ...))`. Lookup is platform-scoped —
`_iter_env_keys` filters by the detected platform, which is why ZCode may list
`CLAUDE_CODE_SESSION_ID` without colliding with the claude entry.

##### 3. Contracts

Every name carries a comment recording **how it was checked**, in one of four
grades:

| Grade | What it means | What must be in the comment |
| --- | --- | --- |
| REAL-verified | Observed set, first-hand | Date, product version, and where it was observed |
| REAL but HOOK-SCOPE ONLY | Set for hook processes, absent from the shell child | The same, plus which surface it is absent from. This decides whether `task.py` can ever see it |
| UNVERIFIED | Plausible, unconfirmed | The exact probe that would settle it, runnable by someone with the product |
| unchecked | Never researched | Say so explicitly |

- **Do not add a name by analogy with a neighbour.** Table uniformity is not evidence.
- **A platform with no verified name belongs in no table.** It resolves through `TRELLIS_CONTEXT_ID` or its hook/plugin bridge, and that is a working configuration — Grok, Kimi, OpenCode and Pi all live there.
- **Do not delete an UNVERIFIED name to tidy up.** Absence of evidence is not evidence of absence, and removing a live name breaks that platform silently. Either run the probe or leave it.
- `_ENV_TRANSCRIPT_KEYS` is the *unchecked* table. The 2026-08-05 audit covered the session table only, so do not infer its entries are real **or** fake from that work.

##### 4. Validation & Error Matrix

| Condition | Result |
| --- | --- |
| Name is set and platform matches | Context key `{platform}_{sanitized-value}` |
| Name is set but platform does not match | Ignored — `_iter_env_keys` never yields the entry |
| Name is unset or whitespace | Falls through to the next name, then the next table, then the shell ticket |
| Name was never real (the removed twelve) | Resolves nothing; the platform degrades with "Session identity not available" |

`regression.test.ts` `PURGED_ENV_NAMES` locks the twelve deleted pairs: setting
any of them must resolve **no** context key for its platform.

##### 5. Good / Base / Bad Cases

- **Good** — Snow. `sessionIdentityEnv.ts` exports `SNOW_SESSION_ID` into hook, terminal and sub-agent children, and names Trellis in its source header. Verified by reading the vendor's source; the comment says so.
- **Base** — Kiro. `KIRO_SESSION_ID` is absent from the official docs, but three independent third-party tools key agent detection on it. Kept, marked UNVERIFIED, with the settling probe written down (`env | grep KIRO` from a Kiro shell-tool call).
- **Bad** — the removed `PI_SESSION_ID` / `PI_SESSIONID`. Pi builds its bash env as `{...process.env, PATH}` only; no `PI_*` session var exists anywhere. The entry looked like the others and worked never.

##### 6. Tests Required

- One assertion per purged name: it resolves no context key for its platform. Assertion point is the resolver output, not the table contents.
- For each surviving name, a positive case producing the expected runtime filename.
- Platform scoping: the ZCode entry must not fire in a claude-detected session and vice versa.

##### 7. Wrong vs Correct

###### Wrong

```python
("trae", ("TRAE_SESSION_ID",)),   # every other platform has one
```

###### Correct

```python
# UNVERIFIED (2026-08-05): absent from docs.trae.cn's hook reference; hooks get
# TRAE_PROJECT_DIR, CLAUDE_PROJECT_DIR and TRAE_ENV_FILE. To settle: run
# `env | grep TRAE` from a Trae shell-tool call.
```

— or, as actually happened here, no entry at all. Trae resolves through its
shell ticket.

#### `CLAUDE_ENV_FILE` append is deduped on the *last* matching export

##### 1. Scope / Trigger

Infra wiring into a **user-owned** file. Claude Code's SessionStart passes
`CLAUDE_ENV_FILE`; Trellis appends `export TRELLIS_CONTEXT_ID=<context-key>`
there so later Bash tools inherit the session identity. The append rule was
stated with no bound, and unbounded it produced 3 933 lines for 27 distinct
values on one maintainer's machine — in a file the shell sources for every
command.

##### 2. Signatures

```python
# templates/shared-hooks/session-start.py
def _last_context_key_export(env_file: str) -> str | None   # :302
```

##### 3. Contracts

- Append only when `_last_context_key_export(env_file) != export_line`.
- **"Last matching line", not "appears anywhere".** The shell applies later assignments over earlier ones, so an A → B → A switch *must* re-append; a contains-check would leave the shell on B.
- The value is `shlex.quote`d.
- Read with `errors="replace"`. A user env file with non-UTF-8 bytes would otherwise raise `UnicodeDecodeError`, which is a `ValueError` — **not** an `OSError` — and would escape the caller's non-fatal `except OSError` guard.
- A missing file means "no previous export"; the caller creates it.
- The whole bridge is optional: any `OSError` is swallowed and SessionStart continues.

##### 4. Validation & Error Matrix

| Condition | Behavior |
| --- | --- |
| No `CLAUDE_ENV_FILE` in env | No-op |
| File absent | Created with one export line |
| Last export line already equals the new one | No append |
| Last export line differs (including an earlier-but-not-last match) | Append |
| File unreadable or unwritable | Silent no-op |
| File contains non-UTF-8 bytes | Read with replacement; append proceeds |

##### 5. Good / Base / Bad Cases

- **Good** — ten SessionStarts in one session (clear, compact, resume) leave exactly one export line.
- **Base** — the user switches windows: key A, then B, then back to A. Three lines, and the shell ends on A. Correct, and the reason the rule is "last" rather than "anywhere".
- **Bad** — unconditional append. Thousands of lines in a file sourced on every command, all but the last one dead.

##### 6. Tests Required

`regression.test.ts` `[env-file-dedup]`, five cases: repeated same key appends once; a changed key appends again; switching back to an earlier key re-appends (this is the one a contains-check fails); an unwritable or unreadable file is a silent no-op; a non-UTF-8 file does not break SessionStart. Assertion point is the file's line count and its **last** line, not set membership.

##### 7. Wrong vs Correct

###### Wrong

```python
if export_line in Path(env_file).read_text():
    return
```

Two bugs in one line: `in` matches anywhere, so an A → B → A switch never
re-appends and the shell stays on B; and `read_text()` raises
`UnicodeDecodeError` on a non-UTF-8 user file, which the caller's `except
OSError` does not catch.

###### Correct

```python
if _last_context_key_export(env_file) == export_line:
    return
```

### `common/types.py` — Typed Data Model

#### Design Decision: TypedDict for Reads, Raw Dict for Writes

**Context**: task.json may contain fields not defined in our TypedDict (e.g., user-added custom fields). If we serialize a TypedDict/dataclass back to JSON, unknown fields are silently dropped.

**Decision**: Two-layer type system:

| Type | Kind | Purpose | Includes unknown fields? |
|------|------|---------|--------------------------|
| `TaskData` | `TypedDict(total=False)` | Type hints when reading task.json | N/A (annotation only) |
| `TaskInfo` | `dataclass(frozen=True)` | Immutable view for business logic | Yes, via `.raw` dict |

**Write-back rule**: Always modify `task_info.raw` (the original dict) and pass it to `write_json()`. Never construct a new dict from TaskInfo fields.

```python
# GOOD — modify original dict, preserve unknown fields
data = read_json(task_json)
data["status"] = "completed"
write_json(task_json, data)

# BAD — would lose any fields not in TaskData
write_json(task_json, {"title": info.title, "status": "completed"})
```

#### `TaskInfo` Fields

| Field | Type | Source |
|-------|------|--------|
| `dir_name` | `str` | Directory name (e.g., `"03-12-refactor"`) |
| `directory` | `Path` | Absolute path to task dir |
| `title` | `str` | `data["title"]` or `data["name"]` or `"unknown"` |
| `status` | `str` | `data["status"]` (default `"unknown"`) |
| `assignee` | `str` | `data["assignee"]` (default `""`) |
| `priority` | `str` | `data["priority"]` (default `"P2"`) |
| `children` | `tuple[str, ...]` | Immutable copy of `data["children"]` |
| `parent` | `str \| None` | Parent task dir name |
| `package` | `str \| None` | Associated package |
| `raw` | `dict` | Original dict for writes and uncommon fields |

Properties: `.name`, `.description`, `.branch`, `.meta` — delegate to `raw`.

### `common/tasks.py` — Task Data Access Layer

Replaces 9 scattered task iteration patterns with a single typed API.

| Function | Signature | Description |
|----------|-----------|-------------|
| `load_task` | `(task_dir: Path) -> TaskInfo \| None` | Load one task; `None` if no valid task.json |
| `iter_active_tasks` | `(tasks_dir: Path) -> Iterator[TaskInfo]` | All non-archived tasks, **sorted by dir name** |
| `get_all_statuses` | `(tasks_dir: Path) -> dict[str, str]` | `{dir_name: status}` map for progress display |
| `children_progress` | `(children, all_statuses) -> str` | Format `" [2/3 done]"` or `""` |

**Sorting guarantee**: `iter_active_tasks` uses `sorted(tasks_dir.iterdir())` — same order as the filesystem `ls` output. This is frozen behavior; changing the sort would break display consistency.

#### Parent-child invariant (children list)

`children` on a parent task is the **historical** list of subtask dir names — it must NOT be pruned when a child is archived. The contract:

- `cmd_archive` keeps the archived child's name in the parent's `children`.
- `children_progress` treats any `child` not present in `all_statuses` (i.e. no longer in the active tasks dir) as **completed**, since `cmd_archive` always sets `status=completed` before moving the directory.
- Renderers that walk children (e.g. `task.py:_print_task`) must guard with `if child_name in all_tasks` so archived entries are silently skipped, not shown.

**Why**: pruning on archive caused `[1/6 done]` → `[0/5 done]` regression — both numerator and denominator dropped, hiding completed work. The single field `children` serves two readers (parent-to-child traversal and progress %); both must agree on its meaning. If you ever need an "active children only" view, derive it via `[c for c in t.children if c in all_statuses]`, do not mutate the field.

---
