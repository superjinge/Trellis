# Technical Design: Workflow-Owned Continuation Contract & Multi-Workflow Closure

## 1. Architecture Overview & Module Boundaries

All five requirements preserve Trellis's single-source-of-truth architecture: **workflow Markdown owns workflow semantics; Python/JS hooks and CLI scripts remain deterministic extractors/resolvers with zero workflow-specific step logic.**

```
┌──────────────────────────────────────────────────────────────────────┐
│ Active Workflow Markdown (resolved via workflow_selection.py)        │
│   Precedence: task.json.workflow → .developer → config.yaml → global │
│                                                                      │
│   ## Phase Index                                                     │
│     [workflow-state:STATUS] ... [/workflow-state:STATUS]  (per-turn) │
│     [trellis-continuation]  ... [/trellis-continuation]   (resume)   │
└──────────────┬───────────────────────────┬───────────────────────────┘
               │                           │
               ▼                           ▼
   ┌───────────────────────┐   ┌──────────────────────────────────────┐
   │ SessionStart Hooks    │   │ get_context.py (via shell ticket or  │
   │ - shared/codex/copilot│   │   native env / TRELLIS_CONTEXT_ID)   │
   │ - opencode session-   │   │                                      │
   │   utils.js            │   │ - default: shows Workflow: <rel>     │
   │ Strips both tags;     │   │ - --mode phase: strips both tags     │
   │ renders dynamic       │   │ - --mode continuation: strict        │
   │ `Full guide: <rel>`   │   │   fail-closed extractor              │
   └───────────────────────┘   └──────────────────┬───────────────────┘
                                                  │
                                                  ▼
                               ┌──────────────────────────────────────┐
                               │ Thin Entries (workflow-neutral)      │
                               │ - common/commands/continue.md        │
                               │ - common/commands/start.md           │
                               │ - copilot/prompts/start.prompt.md    │
                               └──────────────────────────────────────┘
```

## 2. Detailed Contracts

### 2.1 `[trellis-continuation]` Grammar & Validator (`common/workflow_phase.py`)

**Block syntax:**
```markdown
[trellis-continuation]
<one or more non-whitespace lines of workflow-owned continuation rules>
[/trellis-continuation]
```

**Deterministic line-level state-machine parser (`extract_continuation(text: str, workflow_label: str)`):**
Using a line-based scan (matching standalone marker lines `^\s*\[(/?)trellis-continuation\]\s*$` and also detecting malformed variants like `[trellis-continuation:foo]` or `[/trellis-continuation:foo]`) avoids regex backtracking edge cases and gives exact error classification:

| Condition | Error code & reason |
|---|---|
| Zero opening and zero closing tags | `invalid_continuation_contract: missing [trellis-continuation] block` |
| Closing tag before any opening tag | `invalid_continuation_contract: unexpected closing [/trellis-continuation] tag` |
| Opening tag while already inside a block | `invalid_continuation_contract: nested [trellis-continuation] block` |
| Opening tag with no matching closing tag by EOF | `invalid_continuation_contract: unclosed [trellis-continuation] block` |
| Malformed tag name (e.g. `[trellis-continuation:...]` or mismatched close) | `invalid_continuation_contract: mismatched continuation marker` |
| More than one valid block | `invalid_continuation_contract: duplicate [trellis-continuation] blocks` |
| Extracted body is empty or whitespace-only | `invalid_continuation_contract: empty [trellis-continuation] block` |

- Raise a dedicated `ContinuationContractError(workflow_path, reason)` exception caught by `git_context.py` (`--mode continuation`), which exits with code `2` and prints:
  ```text
  invalid_continuation_contract (<rel-or-abs-workflow-path>): <reason>
  ```
- On success, returns `body.strip() + "\n"`, optionally filtered by `filter_platform(content, effective)` when `--platform` is supplied.
- **No fallback**: never reads `.trellis/workflow.md` if a selected variant fails validation, and never reconstructs a route table.

