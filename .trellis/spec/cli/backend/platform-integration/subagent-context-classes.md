# Platform Integration — Subagent Context Injection Classes

Trellis sub-agents (`implement` / `check` / `research`) receive task context (`prd.md`, optional `design.md`, optional `implement.md`, and curated JSONL-referenced specs — artifact-first order) via one of three delivery classes. Keep the `class-1` / `class-2` / `class-3` terminology aligned across this spec, `[workflow-state:in_progress]`, and Pi's `SUBAGENT_DISPATCH_PROTOCOL`.

| Class | Mechanism | Platforms |
| --- | --- | --- |
| **Class-1** — Hook-inject | Native hook/plugin injects context at sub-agent start (prompt rewrite or developer context) | Claude Code, Cursor, OpenCode, Kiro, CodeBuddy, Codex, Factory Droid, ZCode, Snow CLI |
| **Class-2** — Pull-based | No Trellis-supported native sub-agent inject hook; prelude instructs child to read context itself | Gemini CLI, Qoder, Copilot, Reasonix, Trae IDE, Grok Build, Kimi Code |
| **Class-3** — Extension-backed | Project-local TS extension owns sub-agent tool, persisted runtime context, and Bash identity prefixing | Pi Agent, Oh My Pi |

## Class-1 — Hook-Inject (9 Platforms)

| Platform | Hook event | Mechanism |
| --- | --- | --- |
| Claude Code | `PreToolUse` (`Task`/`Agent`) | `updatedInput.prompt` |
| CodeBuddy | `PreToolUse` (`Task`) | `modifiedInput.prompt` |
| Codex | `SubagentStart` (exact Trellis-role matcher) | `hookSpecificOutput.additionalContext` + child-side pull fallback |
| Cursor | `preToolUse` (`Task`/`Subagent`) | `updated_input.prompt` (native Task args may encode `subagent_type.custom.name`) |
| Factory Droid | `PreToolUse` (`Task`) | `updatedInput.prompt` |
| Kiro | per-agent `agentSpawn` | direct stdout context |
| OpenCode | JS plugin `tool.execute.before` | `args.prompt` mutation |
| Snow CLI | `beforeSubAgentStart` | own `write-trellis-context.py subagent` (not in `SHARED_HOOKS_BY_PLATFORM`) |
| ZCode | `PreToolUse` (`Agent\|Task`) | `hookSpecificOutput.updatedInput.prompt` only (strict stdout schema) |

### Shared Subagent Hook Workspace Root

