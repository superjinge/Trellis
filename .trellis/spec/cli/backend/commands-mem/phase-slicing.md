# `tl mem` — Phase Slicing (`--phase`)

## Phase slicing (`--phase`)

`tl mem extract <id> --phase <brainstorm|implement|all>` slices the cleaned
dialogue by Trellis brainstorm windows, allowing the high-density discussion
turns (user thinking, AI proposals being rejected, decision rationale) to be
extracted independently from implementation work.

### Three values

| `--phase`       | Behavior                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `all` (default) | Pre-existing behavior — full cleaned dialogue, unchanged.                                                                                         |
| `brainstorm`    | Returns only turns inside `[task.py create, task.py start)` windows.                                                                              |
| `implement`     | Returns turns OUTSIDE every brainstorm window (i.e., turns the user spent doing the actual work, plus session warm-up before the first `create`). |

### Boundary signal

A brainstorm window is bounded by `task.py` invocations recovered from
platform-native shell-call events (which the dialogue cleaners discard):

- **Window start**: a Bash-equivalent shell call whose command matches
  `task.py create`.
  - Claude: assistant `tool_use` block with `name === "Bash"`,
    `input.command` is the command string.
  - Codex: top-level `function_call` event with `name` ∈ `{"exec_command",
"shell"}`. The command string is recovered by
    `core/mem/adapters/codex.ts:commandFromCodexArguments`, which accepts every
    shape Codex versions emit: a raw shell string, a stringified JSON object,
    or a raw object — with the command under `cmd`, `command`, or `argv[]`
    (joined with spaces).
- **Window end**: the next `task.py start` shell call in the same session.

Pi uses the same boundary model, with shell commands recovered from assistant
`toolCall` blocks named `bash` / `shell` (`arguments.command`) and from
`bashExecution.command` messages.

