# Platform Integration — Subagent Context Injection Classes

## Subagent Context Injection: Hook-based vs Pull-based vs Extension-backed

Trellis sub-agents (implement / check / research) need task context (`prd.md` + spec files listed in `implement.jsonl` / `check.jsonl`) at startup. There are **three** delivery classes depending on the platform's hook capabilities. The class-1 / class-2 / class-3 labels below are also used by the `[workflow-state:in_progress]` breadcrumb body and by the Pi `SUBAGENT_DISPATCH_PROTOCOL` constant — keep terminology stable across all three writers.

| Class                          | Mechanism                                                                                                                                                                                                      | Platforms                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **Class-1** — Hook-inject      | Native hook or plugin fires at sub-agent start and injects context before the child runs, either by rewriting the spawn prompt or adding developer context                                                        | Claude Code, Cursor, OpenCode, Kiro, CodeBuddy, Codex, Factory Droid, ZCode, Snow CLI |
| **Class-2** — Pull-based       | Platform lacks a Trellis-supported native sub-agent context injection hook; Trellis injects a "Required: Load Trellis Context First" prelude into each definition so the sub-agent reads context at startup     | Gemini CLI, Qoder, Copilot, Reasonix, Trae IDE, Grok Build, Kimi Code  |
| **Class-3** — Extension-backed | Platform exposes hook-equivalent events and custom tools through a project-local TypeScript extension; Trellis owns the sub-agent tool and the context injection path                                          | Pi Agent, Oh My Pi                                           |

### Class-1 — Hook-inject (9 platforms)