**Stripping from SessionStart & `--mode phase`:**
- Add `_CONTINUATION_TAG_RE = re.compile(r"\[trellis-continuation\]\s*\n.*?\n\s*\[/trellis-continuation\]\n?", re.DOTALL)` (plus tolerating single-line/empty shapes when stripping) to:
  - `packages/cli/src/templates/trellis/scripts/common/workflow_phase.py` (`get_phase_index`)
  - `packages/cli/src/templates/shared-hooks/session-start.py` (`_strip_breadcrumb_tag_blocks`)
  - `packages/cli/src/templates/codex/hooks/session-start.py` (`_strip_breadcrumb_tag_blocks`)
  - `packages/cli/src/templates/copilot/hooks/session-start.py` (`_strip_breadcrumb_tag_blocks`)
  - `packages/cli/src/templates/opencode/lib/session-utils.js` (overview stripper)
- Note: Existing `[strip-breadcrumb]` regression tests test `_strip_breadcrumb_tag_blocks` on `[workflow-state:*]` matched/mismatched/nested cases — those regexes remain untouched; continuation stripping runs as a separate pass after `[workflow-state:*]` stripping.

### 2.2 Built-in Workflow `[trellis-continuation]` Bodies

1. **`native` (`packages/cli/src/templates/trellis/workflow.md`, `marketplace/workflows/native/workflow.md`, dogfood `.trellis/workflow.md`):**
   Covers exact native routes previously hardcoded in `continue.md` / `start.md`:
   - Require exact current-task binding from `get_context.py` (never guess from `ACTIVE TASKS`). If unbound/stale/conflict/ambiguous, stop and report.
   - `status=planning`:
     - missing `prd.md` → **1.1** (`trellis-brainstorm`)
     - `prd.md` only → classify lightweight vs complex; lightweight → **1.4** review gate; complex → **1.1** to add `design.md` + `implement.md`
     - complex artifacts complete + sub-agent jsonl uncurated (empty or `_example` only) → **1.3**
     - required artifacts + manifests complete (or inline mode) → **1.4** (ask user for review; run `task.py start` in main session only after explicit confirmation)
   - `status=in_progress`:
     - implementation not started / incomplete → **2.1**
     - implementation done, not yet checked → **2.2**
     - check passed → **3.3** (spec update) → **3.4** (commit) → `/trellis:finish-work`
   - `status=completed`: archive / `/trellis:finish-work`
   - Load detailed step via `get_context.py --mode phase --step <X.Y> --platform <platform>`.
2. **`tdd` (`marketplace/workflows/tdd/workflow.md`):**
   Same lifecycle skeleton plus TDD planning gate (observable behavior slices, public interface, mock boundaries before `1.4`) and Phase 2 red → green → refactor slice loop before `2.2`.
3. **`channel-driven-subagent-dispatch` (`marketplace/workflows/channel-driven-subagent-dispatch/workflow.md`):**
   Same lifecycle skeleton routing `in_progress` implementation/check to `trellis channel spawn --agent implement` / `--agent check` and main-session integration.

### 2.3 Thin Entry Templates (`continue.md`, `start.md`, `copilot/prompts/start.prompt.md`)

- `common/commands/continue.md`:
  1. Step 1: Run `{{PYTHON_CMD}} ./.trellis/scripts/get_context.py` to load exact current-task facts.
  2. Step 2: Check `## CURRENT TASK` binding. If `(none)` or stale/ambiguous, **stop and report `no_current_task`** (or resolver state). Do NOT create a task and do NOT pick from `## ACTIVE TASKS`.
  3. Step 3: Run `{{PYTHON_CMD}} ./.trellis/scripts/get_context.py --mode continuation --platform {{CLI_FLAG}}`. If it fails with `invalid_continuation_contract`, stop and report the error (no fallback).
  4. Step 4: Follow the returned continuation contract; load step details on demand with `get_context.py --mode phase --step <X.Y> --platform {{CLI_FLAG}}`.
- `common/commands/start.md` & `copilot/prompts/start.prompt.md`:
  1. Step 1: Run `get_context.py` (preserve the verbatim `Trellis update available:` relay instruction).
  2. Step 2: Run `get_context.py --mode phase` (shows active workflow Phase Index & triage rules; do not hardcode `.trellis/workflow.md`).
  3. Step 3: Guideline indexes (`get_context.py --mode packages` + `index.md`).
  4. Step 4: Decide next action:
     - **No active task** → follow the Request Triage rules from Step 2 (ask for task-creation consent before creating a task).
     - **Active task bound** → run `{{PYTHON_CMD}} ./.trellis/scripts/get_context.py --mode continuation --platform {{CLI_FLAG}}` and follow the workflow's continuation contract (stop on `invalid_continuation_contract`).

