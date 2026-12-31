# `trellis workflow` Command

`trellis workflow` lists and switches `.trellis/workflow.md` templates in place. It is the only command that deliberately replaces a workflow variant after init.

## Scenario 1: Workflow Marketplace Templates & Switcher

Applies to: `packages/cli/src/commands/workflow.ts`, `packages/cli/src/utils/workflow-resolver.ts`, workflow-selection code in `packages/cli/src/commands/init.ts`, `packages/cli/src/configurators/workflow.ts`, `marketplace/workflows/**`, and workflow tests.

### Signatures

```text
trellis workflow [--list | --template <id>] [--marketplace <source>] [--force | --create-new]
trellis init [--workflow-source <source>] --workflow <id>
```

- `utils/workflow-resolver.ts`: `NATIVE_WORKFLOW_ID = "native"`, `ResolvedWorkflowTemplate`, `WorkflowTemplateListing` (`id`, `type: "workflow"`, `name`, `description?`, `path`, `source: "bundled" | "marketplace"`, plus `content` on resolved), `listWorkflowTemplates({ source? })`, `resolveWorkflowTemplate(id, { source? })`.
- `configurators/workflow.ts`: `WorkflowOptions` adds `workflowMdOverride?: string`.

### Contracts

- **Marketplace entries:** `type: "workflow"`, pointing to one `.md` file (e.g. `workflows/tdd/workflow.md`). Required built-ins: `native`, `tdd`, `channel-driven-subagent-dispatch`.
- **Ownership contract:**
  - `native` is Trellis-managed → call `updateHashes` after writing.
  - Every non-native workflow is user-managed → call `removeHash(cwd, PATHS.WORKFLOW_GUIDE_FILE)` after writing so `trellis update` conservatively treats it as modified and never silently restores `native`.
  - Do NOT add a `workflow.variant` config field to chase a selected variant on `update`.
- **Runtime parser contract:** every workflow must preserve `## Phase Index`, `## Phase 1: Plan`, `#### X.Y` headings, platform marker syntax, and required `[workflow-state:*]` blocks. Hooks and skills read the current workflow; do not duplicate variant rules in scripts.
- **Native source of truth:** `packages/cli/src/templates/trellis/workflow.md`. If `marketplace/workflows/native/workflow.md` exists, tests enforce byte identity with it.

### Error Matrix

| Condition | Behavior |
|---|---|
| Explicit `--template <id>` on modified workflow | Exit 1 directing user to `--force` or `--create-new`; never prompt, even on TTY |
| No-arg interactive `trellis workflow` on modified workflow | Prompt overwrite / create-new / skip |
| `--create-new` | Write `workflow.md.new` beside `.trellis/workflow.md`; leave active workflow and hash untouched |
| `--force` | Overwrite and apply native/non-native hash contract |
| Missing workflow id / `init --workflow missing-id` | Throw `WorkflowResolveError` / reject non-zero (mention workflow templates, not spec templates) |
| Marketplace index fetch fails | List still returns bundled `native` with warning; resolve fails with workflow-specific error |
| Entry path missing, non-`.md`, absolute, or contains `..` | Fail before fetch/read with workflow-specific error |

### Wrong vs Correct & Tests

- Wrong: `updateHashes` on non-native workflow (next `trellis update` overwrites TDD with native), or prompting on explicit `--template` (hangs scriptable TTY calls).
- Correct: `removeHash` for non-native; prompt only in the no-arg interactive picker.
- Tests: resolver unit tests (`native` without fetch, single `.md` fetch, workflow-specific errors, escaping path rejection); integration tests (`init`/`workflow` native vs `tdd` vs custom source vs missing id, explicit `--template` refusal on TTY, `--create-new`, `update` preservation, native mirror parity, TDD planning breadcrumb gates).
- Smoke checks: `python3 ./.trellis/scripts/get_context.py --mode phase [--step 2.1|2.2] [--platform codex|codex-sub-agent|claude]`.

## Scenario 2: `[trellis-continuation]` Contract & Multi-Workflow Closure

