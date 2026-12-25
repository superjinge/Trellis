# Local Workflow System

Trellis separates the global fallback workflow (`.trellis/workflow.md`) from the user-managed workflow variant library (`.trellis/workflows/<id>.md`). At runtime, every hook and script resolves the active workflow through one shared precedence chain:

1. **Per-task pin**: active task's `task.json` `workflow` field → `.trellis/workflows/<id>.md`
2. **Personal override**: `.trellis/.developer` `workflow=<id>` (gitignored) → `.trellis/workflows/<id>.md`
3. **Team default**: `.trellis/config.yaml` `default_workflow: <id>` (committed) → `.trellis/workflows/<id>.md`
4. **Global fallback**: `.trellis/workflow.md`

## File Responsibilities

A Trellis workflow file is both human documentation and executable runtime input:

1. **Optional YAML frontmatter capabilities**: `require_context_manifests`, `require_branch_on_archive`, and `subagents` (all default to `true`).
2. **`## Phase Index`** (bounded by the next `## ` heading): compact SessionStart overview, `### Phase N:` step listings, `### Active Task Routing`, per-turn `[workflow-state:STATUS]` blocks, and the single `[trellis-continuation]` contract block.
3. **Detailed phase & step bodies**: `## Phase N: ...` headings containing `#### X.Y` (or single-letter suffix `#### X.Ya`, such as `2.2a`) sections loaded on demand via `get_context.py --mode phase --step <id>`.

## Current Phase Model

```text
Phase 1: Plan    -> clarify what to build, produce prd.md (and design.md / implement.md for complex tasks)
Phase 2: Execute -> implement against reviewed artifacts and specs, then check
Phase 3: Finish  -> capture lessons, update specs, commit changes, and wrap up
```

Each step listed under `### Phase` in `## Phase Index` must match a `#### X.Y` (or `#### X.Ya`) heading in the body with non-empty instructions.

## Skill Routing & Platform Markers

`workflow.md` separates routing by platform capability using balanced `[Platform A, Platform B]` ... `[/Platform A, Platform B]` blocks:

- **Sub-agent platforms** (e.g., Claude Code, Cursor, OpenCode, `codex-sub-agent`, Antigravity, Kiro, Gemini, Qoder, CodeBuddy, Copilot, Droid, Pi, Oh My Pi, ZCode, Snow, Reasonix, Trae, Grok, Kimi Code): dispatch `trellis-implement` / `trellis-check` / `trellis-research`.
- **Inline platforms** (`codex-inline`, Kilo, Devin, DeepSeek Harness): load `trellis-before-dev` and `trellis-check` directly in the main session.

Minimal workflows with `subagents: false` in frontmatter do not need platform blocks or `*-inline` state blocks.

## Workflow-State Prompt Blocks

`[workflow-state:STATUS]` blocks are colocated inside `## Phase Index` alongside their phase summaries (and stripped from SessionStart so they are not duplicated):

```text
[workflow-state:no_task]
...
[/workflow-state:no_task]
```

Per-turn hooks (`inject-workflow-state.py` / `inject-workflow-state.js`) parse only the resolved workflow file — there are no embedded fallback dicts. Standard states:

| State | Meaning | Required |
| --- | --- | :---: |
| `no_task` | No active task bound in this session. | Yes |
| `task_error` | Active task pointer exists, but `task.json` is missing/corrupt/statusless. | Yes |
| `planning` | Task is in planning (`status="planning"`). | Yes |
| `planning-inline` | Codex `dispatch_mode: inline` planning variant. | When `subagents: true` |
| `in_progress` | Task is active (`status="in_progress"`, covering Execute + Finish until archive). | Yes |
| `in_progress-inline` | Codex `dispatch_mode: inline` execution variant. | When `subagents: true` |
| `completed` | Legacy/optional — `task.py archive` clears pointers when archiving, so this state is unreachable in normal flow. | Optional |

## Continuation Contract (`[trellis-continuation]`)

Every workflow must define exactly one non-empty `[trellis-continuation]...[/trellis-continuation]` block inside `## Phase Index`. `get_context.py --mode continuation` extracts it fail-closed (exiting non-zero on missing, duplicate, empty, or malformed blocks).

## Validation & Authoring Commands

- Scaffold a new variant: `trellis workflow create <id> [--from native|<base>] [--profile standard|minimal] --skip-defaults`
- Save a marketplace variant: `trellis workflow --save <id>` (blocks save if validation finds errors)
- Validate workflow contracts: `trellis workflow validate [id] [--all] [--strict] [--json]` or `python3 ./.trellis/scripts/task.py workflow-check [id|--all] [--strict] [--json]`
- Dry-run parsers without binding a task: `python3 ./.trellis/scripts/get_context.py --mode continuation --workflow <id>` and `--mode phase --workflow <id> [--step <X.Y>]`

See `references/customize-local/change-workflow.md` for the mandatory 5-step authoring workflow.

## Relationship To Platform Files

Workflow files are the semantic center of phase flow and continuation routing. Platform directories still own host-specific skills, commands, hooks, and sub-agent definitions. Do not hardcode custom workflow step numbers into platform `start` / `continue` commands; keep them delegated to `get_context.py --mode continuation`.