### 2.4 `get_context.py` Shell-Ticket Bridge

**Producer (`packages/cli/src/templates/shared-hooks/inject-shell-session-context.py`):**
- Generalize `_extract_task_subcommands(command)` (or add `_extract_session_commands(command)` keeping the ticket `subcommands` JSON shape backward-compatible!):
  - Existing matches for `task.py {start, current, finish}` continue producing `{"name": "start"|"current"|"finish", ...}` unchanged.
  - New matches for `get_context.py` produce `{"script": "get_context.py", "name": "get_context"}` (while `task.py` entries remain compatible with older consumers and tests that inspect `ticket["subcommands"]`).
- Handle chained commands (`python3 ./.trellis/scripts/get_context.py && python3 ./.trellis/scripts/get_context.py --mode continuation`) naturally because shlex token scanning finds every `get_context.py` occurrence.

**Consumer (`packages/cli/src/templates/trellis/scripts/common/active_task.py`):**
- In `_pending_ticket_matches_args(ticket, repo_root)`:
  - Keep existing `task.py` matching untouched.
  - Add branch for `Path(sys.argv[0]).name == "get_context.py"`: match any subcommand entry where `subcommand.get("name") == "get_context"` (or `subcommand.get("script") == "get_context.py"`).
- All existing security/isolation invariants stay intact:
  - 30-second TTL (`SHELL_TICKET_TTL_SECONDS`)
  - Repo containment (`_ticket_cwd_matches_repo`)
  - Single-context uniqueness (`len(candidates) == 1`; concurrent windows safely degrade to `None`).

### 2.5 Multi-Workflow Closure & Observability

- **Dynamic `Full guide:` helper** in `shared-hooks/session-start.py`, `codex/hooks/session-start.py`, and `copilot/hooks/session-start.py`:
  - Pass `repo_root` (or compute repo-relative POSIX path with fallback `.trellis/workflow.md`) into `_build_workflow_overview(workflow_path, repo_root)` / `_build_workflow_toc(workflow_path, repo_root)`:
    ```python
    guide_rel = _repo_relative(repo_root, workflow_path) if repo_root else ".trellis/workflow.md"
    f"Full guide: {guide_rel}. Step detail: `python3 ./.trellis/scripts/get_context.py --mode phase --step <X.Y>`."
    ```
- **OpenCode (`packages/cli/src/templates/opencode/lib/session-utils.js`):**
  - Export/add `resolveWorkflowMd(ctx, directory, platformInput)` mirroring `inject-workflow-state.js` (per-task pin → `.developer` → `config.yaml` → `.trellis/workflow.md`), read from that resolved path, strip `[trellis-continuation]` alongside `[workflow-state:*]`, and emit `Full guide: ${guideRel}.`.
  - Keep `inject-workflow-state.js` and `session-utils.js` sharing the same resolution logic (import helper from `session-utils.js` or keep a single exported function in `lib/session-utils.js` so there is zero drift between the two OpenCode files!).
- **`get_context.py` observability (`common/session_context.py`):**
  - Call `workflow_selection.resolve_workflow_md(repo_root)` once and compute repo-relative POSIX path `workflow_rel`.
  - In `get_context_text`: emit `Workflow: <workflow_rel>` inside `## CURRENT TASK` (or a compact `Workflow: <workflow_rel>` line right below `## DEVELOPER` / `## CURRENT TASK` so it shows even when there is no active task!). Putting it in a dedicated `## WORKFLOW` or right under `## CURRENT TASK` (always printed) ensures visibility whether a task is active or not. Let's check existing tests on `get_context_text` before placing the line so no snapshot breaks.
  - In `get_context_json`: add `"workflow": workflow_rel` (additive field, backward-compatible).

### 2.6 Sub-Agent `task.py start` Guardrails

