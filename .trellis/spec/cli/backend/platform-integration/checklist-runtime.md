# Platform Integration — Checklist (Steps 5–6 Active Task Resolution)

### Step 5: Template Extraction

| File                       | Change                                                                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/templates/extract.ts` | Only needed if platform has a physical template directory. Most new platforms generate from `common/` templates and don't need extraction functions |

> Note: Platforms using `createTemplateReader(import.meta.url)` in their `index.ts` handle their own template reading. The `extract.ts` functions (`getTrellisSourcePath()`, `readTrellisFile()`, `copyTrellisDir()`) are primarily for the `.trellis/` workflow files, not platform templates.

### Step 6: Python Scripts (independent runtime)

> **Warning**: `cli_adapter.py` uses if/elif/else chains with NO exhaustive check. New platforms silently fall through to the `else` branch (Claude defaults). You MUST add explicit branches for **every method** listed below.

| File                                                  | Change                                                                                                          |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `src/templates/trellis/scripts/common/cli_adapter.py` | Add to `Platform` literal type, `config_dir_name` property, `detect_platform()`, `get_cli_adapter()` validation |

**cli_adapter.py methods requiring explicit branches** (do NOT rely on `else` fallthrough):

| Method                       | What to decide                    | Example                                          |
| ---------------------------- | --------------------------------- | ------------------------------------------------ |
| `config_dir_name`            | Config directory name             | `".gemini"`, `".agent"`                          |
| `get_trellis_command_path()` | Command file path format          | `.toml` vs `.md`, subdirectory vs flat           |
| `get_non_interactive_env()`  | Non-interactive env var           | `{}` if none, or platform-specific               |
| `build_run_command()`        | CLI command for running agents    | `["gemini", prompt]` or raise ValueError         |
| `build_resume_command()`     | CLI command for resuming sessions | `["gemini", "--resume", id]` or raise ValueError |
| `cli_name`                   | CLI executable name               | `"gemini"`, `"agy"`                              |
| `detect_platform()`          | Directory detection logic         | Check `.gemini/` exists                          |
| `get_commands_path()`        | Command directory structure       | `commands/trellis/` or `workflows/`              |

> Note: Python scripts run in user projects at runtime — they cannot import from the TS registry and maintain their own registry in `cli_adapter.py`.

### Active Task Resolution

Current-task state is session/window scoped. New hook, statusline, plugin,
extension, and sub-agent consumers must call the shared resolver path:

| Runtime                         | Resolver surface                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Python hooks/statusline/scripts | `.trellis/scripts/common/active_task.py`                                                              |
| Existing Python callers         | `common.paths.get_current_task()` / `get_current_task_abs()` / `get_current_task_source()`            |
| OpenCode plugin                 | JS resolver in `lib/trellis-context.js`, mirroring `active_task.py`                                   |
| Pi extension                    | Extension-local resolver using `ctx.sessionManager.getSessionId()` and Bash `tool_call` env injection |

Do not add direct `.trellis/.current-task` reads in hooks, statusline scripts,
sub-agent context injection, or platform plugins. Direct reads reintroduce
multi-window task pollution.

Context-key precedence, as implemented in `active_task.py:resolve_context_key`
(`:468-509`):

1. `TRELLIS_CONTEXT_ID` environment override for subprocesses.
2. From the hook payload: `session_id`, `sessionId`, or `sessionID`.
3. From the hook payload: `conversation_id` / `conversationId` / `conversationID`.
4. From the hook payload: `transcript_path` / `transcriptPath` / `transcript`
   when non-empty.
5. A platform-native session environment variable — but only for the handful of
   names that have actually been verified to exist, and only for the platform
   the resolver detected (`_iter_env_keys` filters by platform name, so ZCode's
   entry cannot fire in a Claude session). Session names are tried first, then
   conversation names, then transcript names (`active_task.py:294-322`).
6. A short-lived shell ticket, checked **last** and **not** gated on platform
   name (`active_task.py:505-508`) — see "Shell-ticket bridge" below. Last on
   purpose: a platform that genuinely exports identity into the shell outranks
   a ticket written on its behalf.

The env tables live at `active_task.py:59-134`. Do not add a name to them by
analogy with a neighbour: a 2026-08-05 audit of all 21 platforms found 12 of
the 21 declared names had never existed anywhere. The provenance convention
that came out of it is in `script-conventions.md` → "Session env var names
carry their provenance", and it is binding on this file too — no platform's
session env var may be named here without the same grade of evidence.

Cursor IDE may send `transcript_path: null`; this must not prevent session
scoping when `session_id` or `conversation_id` is present.

OpenCode has **no** entry in any env table. Its plugin holds the session
identity and injects it, so the plugin must prefix Bash tool commands in
`tool.execute.before` with a shell-aware `TRELLIS_CONTEXT_ID` assignment when
the command does not already set one: POSIX shells use
`export TRELLIS_CONTEXT_ID=<context-key>;`, while Windows PowerShell uses
`$env:TRELLIS_CONTEXT_ID = '<context-key>';`. That prefix is the only channel
by which an AI-run `task.py` sees an OpenCode session. Do not infer the
shell dialect from `process.platform` alone: on Windows, Git Bash / MSYS2 still
parse POSIX syntax. OpenCode must treat `MSYSTEM`, `MINGW_PREFIX`,
`OSTYPE=msys|mingw|cygwin`, `SHELL=...bash`, or `OPENCODE_GIT_BASH_PATH` as
POSIX-shell signals and keep PowerShell as the Windows default only when no
POSIX-shell signal is present.
Regression tests must cover both families: `win32` with no POSIX-shell signal
emits the PowerShell prefix, while `win32` with each supported POSIX-shell
signal emits the `export` prefix. Existing explicit-assignment dedupe tests
must continue to cover POSIX, `env ... TRELLIS_CONTEXT_ID=...`, and PowerShell
forms.

> **`OPENCODE_RUN_ID` is not an input on either side.** It was real on OpenCode
> ~1.14.x — observed live in an `opencode run` bash child alongside
> `OPENCODE_PID` / `OPENCODE_PROCESS_ROLE` — and upstream dropped it: the
> 1.17.18 binary carries 82 other `OPENCODE_*` names but neither
> `OPENCODE_RUN_ID` nor `PROCESS_ROLE`, and 1.18.13's source has zero hits.
> Python purged it on 2026-08-05 (`PURGED_ENV_NAMES`); the JS resolver's branch
> went on 2026-08-06. Both sides are now test-locked to ignore it
> (`regression.test.ts` "task.py start ignores OPENCODE_RUN_ID" and "OpenCode
> resolver ignores OPENCODE_RUN_ID and uses the plugin sessionID"). The one
> place it ever fired was a stray host-shell export hijacking a resolver, which
> is why `test/setup.ts` had to scrub it. Do not treat it as a precedent for
> adding env names.

Pi Agent exposes its real session identity through the extension context, not
through ordinary Bash environment. The generated `.pi/extensions/trellis/index.ts`
extension must read `ctx.sessionManager.getSessionId()`, derive the same
`pi_<session-id>` context key for context injection and sub-agent launches, and
prefix Bash tool calls in `tool_call` with
`export TRELLIS_CONTEXT_ID=<context-key>;` when the command does not already set
one.
Copilot should use
`session_id` / `sessionId` only if the actual payload provides it; otherwise it
has no active task.

`task.py start <task>` has no hook stdin when it is run as a normal shell
command. It can write session-local state only when a context key is available
through `TRELLIS_CONTEXT_ID` or a platform-native environment variable exposed
by the host. Hooks and plugins should pass `TRELLIS_CONTEXT_ID` to subprocesses
they launch. Claude Code is special: SessionStart provides `CLAUDE_ENV_FILE`,
so the shared hook must persist `export TRELLIS_CONTEXT_ID=<context-key>` there
for later Bash tool calls in the same conversation. OpenCode is also special:
there is no env-file bridge, so the JS plugin must prefix Bash tool commands
with a shell-aware `TRELLIS_CONTEXT_ID` assignment using plugin session identity
before execution; on Windows, this must be shell-dialect-aware rather than a
plain `process.platform === "win32"` check. **No researched platform has a
reliable command-env bridge** — that is the general finding, not a Cursor
quirk — so every hook-capable platform with a pre-shell event gets the shell
ticket instead (see below). Without one of these session signals, `task.py
start` must fail with a clear session identity hint and must not write
`.trellis/.current-task`.
Pi is extension-backed rather than Python-hook-backed: `tool_call` must mutate
`event.input.command` before Bash execution, and the custom `trellis_subagent` tool must
spawn child `pi` processes with `TRELLIS_CONTEXT_ID` in `env`.

#### Shell-ticket bridge (platform-neutral)

The premise: no researched platform exports a session id into its shell tool's
child process, but every hook-capable one puts that id on hook stdin. So a hook
registered on the host's pre-shell event writes a short-lived ticket, and
`task.py` reads it back.

`inject-shell-session-context.py` is that writer. It ships to **cursor, gemini,
qoder, codebuddy, droid, trae, zcode** (`shared-hooks/index.ts:106-145`) — not
Cursor alone — and is registered on whichever pre-shell event the host offers:
Cursor's `beforeShellExecution`, Claude-shaped `PreToolUse`, or Gemini's
`BeforeTool`. Kiro is deliberately absent; the reason is in the declaration
comment.

The current ticket directory is `.trellis/.runtime/shell-tickets/`.
`cursor-shell/` is the pre-0.6.13 name from when the bridge was Cursor-only —
still read so a command in flight across an upgrade does not degrade, **never**
written.

The full contract — payload shape, the four acceptance conditions, and the
install-directory rule that decides the ticket's context key — is in
`script-conventions.md` → "Shell-ticket bridge". Read it before wiring the hook
into a new platform's config: getting the context key wrong makes `task.py
start` write a session file no hook ever reads, which half-works behind the
single-session fallback and breaks silently with two windows open.

Hook, statusline, or plugin output that mentions an active task should include
the source (`session` or `session:<key>`) so cross-window mistakes are visible
while debugging. Statuslines may shorten this to `[session]` to avoid noisy UI.

**Also update `task_store.py` when adding a sub-agent-capable platform**:

| File                                                 | Constant                        | When to update                                                                                                              |
| ---------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `src/templates/trellis/scripts/common/task_store.py` | `_SUBAGENT_CONFIG_DIRS` (tuple) | Add `.{configDir}/` if the new platform can spawn sub-agents (Class-1 hook-inject, Class-2 pull-based, or extension-backed) |

This tuple is consulted by `cmd_create` to decide whether to seed `implement.jsonl` / `check.jsonl` for the new task. Agent-less platforms (Kilo, Antigravity, Devin) MUST be excluded — they don't consume jsonl.

Same root reason as `cli_adapter.py`: Python scripts run at user-project runtime and can't import from the TS `AI_TOOLS` registry, so they maintain their own parallel registry. When adding/removing sub-agent capability, update both in tandem.

> **Codex-specific CLIAdapter notes:**
>
> - `config_dir_name` returns `".codex"` (not `".agents"`)
> - `get_agent_path` returns `.toml` for codex (not `.md`)
> - `requires_agent_definition_file` is `False` — Codex auto-discovers agents from `.codex/agents/*.toml`, no `--agent` CLI flag
> - `detect_platform` checks `.codex/` existence (not `.agents/skills/`)

**Repo-global, not Codex-specific**: the shipped script tree
(`packages/cli/src/templates/trellis/scripts/`) and Trellis's own dogfood copy
(`.trellis/scripts/`) must stay byte-identical. This is now build-enforced —
see `script-conventions.md` → "Two script trees, one content".
