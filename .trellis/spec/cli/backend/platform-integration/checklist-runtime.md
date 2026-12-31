# Platform Integration — Checklist (Steps 5–6 Active Task Resolution)

## Step 5: Template Extraction

`src/templates/extract.ts` is only needed when a platform has a physical template directory. Most platforms generate from `common/` or use `createTemplateReader(import.meta.url)` directly.

## Step 6: Python Runtime Registry (`cli_adapter.py` & `task_store.py`)

`src/templates/trellis/scripts/common/cli_adapter.py` uses `if/elif/else` chains with **no exhaustive check** — missing platforms silently fall through to Claude defaults. Add explicit branches for:
- `Platform` literal type and `get_cli_adapter()` validation.
- `config_dir_name`, `cli_name`, `detect_platform()`, `get_commands_path()`, `get_trellis_command_path()`.
- `get_non_interactive_env()`, `build_run_command()`, `build_resume_command()`.

Codex notes: `config_dir_name` is `".codex"` (not `".agents"`), `get_agent_path` returns `.toml`, `requires_agent_definition_file` is `False`, `detect_platform` checks `.codex/` only.

Also update `_SUBAGENT_CONFIG_DIRS` in `src/templates/trellis/scripts/common/task_store.py` (controls whether `cmd_create` seeds `implement.jsonl` / `check.jsonl`). Exclude agent-less platforms (Kilo, Antigravity, Devin) that do not consume JSONL. Both script trees (`packages/cli/src/templates/trellis/scripts/` and `.trellis/scripts/`) must stay byte-identical (enforced by `packages/cli/test/contracts/spec-invariants.test.ts`).

## Active Task Resolution

Current-task state is session/window scoped. Never add direct `.trellis/.current-task` reads in hooks, statuslines, plugins, extensions, or sub-agent injectors.

| Runtime | Resolver |
| --- | --- |
| Python hooks / scripts / statusline | `.trellis/scripts/common/active_task.py` (`common.paths.get_current_task*`) |
| OpenCode plugin | `lib/trellis-context.js` (mirrors `active_task.py`) |
| Pi extension | `ctx.sessionManager.getSessionId()` → `pi_<session-id>` + Bash `tool_call` env injection |

Precedence in `active_task.py:resolve_context_key`:
1. `TRELLIS_CONTEXT_ID` env override (for subprocesses).
2. Hook payload `session_id`, `sessionId`, or `sessionID`.
3. Hook payload `conversation_id`, `conversationId`, or `conversationID`.
4. Hook payload `transcript_path`, `transcriptPath`, or `transcript` (non-empty; Cursor may send `null`, which must not block scoping).
5. Verified platform-native session env var (filtered to detected platform by `_iter_env_keys`; session → conversation → transcript). Never invent env names by analogy — require provenance per `script-conventions.md` (`OPENCODE_RUN_ID` is permanently purged on both Python and JS sides and must be ignored).
6. Short-lived shell ticket (checked **last**, not platform-gated).

### Per-Platform Session Identity Bridge

Because `task.py start <task>` runs as a plain shell command without hook stdin (and must fail with a session-identity hint rather than write `.trellis/.current-task` when unkeyed):

- **Claude Code**: `SessionStart` provides `CLAUDE_ENV_FILE`; persist `export TRELLIS_CONTEXT_ID=<context-key>` there for subsequent Bash tool calls.
- **OpenCode**: no env table entry and no env-file bridge. `tool.execute.before` prefixes Bash commands when `TRELLIS_CONTEXT_ID` is not already set — shell-dialect-aware on Windows: use `export TRELLIS_CONTEXT_ID=<context-key>;` when any POSIX signal is present (`MSYSTEM`, `MINGW_PREFIX`, `OSTYPE=msys|mingw|cygwin`, `SHELL=...bash`, `OPENCODE_GIT_BASH_PATH`), and `$env:TRELLIS_CONTEXT_ID = '<context-key>';` on Windows only when no POSIX signal is present. Test both families plus explicit-assignment dedupe (POSIX, `env ...`, PowerShell).
- **Pi Agent**: `tool_call` prefixes `export TRELLIS_CONTEXT_ID=<context-key>;` when unset; `trellis_subagent` passes `TRELLIS_CONTEXT_ID` in child `env`.
- **Copilot**: uses `session_id` / `sessionId` only if payload supplies it; otherwise no active task.
- **Shell-ticket bridge** (`inject-shell-session-context.py`): ships to `cursor`, `gemini`, `qoder`, `codebuddy`, `droid`, `trae`, `zcode` on their pre-shell event (`beforeShellExecution`, `PreToolUse`, or `BeforeTool`). Kiro is deliberately absent. Writes `.trellis/.runtime/shell-tickets/` (legacy `cursor-shell/` is read-only for in-flight upgrades, never written). See `script-conventions.md` → "Shell-ticket bridge" for payload/context-key rules.

Always include task source (`session` / `session:<key>`, shortened to `[session]` in statuslines) in output mentioning an active task.