The detection is performed by `core/mem/adapters/claude.ts:collectClaudeTurnsAndEvents`
(Claude), `core/mem/adapters/codex.ts:collectCodexTurnsAndEvents` (Codex), and
`core/mem/adapters/pi.ts:collectPiTurnsAndEvents` (Pi) — each is a single pass
that produces both the cleaned `DialogueTurn[]` (semantically identical to the
platform's `*ExtractDialogue`) AND a list of `task.py` events with their
`turnIndex` (the cleaned-turn index AT THE TIME the shell call was seen).

### Regex compatibility

`core/mem/phase.ts:parseTaskPyCommand` parses individual Bash commands. It must
cover every shape Trellis users actually write:

```
\b(?:python3?|py(?:\s+-3)?)?\s*\S*[/\\]?task\.py\s+(create|start)\b
```

Concretely supported invokers + path forms:

- `python ./.trellis/scripts/task.py create "title"`
- `python3 ./.trellis/scripts/task.py create my-task`
- `py -3 .trellis/scripts/task.py create ...` (Windows launcher)
- `python3 .trellis\\scripts\\task.py start ...` (JSONL-double-escaped backslash)
- `python3 .trellis\scripts\task.py start ...` (single backslash)
- `task.py start <task-dir>` (PATH + chmod +x, no invoker prefix)
- `python3 /Users/.../task.py create ...` (absolute path)

The parser also captures `--slug FOO` / `--slug=FOO` for create events and the
positional task-dir for start events. False-positive guard: `task.py` must
appear at the start of the command, after whitespace, or after a path
separator — never embedded inside a flag value like `--slug=task.py-create-x`.

### Shell-arg parsing in `task.py` boundary detection

Boundary detection runs against real Bash command strings copy-pasted by the
AI from a shell prompt, not against a synthesized argv. The parser stack —
`core/mem/phase.ts:parseTaskPyCommandsAll` → `parseTaskPyCommand` →
`splitShellArgs` → `slugFromTaskDir` — has to absorb several real-world
Bash idioms that surface in dogfood JSONL streams.

| Pattern (real-world)                                                                                             | Edge                                               | Required handling                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `SMOKE=$(python3 task.py create demo --slug demo)`                                                               | trailing `)` glued onto last arg                   | `splitShellArgs` strips trailing `;                                                                                                                         | &()` from each token before yielding |
| `SMOKE=$(task.py create …); task.py start "$SMOKE"`                                                              | TWO `task.py` calls in one Bash command            | `parseTaskPyCommandsAll` returns ALL matches, not just the first                                                                                            |
| `EOF\nWith --slug, task.py start runs after create…` (heredoc commit message body containing the literal phrase) | prose, not a command                               | False-positive guard: token after `task.py` must be a known subcommand at a word boundary; surrounding context must look like an invocation, not a sentence |
| `python3 .trellis/scripts/task.py start .trellis/tasks/05-08-foo`                                                | task-dir has `MM-DD-` prefix from `task.py create` | `slugFromTaskDir` strips a leading `MM-DD-` so a `create --slug foo` pairs with this `start` via slug match                                                 |
| `--slug=foo` vs `--slug foo`                                                                                     | `=` vs space                                       | `splitShellArgs` is whitespace-only; the `=` form is captured by the equals branch in `parseTaskPyCommand`                                                  |

The "two-call" case is the load-bearing one: a brainstorm window opens on the
first `task.py create` inside the same Bash command and closes on the
second `task.py start`, so missing the second call would silently drop the
window. `parseTaskPyCommandsAll` was added in 0.6.0-beta.5 specifically to
fix that drop after a real `--phase brainstorm` dogfood run on this repo
returned 0 windows on a session that contained 6 tasks.

When extending the parser:

- New surface forms (e.g., `tl task create` if Trellis ever ships a wrapper)
  must be added to `parseTaskPyCommand`'s regex AND must round-trip through
  the same shell-token cleanup; do not handle quoting separately.
- Token edge-stripping (`;|&()`) is the canonical place for shell metacharacter
  cleanup. Don't push it into the slug regex or `slugFromTaskDir` — keeping
  it at the tokenizer means future call sites get the cleanup for free.
- The "prose vs invocation" heuristic ("bare-word + space + capital letter")
  is intentionally conservative: false negatives (drop a real call inside a
  weird heredoc) are recoverable via `--phase all` fallback; false positives
  (treat prose as an invocation) corrupt the window labeling and have no
  recovery short of re-running with `--phase all`.

### Pairing strategy (multi-task sessions)

A single Claude session often contains N `[create, start)` pairs as the user
moves through several tasks. Pairing in
`core/mem/phase.ts:buildBrainstormWindows`:

1. **Slug match wins**: any create with an explicit `--slug` is paired with
   the first unmatched start whose `taskDir`'s last segment equals that slug,
   regardless of position.
2. **FIFO fallback**: remaining creates pair with the next unmatched start
   appearing AFTER them in event order.
3. **Output order**: windows are sorted by `startTurn` ascending (so output
   reflects chronological session flow).

Each window emits a label: the explicit slug if known, else
`slugFromTaskDir(start.taskDir)`, else `window-N`.

### Multi-window output format

`--phase brainstorm` with multiple windows emits a separator before each
group:

```
--- task: <slug-or-label> ---

## Human

...
```

In `--json` mode, the output adds:

```json
{
  "phase": "brainstorm",
  "windows": [{ "label": "demo", "startTurn": 1, "endTurn": 3 }, ...],
  "total_turns": 5,
  "groups": [{ "label": "demo", "turns": [...] }, ...],
  "turns": [...]   // flat concatenation of all groups, for legacy parsers
}
```

`groups` is the structured form (one entry per window). `turns` is a flat
concatenation kept for backwards compatibility with consumers that parsed the
pre-`--phase` output.

### Fallback matrix

| Condition                                                              | `--phase brainstorm`                                     | `--phase implement`       |
| ---------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------- |
| Both `create` and `start` found, paired                                | Slice `[start, end)` of each window                      | Turns NOT in any window   |
| `create` found, no following `start`                                   | `[create, totalTurns)` (window kept open to session end) | Turns before any `create` |
| `start` found, no preceding `create` (task created in earlier session) | `[0, start)`                                             | Turns at or after `start` |
| Neither found                                                          | Full dialogue + stderr warning                           | Empty + stderr warning    |
| `start.turnIndex < create.turnIndex` (event interleave anomaly)        | Window discarded                                         | (no impact)               |

Warnings are emitted to stderr (`console.error`) so they don't pollute the
machine-readable stdout used by `--json` consumers.

### Platform coverage

| Platform | `--phase brainstorm` / `implement`                                                                                                          |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude   | Native — boundary detection on `tool_use` (Bash) blocks in raw JSONL                                                                        |
| Codex    | Native — boundary detection on `function_call` events whose `name` is `exec_command` or `shell` (Codex's Bash twin)                         |
| Pi       | Native — boundary detection on assistant `toolCall` blocks named `bash` / `shell` and `bashExecution.command` messages on the active branch |
| ZCode    | Native — boundary detection on `part.data` Bash tool records after compaction has selected the effective dialogue                         |
| Devin    | Native — `exec` tool_calls' `arguments.command`                                                                                            |
| OpenCode | Reader unavailable in 0.6.0-beta.4+ (returns empty + warning)                                                                               |

`core/mem/adapters/codex.ts:collectCodexTurnsAndEvents` is the Codex twin of
`collectClaudeTurnsAndEvents`. Same single-pass shape: it produces both the
cleaned `DialogueTurn[]` (semantically identical to `codexExtractDialogue`)
AND the list of `task.py` events with `turnIndex`, with the boundary signal
read from `function_call` events whose `name === "exec_command"` (or `"shell"`)
and whose argument payload contains `task.py create|start`. The dispatcher in
`cmdExtract` picks the right collector by `s.platform`. Pairing
(`buildBrainstormWindows`), labeling (`slugFromTaskDir`), and the fallback
matrix above are shared across Claude, Codex, and Pi — only the raw-event
parser differs.

OpenCode is the only outstanding gap and is gated on the OpenCode reader
itself; see "OpenCode reader status" below.

### Combining with `--grep`

`--phase` runs FIRST, then `--grep` filters turns within the resulting slice.
Order matters: `--grep KW --phase brainstorm` searches only inside the
brainstorm windows, not the entire session.

### Common pitfall: tool_use / function_call is dropped during cleaning

`claudeExtractDialogue`, `codexExtractDialogue`, and `piExtractDialogue`
discard the shell-call carrier blocks (Claude `tool_use`, Codex top-level
`function_call`, Pi `toolCall` / `bashExecution`) because their text is not
user/assistant dialogue.
Boundary signals live in those blocks, so phase slicing CANNOT post-filter
cleaned turns — the signals would already be gone. The implementation does
its own raw-JSONL pass per platform (`collectClaudeTurnsAndEvents` /
`collectCodexTurnsAndEvents` / `collectPiTurnsAndEvents`) that builds turns and
tracks shell-call events together. When adding a new boundary signal (e.g., for
OpenCode once the reader returns), follow this pattern: read raw events in a
single pass, do not consume the cleaned `DialogueTurn[]`.

### Compaction resets task.py event list, not just turns

Every per-platform collector must discard BOTH `turns` AND stale `events` when
compaction changes the effective dialogue — `collectClaudeTurnsAndEvents` on
Claude `isCompactSummary` events, `collectCodexTurnsAndEvents` on Codex
top-level `type === "compacted"` events, and `collectPiTurnsAndEvents` when the
latest active-path `compaction` drops entries before `firstKeptEntryId`.
Pre-compact `task.py` events anchor to
`turnIndex` values that index into the now-collapsed dialogue (replaced by
a single `[compact summary]` / `[compact]` synthetic turn). Carrying them
forward and pairing with post-compact `start` events would emit a window
referencing dialogue that no longer exists. Symptom (if forgotten): a
window with `startTurn` deep inside the post-compact region but labeled
with a stale slug from the pre-compact task. Fix: any new boundary
detector that mutates or rebuilds a `turns` accumulator on compaction must also
reset or rebuild its event accumulator from the same effective entries.

---