Applies to `/trellis:start`, `/trellis:continue`, `get_context.py --mode continuation`, `workflow_selection.py`, `inject-shell-session-context.py` / `active_task.py`, SessionStart `Full guide:`, and sub-agent `task.py start` guardrails.

### Signatures

```text
python3 ./.trellis/scripts/get_context.py --mode continuation [--platform <id>]
```

`common/workflow_phase.py`: `ContinuationContractError(ValueError)` (`workflow_label`, `reason`), `extract_continuation(text, workflow_label=".trellis/workflow.md") -> str`, `get_continuation() -> str`.

### Contracts

- **Single source of truth:** every workflow supporting active-task resumption defines **exactly one** non-empty `[trellis-continuation]...[/trellis-continuation]` block. Canonical entry templates (`common/commands/continue.md`, `common/commands/start.md`, `copilot/prompts/start.prompt.md`) must stay workflow-neutral (never hardcode step numbers) and delegate to `get_context.py --mode continuation --platform {{CLI_FLAG}}`.
- **Fail-closed extraction:** resolves via `workflow_selection.resolve_workflow_md()` (`task.json.workflow` → `.developer` → `config.yaml` → `.trellis/workflow.md`). Any violation prints `invalid_continuation_contract (<path>): <reason>` to stderr and exits `2` — never falls back to native or legacy route tables.
- **Separate-pass stripping:** `get_phase_index()`, shared/codex/copilot `session-start.py`, and OpenCode `session-utils.js` strip `[trellis-continuation]` in a separate pass (do not alter the `[workflow-state:STATUS]` `\1` backreference regex) and render dynamic repo-relative `Full guide: <resolved-rel-path>.`.
- **Pre-shell ticket bridge:** `inject-shell-session-context.py` uses `shlex.shlex(..., punctuation_chars=True)` to detect `task.py {start,current,finish}` and `get_context.py` (incl. `;`/`&&`/`|` chains). `active_task._pending_ticket_matches_args()` lets `get_context.py` consume matching fresh single-context tickets from the same repo so default output (`Workflow:`/`"workflow"`), `--mode phase`, and `--mode continuation` honor per-task workflow pins. Concurrent multi-window ambiguity (`> 1` context key) degrades safely to `None` (no cross-window borrowing).
- **Sub-agent guardrails:** all platform `trellis-implement`/`trellis-check` templates forbid `task.py create/start/finish/archive`. `inject-subagent-context.py` sets `fallback_requires_missing_identity=True` for `implement`/`check` (no cross-window borrow on explicit parent identity) and prepends `<trellis-subagent-guard>` when the parent has no bound task or the task is still in `planning` (incl. Codex `SubagentStart` for `planning`), preserving `_exit_noop()` on outside-repo containment errors.

### Error Matrix

| Condition | Behavior |
|---|---|
| Missing / duplicate / empty / unclosed / orphan close / nested / malformed `[trellis-continuation]` | Exit 2: `invalid_continuation_contract (<path>): <reason>` |
| Concurrent `get_context.py` shell tickets (`> 1` context key) | Return `None` (no cross-window borrow) |
| Explicit unmatched parent spawns `implement`/`check` | No borrow; prepend `<trellis-subagent-guard>` soft warning |

### Required Tests

- `packages/cli/test/scripts/workflow-selection.integration.test.ts`: all 7 invalid contract shapes, non-fallback, precedence, `--platform` filtering, SessionStart stripping + dynamic `Full guide:`, shell-ticket bridge + concurrent ambiguity.
- `packages/cli/test/templates/trellis.test.ts`: built-in continuation validity, thin `start`/`continue`, all-platform `implement`/`check` `task.py` prohibition.
- `packages/cli/test/templates/research-prompt.test.ts`: no-borrow + `<trellis-subagent-guard>`, `planning` guard (PreToolUse + Codex `SubagentStart`), `in_progress` clean pass, containment `_exit_noop`.
- `packages/cli/test/templates/opencode.test.ts`: `buildSessionContext` multi-workflow resolution, dynamic `Full guide:`, CRLF-safe stripping.
