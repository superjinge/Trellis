# Change Local Workflow

When the user wants to change Trellis phases, next-action hints, whether to create tasks, whether to use sub-agents, or when to check/wrap up, edit `.trellis/workflow.md` first.

## Read These Files First

1. `.trellis/workflow.md`
2. Entry files for the current platform, such as skills/commands/prompts/workflows
3. The current task's `task.json` and `prd.md`

## Common Needs And Edit Points

| Need | Edit point |
| --- | --- |
| Change phase names or phase order | `Phase Index` and the corresponding Phase sections. |
| Change whether to create a task when there is no task | `[workflow-state:no_task]` state block. |
| Change the next step during planning | Phase 1 and `[workflow-state:planning]`. |
| Change whether an agent is required during in_progress | Phase 2 and `[workflow-state:in_progress]`. |
| Change wrap-up after completion | Phase 3 and `[workflow-state:completed]`. |
| Change which skill a user intent triggers | `Skill Routing` table. |

## Modification Steps

1. Find the relevant section in `.trellis/workflow.md`.
2. When changing rules, keep explicit trigger conditions and next actions.
3. If adding or renaming a skill/agent, synchronize the corresponding files in platform directories.
4. Workflow-state changes only need an edit to the `[workflow-state:STATUS]` block in `.trellis/workflow.md`. The hook is parser-only — it reads whatever you put in the block. Keep the opening and closing tags' STATUS strings identical (`[workflow-state:foo]…[/workflow-state:foo]`); mismatched STATUS pairs are silently dropped.
5. Make the AI reread `.trellis/workflow.md`; do not keep using rules from the old conversation.

## Example: Relax Task Creation Requirements

To change when task creation can be skipped, usually edit `[workflow-state:no_task]`:

```md
[workflow-state:no_task]
Task is not required when the answer is a one-reply explanation, no files are changed, and no research is needed.
[/workflow-state:no_task]
```

If the formal Phase 1 flow also needs to change, synchronize the Phase 1 section.

## Example: One Platform Does Not Use Sub-Agents

If the user wants only one platform to avoid sub-agents, first confirm whether that platform has a separate group in the workflow. Then change Phase 2 routing for that platform group instead of deleting all `trellis-implement` / `trellis-check` instructions across platforms.

## Workflow-Owned Continuation (`[trellis-continuation]`)

`/trellis:continue` and `/trellis:start` are thin, workflow-neutral entry points — they do not hardcode status-to-step route tables. Instead, the active workflow file (`.trellis/workflow.md` or `.trellis/workflows/<id>.md`) is the sole owner of continuation routing through a single `[trellis-continuation]...[/trellis-continuation]` block inside `## Phase Index`:

```md
[trellis-continuation]
Resume only the active task bound in `## CURRENT TASK` from `get_context.py`.
Route by `task.json.status` and task artifacts:
- `status=planning` → ...
- `status=in_progress` → ...
Load step details with `python3 ./.trellis/scripts/get_context.py --mode phase --step <X.Y> --platform <platform>`.
[/trellis-continuation]
```

Rules for workflow authors:

- **Edit only the workflow file**: when adding custom steps (e.g., `2.2a`) or custom statuses (e.g., `in-review`), update the matching `[workflow-state:STATUS]` block and the `[trellis-continuation]` block in that workflow file. Do **not** edit platform `continue.md` / `start.md` files.
- **Strict fail-closed contract**: `get_context.py --mode continuation` validates that the resolved workflow contains exactly one non-empty, well-formed `[trellis-continuation]` block and exits non-zero with `invalid_continuation_contract` otherwise (with no fallback to native routes).
- **Verify after editing**: run `python3 ./.trellis/scripts/get_context.py --mode continuation` to confirm the contract extracts cleanly, and `python3 ./.trellis/scripts/get_context.py --mode phase` to confirm the block is stripped from the compact Phase Index overview.

## Notes

`.trellis/workflow.md` (and any `.trellis/workflows/<id>.md` variants) are local project workflows, not immutable templates. You can adapt them to team habits without editing platform command templates.