`find_repo_root(start_path: str) -> str | None` in `packages/cli/src/templates/shared-hooks/inject-subagent-context.py` (used by both `PreToolUse` and native Codex `SubagentStart`) selects the nearest ancestor containing a `.trellis` **directory** (`Path.is_dir()`, matching `common.paths.get_repo_root`). A `.trellis` directory symlink is accepted; `.git` directories/worktree files are NOT workspace boundaries (prevents nested package repos from shadowing a polyrepo's `.trellis` root). Regular `.trellis` files or missing dirs return `None` (no injection). Keep existing task-pointer and read-containment checks.

### Research Output Prompt Contract

`build_research_prompt(original_prompt: str, context: str, task_dir: str | None = None) -> str`:
- Contained, existing task pointer → allow creating `<task_dir>/research/` and writing `<task_dir>/research/<topic-slug>.md`; forbid writes outside that directory and git operations; require returning written paths, one-line summaries, and critical caveats only. This is a prompt contract, not an OS sandbox.
- No task → resolve `task.py current --source`, then ask for a destination instead of guessing.
- Outside-repo or missing task pointer → silent hook no-op without issuing a write grant (`.trellis` symlink containment rules apply).
- Identity gating: research uses canonical `resolve_context_key`; an explicit but unmatched parent identity receives the no-task prompt even if another window is the sole remaining session. Single-session fallback applies only when no usable identity exists. Implement/check retain their existing policy.

### OpenCode Hybrid Injection Contract

OpenCode's `chat.message` plugins (`session-start.js`, `inject-workflow-state.js`) fire on child sub-agent turns too. Any `chat.message` plugin that mutates `output.parts` MUST short-circuit sub-agents to avoid injecting 30–40 KB of main-session context:

```js
import { isTrellisSubagent } from "../lib/trellis-context.js";
"chat.message": async (input, output) => {
  if (isTrellisSubagent(input)) return; // /^trellis-(implement|check|research)$/
  // ... main-session injection ...
};
```

Task resolution order in `inject-subagent-context.js` (`tool.execute.before`):
1. Exact session lookup for `input.sessionID` (`session:<key>`).
2. `Active task: <path>` on first non-empty line of `args.prompt` (`prompt-hint`), overriding single-session inference.
3. Single-session fallback (`TrellisContext._resolveSingleSessionFallback()`): only when exactly 1 file exists in `.trellis/.runtime/sessions/`; refuses to guess on 0 or ≥2 (`session-fallback:<context_key>`), mirroring Python `_resolve_single_session_fallback` in `active_task.py`.

`buildPrompt()` for implement/check/finish/research MUST prepend `<!-- trellis-hook-injected -->` when an active task is bound. `getActiveTask()` in `lib/trellis-context.js` includes the same single-session fallback so breadcrumb, session-start, and prompt injector agree.

## Class-2 — Pull-Based (7 Platforms)

| Platform | Why native injection is unavailable |
| --- | --- |
| Gemini CLI | `BeforeTool` hides chain-of-thought (upstream #18128); reliability margin too thin |
| Qoder | No `Task` tool; `SubagentStart` input lacks `prompt`; context isolation |
| Copilot | `preToolUse` does not enforce on sub-agents (upstream #2392, #2540) |
| Reasonix | `runAs: subagent` skills have no prompt-mutation hook |
| Trae IDE | No Trellis-supported sub-agent prompt mutation surface (hooks cover main session only) |
| Grok Build | Hook stdout `additionalContext` is not consumed (verified 0.2.x); uses `spawn_subagent` + `.grok/agents/*.md` prelude |
| Kimi Code | Hooks are user-level `~/.kimi-code/config.toml` only; ships both `.kimi-code/skills/trellis-*/SKILL.md` and `.kimi-code/agents/trellis-*.md` with prelude |

### Active Task Discovery on Class-2 Platforms

Because class-2 sub-agents start as separate sessions without parent env identity, `buildPullBasedPrelude` (`src/configurators/shared.ts`) specifies this order:
1. **`Active task: <path>`** in dispatch prompt (required by `[workflow-state:in_progress]` for implement, check, and research).
2. **`task.py current --source`** (`session:<key>` on exact match, or `session-fallback:<key>` only when exactly 1 session file exists; returns empty when ≥2 exist).
3. **Ask the user** if both yield nothing.

Keep `buildPullBasedPrelude`, the `workflow.md` breadcrumb, and `_resolve_single_session_fallback` aligned (covered by `regression.test.ts` `[issue-225]` / `[session-fallback]` and `templates/trellis.test.ts`).

## Class-3 — Extension-Backed (2 Platforms)

| Platform | Extension surface | Context delivery |
| --- | --- | --- |
| Pi Agent | `.pi/extensions/trellis/index.ts` + `trellis_subagent` tool | `buildContext()` loads `prd.md`, optional `design.md`, optional `implement.md`, then JSONL files; `before_agent_start.systemPrompt` holds startup/task snapshot; hidden `before_agent_start.message` persists compact breadcrumb/overview; agent `.md` keeps pull prelude fallback |
| Oh My Pi | `.omp/extensions/trellis/index.ts` | Session-scoped context key from OMP runtime; injects context via extension events; jails JSONL-referenced files inside project root |

### Pi Extension Injection Points (`index.ts.txt`)

| Point | Lifecycle | Contract |
| --- | --- | --- |
| `input` | Not registered | Must NOT rewrite submitted user text |
| `before_agent_start` | Every agent invocation | Keeps `systemPrompt` byte-stable (startup + first-use task snapshot); returns hidden `message: { customType: "trellis-runtime-context", display: false, content }` for `<workflow-state>` + `<session-overview>` |
| `context` | Before each LLM call | Context-key establishment only; must NOT append request-local Trellis runtime messages |
| `tool_call` (Bash) | Every Bash tool call | Prefixes `export TRELLIS_CONTEXT_ID=<context-key>;` via `injectTrellisContextIntoBash()` |
| `trellis_subagent` | Extension load (once) | `promptSnippet` + `promptGuidelines` carry `SUBAGENT_DISPATCH_PROTOCOL` |

`TurnContextCache` memoizes context-key → `{workflowState, sessionOverview}` per turn so `before_agent_start` does not double-spawn `get_context.py`. Startup context (default overview + `--mode phase --platform pi`) is memoized once per context key in `before_agent_start.systemPrompt` — never move it to notify-only `session_start`.