Platform's native sub-agent-start hook delivers context before the child runs. Most platforms rewrite the spawn prompt; Codex emits developer context through `SubagentStart`. Trellis's `inject-subagent-context.py` (or the platform's own plugin/hook) reads `prd.md` + the JSONL-referenced spec files for that delivery.

| Platform      | Hook event                            | Mechanism                               |
| ------------- | ------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code   | `PreToolUse` + matcher `Task`/`Agent` | `updatedInput.prompt`                   |
| CodeBuddy     | `PreToolUse` + matcher `Task`         | `modifiedInput.prompt` (same as Claude) |
| Codex         | `SubagentStart` + exact Trellis-role matcher | `hookSpecificOutput.additionalContext`; child-side pull fallback |
| Cursor        | `preToolUse` + matcher `Task          | Subagent`                               | `updated_input.prompt` (Cursor staff marked Task prompt mutation fixed on 2026-04-07; current Cursor may emit native sub-agent calls as tool name `Subagent`, and native Task args may encode custom agents as `subagent_type.custom.name`) |
| Factory Droid | `PreToolUse` + matcher `Task`         | `updatedInput.prompt`                   |
| Kiro          | per-agent `agentSpawn` hook           | direct stdout context                   |
| OpenCode      | JS plugin `tool.execute.before`       | `args.prompt` mutation                  |
| Snow CLI      | `beforeSubAgentStart`                 | own `write-trellis-context.py subagent` (Snow bundles all three inject hooks; it is not in `SHARED_HOOKS_BY_PLATFORM`) |
| ZCode         | `PreToolUse` + matcher `Agent|Task`   | `hookSpecificOutput.updatedInput.prompt` |

#### Scenario: Shared subagent hook workspace root (#635)

##### 1. Scope / Trigger

The shared Python hook resolves the workspace before reading session pointers,
task artifacts, or JSONL context. A polyrepo's `.trellis` workspace may not be a
Git repository, and nested package repositories must not replace that workspace.

##### 2. Signatures

`find_repo_root(start_path: str) -> str | None` in
`templates/shared-hooks/inject-subagent-context.py` is used by both `PreToolUse`
and native Codex `SubagentStart` dispatch.

##### 3. Contracts

Resolve `start_path`, then choose the nearest ancestor containing a `.trellis`
**directory**, matching `common.paths.get_repo_root`. `Path.is_dir()` accepts a
`.trellis` directory symlink; a `.git` directory or worktree file is not the
workspace boundary. Keep existing task-pointer and read-containment checks.

##### 4. Validation & Error Matrix

| Layout | Workspace selected |
|---|---|
| Ordinary Git root with `.trellis/` | That root |
| Non-Git root with `.trellis/` and nested package `.git` | The `.trellis` root |
| Nested `.trellis/` workspace | The nearest workspace |
| `.trellis` directory symlink | Its containing workspace |
| No `.trellis` directory, or only a regular `.trellis` file | `None`; no injection |

##### 5. Good / Base / Bad Cases

- Good: a child package receives its parent workspace's active task context.
- Base: an ordinary Git project receives the same context as before.
- Bad: a child `.git` marker causes the hook to search nonexistent child tasks.

##### 6. Tests Required

Execute generated Claude `PreToolUse` and Codex `SubagentStart` hook payloads
against ordinary, non-Git, nested-Git, nested-Trellis, and symlinked workflows.
Assert the selected task PRD is injected and missing-directory cases stay quiet.

##### 7. Wrong vs Correct

Wrong: stop at `(current / ".git").exists()`.
Correct: stop at `(current / DIR_WORKFLOW).is_dir()`.

#### Research output prompt contract (issue #634)

**Scope**: Shared Python `Task` / `Agent` research dispatch rewrites the prompt.
It must preserve the research agent definition's task-local persistence rules.

**Signature**: `build_research_prompt(original_prompt: str, context: str,
task_dir: str | None = None) -> str`.

**Contract**: With a contained, existing task pointer, allow creating
`<task_dir>/research/` and writing `<task_dir>/research/<topic-slug>.md`.
Forbid writes outside that directory and git operations. Return written paths,
one-line summaries, and critical caveats instead of the full report content.
This is a prompt contract; it does not install a filesystem sandbox or change
the agent's tool permissions.

**Validation / errors**: No task → resolve `task.py current --source`, then ask
for a destination rather than guessing. An outside-repository or missing task
pointer → silent hook no-op, without issuing a research write grant. Existing
`.trellis` symlink containment rules still apply.
Research uses the canonical `resolve_context_key` to gate compatibility fallback:
an explicit but unmatched parent identity receives the no-task prompt, even if
another window is the sole remaining session. Single-session fallback is allowed
only when no usable identity exists. Implement/check retain their existing policy.

**Cases**: Normal → topic markdown inside the active task's research directory.
No task → request an output destination. Invalid pointer → no rewritten prompt.
Implement/check/finish dispatch behavior stays unchanged.

**Tests**: Execute the generated Claude hook for both registered `Task` and
`Agent` payloads; assert the allowed output path, outside-write prohibition,
and path-only reply contract. Cover absent, outside, and deleted task pointers.

**Wrong**: Replacing the research prompt with `- Modify any files` while its
agent definition requires persisting reports. **Correct**: Pass the resolved
task directory into the builder and preserve the narrow research output scope.

#### OpenCode injection contract (issue #264)

OpenCode is a hybrid class-1 platform: its main session uses `tool.execute.before` for sub-agent prompt mutation, but it also runs separate `chat.message` plugins (`session-start.js`, `inject-workflow-state.js`) that fire for **every** chat turn — including sub-agent child sessions. Without explicit filtering, those plugins inject 30-40KB of main-session SessionStart context into sub-agent turns and drown the parent's intended prompt injection.

**Required contract** for any OpenCode `chat.message` plugin that mutates `output.parts`:

```js
import { isTrellisSubagent } from "../lib/trellis-context.js"

"chat.message": async (input, output) => {
  if (isTrellisSubagent(input)) {
    // input.agent matched /^trellis-(implement|check|research)$/
    // Sub-agent context is injected by inject-subagent-context.js on the
    // parent's tool.execute.before — do not double-inject here.
    return
  }
  // ... main-session injection ...
}
```

`isTrellisSubagent()` lives in `lib/trellis-context.js`; the regex matches `trellis-implement` / `trellis-check` / `trellis-research` exactly.

**Sub-agent task resolution order** in `inject-subagent-context.js` `tool.execute.before` (only later steps run when earlier ones miss):

1. Exact session runtime context lookup for `input.sessionID` (writes a `session:<key>` source)
2. `Active task: <path>` line parsed from `args.prompt` first non-empty line (source `prompt-hint`) — explicit per-dispatch override, beats single-session inference so multi-window users can disambiguate
3. Single-session fallback in `TrellisContext._resolveSingleSessionFallback()` — only when exactly 1 file exists in `.trellis/.runtime/sessions/`; refuses to guess when 0 or ≥2 files exist (source `session-fallback:<context_key>`). Mirrors Python `_resolve_single_session_fallback` (`active_task.py:497-519`).

`buildPrompt()` for implement / check / finish / research **must** prepend `<!-- trellis-hook-injected -->` so generated agent definitions in `.opencode/agents/*.md` can detect a successful injection (Trellis-internal contract; OpenCode itself ignores the marker).

`getActiveTask()` in `lib/trellis-context.js` itself includes the single-session fallback so any caller (`workflow-state` breadcrumb, `session-start` task status) sees the same resolved task as the prompt injector. The fallback only activates when the explicit context-key lookup misses, so multi-window setups remain isolated.

### Class-2 — Pull-based (7 platforms)

Platform's hook either does not expose a sub-agent-start event or cannot inject Trellis context. Sub-agents must read context themselves at startup. Trellis injects a "Required: Load Trellis Context First" prelude into each sub-agent definition file.

| Platform | Why native context injection is unavailable |
|---|---|
| Gemini CLI | `BeforeTool` fires but [#18128](https://github.com/google-gemini/gemini-cli/issues/18128) hides chain-of-thought; reliability margin too thin |
| Qoder | No `Task` tool concept; `SubagentStart` input has no `prompt` field; Context Isolation |
| Copilot | `preToolUse` doesn't enforce on subagents ([#2392](https://github.com/github/copilot-cli/issues/2392), [#2540](https://github.com/github/copilot-cli/issues/2540)) |
| Reasonix | Sub-agent skills run with `runAs: subagent`; no prompt-mutation hook exists, so workflow dispatch must carry the active task and the sub-agent skill reads task artifacts itself. |
| Trae IDE | `SessionStart` / `UserPromptSubmit` hooks cover main-session context, but no Trellis-supported sub-agent prompt mutation surface exists; generated `.trae/agents/*.md` files receive the pull-based prelude. |
| Grok Build | Hook stdout `additionalContext` is not consumed (verified on 0.2.x), so no Trellis hook is installed; dispatch goes through `spawn_subagent` and generated `.grok/agents/*.md` files receive the pull-based prelude. |
| Kimi Code | Hooks exist only in the user-level `~/.kimi-code/config.toml` (no project-level hook/settings file Trellis may write), so the Trellis agent prompts keep the pull-based prelude. They ship both as `.kimi-code/skills/trellis-*/SKILL.md` (guidance/fallback) and as custom sub-agent definitions under `.kimi-code/agents/trellis-*.md` sourced from the same templates. |

#### Active task discovery on class-2 platforms (issue #225)

Sub-agents on class-2 platforms run as **separate sessions** with their own session ids, and no session identity reaches them: the parent's key is not exported into the child, and on most platforms no session env var exists to export in the first place (see `### Active Task Resolution`). So the session-scoped resolver returns `None` for the sub-agent's own session key. To bridge that gap the prelude (`buildPullBasedPrelude` in `src/configurators/shared.ts`) tells sub-agents to discover the active task in this order:

1. **`Active task: <path>` line in dispatch prompt** — primary path. The main agent is required by `workflow.md`'s `[workflow-state:in_progress]` breadcrumb to prefix every sub-agent dispatch (including `trellis-research`, since 0.5.8) with `Active task: <path from task.py current>`. The breadcrumb fires on every `UserPromptSubmit` while `task.json.status == in_progress`, so the rule is reinjected per turn.
2. **`task.py current --source`** — secondary. Resolves via the session-scoped runtime store. Returns `Source: session:<key>` on a precise match, or `Source: session-fallback:<key>` when the runtime contains exactly one session file (single-window inference; see `_resolve_single_session_fallback` in `active_task.py`). Returns nothing when ≥2 session files exist — refuses to guess across windows so 04-21's multi-session isolation contract holds.
3. **Ask the user** — terminal fallback when both above yield nothing.

When changing the prelude, the dispatch protocol, or the `session-fallback` semantics, all three layers must stay aligned. `regression.test.ts > [issue-225]` and `regression.test.ts > [session-fallback]` are the contract tests; `templates/trellis.test.ts > [issue-225]` asserts the workflow.md breadcrumb still carries the protocol. Manual e2e runbook lives in the historical task `.trellis/tasks/<archive>/05-04-fix-codex-subagent-missing-active-task/manual-verify.md`.

### Class-3 — Extension-backed (2 platforms)

Platform can expose hook-equivalent events and custom tools through a project-local extension. Trellis owns the sub-agent tool and the context injection path. Unlike class-1 (which only handles sub-agent context) and class-2 (which only handles sub-agent prelude), class-3 owns hidden persistent custom-message context injection and per-Bash-tool-call session-identity prefixing through the platform extension API.

| Platform | Extension surface                                                  | Context delivery                                                                                                                                                                                                                                                                                                                                                                                  |
| -------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi Agent | `.pi/extensions/trellis/index.ts` events + `trellis_subagent` tool | extension builds full prompt/context from `.pi/agents/*.md`, `prd.md`, `design.md` if present, `implement.md` if present, and JSONL-referenced files via `buildContext()`; preserves startup/full task context through `before_agent_start.systemPrompt` and persists compact workflow/session context through a hidden `before_agent_start.message` custom message; agent definitions also receive the pull-based prelude as a fallback |
| Oh My Pi | `.omp/extensions/trellis/index.ts` events                          | extension resolves a session-scoped context key from the OMP runtime, injects session/task context through extension events, and keeps JSONL-referenced files jailed inside the project root                                                                                                                                                                                                       |

See **"Class-3 injection points (Pi extension)"** and **"Cross-platform consistency invariant"** below for the runtime contract details.

### Class-3 injection points (Pi extension)

`templates/pi/extensions/trellis/index.ts.txt` registers handlers for three platform events plus one custom tool. Each injection point has a distinct lifecycle and a distinct failure mode if dropped.

| Injection point         | Handler                                              | When it fires                              | What it injects                                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input`                 | not registered for Trellis runtime context             | n/a                                        | Trellis must not rewrite submitted user text; context identity is resolved in `before_agent_start` and `tool_call` where it is needed                                                                          |
| `before_agent_start`    | `pi.on?.("before_agent_start", …)`                   | every agent invocation (main + sub-agents) | preserves `systemPrompt` with startup/full task context only, and additionally returns `message: { customType: "trellis-runtime-context", display: false, content }` containing compact `<workflow-state>` + `<session-overview>`; Pi wraps the message as a persisted `role: "custom"` session message |
| `context`               | `pi.on?.("context", …)`                              | before each LLM call                       | preserves existing context-key establishment only; must not append request-local Trellis runtime messages because they are not persisted and can move between turns                                           |
| `tool_call` (Bash)      | `pi.on?.("tool_call", …)`                            | every Bash tool call                       | mutates `event.input.command` in place via `injectTrellisContextIntoBash()` to prefix `export TRELLIS_CONTEXT_ID=<context-key>;` so child Python scripts (e.g. `task.py current`) inherit session identity      |
| `trellis_subagent` tool | `pi.registerTool?.({ name: "trellis_subagent", … })` | extension load time (once)                 | `promptSnippet` and `promptGuidelines` carry `SUBAGENT_DISPATCH_PROTOCOL` so the model sees the dispatch contract before it ever calls the tool                                                                 |

`TurnContextCache` (in `index.ts.txt`) memoizes the per-turn context-key → `{workflowState, sessionOverview}` pair so `before_agent_start` does not double-spawn the default `get_context.py` session-context call. The cache key is the resolved context key; entries are short-lived (one turn/request window).

The startup context is tracked separately by resolved context key and contributes to `before_agent_start.systemPrompt` only once. It shells out to `get_context.py` for both the default session overview and `--mode phase --platform pi`, then wraps those canonical outputs in `<session-overview>` and `<trellis-workflow>`. Do not move this payload to `session_start`; Pi's event can notify the UI but has no model-visible context return path.
