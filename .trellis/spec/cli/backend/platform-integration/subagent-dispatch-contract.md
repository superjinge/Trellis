# Platform Integration — Subagent Dispatch & Invariants

### Cross-platform consistency invariant

The body of the `<workflow-state>` breadcrumb MUST be byte-identical across class-1 (Python hook), class-2 (no breadcrumb — relies on session-start prelude), and class-3 (TS-port) writers. Agents reading workflow-state across platforms in the same conversation (e.g. user switching from Claude to Pi mid-task) must see the same content.

Concrete rules:

- **Regex parity**: `templates/pi/extensions/trellis/index.ts.txt:WF_RE` (`:1072`) MUST mirror `templates/shared-hooks/inject-workflow-state.py:_TAG_RE` (`:181`) byte-for-byte. Both use the closing-tag backreference `\1` (or its TS equivalent in `[\/workflow-state:\1\]`) so a tag block parses identically in Python and TypeScript.
- **Breadcrumb body source**: `workflowBreadcrumb(root, key)` (`index.ts.txt:1074`) and `workflowOverview(root, key)` (`:1127`) in the Pi extension read `.trellis/workflow.md` directly — same source as the Python hook. There is no separate TS-side template for breadcrumb bodies. If the regex drifts, the TS port silently falls back to hardcoded defaults and Pi loses parity.
- **Status writer parity**: `task.json.status` is the sole input to "which `[workflow-state:STATUS]` block fires". Both the Python hook (`get_active_task` + status read) and the TS port (the status read inside `workflowBreadcrumb()`) MUST agree on the status string. Custom statuses pass through both unchanged.
- **`<session-overview>` parity**: Pi shells out to `python3 .trellis/scripts/get_context.py` rather than re-implementing context generation in TS, so output stays canonical. Don't replace this with an inline TS implementation — that's a parity drift waiting to happen.

#### Anti-pattern: bypassing the shared TS port

```typescript
// WRONG — re-implements parsing with a different regex
const blocks = workflow.match(
  /\[workflow-state:(\w+)\][\s\S]+?\[\/workflow-state/g,
);
```

```typescript
// WRONG — inline-formats <session-overview> differently than get_context.py
const overview = `<session-overview>\n${gitStatus}\n${activeTasks}\n</session-overview>`;
```

```typescript
// WRONG — rewrites the user's visible prompt and persists generated context as user-authored text
function onInput(event, ctx) {
  const overview = spawnSync("python3", [".trellis/scripts/get_context.py"]);
  return { action: "transform", text: `${event.text}\n\n${overview}` };
}
```

#### Correct

```typescript
// Match Python regex byte-for-byte (TS uses [\s\S]*? for cross-line; Python uses re.DOTALL)
const WF_RE =
  /\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n([\s\S]*?)\n\s*\[\/workflow-state:\1\]/g;

// Compact runtime context is persisted through before_agent_start as a hidden custom message.
const onBeforeAgentStart = (event, ctx) => {
  const turn = turnContextCache.get(projectRoot, contextKey);
  const runtimeContext = [turn.wf, turn.ov].filter(Boolean).join("\n\n");
  return {
    message: runtimeContext
      ? {
          customType: "trellis-runtime-context",
          content: runtimeContext,
          display: false,
        }
      : undefined,
    systemPrompt: [cur, startup, taskContext].filter(Boolean).join("\n\n"),
  };
};
```

### Subagent dispatch protocol — single source of truth

The dispatch protocol text (the `Active task: <path>` first-line rule plus the class-1 / class-2 / class-3 platform notes) appears in **two writers** and they MUST stay in sync:

| Writer                | Location                                                                  | Consumed by                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Workflow breadcrumb   | `templates/trellis/workflow.md` `[workflow-state:in_progress]` block      | Python `inject-workflow-state.py` and the Pi TS port — surfaced per-turn while a task is in progress                               |
| Pi extension constant | `templates/pi/extensions/trellis/index.ts.txt:SUBAGENT_DISPATCH_PROTOCOL` | Pi `trellis_subagent` tool's `promptSnippet` / `promptGuidelines` — surfaced at extension load and on each tool description render |

When you change one, change both. The two channels exist because:

1. The breadcrumb is per-turn but only active when `task.json.status == in_progress`.
2. The tool `promptSnippet` is always visible in the tool catalog, including before any task is started or in fresh windows where the breadcrumb hasn't fired yet.

