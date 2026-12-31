# `tl mem` — Phase Slicing (`--phase`)

`tl mem extract <id> --phase <brainstorm|implement|all>` slices cleaned dialogue around Trellis brainstorm windows. `--phase` runs FIRST, then `--grep` filters within the slice.

| `--phase` | Behavior |
|-----------|----------|
| `all` (default) | Full cleaned dialogue |
| `brainstorm` | Turns inside `[task.py create, task.py start)` windows |
| `implement` | Turns outside every brainstorm window (including pre-first-`create` warm-up) |

## Boundary Signal & Single-Pass Collectors

Because dialogue cleaners drop shell-call blocks, phase slicing MUST run a single raw pass producing both cleaned `DialogueTurn[]` and `task.py` events anchored by `turnIndex` — never post-filter cleaned turns.

| Platform | Collector / Signal |
|----------|--------------------|
| Claude | `collectClaudeTurnsAndEvents` — assistant `tool_use` with `name === "Bash"`, `input.command` |
| Codex | `collectCodexTurnsAndEvents` — top-level `function_call` with `name ∈ {"exec_command", "shell"}`, payload extracted by `commandFromCodexArguments` (raw string, stringified JSON, or object with `cmd` / `command` / `argv[]` joined by spaces) |
| Pi | `collectPiTurnsAndEvents` — assistant `toolCall` (`bash`/`shell`, `arguments.command`) and `bashExecution.command` on active branch |
| ZCode | `part.data` Bash tool records after compaction |
| Devin | assistant `tool_calls` named `exec` (`arguments.command`) |
| OpenCode | unavailable (returns empty + warning) |

## Command & Shell-Arg Parsing (`core/mem/phase.ts`)

Regex in `parseTaskPyCommand`:

```
\b(?:python3?|py(?:\s+-3)?)?\s*\S*[/\\]?task\.py\s+(create|start)\b
```

Supports `python`, `python3`, `py -3`, double/single backslashes, bare `task.py`, and absolute paths; captures `--slug FOO` / `--slug=FOO` (create) and positional task-dir (start). `task.py` must follow start-of-string, whitespace, or path separator (never `--slug=task.py-create-x`).

Stack: `parseTaskPyCommandsAll` → `parseTaskPyCommand` → `splitShellArgs` → `slugFromTaskDir`:

| Pattern | Required handling |
|---------|-------------------|
| `SMOKE=$(python3 task.py create demo --slug demo)` | `splitShellArgs` strips trailing `;|&()` from each token (keep edge stripping in tokenizer, not slug regex) |
| `SMOKE=$(task.py create …); task.py start "$SMOKE"` | `parseTaskPyCommandsAll` returns ALL matches in one command (missing the 2nd drops the window) |
| Heredoc prose (`With --slug, task.py start runs after...`) | Conservative false-positive guard: known subcommand at word boundary + invocation-like context |
| `task.py start .trellis/tasks/05-08-foo` | `slugFromTaskDir` strips leading `MM-DD-` to pair with `create --slug foo` |
| `--slug=foo` vs `--slug foo` | `splitShellArgs` is whitespace-only; `=` branch handled in `parseTaskPyCommand` |

Add new wrapper forms (e.g., future `tl task create`) to `parseTaskPyCommand` so they reuse the same tokenizer cleanup.

## Pairing, Output & Fallback Matrix

`buildBrainstormWindows`:
1. **Slug match wins**: explicit `--slug` pairs with first unmatched `start` whose normalized task-dir slug matches, regardless of order.
2. **FIFO fallback**: remaining `create` events pair with next unmatched `start` after them.
3. Sort windows by `startTurn` ascending; label = explicit slug → `slugFromTaskDir(start.taskDir)` → `window-N`.

Text output prefixes each window with `--- task: <label> ---`. `--json` adds `phase`, `windows: [{ label, startTurn, endTurn }]`, `total_turns`, `groups: [{ label, turns }]`, and flat `turns` (for legacy parsers).

| Condition | `--phase brainstorm` | `--phase implement` |
|-----------|----------------------|---------------------|
| Both `create` and `start`, paired | `[start, end)` per window | turns outside all windows |
| `create` only | `[create, totalTurns)` | turns before first `create` |
| `start` only | `[0, start)` | turns at/after `start` |
| Neither found | full dialogue + stderr warning | empty + stderr warning |
| `start.turnIndex < create.turnIndex` | discard window | no impact |

Warnings go to stderr so `--json` stdout stays clean.

## Compaction Invariant

Every collector MUST reset or rebuild BOTH `turns` AND stale `events` on compaction (Claude `isCompactSummary`, Codex `type === "compacted"`, Pi latest active-path `compaction` trimming before `firstKeptEntryId`). Keeping pre-compact `task.py` events yields windows anchored to stale `turnIndex` values inside the collapsed post-compact dialogue.