**Layer 1 — Agent templates & workflow docs:**
- Update all 18 platform `trellis-implement` templates + channel `trellis/agents/implement.md` and `trellis/agents/check.md` (and platform `trellis-check` templates where Forbidden Operations exist):
  - Add under `## Forbidden Operations`:
    - `task.py create`, `task.py start`, `task.py finish`, `task.py archive` (task activation & lifecycle belong strictly to the main session — running `task.py start` in a sub-agent binds the session pointer to the child instead of the main session).
  - Replace hardcoded `.trellis/workflow.md` context hints with `Active workflow (via get_context.py --mode phase)`.
- Update `#### 1.4 Activate task` in `workflow.md` to explicitly state: run `task.py start` in the **main session only**; never delegate `task.py start` to a sub-agent.

**Layer 2 — Hook soft guard (`packages/cli/src/templates/shared-hooks/inject-subagent-context.py`):**
- In `main()`:
  - Pass `fallback_requires_missing_identity=True` for `AGENT_IMPLEMENT` and `AGENT_CHECK` as well as `AGENT_RESEARCH`. (Preserves single-session fallback for identity-less legacy callers, while preventing an explicit unmatched parent session from borrowing another window's task pointer.)
  - When `subagent_type in AGENTS_REQUIRE_TASK`:
    - **Case A (`not task_dir`)**: Previously `_exit_noop()`. Now, if the parent has an explicit session identity (meaning the main session genuinely has no bound task), rewrite the prompt with a concise top-level soft-guard warning banner (without injecting fake task files):
      - States that the main session has no active Trellis task bound,
      - Explicitly forbids this sub-agent from running `task.py start` / `task.py create`,
      - Instructs the sub-agent to stop implementation and ask the main session to run `task.py start <task-dir>` first (unless the user explicitly requested task-free ad-hoc execution).
      - Note: Preserve existing `_exit_noop()` behavior when `task_dir` is an invalid/outside-repo pointer (containment failure in `research-prompt.test.ts` expects `""` on `../`!). Only emit the soft-guard banner when `task_dir is None` AND the parent session has an explicit identity! Let's verify all existing `inject-subagent-context` tests to ensure zero regressions.
    - **Case B (`task_dir` resolves cleanly, and `task.json.status == "planning"`)**: Inject the normal task context PLUS a prominent top-level soft-guard warning noting that `task.json.status` is still `planning` (not `in_progress`), forbidding the sub-agent from running `task.py start`, and instructing it to stop and ask the main session to complete review + `task.py start` before editing product code.

## 3. Compatibility, Migration & Parity Constraints

- **Dogfood twin sync (enforced by tests):**
  - `.trellis/scripts/**` ↔ `packages/cli/src/templates/trellis/scripts/**` (byte-identical, tested by `regression.test.ts:11755`)
  - `marketplace/workflows/native/workflow.md` ↔ `packages/cli/src/templates/trellis/workflow.md` (byte-identical, tested by `trellis.test.ts:135`)
  - `.claude/hooks/inject-subagent-context.py`, `.cursor/hooks/inject-subagent-context.py`, `.codex/hooks/inject-subagent-context.py` ↔ `packages/cli/src/templates/shared-hooks/inject-subagent-context.py` (byte-identical, tested by `research-prompt.test.ts:172`)
  - Also sync `.trellis/workflow.md`, `.claude/hooks/session-start.py`, `.cursor/hooks/session-start.py`, `.cursor/hooks/inject-shell-session-context.py`, `.codex/hooks/session-start.py`, `.claude/commands/trellis/continue.md`, `.cursor/commands/trellis-continue.md`, `.agents/skills/trellis-continue/SKILL.md`, `.agents/skills/trellis-start/SKILL.md`.
- **Cross-platform compatibility:**
  - Python ≥ 3.9 (`from __future__ import annotations`), Windows path separators (use `.as_posix()` for repo-relative display paths), UTF-8 I/O.
  - No new npm dependencies, no changes to `task.json` schema.
- **Rollback shape:**
  - All changes are self-contained in CLI templates, Python scripts, OpenCode lib, and tests; reverting the commit cleanly restores previous behavior with no persisted data migration to undo.
