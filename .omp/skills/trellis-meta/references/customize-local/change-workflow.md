# Change Local Workflow

When the user wants to customize Trellis phases, gates, next-action hints, or wrap-up rules, create or edit a workflow variant under `.trellis/workflows/<id>.md` instead of overwriting the global `.trellis/workflow.md` fallback.

## Read These Files First

1. The active workflow file (`python3 ./.trellis/scripts/get_context.py` reports `Workflow: ...`)
2. `.trellis/config.yaml` (`default_workflow`) and `.trellis/.developer` (`workflow=`)
3. Any existing `.trellis/workflows/*.md` variants
4. The current task's `task.json` and `prd.md` (if a task is active)

## Mandatory 5-Step Authoring Gate

Do **not** freehand a workflow file from scratch, overwrite `.trellis/workflow.md`, or silently switch project/personal defaults. Follow all five steps in order:

### Step 1: Scaffold from a validated baseline (keep `.trellis/workflow.md` intact)

Always derive new variants with `trellis workflow create`:

```bash
# Standard software development workflow (derived from native or an existing local variant)
trellis workflow create <id> --skip-defaults
trellis workflow create <id> --from <existing-id> --skip-defaults

# Minimal workflow (e.g., E2E verification, audit, docs-only — no jsonl/branch/subagent gates)
trellis workflow create <id> --profile minimal --skip-defaults
```

- Library filenames under `.trellis/workflows/` MUST match `^[A-Za-z0-9_-]+\.md$`. Never place scratch notes or patch recipes (e.g., `*.custom.md`) inside `.trellis/workflows/`.
- Keep `.trellis/workflow.md` untouched so it remains a safe zero-config fallback.

### Step 2: Declare the change intent (Delta Spec) before editing

Before modifying any workflow file, present a concise structured change list to the user:

- **Base workflow & target file**: which variant is created or modified
- **Gates added, tightened, or relaxed**: exact steps and why
- **Optional frontmatter capability flags** (if changed): `require_context_manifests`, `require_branch_on_archive`, `subagents` (all default to `true`)
- **External skills referenced**: name each external skill and specify the graceful fallback when that skill is absent in another environment
- **Default isolation confirmation**: state explicitly that `.trellis/config.yaml` (`default_workflow`) and `.trellis/.developer` (`workflow=`) will **not** be changed during drafting

Keep repository-private coding rules, paths, and scripts in `.trellis/spec/` or project skills rather than hardcoding them into a generic workflow template.

### Step 3: Validate mechanically and dry-run after writing

After editing `.trellis/workflows/<id>.md`, run **all** checks below and paste the real output (never claim pass without executing them):

```bash
trellis workflow validate <id> --strict
# Or via the bundled Python script:
python3 ./.trellis/scripts/task.py workflow-check <id> --strict

# Dry-run runtime parsers without mutating any active task:
python3 ./.trellis/scripts/get_context.py --mode continuation --workflow <id>
python3 ./.trellis/scripts/get_context.py --mode phase --workflow <id>
python3 ./.trellis/scripts/get_context.py --mode phase --workflow <id> --step <X.Y>
```

Fix every `ERROR` (W01–W06, W08) before presenting the result. Never weaken parser contracts or leave malformed `[workflow-state:*]`, `[trellis-continuation]`, or `[Platform]` blocks behind.

### Step 4: Present the structured contract diff

Show the user a concise summary of what actually changed:

- Added, removed, or renumbered steps (`#### X.Y` / `#### X.Ya`) and whether `## Phase Index` stays in bidirectional sync
- `[workflow-state:*]` block edits and per-block character counts (recommended ≤ 1000 chars; hard cap 2000 chars)
- `[trellis-continuation]` route changes
- Any frontmatter capability changes

### Step 5: Trial first; require explicit second confirmation before changing defaults

- Default recommendation: trial the new workflow on a single task via `python3 ./.trellis/scripts/task.py create "<title>" --description "<summary>" --workflow <id>`.
- **Never** modify `.trellis/config.yaml` (`default_workflow`) or `.trellis/.developer` (`workflow=`) in the same step as creating/editing the variant unless the user gives **explicit confirmation after validation passes**.

## Common Needs And Edit Points

| Need | Edit point |
| --- | --- |
| Change phase names or step order | `## Phase Index` (`### Phase N: ...` list) and matching `#### X.Y` / `#### X.Ya` sections. |
| Change whether to create a task when there is no task | `[workflow-state:no_task]` block inside `## Phase Index`. |
| Change planning artifacts or approval gates | Phase 1 steps, `[workflow-state:planning]`, and `[trellis-continuation]`. |
| Change execution / review / check flow | Phase 2 steps, `[workflow-state:in_progress]`, and `[trellis-continuation]`. |
| Disable jsonl start gate, archive branch gate, or sub-agent routing (e.g., `verify-only`) | Leading YAML frontmatter (`require_context_manifests: false`, `require_branch_on_archive: false`, `subagents: false`). |
| Change which skill a user intent triggers | `### Active Task Routing` inside `## Phase Index`. |

## Optional YAML Frontmatter Capabilities

Workflow files may start with optional YAML frontmatter (omitted keys default to `true`):

```yaml
---
require_context_manifests: false
require_branch_on_archive: false
subagents: false
---
```

- `require_context_manifests: false`: exempts `task.py start` from rejecting empty `implement.jsonl`/`check.jsonl` and suppresses manifest reminders in SessionStart.
- `require_branch_on_archive: false`: allows `task.py archive` without requiring a git feature branch.
- `subagents: false`: relaxes `planning-inline` / `in_progress-inline` and per-platform routing block requirements in `workflow validate` / `workflow-check`.

## Workflow-Owned Continuation (`[trellis-continuation]`)

`/trellis:continue` and `/trellis:start` are thin, workflow-neutral entry points — they do not hardcode status-to-step route tables. Instead, the active workflow file is the sole owner of continuation routing through a single `[trellis-continuation]...[/trellis-continuation]` block inside `## Phase Index`:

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

- **Edit only the workflow file**: when adding custom steps (e.g., `2.2a`) or custom statuses (e.g., `in-review`), update the matching `[workflow-state:STATUS]` block and `[trellis-continuation]` in that workflow file. Do **not** edit platform `continue.md` / `start.md` files.
- **Strict fail-closed contract**: `get_context.py --mode continuation` requires exactly one non-empty, well-formed `[trellis-continuation]` block and exits non-zero with `invalid_continuation_contract` otherwise (never falling back to native).
- **Keep `[workflow-state:*]` blocks concise**: they are injected on every user turn (soft cap 1000 chars, hard cap 2000 chars).