A drift between the two is silent: the model will still see _some_ dispatch guidance, just inconsistent guidance, and the resulting class-1/class-2/class-3 fallback chain breaks in subtle ways (e.g. sub-agent skips the `Active task:` line because the breadcrumb mentions it but the tool snippet doesn't, or vice versa).

#### Tests required

- Regression test asserting the `Active task:` rule appears in `templates/trellis/workflow.md` (`templates/trellis.test.ts > [issue-225]`).
- Regression test asserting `workflow.md` Phase 2.1 routes generated pull-based sub-agent definitions through the pull-based block, not the `The platform hook/plugin auto-handles` block (`templates/trellis.test.ts > [issue-zcode-repeat]`). The test derives generated pull-based platforms from `collectPlatformTemplates()` by looking for `Required: Load Trellis Context First`; adding a new pull-based platform without adding its workflow marker mapping must fail. Pi is excluded from this derivation because its generated agents keep the same prelude as a fallback while the primary context path is class-3 extension-backed and is covered by Pi-specific tests.
- Configurator test asserting the Pi extension's `SUBAGENT_DISPATCH_PROTOCOL` constant contains the same `Active task:` rule and the same class-1/class-2/class-3 platform list.
- Cross-source parity test: when the breadcrumb text in `workflow.md` changes, the Pi extension's `SUBAGENT_DISPATCH_PROTOCOL` constant must change in the same commit. Either co-locate the parity assertion in a single regression test, or rely on diff review — but document the rule here.

### Implementation

Pull-based prelude is injected by `injectPullBasedPreludeMarkdown()` / `injectPullBasedPreludeToml()` in `src/configurators/shared.ts`. Each pull-based platform's configurator:

1. Calls `collectSharedHooks(dir, platform)` where `SHARED_HOOKS_BY_PLATFORM[platform]` excludes `inject-subagent-context.py` — no prompt-mutation hook installed
2. Calls `detectSubAgentType(name)` → `injectPullBasedPrelude*()` on every sub-agent definition before adding it to the map

Hook-inject platforms use the same `collectSharedHooks(dir, platform)` call with a capability-table entry that includes `inject-subagent-context.py`, and their hook-config template references that hook as before. ZCode follows this path through `.zcode/config.json` `PreToolUse` entries matching `Agent|Task`; its generated `.zcode/agents/*.md` files carry only the hook-failure fallback protocol, not the pull-based prelude.

### Recursion guard in implement/check agent definitions

Every generated `trellis-implement` and `trellis-check` agent definition must
carry an explicit recursion guard near the top of its instructions. The guard
must state that the reader is already the dispatched sub-agent, that any
SessionStart / workflow-state / workflow.md text saying to dispatch
`trellis-implement` or `trellis-check` applies only to the main session, and
that the agent must do its own work directly instead of spawning another
implement/check agent.

This rule applies to Markdown, TOML, JSON, and extension-backed agent
definitions. It is deliberately duplicated with the workflow-state breadcrumb:
some hosts can surface per-turn breadcrumbs inside sub-agent turns, while other
hosts rely only on the agent definition text. The two channels must both be
safe.

For Cursor, `.cursor/hooks.json` must match both `Task` and `Subagent` on `preToolUse`. Current Cursor 3.2.11 emits native sub-agent spawns as `tool_name: "Subagent"` even though the docs still describe the generic Task tool under `Task`. `inject-subagent-context.py` must parse both legacy/string and native protobuf-shaped Task inputs. Custom agents can arrive as `subagent_type: "trellis-implement"`, `subagent_type: { "custom": { "name": "trellis-implement" } }`, or `subagent_type: { "type": { "case": "custom", "value": { "name": "trellis-implement" } } }`. All three forms must resolve to the Trellis agent name before deciding whether to inject context.

Extension-backed platforms must not call `collectSharedHooks()` for their config directory — they are not keys in `SHARED_HOOKS_BY_PLATFORM`, so the call would not typecheck. They generate platform-native extension files and tests must assert that no Python hook files are installed under the platform config root.

### Audit reference

Historical reliability audit (per-platform evidence, GitHub issues, Cursor
staff confirmations, Claude Code canary test) lives in the archived task:
`.trellis/tasks/archive/2026-04/04-17-subagent-hook-reliability-audit/research/platform-hook-audit.md`

---
