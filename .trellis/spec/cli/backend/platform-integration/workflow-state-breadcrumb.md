# Platform Integration — Workflow State Per-Turn Breadcrumb

## Purpose

`SessionStart` fires once per session; long conversations compress it out and cause workflow drift (skipping `check`, `update-spec`, or `finish`). `shared-hooks/inject-workflow-state.py` runs on every user prompt to emit a compact `<workflow-state>` reminder of the active task and expected flow.

## Skip Keyword (`prompt_injection.skip_keyword`)

A user prompt containing the skip keyword (default `no-trellis`) mutes only the per-turn breadcrumb for that turn — exit `0` with empty stdout before any task resolution or file reads.

- **Match rule (frozen, identical in Python hook and OpenCode plugin)**: case-insensitive `(?<![\w-])<keyword>(?![\w-])` (`no-trellisfoo` / `foo-no-trellis` do not match; `path/no-trellis.md` does — accepted false positive).
- **Config**: `.trellis/config.yaml` → `prompt_injection.skip_keyword` (commented in template; default via `common.config.get_prompt_injection_config()`; quoted `""` explicitly disables).
- **Scope**: per-turn breadcrumb only. `session-start.py`, `inject-subagent-context.py`, and `inject-shell-session-context.py` must never gain keyword handling.
- **Coverage gap**: Pi cannot implement this (no `input` handler; `systemPrompt` must stay byte-identical per turn for prefix caching).
- **Dogfood parity**: `.claude/hooks/`, `.cursor/hooks/`, `.agents/hooks/`, and `.codex/hooks/` stay byte-identical with `packages/cli/src/templates/shared-hooks/` (enforced by `packages/cli/test/contracts/spec-invariants.test.ts`).

## Single Source of Truth: `workflow.md` Tag Blocks

Breadcrumb text lives in `workflow.md` as `[workflow-state:STATUS]...[/workflow-state:STATUS]`, matching `task.json.status`. Built-in statuses: `planning`, `in_progress`, `completed`. Custom statuses (including hyphenated names like `in-review`) match `[A-Za-z0-9_-]+`.

```markdown
[workflow-state:in_progress]
Flow: trellis-implement → trellis-check → trellis-update-spec → finish
Next required action: inspect conversation history + git status, then execute the next uncompleted step in that sequence.
For agent-capable platforms, do NOT edit code in the main session; dispatch `trellis-implement` for implementation and dispatch `trellis-check` before reporting completion.
[/workflow-state:in_progress]
```

Users who fork the workflow edit only `workflow.md`, not hook code.

## Fallback & Non-Silent-Exit Invariant

1. `workflow.md` missing → hardcoded defaults for `planning` / `in_progress` / `completed`.
2. Tag block missing for a status → same hardcoded default.
3. Unknown status → `"Refer to workflow.md for current step."`
4. No session active task → emit pseudo-status `Status: no_task` nudging `trellis-brainstorm` + `task.py create` for multi-step work (or direct answer for trivial asks).

**Per-turn hooks must not silent-exit on "nothing to say"**: the turn with no active task is often where the user starts new multi-step work after compression. Only silent-exit when the hook does not own the directory (no usable `.trellis/` found).

## Why No Extra `task.json` State Machine

`task.json.status` (`planning` / `in_progress` / `completed`) is the sole lifecycle state. Sub-phase position (Phase 1.0/1.1/...) is documentation layering inferred from conversation history and git state — never add `current_phase`, `phase_history`, or checkpoint fields that drift from filesystem reality.

## Platform Support Matrix

| Platform | Event | Config / Entry | Notes |
| --- | --- | --- | --- |
| Claude Code | `UserPromptSubmit` | `.claude/settings.json` | Shared `inject-workflow-state.py` |
| Cursor | Not supported | n/a | `beforeSubmitPrompt` accepts only `{continue, user_message}` (no context field); relies on `sessionStart` only |
| Qoder | `UserPromptSubmit` | `.qoder/settings.json` | Shared hook |
| CodeBuddy | `UserPromptSubmit` | `.codebuddy/settings.json` | Shared hook |
| Droid (Factory) | `UserPromptSubmit` | `.factory/settings.json` | Shared hook |
| Gemini CLI | `UserPromptSubmit` | `.gemini/settings.json` | Shared hook |
| Copilot CLI | `userPromptSubmitted` | `.github/copilot/hooks.json` | camelCase event; `bash` + `powershell` dual field |
| Codex | `UserPromptSubmit` | `.codex/hooks.json` | Requires `features.hooks = true` in `~/.codex/config.toml` (0.129+; legacy `codex_hooks = true`) + one-time `/hooks` approval |
| OpenCode | `chat.message` | `plugins/inject-workflow-state.js` | Equivalent JS plugin (skips sub-agent turns) |
| Kiro | CLI: `userPromptSubmit` / IDE: `promptSubmit` | `.kiro/agents/trellis.json` / `.kiro/hooks/trellis-workflow-state.kiro.hook` | Plain stdout (not `hookSpecificOutput`), detected via `KIRO_PROJECT_DIR` or `.kiro` script path; CLI needs `trellis` as active agent; IDE `runCommand` stdout pending hardware check (fallback `askAgent` + steering) |
| Trae IDE | `UserPromptSubmit` | `.trae/hooks.json` | Shared hook |
| ZCode | `UserPromptSubmit` | `.zcode/config.json` | Shared hook; no hot-reload (needs new session) |
| Snow CLI | `onUserMessage` | `.snow/hooks/onUserMessage.json` | Platform-specific `write-trellis-context.py user` (not in `SHARED_HOOKS_BY_PLATFORM`) |
| Oh My Pi (OMP) | extension turn hook | `.omp/extensions/trellis/` | TS extension with own cache; no Python hook |
| Pi | `before_agent_start` + `context` | `.pi/extensions/trellis/index.ts` | TS port; `WF_RE` must match Python `_TAG_RE` |

**Deliberately absent**: Cursor (no context field on `beforeSubmitPrompt`), Grok Build & Kimi Code (`hasHooks: false`, class-2 pull-based), Kilo / Devin (no hooks or sub-agents), Reasonix (skill-only).

## CWD Robustness

- Python hooks walk up from CWD via `find_trellis_root()` so nested monorepo subdirs and drifted sub-agent CWDs still resolve `.trellis/`.
- ZCode hook commands MUST use `${ZCODE_PROJECT_DIR}` (e.g., `{{PYTHON_CMD}} "${ZCODE_PROJECT_DIR}/.zcode/hooks/inject-workflow-state.py"`), never a CWD-relative path, because Python must open the script before `find_trellis_root()` can execute.
